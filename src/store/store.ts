// ---------- PR store (issue #33, ADR 0001) ----------
// Raw PR nodes in SQLite, kept between runs, plus per-Sync-target coverage.
// The path is injected (`:memory:` in tests). Reports read from here; sync.ts
// writes here.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { RawPullRequest } from "../github/pr-node.ts";
import { dayWindow, previousPeriod } from "../github/search-range.ts";

/** `$XDG_DATA_HOME/github-pr-stats/store.sqlite`, else `~/.local/share/...`, on every OS. */
export function defaultStorePath(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "github-pr-stats", "store.sqlite");
}

/**
 * A **Sync target**: `org:x`, `user:x` (an owner's repos) or `repo:x/y` (one repo).
 * Owner targets cover every repo of that owner.
 */
export type SyncTarget = `org:${string}` | `user:${string}` | `repo:${string}`;

/** The rows a target owns: its owner, and its repo for a `repo:` target. */
export function parseTarget(t: SyncTarget): { owner: string; repo: string | null } {
  const [kind, rest] = [t.slice(0, t.indexOf(":")), t.slice(t.indexOf(":") + 1)];
  if (kind === "repo") {
    const [owner, repo] = rest.split("/");
    return { owner, repo };
  }
  return { owner: rest, repo: null };
}

/** What a target's last finished sync proved, as UTC ISO timestamps. */
export type TargetCoverage = {
  target: SyncTarget;
  /** C₀: every PR created on or after this has been fetched. */
  coveredFrom: string;
  /** U₀: every PR updated on or after this has been fetched. */
  updatedFrom: string;
  /** When the last finished sync started: the next one fetches PRs updated since an hour before it. */
  syncedAt: string;
  /** The SEARCH_QUERY_VERSION the rows were fetched with. */
  queryVersion: string;
  /** How long the last full fetch (first fill or resync) took, for the resync notice. */
  fullFetchSeconds: number | null;
};

/** Whether a report from `since` (an ISO timestamp) is complete: since ≥ C₀ and since ≥ U₀. */
export const isCovered = (c: TargetCoverage | null, since: string) =>
  !!c && since >= c.coveredFrom && since >= c.updatedFrom;

/** "Data as of": the oldest last sync of these targets, or null if any of them (or all, being none) was never synced. */
export function oldestSync(coverage: (TargetCoverage | null)[]): string | null {
  const known = coverage.filter((c): c is TargetCoverage => !!c);
  return known.length === coverage.length && known.length ? known.map((c) => c.syncedAt).sort()[0] : null;
}

/**
 * The stored nodes for the period of the same length just before `since`..`until`,
 * read like a report's window, or null unless every target's coverage includes
 * that whole period. Comparisons are left out rather than made from partial data.
 */
export function readPreviousPeriod(store: PRStore, targets: SyncTarget[], since: string, until: string) {
  const prev = previousPeriod(since, until);
  const window = dayWindow(prev.since, prev.until);
  if (!targets.length || !targets.every((t) => isCovered(store.coverage(t), window.from))) return null;
  return store.read(targets, window);
}

/** A report's window: PRs created in it, or created before it and updated in it. */
export type ReadWindow = { from: string; to: string };

export type PRStore = {
  /** Read bounded chunks without keeping a SQLite cursor open during network calls. */
  scan(target: SyncTarget): Iterable<RawPullRequest[]>;
  /** A replacement stays private until finish() swaps it in with its coverage. */
  replacement(target: SyncTarget): {
    write(nodes: RawPullRequest[], fetchedAt: string): void;
    finish(coverage: TargetCoverage): void;
  };
  /** Retain completed search pages only for the active sync-only batch. */
  checkpoint(target: SyncTarget, job: string, now: Date): {
    started: Date;
    page<T>(key: string, fetch: () => Promise<T>): Promise<T>;
    clear(): void;
  };
  /** Upsert one page of nodes in a single transaction. */
  write(nodes: RawPullRequest[], fetchedAt: string): void;
  /** The stored nodes of these targets created by `to`, and created or updated on or after `from`. */
  read(targets: SyncTarget[], window: ReadWindow): RawPullRequest[];
  /**
   * Forget a target (for a resync): delete the rows it owns and its coverage,
   * in one transaction, so an interrupted refetch never claims the deleted rows.
   */
  resetTarget(target: SyncTarget): void;
  coverage(target: SyncTarget): TargetCoverage | null;
  /** Every target that has finished a sync, by name. */
  targets(): TargetCoverage[];
  saveCoverage(c: TargetCoverage): void;
  close(): void;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS prs (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL COLLATE NOCASE,
  repo TEXT NOT NULL COLLATE NOCASE,
  author TEXT COLLATE NOCASE,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  fetchedAt TEXT NOT NULL,
  node TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS prs_owner_repo ON prs (owner, repo);
CREATE INDEX IF NOT EXISTS prs_author ON prs (author);
CREATE INDEX IF NOT EXISTS prs_created ON prs (createdAt);
CREATE INDEX IF NOT EXISTS prs_updated ON prs (updatedAt);
CREATE INDEX IF NOT EXISTS prs_fetched ON prs (fetchedAt);
CREATE TABLE IF NOT EXISTS targets (
  target TEXT PRIMARY KEY COLLATE NOCASE,
  coveredFrom TEXT NOT NULL,
  updatedFrom TEXT NOT NULL,
  syncedAt TEXT NOT NULL,
  queryVersion TEXT NOT NULL,
  fullFetchSeconds REAL
);
CREATE TABLE IF NOT EXISTS sync_batches (
  target TEXT PRIMARY KEY COLLATE NOCASE,
  job TEXT NOT NULL, started TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_pages (
  target TEXT COLLATE NOCASE, key TEXT, response TEXT NOT NULL,
  PRIMARY KEY (target, key)
);`;

/** Open (creating if needed) the store at `path`, or `:memory:`. WAL and a busy timeout let two runs share it. */
export function openStore(path: string): PRStore {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA busy_timeout = 10000");
  db.run("PRAGMA journal_mode = WAL");
  db.run(SCHEMA);

  const upsert = db.prepare(
    `INSERT INTO prs (id, owner, repo, author, createdAt, updatedAt, fetchedAt, node)
     VALUES ($id, $owner, $repo, $author, $createdAt, $updatedAt, $fetchedAt, $node)
     ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, repo = excluded.repo, author = excluded.author,
       createdAt = excluded.createdAt, updatedAt = excluded.updatedAt, fetchedAt = excluded.fetchedAt, node = excluded.node`,
  );
  const writePage = db.transaction((nodes: RawPullRequest[], fetchedAt: string) => {
    for (const n of nodes) {
      const [owner] = n.repository.nameWithOwner.split("/");
      upsert.run({
        id: n.id, owner, repo: n.repository.name, author: n.author?.login ?? null,
        createdAt: n.createdAt, updatedAt: n.updatedAt, fetchedAt, node: JSON.stringify(n),
      });
    }
  });
  /** The WHERE clause, and its parameters, for the rows a target owns. */
  const targetClause = (t: SyncTarget) => {
    const { owner, repo } = parseTarget(t);
    return repo === null ? { sql: "owner = ?", params: [owner] } : { sql: "(owner = ? AND repo = ?)", params: [owner, repo] };
  };

  const store: PRStore = {
    *scan(target) {
      const p = targetClause(target);
      const scan = db.query<{ id: string; node: string }, string[]>(
        `SELECT id, node FROM prs WHERE ${p.sql} AND id > ? ORDER BY id LIMIT 100`,
      );
      let after = "";
      while (true) {
        const rows = scan.all(...p.params, after);
        if (!rows.length) return;
        after = rows.at(-1)!.id;
        yield rows.map((r) => JSON.parse(r.node) as RawPullRequest);
      }
    },
    replacement(target) {
      db.run("CREATE TEMP TABLE IF NOT EXISTS replacement (id TEXT PRIMARY KEY, node TEXT, fetched TEXT)");
      db.run("DELETE FROM replacement");
      const stage = db.prepare("INSERT OR REPLACE INTO replacement VALUES (?, ?, ?)");
      return {
        write: db.transaction((nodes: RawPullRequest[], fetched: string) => {
          for (const n of nodes) stage.run(n.id, JSON.stringify(n), fetched);
        }),
        finish: db.transaction((coverage: TargetCoverage) => {
          store.resetTarget(target);
          const rows = db.query<{node: string; fetched: string}, []>("SELECT node, fetched FROM replacement");
          for (const row of rows.iterate()) store.write([JSON.parse(row.node)], row.fetched);
          store.saveCoverage(coverage);
          db.run("DELETE FROM replacement");
        }),
      };
    },
    checkpoint(target, job, now) {
      const clear = db.transaction(() => {
        db.query("DELETE FROM sync_pages WHERE target = ?").run(target);
        db.query("DELETE FROM sync_batches WHERE target = ?").run(target);
      });
      const started = db.transaction(() => {
        const prev = db.query<{job: string; started: string}, [string]>(
          "SELECT job, started FROM sync_batches WHERE target = ?",
        ).get(target);
        if (prev?.job === job) return new Date(prev.started);
        clear();
        db.query("INSERT INTO sync_batches VALUES (?, ?, ?)").run(target, job, now.toISOString());
        return now;
      })();
      return {
        started, clear,
        async page<T>(key: string, fetch: () => Promise<T>) {
          const hit = db.query<{response: string}, [string, string]>(
            "SELECT response FROM sync_pages WHERE target = ? AND key = ?",
          ).get(target, key);
          if (hit) return JSON.parse(hit.response) as T;
          const response = await fetch();
          db.query("INSERT OR REPLACE INTO sync_pages VALUES (?, ?, ?)").run(target, key, JSON.stringify(response));
          return response;
        },
      };
    },
    write: (nodes, fetchedAt) => writePage(nodes, fetchedAt),
    read(targets, window) {
      if (!targets.length) return [];
      const parts = targets.map(targetClause);
      const rows = db.query<{ node: string }, string[]>(
        `SELECT node FROM prs WHERE (${parts.map((p) => p.sql).join(" OR ")})
         AND createdAt <= ? AND (createdAt >= ? OR updatedAt >= ?) ORDER BY createdAt, id`,
      ).all(...parts.flatMap((p) => p.params), window.to, window.from, window.from);
      return rows.map((r) => JSON.parse(r.node) as RawPullRequest);
    },
    resetTarget: db.transaction((target: SyncTarget) => {
      const p = targetClause(target);
      db.query(`DELETE FROM prs WHERE ${p.sql}`).run(...p.params);
      db.query("DELETE FROM targets WHERE target = ?").run(target);
    }),
    coverage(target) {
      return db.query<TargetCoverage, [string]>("SELECT * FROM targets WHERE target = ?").get(target) ?? null;
    },
    targets() {
      return db.query<TargetCoverage, []>("SELECT * FROM targets ORDER BY target").all();
    },
    saveCoverage(c) {
      db.query(
        `INSERT INTO targets (target, coveredFrom, updatedFrom, syncedAt, queryVersion, fullFetchSeconds)
         VALUES ($target, $coveredFrom, $updatedFrom, $syncedAt, $queryVersion, $fullFetchSeconds)
         ON CONFLICT (target) DO UPDATE SET coveredFrom = excluded.coveredFrom, updatedFrom = excluded.updatedFrom,
           syncedAt = excluded.syncedAt, queryVersion = excluded.queryVersion, fullFetchSeconds = excluded.fullFetchSeconds`,
      ).run(c);
    },
    close: () => db.close(),
  };
  return store;
}
