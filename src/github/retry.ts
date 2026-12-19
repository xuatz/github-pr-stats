/**
 * Search pages with nested reviews and comments are heavy. When one takes
 * longer than GitHub's ~10s limit, GitHub answers `200 OK` with an empty body
 * (octokit then returns `undefined`), or sometimes a 502/504. Both are worth
 * retrying, with a smaller page after repeated failures.
 */

/** Page sizes to try in turn: the normal size twice, then smaller pages. */
export const PAGE_SIZES = [50, 50, 25, 25, 10, 10] as const;

/** HTTP statuses GitHub uses for a query that timed out or a flaky backend. */
const RETRYABLE_STATUS = new Set([502, 503, 504]);

export class EmptyResponseError extends Error {
  constructor() {
    super("GitHub returned an empty response (the query probably timed out)");
  }
}

const isRetryable = (e: unknown) =>
  e instanceof EmptyResponseError ||
  (typeof e === "object" && e !== null && RETRYABLE_STATUS.has((e as { status?: number }).status ?? 0));

/**
 * Call `fetch(pageSize)` until it returns a valid response, walking down
 * `sizes` and waiting a little longer after each failure. Non-retryable errors
 * are thrown at once; the last retryable one is thrown when `sizes` runs out.
 */
export async function fetchWithRetry<T>(
  fetch: (pageSize: number) => Promise<T | null | undefined>,
  opts: {
    isValid: (res: T) => boolean;
    sizes?: readonly number[];
    sleep?: (ms: number) => Promise<unknown>;
    warn?: (message: string) => void;
  },
): Promise<T> {
  const { isValid, sizes = PAGE_SIZES, sleep = (ms) => Bun.sleep(ms), warn = console.warn } = opts;
  let lastError: unknown;
  for (let i = 0; i < sizes.length; i++) {
    try {
      const res = await fetch(sizes[i]);
      if (res == null || !isValid(res)) throw new EmptyResponseError();
      return res;
    } catch (e) {
      if (!isRetryable(e)) throw e;
      lastError = e;
      const next = sizes[i + 1];
      if (next === undefined) break;
      const why = e instanceof EmptyResponseError ? "timed out" : `failed (HTTP ${(e as { status: number }).status})`;
      warn(`  ! a GitHub search page ${why}; retrying with ${next} per page`);
      await sleep(1000 * (i + 1));
    }
  }
  throw lastError;
}
