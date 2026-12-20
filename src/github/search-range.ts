// ---------- search range splitting ----------
// Pure: no I/O, so tests can import it without running main.ts.

/**
 * A `created:` (or `updated:`) range for GitHub search, as UTC ISO timestamps to the second
 * (`2026-10-01T00:00:00Z`). Search ranges include both ends.
 */
export type SearchWindow = { from: string; to: string };

/** The shortest window searchRange() splits down to. */
export const MIN_WINDOW_SECONDS = 60;

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19) + "Z";

/** A real calendar date as YYYY-MM-DD. */
export const isDate = (s: string) => {
  const t = Date.parse(s + "T00:00:00Z");
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
};

/** `--since`/`--until` as whole UTC days: `since` from 00:00:00Z, `until` through 23:59:59Z. */
export const dayWindow = (since: string, until: string): SearchWindow => ({
  from: `${since}T00:00:00Z`,
  to: `${until}T23:59:59Z`,
});

const shiftDay = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400_000).toISOString().slice(0, 10);

/** The same number of whole UTC days, ending the day before `since`. */
export function previousPeriod(since: string, until: string): { since: string; until: string } {
  const days = (Date.parse(`${until}T00:00:00Z`) - Date.parse(`${since}T00:00:00Z`)) / 86400_000 + 1;
  return { since: shiftDay(since, -days), until: shiftDay(since, -1) };
}

/** The `created:` qualifier for a window. */
export const createdQualifier = (w: SearchWindow) => `created:${w.from}..${w.to}`;

/**
 * Which PR timestamp a search window ranges over. `updated` serves the PR
 * store's incremental sync and its search for older PRs updated since
 * `--since`. Splitting works the same for both: GitHub treats either as a
 * plain timestamp range.
 */
export type WindowField = "created" | "updated";

/** The `created:` or `updated:` qualifier for a window; both are the same length. */
export const windowQualifier = (field: WindowField, w: SearchWindow) => `${field}:${w.from}..${w.to}`;

/**
 * Split a window into two halves on a whole minute, or `null` if it is already
 * at the 1-minute floor. The halves don't overlap and leave no gap: the second
 * starts one second after the first ends. Windows from dayWindow() are whole
 * minutes, so every half is too, and the smallest is exactly one minute.
 */
export function splitWindow(w: SearchWindow): [SearchWindow, SearchWindow] | null {
  const from = Date.parse(w.from);
  const seconds = (Date.parse(w.to) - from) / 1000 + 1;
  if (seconds < 2 * MIN_WINDOW_SECONDS) return null;
  const mid = from + Math.floor(seconds / (2 * MIN_WINDOW_SECONDS)) * MIN_WINDOW_SECONDS * 1000;
  return [
    { from: w.from, to: iso(mid - 1000) },
    { from: iso(mid), to: w.to },
  ];
}

/** One page of a GitHub search, reduced to what searchAllInRange() needs. */
export type SearchPage<T> = {
  issueCount: number;
  hasNextPage: boolean;
  endCursor: string | null;
  nodes: T[];
};

/**
 * Every hit of `base` over a `created:` (or `updated:`) window, all pages,
 * handed to `onPage` one page at a time, splitting the window in half while it
 * has >1000 hits (search's cap), down to the 1-minute floor. The first page
 * doubles as the count check. I/O comes in through `fetchPage`, so tests can
 * pass a fake; main.ts passes a cached GraphQL search.
 */
export async function forEachPageInRange<T>(
  base: string,
  range: SearchWindow,
  field: WindowField,
  fetchPage: (q: string, cursor: string | null) => Promise<SearchPage<T>>,
  onPage: (nodes: T[]) => void,
  log: (line: string) => void = () => {},
): Promise<void> {
  const q = `${base} ${windowQualifier(field, range)}`;
  const first = await fetchPage(q, null);
  if (first.issueCount === 0) return;
  const halves = first.issueCount > 1000 ? splitWindow(range) : null;
  if (halves) {
    await forEachPageInRange(base, halves[0], field, fetchPage, onPage, log);
    await forEachPageInRange(base, halves[1], field, fetchPage, onPage, log);
    return;
  }
  if (first.issueCount > 1000) {
    log(`  ! ${q}: ${first.issueCount} PRs in a 1-minute window, only the first 1000 are counted`);
  }
  log(`  ${q} -> ${first.issueCount} PRs`);
  onPage(first.nodes);
  let page = first;
  while (page.hasNextPage && page.endCursor) {
    page = await fetchPage(q, page.endCursor);
    onPage(page.nodes);
  }
}

/** forEachPageInRange() over a `created:` window, collected. */
export async function searchAllInRange<T>(
  base: string,
  range: SearchWindow,
  fetchPage: (q: string, cursor: string | null) => Promise<SearchPage<T>>,
  log: (line: string) => void = () => {},
): Promise<T[]> {
  const nodes: T[] = [];
  await forEachPageInRange(base, range, "created", fetchPage, (page) => nodes.push(...page), log);
  return nodes;
}
