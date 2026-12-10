// ---------- response cache ----------
// Raw GitHub responses on disk, one JSON file per request, so reruns over the
// same date range within the hour don't fetch everything again. It caches
// requests, not results: aggregation never sees it. The clock and directory
// are injected so tests don't touch the real cache.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Entries expire this long after they were written. There's no flag to change it. */
export const CACHE_TTL_MS = 60 * 60 * 1000;

/** `$XDG_CACHE_HOME/github-pr-stats`, else `~/.cache/github-pr-stats`. Per user, not per repo. */
export function defaultCacheDir(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  return join(env.XDG_CACHE_HOME || join(home, ".cache"), "github-pr-stats");
}

/**
 * sha256 of a request: the GraphQL query plus its variables, or a REST
 * endpoint plus its params. Never pass the token in here.
 */
export function cacheKey(request: unknown): string {
  return createHash("sha256").update(JSON.stringify(request)).digest("hex");
}

/** What a cache file holds. `writtenAt` is ms since the epoch. */
type Entry = { writtenAt: number; response: unknown };

export type ResponseCache = {
  /**
   * The cached response for `request` if there is a fresh one, else
   * `fetch()`'s result, which is then stored. Cache errors never throw.
   */
  through<T>(request: unknown, fetch: () => Promise<T>): Promise<T>;
  /** Responses served from the cache vs fetched, so far. */
  readonly stats: { hits: number; misses: number };
};

export function createResponseCache(opts: {
  dir: string;
  /** false for `--no-cache`: skip reads, but still write fresh entries. */
  read?: boolean;
  now?: () => number;
  warn?: (message: string) => void;
}): ResponseCache {
  const { dir, read = true, now = Date.now, warn = console.warn } = opts;
  const stats = { hits: 0, misses: 0 };
  let writeWarned = false;
  let dirReady: Promise<unknown> | null = null;

  async function load(file: string): Promise<{ response: unknown } | null> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      return null; // missing (or unreadable): a miss
    }
    let entry: Entry;
    try {
      entry = JSON.parse(text);
      if (typeof entry?.writtenAt !== "number" || entry.response == null) throw new Error("bad shape");
    } catch {
      warn(`  ! ignoring corrupt cache file ${file}`);
      return null; // overwritten by the fresh entry
    }
    const age = now() - entry.writtenAt;
    if (age < 0 || age >= CACHE_TTL_MS) {
      await rm(file, { force: true }).catch(() => {});
      return null;
    }
    return { response: entry.response };
  }

  async function store(file: string, response: unknown): Promise<void> {
    try {
      dirReady ??= mkdir(dir, { recursive: true });
      await dirReady;
      // Write then rename, so an interrupted run can't leave half a file.
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify({ writtenAt: now(), response } satisfies Entry));
      await rename(tmp, file);
    } catch (e) {
      dirReady = null;
      if (!writeWarned) {
        writeWarned = true;
        warn(`  ! can't write the response cache in ${dir} (${(e as Error).message}); continuing without it`);
      }
    }
  }

  return {
    stats,
    async through<T>(request: unknown, fetch: () => Promise<T>): Promise<T> {
      const file = join(dir, `${cacheKey(request)}.json`);
      if (read) {
        const hit = await load(file);
        if (hit) {
          stats.hits++;
          return hit.response as T;
        }
      }
      const response = await fetch();
      stats.misses++;
      // An empty response is never worth replaying (GitHub sends one when a query times out).
      if (response != null) await store(file, response);
      return response;
    },
  };
}
