// ---------- Report server query (issue #34) ----------
// Pure: no I/O. Each page the Report server serves is a Report computed from
// the PR store for the filters in its URL; this module reads them from the
// URL and writes them back into links, so every link keeps the current filters.

import type { SyncTarget } from "../store/store.ts";

/** One page request's filters. */
export type ServeQuery = {
  /** YYYY-MM-DD, whole UTC days, as `--since`/`--until`. */
  since: string;
  until: string;
  /** Sync targets to report on; empty means every target in the store. */
  targets: SyncTarget[];
  /** `owner/name`, or a bare name when the targets have one owner, as `--repo`. */
  repos: string[];
  /** Logins, as `--author`. */
  authors: string[];
  includeBots: boolean;
};

const DAY_MS = 86400_000;

const day = (d: Date) => d.toISOString().slice(0, 10);

/** A real calendar date as YYYY-MM-DD. */
const isDate = (s: string) => {
  const t = Date.parse(s + "T00:00:00Z");
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(t) && day(new Date(t)) === s;
};

const TARGET = /^(org|user):[^\s:/]+$|^repo:[^\s:/]+\/[^\s:/]+$/;

/** Every value of `name`, split on commas, trimmed, empties dropped. */
const list = (params: URLSearchParams, name: string) =>
  params.getAll(name).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);

/**
 * A page request's filters: `since`, `until`, `target`, `repo` and `author`
 * (each list repeatable or comma-separated) and `bots=1`. Missing or empty
 * dates default to the CLI's: the 90 days up to `now`.
 */
export function parseQuery(params: URLSearchParams, now: Date): { query: ServeQuery } | { error: string } {
  const date = (name: "since" | "until", fallback: string) => {
    const v = params.get(name)?.trim() || fallback;
    return isDate(v) ? v : { error: `${name} must be a date (YYYY-MM-DD), got "${v}"` };
  };
  const since = date("since", day(new Date(now.getTime() - 90 * DAY_MS)));
  if (typeof since !== "string") return since;
  const until = date("until", day(now));
  if (typeof until !== "string") return until;
  if (since > until) return { error: `since (${since}) is after until (${until})` };
  const targets = list(params, "target");
  const bad = targets.find((t) => !TARGET.test(t));
  if (bad !== undefined) return { error: `target must be org:<org>, user:<login> or repo:<owner>/<name>, got "${bad}"` };
  return {
    query: {
      since, until, targets: targets as SyncTarget[], repos: list(params, "repo"), authors: list(params, "author"),
      includeBots: params.get("bots") === "1",
    },
  };
}

/** `path` with `q` (and any `over`rides) as its query string, each list item a repeated param. */
export function queryHref(path: string, q: ServeQuery, over: Partial<ServeQuery> = {}): string {
  const v = { ...q, ...over };
  const p = new URLSearchParams({ since: v.since, until: v.until });
  for (const t of v.targets) p.append("target", t);
  for (const r of v.repos) p.append("repo", r);
  for (const a of v.authors) p.append("author", a);
  if (v.includeBots) p.set("bots", "1");
  return `${path}?${p}`;
}
