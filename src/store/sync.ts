// ---------- sync: bring the PR store up to date (issue #33, ADR 0001) ----------
// Per Sync target: a first fill, a backfill to an earlier --since, and an
// incremental `updated:` search on every run. I/O comes in through an injected
// page-wise search and clock; main.ts passes searchRange()'s splitting search
// through the response cache.

import { type RawPullRequest, SEARCH_QUERY_VERSION } from "../github/pr-node.ts";
import type { SearchWindow, WindowField } from "../github/search-range.ts";
import type { Owner, RepoRef } from "../scope/scope.ts";
import { enrichTarget } from "./enrich.ts";
import type { GraphQL } from "../github/github.ts";
import { isCovered, type PRStore, type SyncTarget, type TargetCoverage } from "./store.ts";

/**
 * Every hit of `base` over a `created:`/`updated:` window, handed over one page
 * at a time so each page is written before the next is fetched.
 */
export type PageSearch = (
  base: string,
  window: SearchWindow,
  field: WindowField,
  onPage: (nodes: RawPullRequest[]) => void,
) => Promise<void>;

export type SyncOptions = {
  store: PRStore;
  search: PageSearch;
  now: () => Date;
  /** `--since`, YYYY-MM-DD (UTC). */
  since: string;
  /** Live lookups for additive migrations. */
  graphql?: GraphQL;
  /** Original start time when resuming a saved search after an interruption. */
  started?: Date;
  /** Replace the target after a complete refetch from C₀ (or --since, if earlier). */
  resync?: boolean;
  log?: (line: string) => void;
};

export type SyncResult = {
  target: SyncTarget;
  coverage: TargetCoverage;
  /** The line printed for this target after its sync. */
  summary: string;
};

/** UTC ISO to the second, as GitHub search and the store use. */
const iso = (d: Date) => d.toISOString().slice(0, 19) + "Z";
const endOfDay = (d: Date) => `${d.toISOString().slice(0, 10)}T23:59:59Z`;
const day = (ts: string) => ts.slice(0, 10);

/** Floor to the minute, so split windows stay on whole minutes. */
const floorMinute = (ms: number) => new Date(Math.floor(ms / 60_000) * 60_000);
const fmtMinute = (ts: string) => ts.slice(0, 16).replace("T", " ");

/** Roughly how long, for humans: `45 s`, `21 min`, `2.5 h`. */
export const duration = (seconds: number) =>
  seconds < 90 ? `${Math.round(seconds)} s` : seconds < 5400 ? `${Math.round(seconds / 60)} min` : `${(seconds / 3600).toFixed(1)} h`;

/** The incremental search starts this long before the last sync, to absorb search-index lag. */
export const SYNC_OVERLAP_MS = 60 * 60 * 1000;

// Only apply an upgrade to the exact pair of query shapes it understands.
// Other transitions use a staged full fetch.
const enrichmentFor = (version: string) =>
  version === "d94b6c5d3699" && SEARCH_QUERY_VERSION === "b1220e60bf1f" ? enrichTarget : undefined;

/** Sync one target, then commit its coverage. An interrupted sync throws before claiming any. */
export async function syncTarget(target: SyncTarget, o: SyncOptions): Promise<SyncResult> {
  const started = o.started ?? o.now();
  const base = `${target} is:pr`;
  const end = endOfDay(started);
  const S = `${o.since}T00:00:00Z`;
  const existing = o.store.coverage(target);
  const log = o.log ?? (() => {});
  const enrich = existing && !o.resync && enrichmentFor(existing.queryVersion);
  if (enrich) {
    if (!o.graphql) throw new Error("Review enrichment needs a GitHub connection");
    log(`${target}: enriching existing PRs with review times and requests`);
    await enrich(o.store, target, o.graphql, log);
    o.store.saveCoverage({ ...existing, queryVersion: SEARCH_QUERY_VERSION });
  }
  const stored = o.store.coverage(target);
  const stale = !!stored && stored.queryVersion !== SEARCH_QUERY_VERSION;
  const resync = !!stored && (o.resync || stale);
  // A resync is a first fill from wherever coverage started, so it never shrinks.
  const from = resync && stored.coveredFrom < S ? stored.coveredFrom : S;
  if (stale) {
    const took = stored.fullFetchSeconds === null ? "" : ` (the last full fetch took about ${duration(stored.fullFetchSeconds)})`;
    log(`${target}: stored with an older version of the search query, so resyncing from ${day(from)}${took}`);
  }
  const replacement = resync ? o.store.replacement(target) : null;
  const prior = resync ? null : stored;

  let fetched = new Set<string>();
  const onPage = (nodes: RawPullRequest[]) => {
    (replacement ?? o.store).write(nodes, iso(o.now()));
    for (const n of nodes) fetched.add(n.id);
  };
  const elapsed = () => (o.now().getTime() - started.getTime()) / 1000;

  if (!prior) {
    await o.search(base, { from, to: end }, "created", onPage);
    await o.search(`${base} created:<${from}`, { from, to: end }, "updated", onPage);
    const coverage: TargetCoverage = {
      target, coveredFrom: from, updatedFrom: from, syncedAt: iso(started), queryVersion: SEARCH_QUERY_VERSION,
      fullFetchSeconds: elapsed(),
    };
    if (replacement) replacement.finish(coverage);
    else o.store.saveCoverage(coverage);
    const what = resync ? "resynced" : "first fill";
    return { target, coverage, summary: `${target}: ${what}, ${fetched.size} PRs fetched, covered from ${day(from)}` };
  }

  const incrementalFrom = iso(floorMinute(Date.parse(prior.syncedAt) - SYNC_OVERLAP_MS));
  await o.search(base, { from: incrementalFrom, to: end }, "updated", onPage);
  const updated = fetched.size;
  const coverage: TargetCoverage = { ...prior, target, syncedAt: iso(started) };
  let backfill = "";
  if (S < prior.coveredFrom || S < prior.updatedFrom) {
    // Keep coverage one contiguous range: from S′ up to where it already starts.
    fetched = new Set();
    await o.search(base, { from: S, to: prior.coveredFrom }, "created", onPage);
    await o.search(`${base} created:<${S}`, { from: S, to: prior.updatedFrom }, "updated", onPage);
    coverage.coveredFrom = S < prior.coveredFrom ? S : prior.coveredFrom;
    coverage.updatedFrom = S < prior.updatedFrom ? S : prior.updatedFrom;
    backfill = `, backfilled ${fetched.size} PRs`;
  }
  o.store.saveCoverage(coverage);
  return {
    target, coverage,
    summary: `${target}: ${updated} PRs updated since ${fmtMinute(incrementalFrom)}${backfill}, ` +
      `covered from ${day(coverage.coveredFrom)}`,
  };
}

/**
 * The length of the longest query a sync of `target` runs: `created:<T` plus
 * an `updated:` window. Only a `repo:` target's name can push it toward
 * GitHub's 256-character limit.
 */
export const longestSyncQuery = (target: SyncTarget, since: string) => {
  const S = `${since}T00:00:00Z`;
  return `${target} is:pr created:<${S} updated:${S}..${S}`.length;
};

/**
 * The Sync targets a run brings up to date: one per owner in scope. With
 * `--my-repos` (`myRepos` set), a `repo:` target per repo instead, unless the
 * store already syncs its owner as a whole (`org:` or `user:`), which covers it.
 */
export function syncTargetsFor(o: { owners: Owner[]; myRepos: RepoRef[] | null; store: PRStore }): SyncTarget[] {
  if (!o.myRepos) return o.owners.map((w) => `${w.kind}:${w.login}` as const);
  const targets = new Map<string, SyncTarget>();
  for (const r of o.myRepos) {
    const owned = (["org", "user"] as const).map((k) => o.store.coverage(`${k}:${r.owner}`)).find((c) => c);
    const t = owned?.target ?? `repo:${r.owner}/${r.name}` as const;
    targets.set(t.toLowerCase(), t);
  }
  return [...targets.values()];
}

/**
 * `--offline` and the Report server: why each target's stored data may not
 * answer a report from `since` (YYYY-MM-DD). `fix` says what to run instead.
 */
export function offlineWarnings(
  store: PRStore,
  targets: SyncTarget[],
  since: string,
  fix: (t: SyncTarget) => string = () => "run without --offline",
): string[] {
  const S = `${since}T00:00:00Z`;
  return targets.flatMap((t) => {
    const c = store.coverage(t);
    if (!c) return [`${t}: never synced; ${fix(t)} to fetch it`];
    if (c.queryVersion !== SEARCH_QUERY_VERSION) {
      const action = enrichmentFor(c.queryVersion) ? "add review times and requests" : "resync";
      return [`${t}: stored with an older version of the search query; ${fix(t)} to ${action}`];
    }
    if (!isCovered(c, S)) {
      const from = c.coveredFrom > c.updatedFrom ? c.coveredFrom : c.updatedFrom;
      return [`${t}: only covered from ${day(from)}, so PRs from ${since} are incomplete; ${fix(t)} to backfill`];
    }
    return [];
  });
}
