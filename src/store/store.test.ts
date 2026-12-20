// Consumer: main.ts (reads PRs for a report) and sync.ts (writes them and records coverage).
import { describe, expect, test } from "bun:test";
import { rawPR } from "../github/test-fixtures.ts";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { defaultStorePath, isCovered, openStore, readPreviousPeriod } from "./store.ts";

describe("defaultStorePath", () => {
  test("$XDG_DATA_HOME/github-pr-stats/store.sqlite", () => {
    expect(defaultStorePath({ XDG_DATA_HOME: "/data" }, "/home/me")).toBe("/data/github-pr-stats/store.sqlite");
  });

  test("~/.local/share when XDG_DATA_HOME is unset or empty, on every OS", () => {
    expect(defaultStorePath({}, "/home/me")).toBe("/home/me/.local/share/github-pr-stats/store.sqlite");
    expect(defaultStorePath({ XDG_DATA_HOME: "" }, "/Users/me")).toBe("/Users/me/.local/share/github-pr-stats/store.sqlite");
  });
});

const window = { from: "2026-10-01T00:00:00Z", to: "2026-10-31T23:59:59Z" };
const inRepo = (nameWithOwner: string) => ({ name: nameWithOwner.split("/")[1], nameWithOwner });

describe("PR store rows", () => {
  test("reads back what was written for an owner target, case-insensitively, newest write winning", () => {
    const store = openStore(":memory:");
    store.write([rawPR({ id: "a", title: "old" }), rawPR({ id: "b", repository: inRepo("foo/x") })], "2026-10-05T00:00:00Z");
    store.write([rawPR({ id: "a", title: "new" })], "2026-10-06T00:00:00Z");
    expect(store.read(["org:ACME"], window).map((n) => [n.id, n.title])).toEqual([["a", "new"]]);
    expect(store.read(["user:foo", "org:acme"], window).map((n) => n.id).sort()).toEqual(["a", "b"]);
  });

  test("a repo: target reads only that repo", () => {
    const store = openStore(":memory:");
    store.write([rawPR({ id: "a" }), rawPR({ id: "b", repository: inRepo("acme/api") })], "2026-10-05T00:00:00Z");
    expect(store.read(["repo:acme/API"], window).map((n) => n.id)).toEqual(["b"]);
  });

  test("reads PRs created in the window, and older ones updated in it, never ones created after it", () => {
    const store = openStore(":memory:");
    store.write([
      rawPR({ id: "in", createdAt: "2026-10-10T00:00:00Z", updatedAt: "2026-10-10T00:00:00Z" }),
      rawPR({ id: "older-updated", createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z" }),
      rawPR({ id: "older-stale", createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-30T23:59:59Z" }),
      rawPR({ id: "after", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z" }),
    ], "2026-11-02T00:00:00Z");
    expect(store.read(["org:acme"], window).map((n) => n.id).sort()).toEqual(["in", "older-updated"]);
  });

  test("resetTarget drops only a target's rows, and its coverage", () => {
    const store = openStore(":memory:");
    store.write([rawPR({ id: "a" }), rawPR({ id: "b", repository: inRepo("acme/api") }), rawPR({ id: "c", repository: inRepo("foo/x") })], "2026-10-05T00:00:00Z");
    const cov = {
      coveredFrom: "2026-10-01T00:00:00Z", updatedFrom: "2026-10-01T00:00:00Z", syncedAt: "2026-10-05T00:00:00Z",
      queryVersion: "abc", fullFetchSeconds: 1,
    };
    store.saveCoverage({ target: "org:acme", ...cov });
    store.saveCoverage({ target: "org:foo", ...cov });
    store.resetTarget("repo:acme/api");
    expect(store.read(["org:acme", "org:foo"], window).map((n) => n.id).sort()).toEqual(["a", "c"]);
    store.resetTarget("org:acme");
    expect(store.read(["org:acme", "org:foo"], window).map((n) => n.id)).toEqual(["c"]);
    expect(store.coverage("org:acme")).toBeNull();
    expect(store.coverage("org:foo")).not.toBeNull();
  });
});

describe("coverage", () => {
  const cov = {
    target: "org:acme" as const, coveredFrom: "2026-09-13T00:00:00Z", updatedFrom: "2026-09-13T00:00:00Z",
    syncedAt: "2026-12-11T09:14:00Z", queryVersion: "abc", fullFetchSeconds: 1260,
  };

  test("none until saved; saving again replaces it; target names are case-insensitive", () => {
    const store = openStore(":memory:");
    expect(store.coverage("org:acme")).toBeNull();
    store.saveCoverage(cov);
    store.saveCoverage({ ...cov, syncedAt: "2026-12-12T00:00:00Z" });
    expect(store.coverage("org:ACME")).toEqual({ ...cov, syncedAt: "2026-12-12T00:00:00Z" });
  });

  test("a report from S is covered when S is on or after both C₀ and U₀", () => {
    expect(isCovered(cov, "2026-09-13T00:00:00Z")).toBe(true);
    expect(isCovered(cov, "2026-10-01T00:00:00Z")).toBe(true);
    expect(isCovered(cov, "2026-09-12T23:59:59Z")).toBe(false);
    expect(isCovered({ ...cov, updatedFrom: "2026-10-01T00:00:00Z" }, "2026-09-20T00:00:00Z")).toBe(false);
    expect(isCovered(null, "2026-10-01T00:00:00Z")).toBe(false);
  });

  test("a file store keeps its data across opens", () => {
    const path = `${tmpdir()}/github-pr-stats-store-test-${process.pid}/nested/store.sqlite`;
    try {
      const a = openStore(path);
      a.write([rawPR()], "2026-10-05T00:00:00Z");
      a.saveCoverage(cov);
      a.close();
      const b = openStore(path);
      expect(b.read(["org:acme"], window).length).toBe(1);
      expect(b.coverage("org:acme")).toEqual(cov);
      b.close();
    } finally {
      rmSync(dirname(dirname(path)), { recursive: true, force: true });
    }
  });
});

describe("readPreviousPeriod", () => {
  const cov = (target: "org:acme" | "org:foo", coveredFrom: string) => ({
    target, coveredFrom, updatedFrom: coveredFrom, syncedAt: "2026-12-01T00:00:00Z", queryVersion: "abc", fullFetchSeconds: 1,
  });

  test("reads the period of the same length just before, only when every target covers all of it", () => {
    const store = openStore(":memory:");
    store.write([
      rawPR({ id: "first-day", createdAt: "2026-10-02T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z" }),
      rawPR({ id: "day-before", createdAt: "2026-10-01T23:59:59Z", updatedAt: "2026-10-01T23:59:59Z" }),
      rawPR({ id: "current", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z" }),
    ], "2026-12-01T00:00:00Z");
    // 2026-11-01..2026-11-30 is 30 days, so the period before is 2026-10-02..2026-10-31.
    store.saveCoverage(cov("org:acme", "2026-10-02T00:00:00Z"));
    expect(readPreviousPeriod(store, ["org:acme"], "2026-11-01", "2026-11-30")?.map((n) => n.id)).toEqual(["first-day"]);

    store.saveCoverage(cov("org:foo", "2026-10-03T00:00:00Z"));
    expect(readPreviousPeriod(store, ["org:acme", "org:foo"], "2026-11-01", "2026-11-30")).toBeNull();
    expect(readPreviousPeriod(store, ["org:acme", "user:never-synced"], "2026-11-01", "2026-11-30")).toBeNull();
  });
});
