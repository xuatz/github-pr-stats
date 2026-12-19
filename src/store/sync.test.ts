// Consumer: main.ts, which syncs every Sync target in scope before reading a report from the store.
import { describe, expect, test } from "bun:test";
import { type RawPullRequest, SEARCH_QUERY_VERSION } from "../github/pr-node.ts";
import type { SearchWindow, WindowField } from "../github/search-range.ts";
import { openStore, type PRStore, type SyncTarget } from "./store.ts";
import { longestSyncQuery, offlineWarnings, type PageSearch, syncTarget, syncTargetsFor } from "./sync.ts";
import { rawPR } from "../github/test-fixtures.ts";

const window = { from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" };

/**
 * GitHub, faked: answers a sync query (`org:x is:pr`, `repo:x/y is:pr`, optionally
 * `created:<T`) over a created/updated window from `prs`, one page per 2 hits.
 * Records each search as `field from..to base`.
 */
function fakeGitHub(prs: RawPullRequest[]) {
  const calls: string[] = [];
  let failAfterPages = Infinity;
  const search: PageSearch = async (base: string, w: SearchWindow, field: WindowField, onPage) => {
    calls.push(`${field} ${w.from}..${w.to} ${base}`);
    const scope = base.match(/^(org|user|repo):(\S+) is:pr/)!;
    const before = base.match(/created:<(\S+)/)?.[1];
    const hits = prs.filter((p) => {
      const [owner] = p.repository.nameWithOwner.split("/");
      const inScope = scope[1] === "repo"
        ? p.repository.nameWithOwner.toLowerCase() === scope[2].toLowerCase()
        : owner.toLowerCase() === scope[2].toLowerCase();
      const t = field === "created" ? p.createdAt : p.updatedAt;
      return inScope && t >= w.from && t <= w.to && (!before || p.createdAt < before);
    });
    for (let i = 0; i < hits.length; i += 2) {
      if (failAfterPages-- <= 0) throw new Error("network down");
      onPage(hits.slice(i, i + 2));
    }
  };
  return { search, calls, failAfter: (pages: number) => (failAfterPages = pages) };
}

const at = (iso: string) => () => new Date(iso);
const ids = (store: PRStore) => store.read(["org:acme", "org:foo"], window).map((n) => n.id).sort();

describe("first fill", () => {
  test("fetches PRs created since S and older PRs updated since S, then covers from S", async () => {
    const gh = fakeGitHub([
      rawPR({ id: "new", createdAt: "2026-10-05T00:00:00Z", updatedAt: "2026-10-05T00:00:00Z" }),
      rawPR({ id: "old-active", createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z" }),
      rawPR({ id: "old-quiet", createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-02T00:00:00Z" }),
    ]);
    const store = openStore(":memory:");
    const r = await syncTarget("org:acme", { store, search: gh.search, now: at("2026-12-12T10:30:00Z"), since: "2026-10-01" });
    expect(gh.calls).toEqual([
      "created 2026-10-01T00:00:00Z..2026-12-12T23:59:59Z org:acme is:pr",
      "updated 2026-10-01T00:00:00Z..2026-12-12T23:59:59Z org:acme is:pr created:<2026-10-01T00:00:00Z",
    ]);
    expect(ids(store)).toEqual(["new", "old-active"]);
    expect(store.coverage("org:acme")).toMatchObject({
      coveredFrom: "2026-10-01T00:00:00Z", updatedFrom: "2026-10-01T00:00:00Z", syncedAt: "2026-12-12T10:30:00Z",
    });
    expect(r.summary).toBe("org:acme: first fill, 2 PRs fetched, covered from 2026-10-01");
  });
});

describe("incremental sync", () => {
  test("searches PRs updated since an hour before the last sync, overwriting rows, and keeps coverage", async () => {
    const prs = [rawPR({ id: "a", title: "v1", createdAt: "2026-10-05T00:00:00Z", updatedAt: "2026-10-05T00:00:00Z" })];
    const gh = fakeGitHub(prs);
    const store = openStore(":memory:");
    await syncTarget("org:acme", { store, search: gh.search, now: at("2026-12-11T09:14:30Z"), since: "2026-10-01" });
    // Updated just before the last sync (search-index lag), and a new PR since.
    prs[0] = { ...prs[0], title: "v2", updatedAt: "2026-12-11T08:30:00Z" };
    prs.push(rawPR({ id: "b", createdAt: "2026-12-12T08:00:00Z", updatedAt: "2026-12-12T08:00:00Z" }));
    gh.calls.length = 0;

    const r = await syncTarget("org:acme", { store, search: gh.search, now: at("2026-12-12T10:00:00Z"), since: "2026-11-01" });
    expect(gh.calls).toEqual(["updated 2026-12-11T08:14:00Z..2026-12-12T23:59:59Z org:acme is:pr"]);
    expect(store.read(["org:acme"], window).map((n) => [n.id, n.title])).toEqual([["a", "v2"], ["b", "Add thing"]]);
    expect(store.coverage("org:acme")).toMatchObject({
      coveredFrom: "2026-10-01T00:00:00Z", updatedFrom: "2026-10-01T00:00:00Z", syncedAt: "2026-12-12T10:00:00Z",
    });
    expect(r.summary).toBe("org:acme: 2 PRs updated since 2026-12-11 08:14, covered from 2026-10-01");
  });
});

describe("backfill", () => {
  test("an earlier --since fetches created:S′..C₀ and updated:S′..U₀ created:<S′, then covers from S′", async () => {
    const gh = fakeGitHub([
      rawPR({ id: "in-gap", createdAt: "2026-09-10T00:00:00Z", updatedAt: "2026-09-10T00:00:00Z" }),
      rawPR({ id: "older-reviewed-in-gap", createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-09-15T00:00:00Z" }),
      rawPR({ id: "older-quiet", createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-05T00:00:00Z" }),
    ]);
    const store = openStore(":memory:");
    await syncTarget("org:acme", { store, search: gh.search, now: at("2026-12-12T10:00:00Z"), since: "2026-10-01" });
    gh.calls.length = 0;

    const r = await syncTarget("org:acme", { store, search: gh.search, now: at("2026-12-12T10:30:00Z"), since: "2026-09-01" });
    expect(gh.calls).toEqual([
      "updated 2026-12-12T09:00:00Z..2026-12-12T23:59:59Z org:acme is:pr",
      "created 2026-09-01T00:00:00Z..2026-10-01T00:00:00Z org:acme is:pr",
      "updated 2026-09-01T00:00:00Z..2026-10-01T00:00:00Z org:acme is:pr created:<2026-09-01T00:00:00Z",
    ]);
    expect(ids(store)).toEqual(["in-gap", "older-reviewed-in-gap"]);
    expect(store.coverage("org:acme")).toMatchObject({
      coveredFrom: "2026-09-01T00:00:00Z", updatedFrom: "2026-09-01T00:00:00Z", syncedAt: "2026-12-12T10:30:00Z",
    });
    expect(r.summary).toBe(
      "org:acme: 0 PRs updated since 2026-12-12 09:00, backfilled 2 PRs, covered from 2026-09-01",
    );
  });
});

describe("interrupted sync", () => {
  const prs = [
    rawPR({ id: "a", createdAt: "2026-09-10T00:00:00Z", updatedAt: "2026-09-10T00:00:00Z" }),
    rawPR({ id: "b", createdAt: "2026-09-11T00:00:00Z", updatedAt: "2026-09-11T00:00:00Z" }),
    rawPR({ id: "c", createdAt: "2026-09-12T00:00:00Z", updatedAt: "2026-09-12T00:00:00Z" }),
  ];

  test("a first fill that fails part-way keeps the pages written but claims no coverage", async () => {
    const gh = fakeGitHub(prs);
    gh.failAfter(1);
    const store = openStore(":memory:");
    await expect(syncTarget("org:acme", { store, search: gh.search, now: at("2026-12-12T10:00:00Z"), since: "2026-09-01" }))
      .rejects.toThrow("network down");
    expect(ids(store)).toEqual(["a", "b"]);
    expect(store.coverage("org:acme")).toBeNull();
  });

  test("a backfill that fails part-way leaves C₀, U₀ and the last sync time as they were", async () => {
    const gh = fakeGitHub(prs);
    const store = openStore(":memory:");
    await syncTarget("org:acme", { store, search: gh.search, now: at("2026-12-11T10:00:00Z"), since: "2026-09-12" });
    const before = store.coverage("org:acme");
    gh.failAfter(1);
    await expect(syncTarget("org:acme", { store, search: gh.search, now: at("2026-12-12T10:00:00Z"), since: "2026-09-01" }))
      .rejects.toThrow("network down");
    expect(store.coverage("org:acme")).toEqual(before);
  });
});

describe("resync", () => {
  const seed = async (store: PRStore, gh: ReturnType<typeof fakeGitHub>) => {
    await syncTarget("org:acme", { store, search: gh.search, now: at("2026-12-11T10:00:00Z"), since: "2026-09-01" });
    store.write([rawPR({ id: "deleted-on-github", createdAt: "2026-09-20T00:00:00Z", updatedAt: "2026-09-20T00:00:00Z" })], "2026-12-11T10:00:00Z");
    gh.calls.length = 0;
  };
  const prs = () => [rawPR({ id: "a", createdAt: "2026-09-10T00:00:00Z", updatedAt: "2026-09-10T00:00:00Z" })];

  test("--resync deletes the target's rows and refetches them from C₀, even with a later --since", async () => {
    const gh = fakeGitHub(prs());
    const store = openStore(":memory:");
    await seed(store, gh);
    store.write([rawPR({ id: "other-owner", repository: { name: "x", nameWithOwner: "foo/x" } })], "2026-12-11T10:00:00Z");

    const r = await syncTarget("org:acme", {
      store, search: gh.search, now: at("2026-12-12T10:00:00Z"), since: "2026-11-01", resync: true,
    });
    expect(gh.calls).toEqual([
      "created 2026-09-01T00:00:00Z..2026-12-12T23:59:59Z org:acme is:pr",
      "updated 2026-09-01T00:00:00Z..2026-12-12T23:59:59Z org:acme is:pr created:<2026-09-01T00:00:00Z",
    ]);
    expect(ids(store)).toEqual(["a", "other-owner"]);
    expect(store.coverage("org:acme")).toMatchObject({ coveredFrom: "2026-09-01T00:00:00Z", syncedAt: "2026-12-12T10:00:00Z" });
    expect(r.summary).toBe("org:acme: resynced, 1 PRs fetched, covered from 2026-09-01");
  });

  test("an interrupted --resync leaves the previous report and coverage available", async () => {
    const remote = prs();
    const gh = fakeGitHub(remote);
    const store = openStore(":memory:");
    await seed(store, gh);
    const before = store.coverage("org:acme");
    remote.push(rawPR({ id: "new-1" }), rawPR({ id: "new-2" }));
    gh.failAfter(1);
    await expect(syncTarget("org:acme", {
      store, search: gh.search, now: at("2026-12-12T10:00:00Z"), since: "2026-10-01", resync: true,
    })).rejects.toThrow("network down");
    expect(store.coverage("org:acme")).toEqual(before);
    expect(ids(store)).toEqual(["a", "deleted-on-github"]);
  });

  test("a target stored with another query version is resynced automatically, saying why and how long it took last time", async () => {
    const gh = fakeGitHub(prs());
    const store = openStore(":memory:");
    await seed(store, gh);
    store.saveCoverage({ ...store.coverage("org:acme")!, queryVersion: "0ld", fullFetchSeconds: 1260 });
    const log: string[] = [];

    const r = await syncTarget("org:acme", {
      store, search: gh.search, now: at("2026-12-12T10:00:00Z"), since: "2026-10-01", log: (l) => log.push(l),
    });
    expect(log).toEqual([
      "org:acme: stored with an older version of the search query, so resyncing from 2026-09-01 " +
      "(the last full fetch took about 21 min)",
    ]);
    expect(ids(store)).toEqual(["a"]);
    expect(store.coverage("org:acme")!.queryVersion).toBe(SEARCH_QUERY_VERSION);
    expect(r.summary).toBe("org:acme: resynced, 1 PRs fetched, covered from 2026-09-01");
  });
});

describe("syncTargetsFor", () => {
  const cov = (target: SyncTarget) => ({
    target, coveredFrom: "2026-09-01T00:00:00Z", updatedFrom: "2026-09-01T00:00:00Z",
    syncedAt: "2026-12-11T10:00:00Z", queryVersion: SEARCH_QUERY_VERSION, fullFetchSeconds: 1,
  });

  test("one owner target per owner in scope, org: or user:", () => {
    const store = openStore(":memory:");
    expect(syncTargetsFor({ owners: [{ kind: "org", login: "acme" }, { kind: "user", login: "me" }], myRepos: null, store }))
      .toEqual(["org:acme", "user:me"]);
  });

  test("--my-repos: a repo: target per repo, unless its owner is already synced as a whole", () => {
    const store = openStore(":memory:");
    store.saveCoverage(cov("org:acme"));
    store.saveCoverage(cov("user:Me"));
    const targets = syncTargetsFor({
      owners: [{ kind: "org", login: "acme" }, { kind: "org", login: "foo" }, { kind: "user", login: "me" }],
      myRepos: [{ owner: "acme", name: "api" }, { owner: "acme", name: "web" }, { owner: "foo", name: "x" }, { owner: "me", name: "dots" }],
      store,
    });
    expect(targets).toEqual(["org:acme", "repo:foo/x", "user:Me"]);
  });
});

describe("offlineWarnings", () => {
  test("warns for each target that isn't synced, doesn't cover --since, or was stored with another query", () => {
    const store = openStore(":memory:");
    const base = {
      coveredFrom: "2026-10-01T00:00:00Z", updatedFrom: "2026-10-01T00:00:00Z", syncedAt: "2026-12-11T10:00:00Z",
      queryVersion: SEARCH_QUERY_VERSION, fullFetchSeconds: 1,
    };
    store.saveCoverage({ target: "org:acme", ...base });
    store.saveCoverage({ target: "org:foo", ...base, queryVersion: "0ld" });
    expect(offlineWarnings(store, ["org:acme", "org:foo", "org:bar"], "2026-10-15")).toEqual([
      "org:foo: stored with an older version of the search query; run without --offline to resync",
      "org:bar: never synced; run without --offline to fetch it",
    ]);
    expect(offlineWarnings(store, ["org:acme"], "2026-09-01")).toEqual([
      "org:acme: only covered from 2026-10-01, so PRs from 2026-09-01 are incomplete; run without --offline to backfill",
    ]);
  });
});

describe("longestSyncQuery", () => {
  test("is the length of the backfill's updated: query, which only a long repo: name pushes past 256", () => {
    const q = "org:acme is:pr created:<2026-09-01T00:00:00Z updated:2026-09-01T00:00:00Z..2026-09-01T00:00:00Z";
    expect(longestSyncQuery("org:acme", "2026-09-01")).toBe(q.length);
    expect(longestSyncQuery(`repo:${"o".repeat(39)}/${"r".repeat(100)}`, "2026-09-01")).toBeLessThan(256);
  });
});
