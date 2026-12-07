import { parseArgs } from "node:util";
import { Octokit } from "octokit";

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
 */

const HELP = `Options:
  --org <org>          GitHub organization (required)
  --team <slug>        only PRs authored by members of this team
  --author <login>     only PRs authored by this user (repeatable)
  --repo <name>        only PRs in this repo (repeatable)
  --since <date>       PRs created on/after this date (default: 90 days ago)
  --until <date>       PRs created on/before this date (default: today)
  --include-bots       keep PRs/reviews by bots (excluded by default)
  --json <path>        also write raw PRs + aggregates to a JSON file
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
      author: { type: "string", multiple: true, default: [] },
      repo: { type: "string", multiple: true, default: [] },
      "include-bots": { type: "boolean", default: false },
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

// ---------- data fetching ----------

type Review = {
  author: string | null;
  isBot: boolean;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
  submittedAt: string | null;
};

type PR = {
  id: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string | null;
  isBot: boolean;
  state: "OPEN" | "CLOSED" | "MERGED";
  createdAt: string;
  mergedAt: string | null;
  reviewsTruncated: boolean;
  reviews: Review[];
};

const SEARCH_QUERY = `
query ($q: String!, $cursor: String) {
  rateLimit { cost remaining resetAt }
  search(type: ISSUE, query: $q, first: 50, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        id number title url state createdAt mergedAt
        repository { name }
        author { login __typename }
        reviews(first: 100) {
          totalCount
          nodes { state submittedAt author { login __typename } }
        }
      }
    }
  }
}`;

type SearchResponse = {
  rateLimit: { cost: number; remaining: number; resetAt: string };
  search: {
    issueCount: number;
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: any[];
  };
};

let lastRateLimit = null as SearchResponse["rateLimit"] | null;

const isBotActor = (a: { login: string; __typename: string } | null) =>
  !!a && (a.__typename === "Bot" || a.login.endsWith("[bot]"));

/** One search query, all pages. Search returns at most 1000 hits per query. */
async function searchPRs(q: string): Promise<{ total: number; prs: PR[] }> {
  const prs: PR[] = [];
  let cursor: string | null = null;
  let total = 0;
  do {
    const res: SearchResponse = await octokit.graphql(SEARCH_QUERY, {
      q,
      cursor,
    });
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
        reviews: n.reviews.nodes.map((r: any) => ({
          author: r.author?.login ?? null,
          isBot: isBotActor(r.author),
          state: r.state,
          submittedAt: r.submittedAt,
        })),
      });
    }
    cursor = res.search.pageInfo.hasNextPage ? res.search.pageInfo.endCursor : null;
  } while (cursor);
  return { total, prs };
}

const addDays = (d: string, n: number) =>
  new Date(Date.parse(d) + n * 86400_000).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(b) - Date.parse(a)) / 86400_000);

/** Search a date range, splitting it in half while it has >1000 hits. */
async function searchRange(base: string, from: string, to: string): Promise<PR[]> {
  const q = `${base} created:${from}..${to}`;
  const probe: SearchResponse = await octokit.graphql(
    `query ($q: String!) { rateLimit { cost remaining resetAt } search(type: ISSUE, query: $q, first: 0) { issueCount } }`,
    { q },
  );
  lastRateLimit = probe.rateLimit;
  const count = probe.search.issueCount;
  if (count === 0) return [];
  if (count > 1000 && from !== to) {
    const mid = addDays(from, Math.floor(daysBetween(from, to) / 2));
    const left = await searchRange(base, from, mid);
    const right = await searchRange(base, addDays(mid, 1), to);
    return [...left, ...right];
  }
  if (count > 1000) {
    console.warn(`  ! ${q}: ${count} PRs in one day, only the first 1000 are counted`);
  }
  console.log(`  ${q} -> ${count} PRs`);
  return (await searchPRs(q)).prs;
}

async function getTeamMembers(teamSlug: string): Promise<string[]> {
  const members = await octokit.paginate(octokit.rest.teams.listMembersInOrg, {
    org,
    team_slug: teamSlug,
    per_page: 100,
  });
  return members.map((m) => m.login);
}

// ---------- aggregation ----------

const median = (xs: number[]) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const hours = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 3600_000;
const fmtH = (h: number | null) =>
  h === null ? "-" : h < 48 ? `${h.toFixed(1)}h` : `${(h / 24).toFixed(1)}d`;

type AuthorStats = {
  opened: number;
  merged: number;
  open: number;
  noReview: number;
  hoursToFirstReview: number[];
  hoursToMerge: number[];
};
type ReviewerStats = {
  prsReviewed: Set<string>;
  // distinct PRs, so re-approving after a push counts once
  approved: Set<string>;
  changesRequested: Set<string>;
  commented: Set<string>;
  hoursToFirstReview: number[];
};

function aggregate(prs: PR[], includeBots: boolean) {
  const authors: Record<string, AuthorStats> = {};
  const reviewers: Record<string, ReviewerStats> = {};
  // pairs[author][reviewer] = number of the author's PRs that reviewer reviewed
  const pairs: Record<string, Record<string, number>> = {};

  for (const pr of prs) {
    if (!pr.author || (!includeBots && pr.isBot)) continue;
    const a = (authors[pr.author] ??= {
      opened: 0, merged: 0, open: 0, noReview: 0,
      hoursToFirstReview: [], hoursToMerge: [],
    });
    a.opened++;
    if (pr.state === "MERGED" && pr.mergedAt) {
      a.merged++;
      a.hoursToMerge.push(hours(pr.createdAt, pr.mergedAt));
    }
    if (pr.state === "OPEN") a.open++;

    // Reviews by someone other than the author (self "reviews" are replies to comments).
    const reviews = pr.reviews.filter(
      (r) => r.author && r.author !== pr.author && r.submittedAt &&
        r.state !== "PENDING" && (includeBots || !r.isBot),
    );
    if (reviews.length === 0) {
      a.noReview++;
      continue;
    }
    const first = reviews.reduce((x, y) => (x.submittedAt! < y.submittedAt! ? x : y));
    a.hoursToFirstReview.push(hours(pr.createdAt, first.submittedAt!));

    const firstByReviewer = new Map<string, string>();
    for (const r of reviews) {
      const login = r.author!;
      const s = (reviewers[login] ??= {
        prsReviewed: new Set(), approved: new Set(), changesRequested: new Set(), commented: new Set(),
        hoursToFirstReview: [],
      });
      s.prsReviewed.add(pr.id);
      if (r.state === "APPROVED") s.approved.add(pr.id);
      else if (r.state === "CHANGES_REQUESTED") s.changesRequested.add(pr.id);
      else if (r.state === "COMMENTED") s.commented.add(pr.id);
      const prev = firstByReviewer.get(login);
      if (!prev || r.submittedAt! < prev) firstByReviewer.set(login, r.submittedAt!);
    }
    for (const [login, at] of firstByReviewer) {
      reviewers[login].hoursToFirstReview.push(hours(pr.createdAt, at));
      (pairs[pr.author] ??= {})[login] = (pairs[pr.author][login] ?? 0) + 1;
    }
  }
  return { authors, reviewers, pairs };
}

// ---------- main ----------

if (import.meta.main) {
  const { data: me } = await octokit.rest.users.getAuthenticated();
  console.log(`Hello, ${me.login}. Org: ${org}, PRs created ${since}..${until}`);

  let authorFilter: string[] = args.author;
  if (args.team) {
    const members = await getTeamMembers(args.team);
    console.log(`Team ${args.team}: ${members.length} members`);
    authorFilter = [...authorFilter, ...members];
  }
  const repos = args.repo;

  const scopes = repos.length ? repos.map((r) => `repo:${org}/${r}`) : [`org:${org}`];
  const authorScopes = authorFilter.length ? authorFilter.map((a) => `author:${a}`) : [""];

  const started = Date.now();
  const byId = new Map<string, PR>();
  for (const scope of scopes) {
    for (const author of authorScopes) {
      const base = `${scope} is:pr ${author}`.trim().replace(/\s+/g, " ");
      for (const pr of await searchRange(base, since, until)) byId.set(pr.id, pr);
    }
  }
  const prs = [...byId.values()];
  const { authors, reviewers, pairs } = aggregate(prs, args["include-bots"]);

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

  console.log("\n=== Reviewers (who is reviewing them) ===");
  console.table(
    Object.entries(reviewers)
      .sort(([, x], [, y]) => y.prsReviewed.size - x.prsReviewed.size)
      .map(([login, s]) => ({
        reviewer: login,
        "PRs reviewed": s.prsReviewed.size,
        approved: s.approved.size,
        "changes req.": s.changesRequested.size,
        commented: s.commented.size,
        "median response": fmtH(median(s.hoursToFirstReview)),
      })),
  );

  console.log("\n=== Top author -> reviewer pairs (PRs reviewed) ===");
  console.table(
    Object.entries(pairs)
      .flatMap(([author, rs]) => Object.entries(rs).map(([reviewer, n]) => ({ author, reviewer, PRs: n })))
      .sort((x, y) => y.PRs - x.PRs)
      .slice(0, 25),
  );

  if (args.json) {
    await Bun.write(
      args.json,
      JSON.stringify(
        {
          org, since, until, generatedAt: new Date().toISOString(),
          authors,
          reviewers: Object.fromEntries(
            Object.entries(reviewers).map(([k, v]) => [k, {
              ...v,
              prsReviewed: v.prsReviewed.size,
              approved: v.approved.size,
              changesRequested: v.changesRequested.size,
              commented: v.commented.size,
            }]),
          ),
          pairs,
          prs,
        },
        null,
        2,
      ),
    );
    console.log(`\nWrote ${args.json}`);
  }

  const rl = lastRateLimit as SearchResponse["rateLimit"] | null;
  if (rl) {
    console.log(
      `\nGraphQL rate limit: ${rl.remaining} remaining (resets ${rl.resetAt})`,
    );
  }
}
