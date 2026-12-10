// Consumer: main.ts, which sends each GraphQL search page and the team-members
// REST call through the cache, and `--no-cache` (read: false).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CACHE_TTL_MS, cacheKey, createResponseCache, defaultCacheDir } from "./cache.ts";

const QUERY = "query ($q: String!, $cursor: String) { search { issueCount } }";
const page = (q: string, cursor: string | null = null) => ({ query: QUERY, variables: { q, cursor } });

let dir: string;
let clock: number;
let warnings: string[];
const now = () => clock;
const warn = (m: string) => warnings.push(m);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "github-pr-stats-cache-test-"));
  clock = Date.parse("2026-12-10T10:00:00Z");
  warnings = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A fetch that counts its calls and returns a new response each time. */
function counter() {
  const f = async () => ({ search: { issueCount: ++f.calls } });
  f.calls = 0;
  return f;
}

describe("response cache", () => {
  test("a miss fetches and writes the entry; a hit within the hour doesn't fetch", async () => {
    const cache = createResponseCache({ dir, now, warn });
    const fetch = counter();

    expect(await cache.through(page("org:acme is:pr"), fetch)).toEqual({ search: { issueCount: 1 } });
    expect(readdirSync(dir)).toEqual([`${cacheKey(page("org:acme is:pr"))}.json`]);

    clock += CACHE_TTL_MS - 1;
    expect(await cache.through(page("org:acme is:pr"), fetch)).toEqual({ search: { issueCount: 1 } });
    expect(fetch.calls).toBe(1);
    expect(cache.stats).toEqual({ hits: 1, misses: 1 });
    expect(warnings).toEqual([]);
  });

  test("an expired entry is deleted when found and fetched again", async () => {
    const fetch = counter();
    await createResponseCache({ dir, now, warn }).through(page("org:acme is:pr"), fetch);
    const file = join(dir, `${cacheKey(page("org:acme is:pr"))}.json`);

    clock += CACHE_TTL_MS;
    // A failing fetch leaves nothing to rewrite, so we can see the delete.
    const failing = async () => {
      throw new Error("offline");
    };
    await expect(createResponseCache({ dir, now, warn }).through(page("org:acme is:pr"), failing))
      .rejects.toThrow("offline");
    expect(existsSync(file)).toBe(false);

    expect(await createResponseCache({ dir, now, warn }).through(page("org:acme is:pr"), fetch))
      .toEqual({ search: { issueCount: 2 } });
    expect(fetch.calls).toBe(2);
    expect(JSON.parse(readFileSync(file, "utf8")).writtenAt).toBe(clock);
  });

  test("--no-cache skips reads but still writes the fresh entry", async () => {
    const fetch = counter();
    await createResponseCache({ dir, now, warn }).through(page("org:acme is:pr"), fetch);

    const noCache = createResponseCache({ dir, now, warn, read: false });
    expect(await noCache.through(page("org:acme is:pr"), fetch)).toEqual({ search: { issueCount: 2 } });
    expect(fetch.calls).toBe(2);

    // The next normal run reads what --no-cache wrote.
    expect(await createResponseCache({ dir, now, warn }).through(page("org:acme is:pr"), fetch))
      .toEqual({ search: { issueCount: 2 } });
    expect(fetch.calls).toBe(2);
  });

  test("different variables are different keys", async () => {
    const cache = createResponseCache({ dir, now, warn });
    const fetch = counter();
    // When searchRange() halves a range, each half is its own key; so is each page.
    await cache.through(page("org:acme is:pr created:2026-09-01..2026-10-15"), fetch);
    await cache.through(page("org:acme is:pr created:2026-10-16..2026-11-30"), fetch);
    await cache.through(page("org:acme is:pr created:2026-10-16..2026-11-30", "Y3Vyc29yOjUw"), fetch);
    expect(fetch.calls).toBe(3);
    expect(readdirSync(dir)).toHaveLength(3);

    const rest = (team_slug: string) => ({
      endpoint: "GET /orgs/{org}/teams/{team_slug}/members",
      params: { org: "acme", team_slug, per_page: 100 },
    });
    expect(cacheKey(rest("web"))).not.toBe(cacheKey(rest("infra")));
    expect(cacheKey(rest("web"))).toBe(cacheKey(rest("web")));
  });

  test("the file holds the response and write time, nothing else", async () => {
    await createResponseCache({ dir, now, warn }).through(page("org:acme is:pr"), counter());
    const [name] = readdirSync(dir);
    expect(JSON.parse(readFileSync(join(dir, name!), "utf8")))
      .toEqual({ writtenAt: clock, response: { search: { issueCount: 1 } } });
  });

  test("a corrupt file is refetched and overwritten, with a warning", async () => {
    const file = join(dir, `${cacheKey(page("org:acme is:pr"))}.json`);
    writeFileSync(file, '{"writtenAt": 17');
    const fetch = counter();

    expect(await createResponseCache({ dir, now, warn }).through(page("org:acme is:pr"), fetch))
      .toEqual({ search: { issueCount: 1 } });
    expect(warnings).toHaveLength(1);
    expect(JSON.parse(readFileSync(file, "utf8")).response).toEqual({ search: { issueCount: 1 } });
  });

  test("a cache directory that can't be written still fetches, warning once", async () => {
    // A file where the directory should be: mkdir fails even when running as root.
    const blocked = join(dir, "not-a-dir");
    writeFileSync(blocked, "");
    chmodSync(blocked, 0o444);
    const cache = createResponseCache({ dir: join(blocked, "github-pr-stats"), now, warn });
    const fetch = counter();

    expect(await cache.through(page("a"), fetch)).toEqual({ search: { issueCount: 1 } });
    expect(await cache.through(page("b"), fetch)).toEqual({ search: { issueCount: 2 } });
    expect(warnings).toHaveLength(1);
  });
});

test("the cache lives in $XDG_CACHE_HOME, else ~/.cache", () => {
  expect(defaultCacheDir({ XDG_CACHE_HOME: "/var/cache/me" }, "/home/me")).toBe("/var/cache/me/github-pr-stats");
  expect(defaultCacheDir({}, "/home/me")).toBe("/home/me/.cache/github-pr-stats");
  expect(defaultCacheDir({ XDG_CACHE_HOME: "" }, "/home/me")).toBe("/home/me/.cache/github-pr-stats");
});

describe("empty responses (GitHub's timed-out queries)", () => {
  test("an empty response is returned but never written", async () => {
    const cache = createResponseCache({ dir, now, warn });
    expect(await cache.through(page("org:acme is:pr"), async () => undefined)).toBeUndefined();
    expect(await cache.through(page("org:acme is:pr"), async () => null)).toBeNull();
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  });

  test("a cached null entry from an older run is refetched, not replayed", async () => {
    const file = join(dir, `${cacheKey(page("org:acme is:pr"))}.json`);
    writeFileSync(file, JSON.stringify({ writtenAt: clock, response: null }));
    const fetch = counter();
    expect(await createResponseCache({ dir, now, warn }).through(page("org:acme is:pr"), fetch))
      .toEqual({ search: { issueCount: 1 } });
    expect(fetch.calls).toBe(1);
    expect(JSON.parse(readFileSync(file, "utf8")).response).toEqual({ search: { issueCount: 1 } });
  });
});
