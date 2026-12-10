import { parseArgs } from "node:util";
import { Octokit } from "octokit";
import {
  aggregate, approverStats, DEFAULT_RUBBER_STAMP, followOnShare, median, type PR, repoHealth, type Review,
  rubberStampPRs, type RubberStampThresholds, SIZE_BUCKETS, sizeStats, sortedApprovers,
} from "./aggregate.ts";
import { createResponseCache, defaultCacheDir } from "./cache.ts";
import { renderHtml } from "./html.ts";
import { buildReport } from "./report.ts";
import { createdQualifier, dayWindow, type SearchWindow, splitWindow } from "./search-range.ts";
import { splitReviewers } from "./team.ts";

/**
 * GitHub PR review stats: who opens PRs and who reviews them.
 *
 * Instead of listing every repo, every PR ever and then one REST call per PR
 * for its reviews (v0), this asks the GraphQL search API for the PRs created
 * in a date window, with their reviews inlined: ~1 request per 50 PRs.
 *
 * Usage:
 *   bun stats --org my-org --team my-team --since 2026-09-01
 *   bun stats --org my-org --author alice --author bob
 *   bun stats --org my-org --repo my-repo --json out.json
 *   bun stats --org my-org --team my-team --html report.html
 */

const HELP = `Options:
  --org <org>          GitHub organization (required)
  --team <slug>        only PRs authored by members of this team
  --author <login>     only PRs authored by this user (repeatable)
  --repo <name>        only PRs in this repo (repeatable)
  --exclude-author <login>
                       drop PRs authored by this user (repeatable)
  --exclude-repo <name>
                       drop PRs in this repo (repeatable)
  --since <date>       PRs created on/after this date (default: 90 days ago)
  --until <date>       PRs created on/before this date (default: today)
  --include-bots       keep PRs/reviews by bots (excluded by default)
  --rubber-stamp-min-lines <n>
                       flag an approval as a rubber-stamp approval only on
                       PRs over n lines, final PR size (default ${DEFAULT_RUBBER_STAMP.minLines})
  --rubber-stamp-max-hours <h>
                       ...and only if it came within h hours of the PR being
                       ready for review (default ${DEFAULT_RUBBER_STAMP.maxHours})
  --json <path>        also write raw PRs + aggregates to a JSON file
  --html <path>        also write a self-contained HTML report (trends,
                       review load, author x reviewer pairs, repos, stale PRs)
  --no-cache           fetch everything from GitHub instead of reusing
                       responses cached in the last hour (still refreshes
                       the cache)
Token: $GITHUB_TOKEN, else the output of \`gh auth token\`.`;

let args;
try {
  ({ values: args } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      org: { type: "string" },
      team: { type: "string" },
      since: { type: "string" },
      until: { type: "string" },
      json: { type: "string" },
      html: { type: "string" },
      author: { type: "string", multiple: true, default: [] },
      repo: { type: "string", multiple: true, default: [] },
      "exclude-author": { type: "string", multiple: true, default: [] },
      "exclude-repo": { type: "string", multiple: true, default: [] },
      "include-bots": { type: "boolean", default: false },
      "rubber-stamp-min-lines": { type: "string" },
      "rubber-stamp-max-hours": { type: "string" },
      "no-cache": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  }));
} catch (e) {
  console.error((e as Error).message + "\n");
  console.log(HELP);
  process.exit(1);
}

if (args.help || !args.org) {
  console.log(HELP);
  process.exit(args.help ? 0 : 1);
}

/** A non-negative number flag, or its default when unset; exits on anything else. */
function numberFlag(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n) || n < 0) {
    console.error(`--${name} must be a non-negative number, got "${value}"\n`);
    console.log(HELP);
    process.exit(1);
  }
  return n;
}
const rubberStamp: RubberStampThresholds = {
  minLines: numberFlag("rubber-stamp-min-lines", args["rubber-stamp-min-lines"], DEFAULT_RUBBER_STAMP.minLines),
  maxHours: numberFlag("rubber-stamp-max-hours", args["rubber-stamp-max-hours"], DEFAULT_RUBBER_STAMP.maxHours),
};

const org = args.org;
const today = new Date().toISOString().slice(0, 10);
const since = args.since ??
  new Date(Date.now() - 90 * 86400_000).toISOString().slice(0, 10);
const until = args.until ?? today;

async function getToken(): Promise<string> {
  const fromEnv = process.env.GITHUB_TOKEN;
  if (fromEnv) return fromEnv;
  const out = Bun.spawnSync(["gh", "auth", "token"], { stderr: "ignore" });
  if (!out.success) {
    throw new Error("No token: set GITHUB_TOKEN or run `gh auth login`");
  }
  return out.stdout.toString().trim();
}

const octokit = new Octokit({ auth: await getToken() });

// Raw responses from the last hour, keyed by request (never the token).
const cache = createResponseCache({ dir: defaultCacheDir(), read: !args["no-cache"] });

// ---------- data fetching ----------

const SEARCH_QUERY = `
query ($q: String!, $cursor: String) {
  rateLimit { cost remaining resetAt }
  search(type: ISSUE, query: $q, first: 50, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        id number title url state createdAt mergedAt
        additions deletions changedFiles
        repository { name }
        author { login __typename }
        reviews(first: 100) {
          totalCount
          nodes { state submittedAt author { login __typename } }
        }
        # Draft-adjusted review timing and the unreviewed-PR split.
        isDraft
        mergedBy { login __typename }
        timelineItems(itemTypes: [READY_FOR_REVIEW_EVENT], first: 1) {
          nodes { ... on ReadyForReviewEvent { createdAt } }
        }
        comments(first: 50) { totalCount nodes { author { login __typename } } }
      }
    }
  }
}`;

// Raw shapes returned by SEARCH_QUERY. Keep these in step with the query.

/** `author { login __typename }`; null when the account has been deleted. */
type RawActor = { login: string; __typename: string } | null;

type RawReview = {
  state: Review["state"];
  submittedAt: string | null;
  author: RawActor;
};

type RawPullRequest = {
  id: string;
  number: number;
  title: string;
  url: string;
  state: PR["state"];
  createdAt: string;
  mergedAt: string | null;
  repository: { name: string };
  author: RawActor;
  reviews: { totalCount: number; nodes: RawReview[] };
  // Draft-adjusted review timing and the unreviewed-PR split.
  isDraft: boolean;
  mergedBy: RawActor;
  timelineItems: { nodes: { createdAt: string }[] };
  comments: { totalCount: number; nodes: { author: RawActor }[] };
  additions: number;
  deletions: number;
  changedFiles: number;
};

/** A search hit that is not a PullRequest matches no fragment and comes back as `{}`. */
type RawSearchNode = RawPullRequest | { id?: undefined } | null;

type SearchResponse = {
  rateLimit: { cost: number; remaining: number; resetAt: string };
  search: {
    issueCount: number;
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: RawSearchNode[];
  };
};

let lastRateLimit = null as SearchResponse["rateLimit"] | null;

const isBotActor = (a: { login: string; __typename: string } | null) =>
  !!a && (a.__typename === "Bot" || a.login.endsWith("[bot]"));

const fetchSearchPage = (q: string, cursor: string | null): Promise<SearchResponse> =>
  cache.through(
    { query: SEARCH_QUERY, variables: { q, cursor } },
    () => octokit.graphql<SearchResponse>(SEARCH_QUERY, { q, cursor }),
  );

/**
 * One search query, all pages. Search returns at most 1000 hits per query.
 * Pass `firstPage` if it was already fetched, so it isn't requested again.
 */
async function searchPRs(
  q: string,
  firstPage?: SearchResponse,
): Promise<{ total: number; prs: PR[] }> {
  const prs: PR[] = [];
  let cursor: string | null = null;
  let total = 0;
  let pending = firstPage;
  do {
    const res: SearchResponse = pending ?? await fetchSearchPage(q, cursor);
    pending = undefined;
    lastRateLimit = res.rateLimit;
    total = res.search.issueCount;
    for (const n of res.search.nodes) {
      if (!n?.id) continue;
      prs.push({
        id: n.id,
        repo: n.repository.name,
        number: n.number,
        title: n.title,
        url: n.url,
        author: n.author?.login ?? null,
        isBot: isBotActor(n.author),
        state: n.state,
        createdAt: n.createdAt,
        mergedAt: n.mergedAt,
        reviewsTruncated: n.reviews.totalCount > n.reviews.nodes.length,
        reviews: n.reviews.nodes.map((r) => ({
          author: r.author?.login ?? null,
          isBot: isBotActor(r.author),
          state: r.state,
          submittedAt: r.submittedAt,
        })),
        isDraft: n.isDraft,
        readyForReviewAt: n.timelineItems.nodes[0]?.createdAt ?? null,
        mergedBy: n.mergedBy?.login ?? null,
        commentsTruncated: n.comments.totalCount > n.comments.nodes.length,
        comments: n.comments.nodes.map((c) => ({
          author: c.author?.login ?? null,
          isBot: isBotActor(c.author),
        })),
        additions: n.additions,
        deletions: n.deletions,
        changedFiles: n.changedFiles,
      });
    }
    cursor = res.search.pageInfo.hasNextPage ? res.search.pageInfo.endCursor : null;
  } while (cursor);
  return { total, prs };
}

/**
 * Search a `created:` window, splitting it in half while it has >1000 hits,
 * down to a 1-minute floor.
 * The first page doubles as the count check: it is reused when the window
 * isn't split, and only thrown away when it is.
 */
async function searchRange(base: string, range: SearchWindow): Promise<PR[]> {
  const q = `${base} ${createdQualifier(range)}`;
  const first = await fetchSearchPage(q, null);
  lastRateLimit = first.rateLimit;
  const count = first.search.issueCount;
  if (count === 0) return [];
  const halves = count > 1000 ? splitWindow(range) : null;
  if (halves) {
    const left = await searchRange(base, halves[0]);
    const right = await searchRange(base, halves[1]);
    return [...left, ...right];
  }
  if (count > 1000) {
    console.warn(`  ! ${q}: ${count} PRs in a 1-minute window, only the first 1000 are counted`);
  }
  console.log(`  ${q} -> ${count} PRs`);
  return (await searchPRs(q, first)).prs;
}

async function getTeamMembers(teamSlug: string): Promise<string[]> {
  const params = { org, team_slug: teamSlug, per_page: 100 };
  const members = await cache.through(
    { endpoint: "GET /orgs/{org}/teams/{team_slug}/members", params },
    () => octokit.paginate(octokit.rest.teams.listMembersInOrg, params),
  );
  return members.map((m) => m.login);
}

// ---------- formatting ----------

const fmtH = (h: number | null) =>
  h === null ? "-" : h < 48 ? `${h.toFixed(1)}h` : `${(h / 24).toFixed(1)}d`;

// ---------- query building ----------

/** GitHub rejects (or truncates) search queries longer than this. */
const MAX_QUERY_LENGTH = 256;

/**
 * The search queries to run, without the `created:` range.
 *
 * Exclusions that name something we'd search for one query each (an
 * `--author`/team member, a `--repo`) drop it from that list, so no query is
 * spent on it. The rest become `-author:`/`-repo:` qualifiers, so excluded PRs
 * aren't fetched at all. Logins and repo names are matched case-insensitively,
 * as GitHub does.
 */
function buildSearchBases(opts: {
  org: string;
  authors: string[];
  repos: string[];
  excludeAuthors: string[];
  excludeRepos: string[];
}): { queries: string[]; notes: string[] } {
  const notes: string[] = [];
  const lower = (xs: string[]) => new Set(xs.map((x) => x.toLowerCase()));
  // Accept `--exclude-repo org/name` as well as the bare name `--repo` takes.
  const repoName = (r: string) =>
    r.toLowerCase().startsWith(`${opts.org.toLowerCase()}/`) ? r.slice(opts.org.length + 1) : r;
  const exAuthors = lower(opts.excludeAuthors);
  const exRepos = lower(opts.excludeRepos.map(repoName));
  const uniq = (xs: string[]) => [...new Map(xs.map((x) => [x.toLowerCase(), x])).values()];

  const authors = uniq(opts.authors).filter((a) => !exAuthors.has(a.toLowerCase()));
  const repos = uniq(opts.repos).filter((r) => !exRepos.has(r.toLowerCase()));
  if (opts.authors.length && exAuthors.size) {
    const dropped = uniq(opts.authors).length - authors.length;
    notes.push(`Excluded ${dropped} of ${uniq(opts.authors).length} authors from the author list`);
  }
  if (opts.repos.length && exRepos.size) {
    const dropped = uniq(opts.repos).length - repos.length;
    notes.push(`Excluded ${dropped} of ${uniq(opts.repos).length} repos from the repo list`);
  }
  if ((opts.authors.length && !authors.length) || (opts.repos.length && !repos.length)) {
    return { queries: [], notes };
  }

  // With an author list each query already names one author, so -author: adds nothing.
  const negAuthors = authors.length ? [] : [...exAuthors].map((a) => `-author:${a}`);
  // With a repo list each query already names one repo, so -repo: adds nothing.
  const negRepos = repos.length ? [] : [...exRepos].map((r) => `-repo:${opts.org}/${r}`);
  const exclusions = [...negAuthors, ...negRepos].join(" ");

  const scopes = repos.length ? repos.map((r) => `repo:${opts.org}/${r}`) : [`org:${opts.org}`];
  const authorScopes = authors.length ? authors.map((a) => `author:${a}`) : [""];
  const queries = scopes.flatMap((scope) =>
    authorScopes.map((author) =>
      `${scope} is:pr ${author} ${exclusions}`.trim().replace(/\s+/g, " ")
    )
  );
  return { queries, notes };
}

// ---------- main ----------

if (import.meta.main) {
  const { data: me } = await octokit.rest.users.getAuthenticated();
  console.log(`Hello, ${me.login}. Org: ${org}, PRs created ${since}..${until}`);

  let authorFilter: string[] = args.author;
  // The whole team, before --exclude-author: membership doesn't depend on filtering.
  let teamMembers: string[] | null = null;
  if (args.team) {
    teamMembers = await getTeamMembers(args.team);
    console.log(`Team ${args.team}: ${teamMembers.length} members`);
    authorFilter = [...authorFilter, ...teamMembers];
  }

  const bases = buildSearchBases({
    org,
    authors: authorFilter,
    repos: args.repo,
    excludeAuthors: args["exclude-author"],
    excludeRepos: args["exclude-repo"],
  });
  for (const note of bases.notes) console.log(note);
  if (bases.queries.length === 0) {
    console.error("Nothing to search: every --author/--team member or --repo is excluded.");
    process.exit(1);
  }
  // Timestamps keep the same length when searchRange splits the window.
  const range = dayWindow(since, until);
  const dateQualifier = ` ${createdQualifier(range)}`;
  for (const base of bases.queries) {
    const len = base.length + dateQualifier.length;
    if (len > MAX_QUERY_LENGTH) {
      console.warn(
        `  ! query is ${len} chars, over GitHub's ${MAX_QUERY_LENGTH}-char search limit; ` +
          `results may be silently empty or wrong: ${base}`,
      );
    }
  }

  const started = Date.now();
  const byId = new Map<string, PR>();
  for (const base of bases.queries) {
    for (const pr of await searchRange(base, range)) byId.set(pr.id, pr);
  }
  const prs = [...byId.values()];
  const { authors, reviewers, pairs } = aggregate(prs, args["include-bots"]);
  const team = teamMembers ? splitReviewers(reviewers, teamMembers) : null;

  const truncated = prs.filter((p) => p.reviewsTruncated).length;
  console.log(
    `\nFetched ${prs.length} PRs in ${((Date.now() - started) / 1000).toFixed(1)}s` +
      (truncated ? ` (${truncated} PRs have >100 reviews; extra ones not counted)` : ""),
  );

  console.log("\n=== PR authors (who is making PRs) ===");
  console.table(
    Object.entries(authors)
      .sort(([, x], [, y]) => y.opened - x.opened)
      .map(([login, s]) => ({
        author: login,
        opened: s.opened,
        merged: s.merged,
        open: s.open,
        "no review": s.noReview,
        "median 1st review": fmtH(median(s.hoursToFirstReview)),
        "median merge": fmtH(median(s.hoursToMerge)),
      })),
  );
  const markedReady = prs.filter((p) => p.readyForReviewAt).length;
  if (markedReady) {
    console.log(
      `${markedReady} PRs were drafts first: their first-review times start when ` +
        `they were marked ready for review, not when they were opened.`,
    );
  }

  console.log("\n=== Unreviewed PRs (no Review): what happened instead ===");
  console.table(
    Object.entries(authors)
      .filter(([, s]) => s.noReview > 0)
      .sort(([, x], [, y]) => y.noReview - x.noReview)
      .map(([login, s]) => ({
        author: login,
        unreviewed: s.noReview,
        "comments from others": s.unreviewed.commented,
        "self-merged": s.unreviewed.selfMerged,
        "merged by other": s.unreviewed.mergedByOther,
        draft: s.unreviewed.draft,
        open: s.unreviewed.open,
        closed: s.unreviewed.closed,
      })),
  );

  console.log("\n=== Reviewers (who is reviewing them) ===");
  console.table(
    Object.entries(reviewers)
      .sort(([, x], [, y]) => y.prsReviewed.size - x.prsReviewed.size)
      .map(([login, s]) => ({
        reviewer: login,
        ...(team && { team: team.inTeam[login] ? "in-team" : "external" }),
        "PRs reviewed": s.prsReviewed.size,
        approved: s.approved.size,
        "changes req.": s.changesRequested.size,
        commented: s.commented.size,
        "median response": fmtH(median(s.hoursToFirstReview)),
      })),
  );
  if (team) {
    const { inTeam, external } = team.load;
    const total = inTeam + external;
    const pct = (n: number) => (total ? `${Math.round((n / total) * 100)}%` : "-");
    console.log(
      `Reviews by team ${args.team} members: ${inTeam} (${pct(inTeam)}), ` +
        `by others: ${external} (${pct(external)})`,
    );
  }

  console.log("\n=== Top author -> reviewer pairs (PRs reviewed) ===");
  console.table(
    Object.entries(pairs)
      .flatMap(([author, rs]) => Object.entries(rs).map(([reviewer, n]) => ({ author, reviewer, PRs: n })))
      .sort((x, y) => y.PRs - x.PRs)
      .slice(0, 25),
  );

  const sizes = sizeStats(prs, args["include-bots"]);
  console.log("\n=== PR size by author (lines changed = additions + deletions) ===");
  console.table(
    Object.entries(sizes.authors)
      .sort(([, x], [, y]) => y.prs - x.prs)
      .map(([login, s]) => ({ author: login, PRs: s.prs, "median lines": s.medianLines })),
  );

  console.log("\n=== Review, approval and merge time by final PR size ===");
  console.table(
    SIZE_BUCKETS.map((b, i) => {
      const s = sizes.buckets[b.name];
      const from = i === 0 ? 0 : SIZE_BUCKETS[i - 1].maxLines + 1;
      return {
        size: b.name,
        "final lines": b.maxLines === Infinity ? `${from}+` : `${from}-${b.maxLines}`,
        PRs: s.prs,
        "median 1st review": fmtH(median(s.hoursToFirstReview)),
        approved: s.hoursToFirstApproval.length,
        "median 1st approval": fmtH(median(s.hoursToFirstApproval)),
        "median merge": fmtH(median(s.hoursToMerge)),
      };
    }),
  );

  const rubberStamps = rubberStampPRs(prs, args["include-bots"], rubberStamp);
  console.log(
    `\n=== Possible rubber-stamp approvals (first approval within ${rubberStamp.maxHours}h, ` +
      `final PR size over ${rubberStamp.minLines} lines) ===`,
  );
  if (rubberStamps.length) {
    console.table(
      rubberStamps.map((p) => ({
        PR: `${p.repo}#${p.number}`,
        title: p.title,
        author: p.author,
        "final lines": p.finalLines,
        files: p.changedFiles,
        "1st approval": fmtH(p.hoursToFirstApproval),
        url: p.url,
      })),
    );
  } else {
    console.log("None.");
  }
  console.log(
    "Elapsed time only: a prompt to look at the PR and its review context, not a verdict on the review.",
  );

  const approvers = approverStats(prs, args["include-bots"], rubberStamp);
  console.log("\n=== Leading vs follow-on approvals ===");
  if (Object.keys(approvers).length) {
    console.table(
      sortedApprovers(approvers).map(([login, s]) => {
        const share = followOnShare(s);
        return {
          reviewer: login,
          ...(team && { team: team.inTeam[login] ? "in-team" : "external" }),
          approvals: s.approvals,
          leading: s.leading,
          "follow-on": s.followOn,
          "follow-on %": share === null ? "-" : `${Math.round(share * 100)}%`,
        };
      }),
    );
    console.log(
      "Follow-on: given after someone else's approval that wasn't a possible rubber stamp. " +
        "Rubber stamps are left out of this table. An approval after new commits still counts as a follow-on.",
    );
  } else {
    console.log("None.");
  }

  const repos = repoHealth(prs, args["include-bots"]);
  console.log("\n=== Repo review health ===");
  console.table(
    Object.entries(repos)
      .sort(([, x], [, y]) => y.flags.length - x.flags.length || y.prs - x.prs)
      .map(([repo, h]) => ({
        repo,
        PRs: h.prs,
        merged: h.merged,
        "merged unreviewed": h.mergedUnreviewed,
        reviewers: Object.keys(h.reviewers).length,
        "top reviewer": h.topReviewer
          ? `${h.topReviewer.login} (${Math.round(h.topReviewer.share * 100)}%)`
          : "-",
        flags: h.flags.join(", ") || "-",
      })),
  );

  if (args.json) {
    await Bun.write(
      args.json,
      JSON.stringify(
        {
          org, since, until, generatedAt: new Date().toISOString(),
          ...(team && { team: args.team, teamMembers, reviewLoad: team.load }),
          authors,
          reviewers: Object.fromEntries(
            Object.entries(reviewers).map(([k, v]) => [k, {
              ...v,
              ...(team && { inTeam: team.inTeam[k] }),
              prsReviewed: v.prsReviewed.size,
              approved: v.approved.size,
              changesRequested: v.changesRequested.size,
              commented: v.commented.size,
            }]),
          ),
          pairs,
          sizes,
          rubberStamps: { thresholds: rubberStamp, prs: rubberStamps },
          approvers: Object.fromEntries(
            sortedApprovers(approvers).map(([k, v]) => [k, {
              ...v,
              ...(team && { inTeam: team.inTeam[k] }),
              followOnShare: followOnShare(v),
            }]),
          ),
          repos,
          prs,
        },
        null,
        2,
      ),
    );
    console.log(`\nWrote ${args.json}`);
  }

  if (args.html) {
    const report = buildReport(prs, {
      org, since, until,
      includeBots: args["include-bots"],
      now: new Date(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      rubberStamp,
      ...(team && args.team && { team: { slug: args.team, inTeam: team.inTeam } }),
    });
    await Bun.write(args.html, renderHtml(report));
    console.log(`\nWrote ${args.html}`);
  }

  const { hits, misses } = cache.stats;
  if (hits) {
    console.log(`\n${hits} of ${hits + misses} GitHub responses came from the cache (less than 1h old)`);
  }
  const rl = lastRateLimit as SearchResponse["rateLimit"] | null;
  if (rl) {
    console.log(
      `\nGraphQL rate limit: ${rl.remaining} remaining (resets ${rl.resetAt})`,
    );
  }
}
