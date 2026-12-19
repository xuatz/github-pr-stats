// Consumer: bun run sync, restarted in a separate session against the same SQLite file.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "./store.ts";
import { syncHistory } from "./sync-cli.ts";
import { rawPR } from "../github/test-fixtures.ts";
import type { GraphQL } from "../github/github.ts";

const target = "org:acme";
const opts = {
  target, batchDays: 30, since: "2026-09-01", log: () => {},
  now: () => new Date("2026-10-30T12:00:00Z"),
} as const;
const page = (nodes: ReturnType<typeof rawPR>[], endCursor: string | null = null) => ({
  search: { issueCount: nodes.length + Number(!!endCursor), nodes, pageInfo: { hasNextPage: !!endCursor, endCursor } },
});

test("an interrupted backfill restores the unfinished batch after reopening and catches up to the new day", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-"));
  const path = join(dir, "history.sqlite");
  let store = openStore(path);
  try {
    let interrupted = false;
    const calls: unknown[] = [];
    const graphql: GraphQL = async <T>(_query: string, { q, cursor }: Record<string, unknown>) => {
      if (String(q).includes("is:pr created:2026-09-01")) {
        calls.push(cursor);
        if (!cursor) return page([rawPR({ id: "a", createdAt: "2026-09-10T12:00:00Z" })], "next") as T;
        if (!interrupted) {
          interrupted = true;
          throw new Error("connection lost");
        }
        return page([rawPR({ id: "b", createdAt: "2026-09-04T12:00:00Z" })]) as T;
      }
      if (String(q).includes("is:pr created:2026-10-01")) return page([rawPR()]) as T;
      return page([]) as T;
    };
    await expect(syncHistory({ ...opts, store, graphql })).rejects.toThrow("connection lost");
    expect(store.coverage(target)?.coveredFrom).toBe("2026-10-01T00:00:00Z");
    store.close();
    store = openStore(path);
    await syncHistory({ ...opts, store, graphql, now: () => new Date("2026-11-02T13:00:00Z") });
    expect(calls).toEqual([null, "next", "next"]);
    expect(store.coverage(target)).toMatchObject({
      coveredFrom: "2026-09-01T00:00:00Z", syncedAt: "2026-11-02T13:00:00Z",
    });
    expect(store.read([target], { from: "2026-09-01", to: "2026-11-02" }).map(p => p.id)).toEqual(["b", "a", "PR_1"]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true });
  }
});

test("a legacy store gains review history without searching its already covered creation dates", async () => {
  const store = openStore(":memory:");
  try {
    store.write([rawPR()], "2026-10-20T12:00:00Z");
    store.saveCoverage({ target, queryVersion: "d94b6c5d3699", fullFetchSeconds: 100,
      coveredFrom: "2026-09-01T00:00:00Z", updatedFrom: "2026-09-01T00:00:00Z", syncedAt: "2026-10-20T12:00:00Z" });
    const graphql: GraphQL = async <T>(_query: string, { ids, q }: Record<string, unknown>) => {
      if (ids) return { nodes: [{ id: "PR_1", reviews: { totalCount: 0, nodes: [] },
        reviewRequests: { totalCount: 0, nodes: [] }, requestEvents: { pageInfo: {hasNextPage: false}, nodes: [] } }] } as T;
      expect(q).toContain("updated:2026-10-20T11:00:00Z");
      return page([]) as T;
    };
    await syncHistory({ ...opts, store, graphql });
    const records = store.read([target], {from: "2026-09-01", to: "2026-11-01"});
    expect(records).toMatchObject([{ id: "PR_1", title: "Add thing", requestEvents: { nodes: [] } }]);
  } finally {
    store.close();
  }
});
