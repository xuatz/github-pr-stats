// Consumer of everything here: the `--html` report (html.ts renders these values).
import { describe, expect, test } from "bun:test";
import type { PR, Review } from "./aggregate.ts";
import { renderHtml } from "../output/html.ts";
import {
  buildReport, reviewerLoad, reviewHourOfDay, reviewPairs, ttfrHistogram,
  weeklySeries,
} from "./report.ts";

// PRs in the shape searchPRs() builds, as in aggregate.test.ts.
let nextNumber = 100;
function pr(author: string, fields: Partial<PR> = {}): PR {
  const number = nextNumber++;
  return {
    id: `PR_kwDOAbc${number}`,
    repo: "web",
    number,
    title: `Change ${number}`,
    url: `https://github.com/acme/web/pull/${number}`,
    author,
    isBot: false,
    state: "OPEN",
    createdAt: "2026-11-02T09:00:00Z",
    mergedAt: null,
    reviewsTruncated: false,
    reviews: [],
    isDraft: false,
    readyForReviewAt: null,
    mergedBy: null,
    comments: [],
    commentsTruncated: false,
    additions: 30,
    deletions: 10,
    changedFiles: 2,
    ...fields,
  };
}

function review(author: string, state: Review["state"], submittedAt: string | null, isBot = false): Review {
  return { author, isBot, state, submittedAt };
}

const reviewersOf = (counts: Record<string, number>) =>
  Object.fromEntries(Object.entries(counts).map(([login, n]) => [
    login, { hoursToFirstReview: Array(n).fill(1), prsReviewed: new Set(Array.from({ length: n }, (_, i) => `${login}-${i}`)) },
  ]));

describe("weeklySeries", () => {
  test("counts opened by creation week and merged by merge week, with each week's median time to first review", () => {
    const series = weeklySeries([
      // Monday 2026-11-02 week: opened as a draft, ready at 13:00, reviewed at 15:00 -> 2h.
      pr("alice", {
        createdAt: "2026-11-02T09:00:00Z", readyForReviewAt: "2026-11-02T13:00:00Z",
        state: "MERGED", mergedAt: "2026-11-16T10:00:00Z", mergedBy: "bob",
        reviews: [review("bob", "APPROVED", "2026-11-02T15:00:00Z")],
      }),
      // Sunday 2026-11-08 is still the 11-02 week; reviewed after 6h.
      pr("bob", {
        createdAt: "2026-11-08T09:00:00Z",
        reviews: [review("carol", "COMMENTED", "2026-11-08T15:00:00Z")],
      }),
    ], false, "2026-11-01", "2026-11-18");

    expect(series).toEqual([
      { week: "2026-10-26", opened: 0, merged: 0, medianHoursToFirstReview: null },
      { week: "2026-11-02", opened: 2, merged: 0, medianHoursToFirstReview: 4 },
      { week: "2026-11-09", opened: 0, merged: 0, medianHoursToFirstReview: null },
      { week: "2026-11-16", opened: 0, merged: 1, medianHoursToFirstReview: null },
    ]);
  });
});

test("ttfrHistogram puts a value on a bin edge in the higher bin", () => {
  expect(ttfrHistogram([0.5, 1, 23.9, 24, 200])).toEqual([
    { label: "<1h", count: 1 },
    { label: "1–4h", count: 1 },
    { label: "4–8h", count: 0 },
    { label: "8–24h", count: 1 },
    { label: "1–3d", count: 1 },
    { label: "3–7d", count: 0 },
    { label: "7d+", count: 1 },
  ]);
});

test("reviewHourOfDay counts only Reviews, in the given time zone", () => {
  const hours = reviewHourOfDay([
    pr("alice", {
      reviews: [
        review("bob", "APPROVED", "2026-11-02T01:30:00Z"), // 10:30 in Tokyo
        review("alice", "COMMENTED", "2026-11-02T02:00:00Z"), // author's own reply
        review("carol", "PENDING", null),
        review("ci[bot]", "COMMENTED", "2026-11-02T03:00:00Z", true),
      ],
    }),
  ], false, "Asia/Tokyo");

  expect(hours[10]).toBe(1);
  expect(hours.reduce((a, b) => a + b, 0)).toBe(1);
});

test("reviewerLoad gives the cumulative share of reviews by the busiest reviewers and the top-5 share", () => {
  const load = reviewerLoad(reviewersOf({ a: 1, b: 4, c: 2, d: 1, e: 1, f: 1 }));

  expect(load.reviewers.map((r) => r.login)).toEqual(["b", "c", "a", "d", "e", "f"]);
  expect(load.total).toBe(10);
  expect(load.cumulative).toEqual([0.4, 0.6, 0.7, 0.8, 0.9, 1]);
  expect(load.top5Share).toBe(0.9);
});

test("reviewPairs counts both directions of a pair and flags it mutual only when each reviewed the other", () => {
  // pairs[author][reviewer], as aggregate() returns it.
  const pairs = reviewPairs({ alice: { bob: 3, carol: 1 }, bob: { alice: 2 } });

  expect(pairs).toEqual([
    { a: "alice", b: "bob", aReviewedB: 2, bReviewedA: 3, mutual: true },
    { a: "alice", b: "carol", aReviewedB: 0, bReviewedA: 1, mutual: false },
  ]);
});

test("headline counts opened, merged and merged-with-no-review PRs and the median time to first review", () => {
  const r = buildReport([
    pr("alice", { repo: "web", state: "MERGED", mergedAt: "2026-11-03T09:00:00Z", mergedBy: "alice" }),
    pr("alice", {
      repo: "api", state: "MERGED", mergedAt: "2026-11-03T09:00:00Z", mergedBy: "bob",
      reviews: [review("bob", "APPROVED", "2026-11-02T10:00:00Z")],
    }),
    pr("bob", { repo: "api", state: "OPEN" }),
  ], {
    scope: "acme", since: "2026-11-01", until: "2026-11-30", includeBots: false,
    now: new Date("2026-12-10T00:00:00Z"), timeZone: "UTC",
  });

  expect(r.headline).toMatchObject({ opened: 3, merged: 2, mergedUnreviewed: 1, medianHoursToFirstReview: 1 });
});

test("the HTML report escapes logins and omits the stale PR list and headline", () => {
  const html = renderHtml(buildReport([
    pr("alice", { createdAt: "2026-10-01T09:00:00Z", reviews: [review("<b>mallory</b>", "APPROVED", "2026-10-02T09:00:00Z")] }),
  ], {
    scope: "acme", since: "2026-10-01", until: "2026-12-10", includeBots: false,
    now: new Date("2026-12-10T00:00:00Z"), timeZone: "UTC",
  }));

  expect(html).not.toContain("Open PRs older than");
  expect(html).not.toContain("Stale open PRs");
  expect(html).toContain("&lt;b&gt;mallory&lt;/b&gt;");
  expect(html).not.toContain("<script");
});

describe("rubber-stamp approvals in the report", () => {
  const opts = {
    scope: "acme", since: "2026-11-01", until: "2026-11-30", includeBots: false,
    now: new Date("2026-12-10T00:00:00Z"), timeZone: "UTC",
  };
  const prs = () => [
    // 51 lines, approved exactly 1h after creation, after a change request: flagged.
    pr("alice", {
      title: "Edge <case>", additions: 51, deletions: 0, changedFiles: 3,
      reviews: [
        review("carol", "CHANGES_REQUESTED", "2026-11-02T09:10:00Z"),
        review("bob", "APPROVED", "2026-11-02T10:00:00Z"),
      ],
    }),
    // Exactly 50 lines, approved in 10 min: not flagged.
    pr("alice", { additions: 50, deletions: 0, reviews: [review("bob", "APPROVED", "2026-11-02T09:10:00Z")] }),
    // Draft approved 30 min after creation (timed from creation): flagged.
    pr("bob", {
      additions: 400, deletions: 100, changedFiles: 9, readyForReviewAt: "2026-11-05T09:00:00Z",
      reviews: [review("carol", "APPROVED", "2026-11-02T09:30:00Z")],
    }),
    // Approved 30 min after ready for review, two days after creation: flagged.
    pr("dave", {
      additions: 200, deletions: 0, changedFiles: 4, readyForReviewAt: "2026-11-04T09:00:00Z",
      reviews: [review("erin", "APPROVED", "2026-11-04T09:30:00Z")],
    }),
    // Only the author and a bot approved: not flagged.
    pr("bob", {
      additions: 400, deletions: 0,
      reviews: [
        review("bob", "APPROVED", "2026-11-02T09:05:00Z"),
        review("renovate", "APPROVED", "2026-11-02T09:05:00Z", true),
      ],
    }),
    // No approval: not flagged.
    pr("bob", { additions: 400, deletions: 0 }),
  ];

  test("buildReport lists PRs whose first approval was a rubber stamp, with the thresholds used", () => {
    const r = buildReport(prs(), opts);
    expect(r.rubberStamp).toEqual({ minLines: 50, maxHours: 1.25 });
    expect(r.rubberStamps.map((p) => [p.author, p.finalLines, p.changedFiles, p.hoursToFirstApproval]))
      .toEqual([["bob", 500, 9, 0.5], ["dave", 200, 4, 0.5], ["alice", 51, 3, 1]]);
  });

  test("buildReport uses the thresholds it is given", () => {
    const r = buildReport(prs(), { ...opts, rubberStamp: { minLines: 100, maxHours: 0.5 } });
    expect(r.rubberStamps.map((p) => p.finalLines)).toEqual([500, 200]);
  });

  test("the HTML has no flagged-PR list: the PRs are only in the report data (--json)", () => {
    const html = renderHtml(buildReport(prs(), opts));
    expect(html).not.toContain('<section id="rubber-stamps">');
    expect(html).toContain("Median 1st approval");
  });
});

describe("freshness", () => {
  test("the HTML header says how fresh the PR store's data is", () => {
    const opts = {
      scope: "acme", since: "2026-11-01", until: "2026-11-30", includeBots: false,
      now: new Date("2026-12-10T00:00:00Z"), timeZone: "UTC",
    };
    expect(renderHtml(buildReport([], opts), undefined, { dataAsOf: "2026-12-09T23:05:00Z" }))
      .toContain("Data as of 2026-12-09 23:05 UTC.");
  });
});

describe("approvers (possible rubber stamps, leading, follow-on) in the report", () => {
  const opts = {
    scope: "acme", since: "2026-11-01", until: "2026-11-30", includeBots: false,
    now: new Date("2026-12-10T00:00:00Z"), timeZone: "UTC",
  };
  // 200 lines: bob's approval 10 min after creation is a rubber stamp; carol leads; dave follows.
  const prs = () => [
    pr("alice", {
      additions: 200, deletions: 0,
      reviews: [
        review("bob", "APPROVED", "2026-11-02T09:10:00Z"),
        review("carol", "APPROVED", "2026-11-02T12:00:00Z"),
        review("<i>dave</i>", "APPROVED", "2026-11-02T13:00:00Z"),
      ],
    }),
  ];
  const section = (html: string) =>
    html.slice(html.indexOf('<section id="approvals">')).split("</section>")[0];

  test("buildReport counts approvals per reviewer with the rubber-stamp thresholds it is given", () => {
    expect(buildReport(prs(), opts).approvers).toEqual({
      bob: { approvals: 1, rubberStamps: 1, leading: 0, followOn: 0 },
      carol: { approvals: 1, rubberStamps: 0, leading: 1, followOn: 0 },
      "<i>dave</i>": { approvals: 1, rubberStamps: 0, leading: 0, followOn: 1 },
    });
    // With maxHours 0.1 (6 min) bob's approval is no longer a rubber stamp, so he leads.
    expect(buildReport(prs(), { ...opts, rubberStamp: { minLines: 50, maxHours: 0.1 } }).approvers).toEqual({
      bob: { approvals: 1, rubberStamps: 0, leading: 1, followOn: 0 },
      carol: { approvals: 1, rubberStamps: 0, leading: 0, followOn: 1 },
      "<i>dave</i>": { approvals: 1, rubberStamps: 0, leading: 0, followOn: 1 },
    });
  });

  test("the HTML section lists approvers, most possible rubber stamps first, as a prompt to look", () => {
    const html = section(renderHtml(buildReport(prs(), opts)));
    expect(html).toContain("Approvers: possible rubber stamps");
    expect(html).toContain("not as a verdict");
    expect(html).toMatch(/<th[^>]*>Possible rubber stamps<\/th>/);
    expect(html).toContain("<th scope=\"col\" class=\"num\">Rubber-stamp %</th>");
    expect(html).toContain(">Leading %</th>");
    const row = (login: string) => html.split("<tr>").find((line) => line.includes(`>${login}<`))!
      .split("</tr>")[0].replace(/<[^>]*>/g, " ").trim().split(/\s+/);
    expect(row("carol")).toEqual(["carol", "1", "0", "0%", "1", "100%", "0", "0%"]);
    expect(row("bob")).toEqual(["bob", "1", "1", "100%", "0", "0%", "0", "0%"]);
    expect(html.indexOf(">bob<")).toBeLessThan(html.indexOf(">carol<"));
    expect(html).toContain("&lt;i&gt;dave&lt;/i&gt;");
    expect(html).not.toContain("<i>dave</i>");
    expect(html).toContain("isn't fetched");
    expect(html).not.toContain(">Team<");
  });

  test("with --team the HTML section marks reviewers in-team or external", () => {
    const html = section(renderHtml(buildReport(prs(), {
      ...opts, team: { slug: "web", inTeam: { bob: false, carol: true, "<i>dave</i>": false } },
    })));
    expect(html).toContain(">Team<");
    expect(html).toContain("in-team");
    expect(html).toContain("external");
  });

  test("the HTML section says None when nothing was approved", () => {
    expect(section(renderHtml(buildReport([pr("alice")], opts)))).toContain("<p>None.</p>");
  });
});

test("reviewer load times each person's first review per PR, including unsolicited reviews", () => {
  const r = buildReport([
    pr("alice", {
      readyForReviewAt: "2026-11-02T11:00:00Z",
      reviews: [
        { ...review("bob", "APPROVED", "2026-11-02T16:00:00Z"), createdAt: "2026-11-02T12:30:00Z" },
        review("carol", "COMMENTED", "2026-11-02T12:00:00Z"),
        review("bob", "CHANGES_REQUESTED", "2026-11-02T13:00:00Z"),
      ],
    }),
    pr("alice", { reviews: [review("bob", "COMMENTED", "2026-11-02T15:00:00Z")] }),
  ], {
    scope: "acme", since: "2026-11-01", until: "2026-11-30", includeBots: false,
    now: new Date("2026-12-01T00:00:00Z"), timeZone: "UTC",
  });
  expect(r.load.reviewers).toEqual([
    { login: "bob", prs: 2, medianTurnaroundHours: 3.75 },
    { login: "carol", prs: 1, medianTurnaroundHours: 1 },
  ]);
});
