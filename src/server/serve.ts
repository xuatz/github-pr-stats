// ---------- Report server (issue #34, ADR 0002) ----------
// `bun run serve`: serves Reports computed from the local PR store on
// localhost only. It never talks to GitHub: `bun stats` syncs the store.
// createHandler() is the seam (Request -> Response, injected store and clock);
// the entry point at the bottom only parses flags and starts Bun.serve.

import { parseArgs } from "node:util";
import { DEFAULT_RUBBER_STAMP, type PR, type RubberStampThresholds } from "../reports/aggregate.ts";
import { esc, renderHtml, renderUserHtml, type Served } from "../output/html.ts";
import { seasonality } from "../reports/seasonality.ts";
import { buildPeople, prsCreatedInRange } from "../reports/people.ts";
import { toPR } from "../github/pr-node.ts";
import { buildReport } from "../reports/report.ts";
import { localFilter, type Owner, resolveRepoRefs, scopeLabel, showsOwner } from "../scope/scope.ts";
import { dayWindow } from "../github/search-range.ts";
import { parseQuery, queryHref, type ServeQuery } from "./serve-query.ts";
import { defaultStorePath, oldestSync, openStore, parseTarget, readPreviousPeriod, type PRStore, type SyncTarget, type TargetCoverage } from "../store/store.ts";
import { offlineWarnings } from "../store/sync.ts";
import { buildUserReport, describeScope } from "../reports/user-report.ts";

export type HandlerOptions = {
  store: PRStore;
  /** Shown on the empty-store page. */
  storePath: string;
  now: () => Date;
  /** IANA time zone for the review hour-of-day chart. */
  timeZone: string;
  rubberStamp: RubberStampThresholds;
};

const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

/** A short page for an error or the empty store; `message` is HTML. */
const messagePage = (message: string, status = 200) =>
  html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>PR review report</title><style>body{font:15px/1.5 system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 16px}` +
      `@media (prefers-color-scheme:dark){body{background:#191919;color:#efefef}a{color:#338ced}}</style></head>` +
      `<body><p>${message}</p><p><a href="/">Overview</a></p></body></html>`,
    status,
  );

/** The owners of the chosen targets, for repo names and the scope label. A `repo:` target's owner counts as an org. */
function ownersOf(targets: SyncTarget[]): Owner[] {
  const byLogin = new Map<string, Owner>();
  for (const t of targets) {
    const { owner } = parseTarget(t);
    const kind = t.startsWith("user:") ? "user" : "org";
    if (!byLogin.has(owner.toLowerCase())) byLogin.set(owner.toLowerCase(), { kind, login: owner });
  }
  return [...byLogin.values()];
}

/** The `bun stats` flags that sync a target (a `repo:` target is synced by `--my-repos`). */
function syncFlags(t: SyncTarget): string {
  const { owner } = parseTarget(t);
  return t.startsWith("org:") ? `--org ${owner}` : t.startsWith("user:") ? "--personal" : "--my-repos";
}

type Loaded = {
  explicitSince?: string;
  activity: ReturnType<typeof seasonality>;
  stored: TargetCoverage[];
  targets: SyncTarget[];
  /** Filtered stored PRs: created in the range, or older and updated in it. */
  prs: PR[];
  /** The same for the period before, on person pages, when the store covers it. */
  previous: PR[] | null;
  scope: string;
  /** The scope with any repo filter, for personal reports' headers. */
  describedScope: string;
  dataAsOf: string | null;
  /** Why the stored data may not answer this query, as HTML. */
  warnings: string;
};

/** Everything a page needs from the store for one query, or why it can't be answered (as HTML). */
function fromStore(o: HandlerOptions, q: ServeQuery, login: string | null, explicitSince?: string): Loaded | { error: string } {
  const stored = o.store.targets();
  const unknown = q.targets.find((t) => !stored.some((c) => c.target.toLowerCase() === t.toLowerCase()));
  if (unknown) {
    return {
      error: `${esc(`${unknown} isn't in the PR store.`)} Run <code>bun stats ${esc(syncFlags(unknown))}</code> to sync it.`,
    };
  }
  const targets = q.targets.length ? q.targets : stored.map((c) => c.target);
  const coverage = targets.map((t) => o.store.coverage(t));
  const owners = ownersOf(targets);
  const showOwner = showsOwner(owners);
  const repos = resolveRepoRefs("repo", q.repos, owners);
  if ("error" in repos) return { error: esc(repos.error) };
  const filter = localFilter({ authors: q.authors, repos: repos.repos, excludeAuthors: [], excludeRepos: [] });
  const prs = o.store.read(targets, dayWindow(q.since, q.until)).filter(filter.keep).map((n) => toPR(n, showOwner));
  const label = (r: { owner: string; name: string }) => (showOwner ? `${r.owner}/${r.name}` : r.name);
  const scope = scopeLabel(owners);
  const previous = login === null ? null
    : readPreviousPeriod(o.store, targets, q.since, q.until)?.filter(filter.keep).map((n) => toPR(n, showOwner)) ?? null;
  return {
    stored, targets, prs, previous, scope,
    explicitSince,
    activity: seasonality(o.store, targets, {
      ...q, keep: filter.keep, login: login ?? undefined,
      since: explicitSince,
    }),
    describedScope: describeScope({ org: scope, repos: repos.repos.map(label), excludeRepos: [] }),
    warnings: offlineWarnings(o.store, targets, q.since, (t) => `run bun stats ${syncFlags(t)} --since ${q.since}`)
      .map((w) => `<p class="warn">${esc(w)}</p>`).join(""),
    dataAsOf: oldestSync(coverage),
  };
}

/**
 * The filter form, holding `q`, submitting to `path`. Every stored target is a
 * checkbox; none ticked means all. A person page has no author filter.
 */
function filterForm(path: string, q: ServeQuery, stored: TargetCoverage[], authors: boolean): string {
  const chosen = new Set(q.targets.map((t) => t.toLowerCase()));
  const boxes = stored.map(({ target }) =>
    `<label><input type="checkbox" name="target" value="${esc(target)}"${
      !chosen.size || chosen.has(target.toLowerCase()) ? " checked" : ""
    }> ${esc(target)}</label>`
  ).join("");
  const text = (name: string, label: string, values: string[], hint: string) =>
    `<label>${label}<input type="text" name="${name}" value="${esc(values.join(", "))}" placeholder="${esc(hint)}"></label>`;
  return `<form method="get" action="${esc(path)}" class="filters">` +
    `<label>Created from${q.since ? "" : " (90d default)"}<input type="date" name="since" value="${esc(q.since)}"></label>` +
    `<label>to<input type="date" name="until" value="${esc(q.until)}"></label>` +
    text("repo", "Repos", q.repos, "all") +
    (authors ? text("author", "Authors", q.authors, "all") : "") +
    `<fieldset><legend class="muted">Sync targets</legend>${boxes}</fieldset>` +
    `<label class="inline"><span><input type="checkbox" name="bots" value="1"${q.includeBots ? " checked" : ""}> Include bots</span></label>` +
    `<button type="submit">Show</button> <a href="${esc(path)}">Reset</a></form>`;
}

/**
 * Links and the filter form for a served page at `path`. Person links drop the
 * author filter: a person's page picks their own PRs and reviews, as `--user` does.
 */
function served(path: string, query: ServeQuery, { stored, warnings, explicitSince }: Loaded): Served {
  // Keep an omitted start date implicit when navigating or changing repo filters.
  const q = { ...query, since: explicitSince ?? "" };
  return {
    repoFilter: q.repos,
    top: filterForm(path, q, stored, path === "/") + warnings,
    overviewHref: queryHref("/", q),
    personHref: (login) => queryHref(`/person/${encodeURIComponent(login)}`, q, { authors: [] }),
    repoHref: (repo) => queryHref("/", q, { repos: [repo] }),
  };
}

/** The team report with a linked People table: `/`. */
/** The options personal reports take, for both the People table and a person page. */
const personOptions = (o: HandlerOptions, q: ServeQuery, d: Loaded, now: Date) => ({
  org: d.scope, since: q.since, until: q.until, scope: d.describedScope, includeBots: q.includeBots, now,
  rubberStamp: o.rubberStamp, timeZone: o.timeZone,
});

function overview(o: HandlerOptions, q: ServeQuery, d: Loaded, now: Date): string {
  const report = buildReport(prsCreatedInRange(d.prs, q.since, q.until), {
    scope: d.scope, since: q.since, until: q.until, includeBots: q.includeBots, now, timeZone: o.timeZone,
    rubberStamp: o.rubberStamp,
  });
  const people = buildPeople(d.prs, personOptions(o, q, d, now));
  return renderHtml(report, people, { dataAsOf: d.dataAsOf, seasonality: d.activity, served: served("/", q, d) });
}

/** One person's report, as `--user`: `/person/<login>`. */
function person(o: HandlerOptions, q: ServeQuery, d: Loaded, now: Date, login: string): string {
  const report = buildUserReport(d.prs, { ...personOptions(o, q, d, now), login, previous: d.previous });
  const path = `/person/${encodeURIComponent(login)}`;
  return renderUserHtml(report, { dataAsOf: d.dataAsOf, seasonality: d.activity, served: served(path, q, d) });
}

/** The login in `/person/<login>`; undefined for any other path or a malformed escape. */
function personLogin(path: string): string | undefined {
  const m = path.match(/^\/person\/([^/]+)$/);
  try {
    return m ? decodeURIComponent(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The Report server's request handler. */
export function createHandler(o: HandlerOptions): (req: Request) => Response {
  return (req) => {
    const url = new URL(req.url);
    // Bun.serve builds the URL from the Host header: refuse names other than
    // localhost, so a page on another site can't rebind its name to us.
    if (!LOCAL_HOSTS.has(url.hostname)) return messagePage("Forbidden: the Report server only answers requests to localhost.", 403);
    const login = url.pathname === "/" ? null : personLogin(url.pathname);
    if (login === undefined) return messagePage("Not found", 404);
    const now = o.now();
    const parsed = parseQuery(url.searchParams, now);
    if ("error" in parsed) return messagePage(esc(parsed.error), 400);
    const q = login === null ? parsed.query : { ...parsed.query, authors: [] };
    const d = fromStore(o, q, login, url.searchParams.get("since")?.trim() || undefined);
    if ("error" in d) return messagePage(d.error, 400);
    if (!d.stored.length) {
      return messagePage(`The PR store at ${esc(o.storePath)} is empty. Run <code>bun stats</code> to sync it first.`);
    }
    return html(login === null ? overview(o, q, d, now) : person(o, q, d, now, login));
  };
}

// ---------- entry point ----------

const HELP = `bun run serve: browse Reports from the local PR store in your browser.

Serves on http://localhost:<port> only, and never talks to GitHub: run
\`bun stats\` to sync the store first, and again to refresh it. Each page has
filters for the date range, sync targets, repos and authors, and links to a
page per person and per repo.

Options:
  --port <n>           port to listen on (default 4319)
  --store <path>       the PR store file (default: $XDG_DATA_HOME, else
                       ~/.local/share, then github-pr-stats/store.sqlite)
  --rubber-stamp-min-lines <n>
                       as for bun stats (default ${DEFAULT_RUBBER_STAMP.minLines})
  --rubber-stamp-max-hours <h>
                       as for bun stats (default ${DEFAULT_RUBBER_STAMP.maxHours})`;

if (import.meta.main) {
  const fail = (message: string): never => {
    console.error(message + "\n");
    console.log(HELP);
    process.exit(1);
  };
  let args;
  try {
    ({ values: args } = parseArgs({
      args: Bun.argv.slice(2),
      options: {
        port: { type: "string", default: "4319" },
        store: { type: "string" },
        "rubber-stamp-min-lines": { type: "string" },
        "rubber-stamp-max-hours": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (e) {
    fail((e as Error).message);
  }
  if (args!.help) {
    console.log(HELP);
    process.exit(0);
  }
  const number = (name: string, value: string | undefined, fallback: number) => {
    if (value === undefined) return fallback;
    const n = Number(value);
    if (value.trim() === "" || !Number.isFinite(n) || n < 0) fail(`--${name} must be a non-negative number, got "${value}"`);
    return n;
  };
  const port = number("port", args!.port, 4319);
  if (!Number.isInteger(port) || port > 65535) fail(`--port must be a port number, got "${args!.port}"`);
  const storePath = args!.store ?? defaultStorePath();
  const handler = createHandler({
    store: openStore(storePath),
    storePath,
    now: () => new Date(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    rubberStamp: {
      minLines: number("rubber-stamp-min-lines", args!["rubber-stamp-min-lines"], DEFAULT_RUBBER_STAMP.minLines),
      maxHours: number("rubber-stamp-max-hours", args!["rubber-stamp-max-hours"], DEFAULT_RUBBER_STAMP.maxHours),
    },
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: handler });
  console.log(`Serving the PR store at ${storePath}\nOpen http://localhost:${server.port}/ (Ctrl-C to stop)`);
}
