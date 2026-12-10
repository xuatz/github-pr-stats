// ---------- search range splitting ----------
// Pure: no I/O, so tests can import it without running main.ts.

/**
 * A `created:` range for GitHub search, as UTC ISO timestamps to the second
 * (`2026-10-01T00:00:00Z`). Search ranges include both ends.
 */
export type SearchWindow = { from: string; to: string };

/** The shortest window searchRange() splits down to. */
export const MIN_WINDOW_SECONDS = 60;

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19) + "Z";

/** `--since`/`--until` as whole UTC days: `since` from 00:00:00Z, `until` through 23:59:59Z. */
export const dayWindow = (since: string, until: string): SearchWindow => ({
  from: `${since}T00:00:00Z`,
  to: `${until}T23:59:59Z`,
});

/** The `created:` qualifier for a window. */
export const createdQualifier = (w: SearchWindow) => `created:${w.from}..${w.to}`;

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
