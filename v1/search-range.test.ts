// Consumer: main.ts's sync search and --my-repos discovery, which split a `created:` (or, for the
// PR store's sync, `updated:`) search while it has >1000 hits.
import { describe, expect, test } from "bun:test";
import {
  createdQualifier, dayWindow, forEachPageInRange, MIN_WINDOW_SECONDS, searchAllInRange, type SearchWindow, splitWindow, windowQualifier,
} from "./search-range.ts";

const seconds = (w: SearchWindow) => (Date.parse(w.to) - Date.parse(w.from)) / 1000 + 1;

/** Split as searchRange() would if every window had >1000 hits, down to the floor. */
function splitAll(w: SearchWindow): SearchWindow[] {
  const halves = splitWindow(w);
  return halves ? [...splitAll(halves[0]), ...splitAll(halves[1])] : [w];
}

describe("dayWindow", () => {
  test("--since starts at 00:00:00Z and --until runs through 23:59:59Z", () => {
    const w = dayWindow("2026-10-01", "2026-10-03");
    expect(w).toEqual({ from: "2026-10-01T00:00:00Z", to: "2026-10-03T23:59:59Z" });
    expect(createdQualifier(w)).toBe("created:2026-10-01T00:00:00Z..2026-10-03T23:59:59Z");
  });
});

describe("splitWindow", () => {
  test("splits one day into its two halves", () => {
    expect(splitWindow(dayWindow("2026-10-01", "2026-10-01"))).toEqual([
      { from: "2026-10-01T00:00:00Z", to: "2026-10-01T11:59:59Z" },
      { from: "2026-10-01T12:00:00Z", to: "2026-10-01T23:59:59Z" },
    ]);
  });

  test("splits at the midpoint, mid-day, when the window spans an odd number of days", () => {
    expect(splitWindow(dayWindow("2026-10-01", "2026-10-03"))).toEqual([
      { from: "2026-10-01T00:00:00Z", to: "2026-10-02T11:59:59Z" },
      { from: "2026-10-02T12:00:00Z", to: "2026-10-03T23:59:59Z" },
    ]);
  });

  test("splits a window that crosses midnight (and a month end) at midnight", () => {
    expect(splitWindow({ from: "2026-10-31T12:00:00Z", to: "2026-11-01T11:59:59Z" })).toEqual([
      { from: "2026-10-31T12:00:00Z", to: "2026-10-31T23:59:59Z" },
      { from: "2026-11-01T00:00:00Z", to: "2026-11-01T11:59:59Z" },
    ]);
  });

  test("stops at the 1-minute floor", () => {
    expect(splitWindow({ from: "2026-10-01T12:00:00Z", to: "2026-10-01T12:00:59Z" })).toBeNull();
    // Two minutes split into two one-minute windows, which split no further.
    expect(splitWindow({ from: "2026-10-01T12:00:00Z", to: "2026-10-01T12:01:59Z" })).toEqual([
      { from: "2026-10-01T12:00:00Z", to: "2026-10-01T12:00:59Z" },
      { from: "2026-10-01T12:01:00Z", to: "2026-10-01T12:01:59Z" },
    ]);
    // An odd number of minutes splits on a whole minute, never into seconds.
    expect(splitWindow({ from: "2026-10-01T12:00:00Z", to: "2026-10-01T12:02:59Z" })).toEqual([
      { from: "2026-10-01T12:00:00Z", to: "2026-10-01T12:00:59Z" },
      { from: "2026-10-01T12:01:00Z", to: "2026-10-01T12:02:59Z" },
    ]);
  });

  test("splitting a day all the way down leaves 1-minute windows with no overlap or gap", () => {
    const day = dayWindow("2026-10-01", "2026-10-01");
    const windows = splitAll(day);

    expect(windows).toHaveLength(24 * 60);
    expect(windows.every((w) => seconds(w) === MIN_WINDOW_SECONDS)).toBe(true);
    expect(windows[0]!.from).toBe(day.from);
    expect(windows.at(-1)!.to).toBe(day.to);
    for (let i = 1; i < windows.length; i++) {
      // Ranges include both ends, so the next window starts one second after the last ends.
      expect(Date.parse(windows[i]!.from) - Date.parse(windows[i - 1]!.to)).toBe(1000);
    }
  });

  test("halves of a multi-day window cover every second exactly once", () => {
    const w = dayWindow("2026-09-01", "2026-11-30");
    const [left, right] = splitWindow(w)!;

    expect(left.from).toBe(w.from);
    expect(right.to).toBe(w.to);
    expect(Date.parse(right.from) - Date.parse(left.to)).toBe(1000);
    expect(seconds(left) + seconds(right)).toBe(seconds(w));
  });
});

describe("windowQualifier", () => {
  test("ranges over created: or updated: with the same timestamps and length, so splitting is shared", () => {
    const [left] = splitWindow(dayWindow("2026-11-01", "2026-12-10"))!;
    expect(windowQualifier("created", left)).toBe(createdQualifier(left));
    expect(windowQualifier("updated", left)).toBe(`updated:${left.from}..${left.to}`);
    expect(windowQualifier("updated", left).length).toBe(createdQualifier(left).length);
  });
});

describe("searchAllInRange", () => {
  test("follows pages, and splits a window while it has >1000 hits", async () => {
    const w = dayWindow("2026-10-01", "2026-10-02");
    const calls: string[] = [];
    const nodes = await searchAllInRange<string>("is:pr author:me", w, async (q, cursor) => {
      calls.push(`${q} ${cursor ?? "-"}`);
      if (q.endsWith(createdQualifier(w))) return { issueCount: 1500, hasNextPage: true, endCursor: "x", nodes: [] };
      if (q.includes("2026-10-01T00:00:00Z")) {
        return cursor
          ? { issueCount: 2, hasNextPage: false, endCursor: null, nodes: ["b"] }
          : { issueCount: 2, hasNextPage: true, endCursor: "c1", nodes: ["a"] };
      }
      return { issueCount: 0, hasNextPage: false, endCursor: null, nodes: [] };
    });
    expect(nodes).toEqual(["a", "b"]);
    expect(calls.length).toBe(4); // whole window, left page 1 + 2, right (empty)
  });
});

describe("forEachPageInRange", () => {
  test("hands over each page as it arrives, over an updated: window", async () => {
    const w = dayWindow("2026-10-01", "2026-10-01");
    const queries: string[] = [];
    const pages: string[][] = [];
    await forEachPageInRange<string>("org:acme is:pr", w, "updated", async (q, cursor) => {
      queries.push(q);
      return cursor
        ? { issueCount: 3, hasNextPage: false, endCursor: null, nodes: ["c"] }
        : { issueCount: 3, hasNextPage: true, endCursor: "c1", nodes: ["a", "b"] };
    }, (nodes) => pages.push(nodes));
    expect(pages).toEqual([["a", "b"], ["c"]]);
    expect(queries[0]).toBe(`org:acme is:pr updated:${w.from}..${w.to}`);
  });
});
