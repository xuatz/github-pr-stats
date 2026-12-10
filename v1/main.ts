import { parseArgs } from "node:util";
import { Octokit } from "octokit";
import {
  aggregate, approverStats, DEFAULT_RUBBER_STAMP, followOnShare, rubberStampShare, median, type PR, repoHealth, type Review,
  rubberStampPRs, type RubberStampThresholds, SIZE_BUCKETS, sizeStats, sortedApprovers,
} from "./aggregate.ts";
import { createResponseCache, defaultCacheDir } from "./cache.ts";
import { renderHtml, renderUserHtml } from "./html.ts";
import { discoverActiveRepos, type RepoNode, repoListSummary, resolveMyRepos } from "./my-repos.ts";
import { buildPeople, prsCreatedInRange } from "./people.ts";
import { buildReport } from "./report.ts";
import {
  buildSearchBases, needsOrgList, type Owner, type RepoRef, repoLabel, resolveRepoRefs, resolveScope, type ScopeFlags, scopeLabel,
  showsOwner, teamOrg,
} from "./scope.ts";
import {
  createdBeforeQualifier, createdQualifier, dayWindow, searchAllInRange, type SearchWindow, splitWindow,
  type WindowField, windowQualifier,
} from "./search-range.ts";
import { fetchWithRetry } from "./retry.ts";
import { splitReviewers } from "./team.ts";
import { buildUserReport, describeScope, STATE_LABEL, TURNAROUND_NOTE, type UserReport } from "./user-report.ts";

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
 *   bun stats --org a --org b --personal
 *   bun stats --my-repos
 */

const HELP = `Scope (which owners' repos to search), first match wins:
  1. --org <org>       this org (repeatable: one combined report)
     --all-orgs        every org you're a member of (not with --org)
     --personal        repos owned by your account; combines with
                       --org or --all-orgs
  2. $GITHUB_PR_STATS_ORG, same as one --org
  3. your personal repos, if you're a member of no org
  4. otherwise an error listing your orgs (even just one): pick a scope
  With more than one owner, repos are shown as owner/name.

  --my-repos           only repos where you authored or reviewed a PR
                       created in the date range (any owner). Counts as
                       a scope by itself; with --org/--all-orgs/--personal
                       it keeps only those owners' repos. Not with --repo

Options:
  --team <slug>        only PRs authored by members of this team (needs
                       a scope of exactly one org)
  --author <login>     only PRs authored by this user (repeatable)
  --repo <name>        only PRs in this repo (repeatable); owner/name, or
                       a bare name when the scope has one owner
  --exclude-author <login>
                       drop PRs authored by this user (repeatable)
  --exclude-repo <name>
                       drop PRs in this repo (repeatable); owner/name or
                       name, as for --repo
  --since <date>       PRs created on/after this date (default: 90 days ago)
  --until <date>       PRs created on/before this date (default: today)
  --include-bots       keep PRs/reviews by bots (excluded by default)
  --user <login>       print a personal report for one person instead of the
                       team report: their PRs created in the range, and their
                       reviews submitted in the range (on PRs created any
                       time). Can't be combined with --team, --author or
                       --exclude-author
  --rubber-stamp-min-lines <n>
                       flag an approval as a rubber-stamp approval only on
                       PRs over n lines, final PR size (default ${DEFAULT_RUBBER_STAMP.minLines})
  --rubber-stamp-max-hours <h>
                       ...and only if it came within h hours of the PR being
                       ready for review (default ${DEFAULT_RUBBER_STAMP.maxHours})
  --json <path>        also write raw PRs + aggregates to a JSON file, with
                       each person's report under "users"
  --html <path>        also write a self-contained HTML report (trends,
                       review load, author x reviewer pairs, repos, stale PRs,
                       and a collapsed section per person)
  --no-cache           fetch everything from GitHub instead of reusing
                       responses cached in the last hour (still refreshes
                       the cache)

Without --user the output is the team report plus a People section: one row
per person who authored a PR created in the range or reviewed in the range.
Reviews on PRs created before --since count there (one extra search for PRs
created before --since but updated since), never in the team tables.

Token: $GITHUB_TOKEN, else the output of \`gh auth token\`.`;

let args;
try {
  ({ values: args } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      org: { type: "string", multiple: true, default: [] },
      "all-orgs": { type: "boolean", default: false },
      personal: { type: "boolean", default: false },
      "my-repos": { type: "boolean", default: false },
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
      user: { type: "string" },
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

if (args.help) {
  console.log(HELP);
  process.exit(0);
}

// --user picks the people itself: authored by them, or reviewed by them.
const userConflicts = [
  args.team && "--team", args.author.length && "--author", args["exclude-author"].length && "--exclude-author",
].filter(Boolean);
if (args.user !== undefined && (userConflicts.length || !args.user.trim())) {
  console.error(
    args.user.trim()
      ? `--user can't be combined with ${userConflicts.join(", ")}\n`
      : "--user needs a login\n",
  );
  console.log(HELP);
  process.exit(1);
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

const scopeFlags: ScopeFlags = {
  orgs: args.org,
  allOrgs: args["all-orgs"],
  personal: args.personal,
  envOrg: process.env.GITHUB_PR_STATS_ORG,
  myRepos: args["my-repos"],
};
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
query ($q: String!, $cursor: String, $first: Int!) {
  rateLimit { cost remaining resetAt }
  search(type: ISSUE, query: $q, first: $first, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        id number title url state createdAt mergedAt
        additions deletions changedFiles
        repository { name nameWithOwner }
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
  repository: { name: string; nameWithOwner: string };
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
/** Set once the scope is known: name repos `owner/name` when it spans several owners. */
let showOwner = false;

const isBotActor = (a: { login: string; __typename: string } | null) =>
  !!a && (a.__typename === "Bot" || a.login.endsWith("[bot]"));

/**
 * One page of a search. Retries GitHub's empty "timed out" responses with
 * smaller pages (see retry.ts); the page size isn't part of the cache key,
 * because the next page always starts from the cursor this one returned.
 */
const fetchSearchPage = (q: string, cursor: string | null): Promise<SearchResponse> =>
  cache.through(
    { query: SEARCH_QUERY, variables: { q, cursor } },
    () => fetchWithRetry(
      (first) => octokit.graphql<SearchResponse>(SEARCH_QUERY, { q, cursor, first }),
      { isValid: (res) => Array.isArray(res.search?.nodes) },
    ),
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
        repo: repoLabel(n.repository, showOwner),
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
 * Search a `created:` (or `updated:`) window, splitting it in half while it
 * has >1000 hits, down to a 1-minute floor.
 * The first page doubles as the count check: it is reused when the window
 * isn't split, and only thrown away when it is.
 */
async function searchRange(base: string, range: SearchWindow, field: WindowField = "created"): Promise<PR[]> {
  const q = `${base} ${windowQualifier(field, range)}`;
  const first = await fetchSearchPage(q, null);
  lastRateLimit = first.rateLimit;
  const count = first.search.issueCount;
  if (count === 0) return [];
  const halves = count > 1000 ? splitWindow(range) : null;
  if (halves) {
    const left = await searchRange(base, halves[0], field);
    const right = await searchRange(base, halves[1], field);
    return [...left, ...right];
  }
  if (count > 1000) {
    console.warn(`  ! ${q}: ${count} PRs in a 1-minute window, only the first 1000 are counted`);
  }
  console.log(`  ${q} -> ${count} PRs`);
  return (await searchPRs(q, first)).prs;
}

// --my-repos discovery (#32): only each hit's repo, 100 per page.
const REPO_SEARCH_QUERY = `
query ($q: String!, $cursor: String) {
  rateLimit { cost remaining resetAt }
  search(type: ISSUE, query: $q, first: 100, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { repository { name owner { login } } } }
  }
}`;

type RepoSearchResponse = Omit<SearchResponse, "search"> & {
  search: Omit<SearchResponse["search"], "nodes"> & { nodes: RepoNode[] };
};

/** The hits' repos for one discovery query over the range, cached and split like the main search. */
const searchRepoNodes = (range: SearchWindow) => (base: string) =>
  searchAllInRange<RepoNode>(base, range, async (q, cursor) => {
    const res = await cache.through(
      { query: REPO_SEARCH_QUERY, variables: { q, cursor } },
      // A light query: retry an empty response at the same size.
      () => fetchWithRetry(() => octokit.graphql<RepoSearchResponse>(REPO_SEARCH_QUERY, { q, cursor }), {
        isValid: (res) => Array.isArray(res.search?.nodes), sizes: [100, 100, 100],
      }),
    );
    lastRateLimit = res.rateLimit;
    return { issueCount: res.search.issueCount, ...res.search.pageInfo, nodes: res.search.nodes };
  }, console.log);

async function getTeamMembers(org: string, teamSlug: string): Promise<string[]> {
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

// ---------- scope ----------

function exitWithError(message: string): never {
  console.error(message);
  process.exit(1);
}

/** The owners to search (#30); fetches the user's orgs only when the choice depends on them. */
async function chooseScope(login: string): Promise<Owner[]> {
  const memberOrgs = needsOrgList(scopeFlags)
    ? (await octokit.paginate(octokit.rest.orgs.listForAuthenticatedUser, { per_page: 100 })).map((o) => o.login)
    : [];
  const resolved = resolveScope({ ...scopeFlags, memberOrgs, login });
  if ("error" in resolved) exitWithError(resolved.error);
  for (const note of resolved.notes) console.log(note);
  showOwner = showsOwner(resolved.owners);
  return resolved.owners;
}

/** `--repo`/`--exclude-repo` values as repos in scope; exits on an ambiguous or out-of-scope one. */
function repoRefs(flag: string, values: string[], owners: Owner[], opts?: { anyOwner?: boolean }) {
  const r = resolveRepoRefs(flag, values, owners, opts);
  if ("error" in r) exitWithError(r.error);
  return r.repos;
}

/**
 * The owners and repos a run searches, shared by the team report and --user:
 * #30's scope, narrowed to the active repos with --my-repos (#32).
 */
async function resolveRunScope(
  login: string,
  range: SearchWindow,
  f: { myRepos: boolean; repo: string[]; excludeRepo: string[] },
) {
  let owners = await chooseScope(login);
  let repoFilter: RepoRef[];
  let excludeRepoFilter: RepoRef[];
  if (f.myRepos) {
    if (f.repo.length) exitWithError("--repo can't be combined with --my-repos: --my-repos picks the repos");
    console.log(`Finding repos where ${login} authored or reviewed a PR created ${since}..${until}`);
    const active = await discoverActiveRepos(login, searchRepoNodes(range));
    const mine = resolveMyRepos({ active, scopeOwners: owners, login, since, until });
    if ("error" in mine) exitWithError(mine.error);
    // --exclude-repo is checked against the --org/--personal scope if given, else any owner.
    excludeRepoFilter = owners.length
      ? repoRefs("--exclude-repo", f.excludeRepo, owners)
      : repoRefs("--exclude-repo", f.excludeRepo, mine.owners, { anyOwner: true });
    owners = mine.owners;
    repoFilter = mine.repos;
    showOwner = showsOwner(owners);
    console.log(repoListSummary(repoFilter, showOwner));
  } else {
    repoFilter = repoRefs("--repo", f.repo, owners);
    excludeRepoFilter = repoRefs("--exclude-repo", f.excludeRepo, owners);
  }
  return { owners, repoFilter, excludeRepoFilter };
}

// ---------- main ----------

if (import.meta.main && !args.user) {
  const { data: me } = await octokit.rest.users.getAuthenticated();
  // Timestamps keep the same length when searchRange splits the window.
  const range = dayWindow(since, until);
  const { owners, repoFilter, excludeRepoFilter } = await resolveRunScope(me.login, range, { myRepos: args["my-repos"], repo: args.repo, excludeRepo: args["exclude-repo"] });
  const scope = scopeLabel(owners);
  console.log(`Hello, ${me.login}. Scope: ${scope}, PRs created ${since}..${until}, plus a People section`);
  const label = (r: { owner: string; name: string }) => (showsOwner(owners) ? `${r.owner}/${r.name}` : r.name);

  let authorFilter: string[] = args.author;
  // The whole team, before --exclude-author: membership doesn't depend on filtering.
  let teamMembers: string[] | null = null;
  if (args.team) {
    const t = teamOrg(owners);
    if ("error" in t) exitWithError(t.error);
    teamMembers = await getTeamMembers(t.org, args.team);
    console.log(`Team ${args.team}: ${teamMembers.length} members`);
    authorFilter = [...authorFilter, ...teamMembers];
  }

  const bases = buildSearchBases({
    owners,
    authors: authorFilter,
    repos: repoFilter,
    excludeAuthors: args["exclude-author"],
    excludeRepos: excludeRepoFilter,
  });
  for (const note of bases.notes) console.log(note);
  if (bases.queries.length === 0) {
    console.error("Nothing to search: every --author/--team member or repo is excluded.");
    process.exit(1);
  }
  const dateQualifier = ` ${createdQualifier(range)}`;
  // The older-PRs search (#31) adds `created:<since` to each base: see fetchOlderPRs().
  const olderQualifier = ` ${createdBeforeQualifier(since)}`;
  for (const base of bases.queries) {
    const len = base.length + dateQualifier.length + olderQualifier.length;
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
  const olderPRs = await fetchOlderPRs(bases.queries);
  for (const pr of olderPRs) if (!byId.has(pr.id)) byId.set(pr.id, pr);
  const allPRs = [...byId.values()];
  // The team report counts only PRs created in the range: older PRs feed people's review sections.
  const prs = prsCreatedInRange(allPRs, since, until);
  const { authors, reviewers, pairs } = aggregate(prs, args["include-bots"]);
  const team = teamMembers ? splitReviewers(reviewers, teamMembers) : null;

  const truncated = prs.filter((p) => p.reviewsTruncated).length;
  console.log(
    `\nFetched ${prs.length} PRs created in range, plus ${allPRs.length - prs.length} older PRs for the People ` +
      `section, in ${((Date.now() - started) / 1000).toFixed(1)}s` +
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

  // The PR list is kept for --json only; the console and HTML show the approvers.
  const rubberStamps = rubberStampPRs(prs, args["include-bots"], rubberStamp);
  const approvers = approverStats(prs, args["include-bots"], rubberStamp);
  const pctOf = (x: number | null) => (x === null ? "-" : `${Math.round(x * 100)}%`);
  console.log(
    `\n=== Approvers: possible rubber stamps (approved within ${rubberStamp.maxHours}h of ready for review, ` +
      `final PR size over ${rubberStamp.minLines} lines), leading and follow-on ===`,
  );
  if (Object.keys(approvers).length) {
    console.table(
      sortedApprovers(approvers).map(([login, s]) => ({
        reviewer: login,
        ...(team && { team: team.inTeam[login] ? "in-team" : "external" }),
        approvals: s.approvals,
        "rubber stamps": s.rubberStamps,
        "rubber-stamp %": pctOf(rubberStampShare(s)),
        leading: s.leading,
        "follow-on": s.followOn,
        "follow-on %": pctOf(followOnShare(s)),
      })),
    );
    console.log(
      "Rubber stamp: an approval that meets the thresholds above (change them with --rubber-stamp-min-lines and " +
        "--rubber-stamp-max-hours). It measures elapsed time only: a prompt to look at the reviewer's approvals, " +
        "not a verdict. Follow-on: given after someone else's approval that wasn't a rubber stamp; follow-on % is " +
        "out of leading plus follow-on. An approval after new commits still counts as a follow-on.",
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

  // ---- People (#31): one personal report per involved person, from PRs already fetched ----
  const people = buildPeople(allPRs, {
    org: scope, since, until,
    scope: describeScope({ org: scope, repos: repoFilter.map(label), excludeRepos: excludeRepoFilter.map(label) }),
    includeBots: args["include-bots"],
    now: new Date(),
    rubberStamp,
  });
  console.log("\n=== People (authored PRs created in range; reviews submitted in range, on PRs created any time) ===");
  if (people.summary.length) {
    console.table(people.summary.map((p) => ({
      person: p.login,
      authored: p.authored,
      merged: p.merged,
      "median 1st review": fmtH(p.medianHoursToFirstReview),
      "PRs reviewed": p.prsReviewed,
      approved: p.approved,
      "rubber stamps": p.rubberStamps,
      "changes req.": p.changesRequested,
      commented: p.commented,
      "median turnaround": fmtH(p.medianTurnaroundHours),
    })));
    console.log(
      "Sorted by PRs authored plus PRs reviewed. Full per-person tables are in --html and --json. " +
        "Turnaround runs from ready for review (or creation) to the person's first review on the PR.",
    );
  } else {
    console.log("No matching activity.");
  }

  if (args.json) {
    await Bun.write(
      args.json,
      JSON.stringify(
        {
          scope, owners, since, until, generatedAt: new Date().toISOString(),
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
              rubberStampShare: rubberStampShare(v),
              followOnShare: followOnShare(v),
            }]),
          ),
          repos,
          prs,
          users: people.users,
        },
        null,
        2,
      ),
    );
    console.log(`\nWrote ${args.json}`);
  }

  if (args.html) {
    const report = buildReport(prs, {
      scope, since, until,
      includeBots: args["include-bots"],
      now: new Date(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      rubberStamp,
      ...(team && args.team && { team: { slug: args.team, inTeam: team.inTeam } }),
    });
    await Bun.write(args.html, renderHtml(report, people));
    console.log(`\nWrote ${args.html}`);
  }

  printRunSummary();
}

/**
 * The extra search behind the People section (#31): PRs in the same scope
 * **created before `--since`** but **updated since it**, so reviews submitted
 * in the range on older PRs count toward people's numbers. A PR's last update
 * is never earlier than a review on it, so `updated:>=<since>` finds every PR
 * with a review in the range; `created:<since` skips the PRs the main search
 * already fetched, instead of fetching them twice. The `updated:` window runs
 * to the end of today (UTC), not `--until`, for the same reason, and goes
 * through searchRange()'s splitting and the response cache like `created:`.
 * One search at a time, with a progress line per search.
 */
async function fetchOlderPRs(bases: string[]): Promise<PR[]> {
  const updatedRange = dayWindow(since, until > today ? until : today);
  const before = createdBeforeQualifier(since);
  const byId = new Map<string, PR>();
  console.log(`\nFetching older PRs (created before ${since}, updated since) for people's review sections...`);
  for (const [i, base] of bases.entries()) {
    console.log(`  [${i + 1}/${bases.length}] ${byId.size} older PRs so far`);
    for (const pr of await searchRange(`${base} ${before}`, updatedRange, "updated")) byId.set(pr.id, pr);
  }
  console.log(`  ${byId.size} older PRs in all`);
  return [...byId.values()];
}

/** Cache hits and the last GraphQL rate limit seen, at the end of every run. */
function printRunSummary() {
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

// ---------- --user: personal report (issue #27) ----------

/**
 * Two searches over the same scope: the user's PRs (`author:`, split on
 * `created:` like the team report) and the PRs they reviewed (`reviewed-by:`
 * with `updated:>=<since>`). A PR's last update is never before a review on
 * it, so every review submitted since `since` is on a PR updated since then.
 * The `updated:` window runs to the end of today (UTC) rather than `--until`,
 * for the same reason, and is split by searchRange() exactly like `created:`.
 */
async function runUserReport(o: {
  login: string; myRepos: boolean; repo: string[]; excludeRepo: string[]; includeBots: boolean; json?: string;
  html?: string;
}) {
  const { login } = o;
  const { data: me } = await octokit.rest.users.getAuthenticated();
  const { owners, repoFilter, excludeRepoFilter } = await resolveRunScope(me.login, dayWindow(since, until), o);
  const org = scopeLabel(owners);
  console.log(`Hello, ${me.login}. Scope: ${org}, personal report for ${login}, ${since}..${until}`);
  const label = (r: { owner: string; name: string }) => (showsOwner(owners) ? `${r.owner}/${r.name}` : r.name);

  const scope = { owners, repos: repoFilter, excludeAuthors: [], excludeRepos: excludeRepoFilter };
  const authoredBases = buildSearchBases({ ...scope, authors: [login] });
  const reviewedBases = buildSearchBases({ ...scope, authors: [] }).queries.map((q) => `${q} reviewed-by:${login}`);
  for (const note of authoredBases.notes) console.log(note);
  if (authoredBases.queries.length === 0) {
    console.error("Nothing to search: every --repo is excluded.");
    process.exit(1);
  }
  const createdRange = dayWindow(since, until);
  const updatedRange = dayWindow(since, until > today ? until : today);
  for (const base of [...authoredBases.queries, ...reviewedBases]) {
    const len = base.length + 1 + createdQualifier(createdRange).length;
    if (len > MAX_QUERY_LENGTH) {
      console.warn(`  ! query is ${len} chars, over GitHub's ${MAX_QUERY_LENGTH}-char search limit: ${base}`);
    }
  }

  const started = Date.now();
  const byId = new Map<string, PR>();
  for (const base of authoredBases.queries) {
    for (const pr of await searchRange(base, createdRange)) byId.set(pr.id, pr);
  }
  for (const base of reviewedBases) {
    for (const pr of await searchRange(base, updatedRange, "updated")) byId.set(pr.id, pr);
  }
  const prs = [...byId.values()];
  console.log(`\nFetched ${prs.length} PRs in ${((Date.now() - started) / 1000).toFixed(1)}s`);

  const report = buildUserReport(prs, {
    login, org, since, until,
    scope: describeScope({ org, repos: repoFilter.map(label), excludeRepos: excludeRepoFilter.map(label) }),
    includeBots: o.includeBots,
    now: new Date(),
    rubberStamp,
  });
  printUserReport(report);

  if (o.json) {
    await Bun.write(o.json, JSON.stringify(report, null, 2));
    console.log(`\nWrote ${o.json}`);
  }
  if (o.html) {
    await Bun.write(o.html, renderUserHtml(report));
    console.log(`\nWrote ${o.html}`);
  }
  printRunSummary();
}

function printUserReport(r: UserReport) {
  console.log(`\n=== Personal report: ${r.login}, ${r.since}..${r.until}, ${r.scope} ===`);

  const a = r.authored;
  console.log("\n=== PRs created in range ===");
  if (a.prs.length) {
    console.log(`Opened ${a.opened}, merged ${a.merged} so far, median 1st review ${fmtH(a.medianHoursToFirstReview)}`);
    console.table(a.prs.map((p) => ({
      PR: `${p.repo}#${p.number}`,
      title: p.title,
      "final lines": p.finalLines,
      "1st review": p.hoursToFirstReview === null ? "" : fmtH(p.hoursToFirstReview),
      state: p.state,
      ...(p.possibleRubberStamp && { flag: "possible rubber stamp" }),
      url: p.url,
    })));
  } else {
    console.log("No matching activity.");
  }

  const v = r.reviews;
  console.log("\n=== Reviews submitted in range ===");
  if (v.prs.length) {
    const s = v.byState;
    console.log(
      `PRs reviewed ${v.prsReviewed}: ${s.approved} approved, ${s.changesRequested} changes requested, ` +
        `${s.commented} commented${s.dismissed ? `, ${s.dismissed} dismissed` : ""}. ` +
        `Median turnaround ${fmtH(v.medianTurnaroundHours)}. ` +
        `Approvals: ${v.rubberStampApprovals} possible rubber stamps, ${v.leadingApprovals} leading, ` +
        `${v.followOnApprovals} follow-on.`,
    );
    console.table(v.prs.map((p) => ({
      PR: `${p.repo}#${p.number}`,
      title: p.title,
      author: p.author,
      reviews: p.states.map((x) => STATE_LABEL[x]).join(", "),
      turnaround: p.turnaroundHours === null ? "first review before range" : fmtH(p.turnaroundHours),
      "clock from": p.startEvent ?? "",
      url: p.url,
    })));
    console.log(TURNAROUND_NOTE);
  } else {
    console.log("No matching activity.");
  }
}

if (import.meta.main && args.user) {
  await runUserReport({
    login: args.user, myRepos: args["my-repos"], repo: args.repo, excludeRepo: args["exclude-repo"],
    includeBots: args["include-bots"], json: args.json, html: args.html,
  });
}
