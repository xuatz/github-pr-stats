import { parseArgs } from "node:util";
import { Octokit } from "octokit";
import { type GraphQL, rateLimitedGraphQL } from "../github/github.ts";
import { SEARCH_QUERY_VERSION } from "../github/pr-node.ts";
import { defaultStorePath, openStore, type PRStore, type SyncTarget } from "./store.ts";
import { duration, syncTarget } from "./sync.ts";
import { getToken, githubSearch } from "../github/sync-network.ts";

const help = `Usage: bun run sync --org <name> [--since YYYY-MM-DD] [options]

Sync PRs without building a report. Rerun the same command to resume.
  --org <name>       organization to sync (repeatable)
  --since <date>     extend coverage to this UTC date (default 90 days ago)
  --store <path>     SQLite file shared with stats and serve
  --batch-days <n>   days per historical batch (default 30)
  --reserve <n>      pause at this many GraphQL points until reset (default 500)
  --resync           replace existing coverage after a successful full fetch
  --help             show this message`;

const dayMs = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

type HistoryOptions = {
  store: PRStore; graphql: GraphQL; target: SyncTarget; since: string; batchDays: number;
  now: () => Date; log: (s: string) => void; resync?: boolean;
};

/** Walk backwards so every finished batch leaves a contiguous, usable report range. */
export async function syncHistory(o: HistoryOptions) {
  const { target, store, log, graphql, since } = o;
  const began = o.now().getTime();
  const step = o.batchDays * dayMs;
  let batch = 0;
  let resync = o.resync ?? false;
  while (true) {
    const prior = store.coverage(target);
    const job = JSON.stringify([SEARCH_QUERY_VERSION, prior?.coveredFrom, prior?.syncedAt, since, o.batchDays, resync]);
    const saved = store.checkpoint(target, job, o.now());
    const end = prior ? Date.parse(prior.coveredFrom) : Date.parse(day(saved.started.getTime())) + dayMs;
    const from = day(Math.max(Date.parse(since), end - step));
    const remaining = Math.ceil((Date.parse(from) - Date.parse(since)) / step);
    batch++;
    log(`${target}: batch ${batch}/${batch + remaining}, syncing from ${from}`);
    let live = 0, pages = 0;
    const search = githubSearch(graphql, async ({ variables }, fetch) => {
      pages++;
      const response = await saved.page(JSON.stringify(variables), () => {
        live++;
        return fetch();
      });
      if (pages % 10 === 0) log(`${target}: ${live} pages fetched, ${pages - live} restored`);
      return response;
    }, log);
    const result = await syncTarget(target, {
      store, graphql, search, since: from, resync, now: o.now, started: saved.started, log,
    });
    saved.clear();
    resync = false;
    const seconds = (o.now().getTime() - began) / 1000;
    log(`${result.summary} (${live} pages fetched, ${pages - live} restored, ${duration(seconds)} elapsed)`);
    if (!remaining) {
      // An interrupted job may have resumed days later. Catch up to this invocation.
      if (saved.started.getTime() < began) continue;
      return;
    }
    log(`Estimated time remaining: ${duration(seconds * remaining / batch)} at this session's pace`);
  }
}

async function main() {
  const { values } = parseArgs({ args: Bun.argv.slice(2), options: {
    org: { type: "string", multiple: true }, since: { type: "string" }, store: { type: "string" },
    "batch-days": { type: "string", default: "30" }, reserve: { type: "string", default: "500" },
    resync: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) return console.log(help);
  const orgs = values.org ?? (process.env.GITHUB_PR_STATS_ORG ? [process.env.GITHUB_PR_STATS_ORG] : []);
  if (!orgs.length || orgs.some((org) => !/^[a-z0-9-]+$/i.test(org))) throw new Error("Specify --org <name>");
  const since = values.since ?? day(Date.now() - 90 * dayMs);
  if (!/^\d{4}-\d\d-\d\d$/.test(since) || !Number.isFinite(Date.parse(since)) ||
      day(Date.parse(since)) !== since || since > day(Date.now())) throw new Error("--since must be a valid UTC date through today");
  const batchDays = Number(values["batch-days"]);
  if (!Number.isSafeInteger(batchDays) || batchDays < 1) throw new Error("--batch-days must be a positive integer");
  const reserve = Number(values.reserve);
  if (!values.reserve?.trim() || !Number.isSafeInteger(reserve) || reserve < 0) throw new Error("--reserve must be a non-negative integer");
  const client = new Octokit({ auth: await getToken(), retry: { enabled: false }, throttle: { enabled: false } });
  const graphql = rateLimitedGraphQL({ graphql: client.graphql, reserve, log: console.log });
  const path = values.store ?? defaultStorePath();
  const store = openStore(path);
  try {
    console.log(`Syncing into ${path} (reserve ${reserve} points)`);
    for (const org of new Set(orgs)) {
      await syncHistory({ target: `org:${org}`, store, graphql, since, batchDays, resync: values.resync,
        log: console.log, now: () => new Date() });
    }
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
