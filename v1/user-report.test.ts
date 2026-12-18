// Consumer: main.ts's `--user <login>` personal report (console, --html, --json),
// and the full report (#31), which builds one per person with buildUserReport().
import { describe, expect, test } from "bun:test";
import type { PR, Review } from "./aggregate.ts";
import { renderUserHtml } from "./html.ts";
import { buildUserReport, describeScope, type UserReportOptions } from "./user-report.ts";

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

const opts: UserReportOptions = {
  login: "alice", org: "acme", since: "2026-11-01", until: "2026-11-30", scope: "all repos in acme",
  includeBots: false, now: new Date("2026-12-10T12:00:00Z"),
};
const build = (prs: PR[], o: Partial<UserReportOptions> = {}) => buildUserReport(prs, { ...opts, ...o });

describe("authored PRs", () => {
  test("only the user's PRs created in the range count, with the team report's merged rule", () => {
    const r = build([
      pr("alice", { createdAt: "2026-10-31T23:59:59Z" }), // before the range
      pr("alice", {
        createdAt: "2026-11-01T00:00:00Z", state: "MERGED", mergedAt: "2026-12-05T00:00:00Z",
        reviews: [review("bob", "APPROVED", "2026-11-01T03:00:00Z")],
      }),
      pr("alice", { createdAt: "2026-11-30T23:59:59Z", state: "CLOSED" }),
      pr("alice", { createdAt: "2026-12-01T00:00:00Z" }), // after the range
      pr("bob", { createdAt: "2026-11-10T00:00:00Z" }),
    ]);
    expect(r.authored.opened).toBe(2);
    expect(r.authored.merged).toBe(1); // merged after --until still counts: merged so far
    expect(r.authored.medianHoursToFirstReview).toBe(3);
    expect(r.authored.prs.map((p) => [p.createdAt, p.state, p.hoursToFirstReview, p.finalLines])).toEqual([
      ["2026-11-01T00:00:00Z", "merged", 3, 40],
      ["2026-11-30T23:59:59Z", "closed", null, 40],
    ]);
  });

  test("the login is matched case-insensitively", () => {
    expect(build([pr("Alice")]).authored.opened).toBe(1);
  });

  test("the PR-level rubber-stamp flag can show on the user's own PRs", () => {
    const r = build([
      pr("alice", { additions: 200, reviews: [review("bob", "APPROVED", "2026-11-02T09:30:00Z")] }),
    ]);
    expect(r.authored.prs[0].possibleRubberStamp).toBe(true);
  });
});

describe("submitted reviews", () => {
  test("reviews count by submittedAt, including one in the range on a PR created before it", () => {
    const r = build([
      pr("bob", {
        createdAt: "2026-09-15T09:00:00Z",
        reviews: [review("alice", "APPROVED", "2026-11-03T09:00:00Z")],
      }),
      // Created in the range, but reviewed after it.
      pr("carol", {
        createdAt: "2026-11-20T09:00:00Z",
        reviews: [review("alice", "COMMENTED", "2026-12-02T09:00:00Z")],
      }),
    ]);
    expect(r.reviews.prsReviewed).toBe(1);
    expect(r.reviews.prs[0].author).toBe("bob");
    expect(r.reviews.byState).toEqual({ approved: 1, changesRequested: 0, commented: 0, dismissed: 0 });
  });

  test("a review on the user's own PR is not a Review", () => {
    const r = build([
      pr("alice", { reviews: [review("alice", "COMMENTED", "2026-11-03T09:00:00Z")] }),
    ]);
    expect(r.reviews.prsReviewed).toBe(0);
    expect(r.reviews.byState.commented).toBe(0);
  });

  test("turnaround runs from ready for review or from creation, and records which", () => {
    const r = build([
      pr("bob", {
        createdAt: "2026-11-02T09:00:00Z", readyForReviewAt: "2026-11-02T13:00:00Z",
        reviews: [review("alice", "APPROVED", "2026-11-02T15:00:00Z")],
      }),
      pr("carol", {
        createdAt: "2026-11-04T09:00:00Z",
        reviews: [review("alice", "COMMENTED", "2026-11-04T19:00:00Z")],
      }),
    ]);
    expect(r.reviews.prs.map((p) => [p.author, p.turnaroundHours, p.startEvent])).toEqual([
      ["bob", 2, "ready for review"],
      ["carol", 10, "created"],
    ]);
    expect(r.reviews.medianTurnaroundHours).toBe(6);
  });

  test("several reviews on one PR all count in the totals, but only the first gives turnaround", () => {
    const r = build([
      pr("bob", {
        reviews: [
          review("alice", "APPROVED", "2026-11-03T09:00:00Z"),
          review("alice", "CHANGES_REQUESTED", "2026-11-02T11:00:00Z"),
          review("alice", "COMMENTED", "2026-11-02T10:00:00Z"),
        ],
      }),
    ]);
    expect(r.reviews.prsReviewed).toBe(1);
    expect(r.reviews.byState).toEqual({ approved: 1, changesRequested: 1, commented: 1, dismissed: 0 });
    expect(r.reviews.prs[0].states).toEqual(["COMMENTED", "CHANGES_REQUESTED", "APPROVED"]);
    expect(r.reviews.prs[0].turnaroundHours).toBe(1);
  });

  test("a first review before the range gives no turnaround, but later reviews still count", () => {
    const r = build([
      pr("bob", {
        createdAt: "2026-10-20T09:00:00Z",
        reviews: [
          review("alice", "COMMENTED", "2026-10-21T09:00:00Z"),
          review("alice", "APPROVED", "2026-11-02T09:00:00Z"),
        ],
      }),
    ]);
    expect(r.reviews.byState.approved).toBe(1);
    expect(r.reviews.byState.commented).toBe(0);
    expect(r.reviews.prs[0]).toMatchObject({ turnaroundHours: null, startEvent: null });
    expect(r.reviews.medianTurnaroundHours).toBeNull();
  });

  test("counts the user's possible rubber-stamp approvals", () => {
    // 200 lines approved after 30 minutes: a rubber stamp by the thresholds.
    const prs = [pr("bob", { additions: 200, reviews: [review("alice", "APPROVED", "2026-11-02T09:30:00Z")] })];
    const r = build(prs);
    expect(r.reviews.byState.approved).toBe(1);
    expect(r.reviews.rubberStampApprovals).toBe(1);
    expect(r.reviews.leadingApprovals).toBe(0);
    expect(r.reviews.followOnApprovals).toBe(0);
    expect(renderUserHtml(r)).toContain("Possible rubber stamps");
  });

  test("leading and follow-on approvals in the range", () => {
    const r = build([
      pr("bob", { reviews: [review("alice", "APPROVED", "2026-11-03T09:00:00Z")] }),
      pr("carol", {
        reviews: [
          review("dave", "APPROVED", "2026-11-03T09:00:00Z"),
          review("alice", "APPROVED", "2026-11-04T09:00:00Z"),
        ],
      }),
    ]);
    expect([r.reviews.leadingApprovals, r.reviews.followOnApprovals]).toEqual([1, 1]);
  });

  test("dismissed reviews are counted on their own", () => {
    const r = build([pr("bob", { reviews: [review("alice", "DISMISSED", "2026-11-03T09:00:00Z")] })]);
    expect(r.reviews.byState.dismissed).toBe(1);
  });

  test("bot-authored PRs and duplicates are handled as in the team report", () => {
    const botPR = pr("dependabot[bot]", {
      isBot: true, reviews: [review("alice", "APPROVED", "2026-11-03T09:00:00Z")],
    });
    const human = pr("bob", { reviews: [review("alice", "APPROVED", "2026-11-03T09:00:00Z")] });
    expect(build([botPR, human, human]).reviews.prsReviewed).toBe(1);
    expect(build([botPR, human], { includeBots: true }).reviews.prsReviewed).toBe(2);
  });
});

describe("empty state and header", () => {
  test("no activity gives empty sections and 'No matching activity' in the HTML", () => {
    const r = build([pr("bob")]);
    expect(r.authored).toEqual({ opened: 0, merged: 0, medianHoursToFirstReview: null, prs: [] });
    expect(r.reviews.prsReviewed).toBe(0);
    expect(r.reviews.medianTurnaroundHours).toBeNull();
    const html = renderUserHtml(r);
    expect(html.match(/No matching activity/g)?.length).toBe(2);
    expect(html).not.toContain("<table");
  });

  test("the HTML header shows the login, range and scope, escaped", () => {
    const html = renderUserHtml(build([], { login: "<alice>", scope: describeScope({
      org: "acme", repos: ["web", "api"], excludeRepos: [],
    }) }));
    expect(html).toContain("PR report for &lt;alice&gt;");
    expect(html).toContain("2026-11-01 to 2026-11-30");
    expect(html).toContain("acme: web, api");
  });

  test("the HTML header says how fresh the PR store's data is", () => {
    expect(renderUserHtml(build([]), { dataAsOf: "2026-12-11T09:14:30Z" })).toContain("Data as of 2026-12-11 09:14 UTC.");
    expect(renderUserHtml(build([]))).not.toContain("Data as of");
  });

  test("describeScope", () => {
    expect(describeScope({ org: "acme", repos: [], excludeRepos: ["sandbox"] }))
      .toBe("all repos in acme, excluding sandbox");
  });
});

describe("--user flag conflicts", () => {
  for (const extra of [["--team", "core"], ["--author", "bob"], ["--exclude-author", "bob"]]) {
    test(`--user with ${extra[0]} exits with an error and the help text`, () => {
      // Validation runs before the token is read, so this never reaches GitHub.
      const out = Bun.spawnSync(
        ["bun", "main.ts", "--org", "acme", "--user", "alice", ...extra],
        { cwd: import.meta.dir, env: { ...process.env, GITHUB_TOKEN: "unused" } },
      );
      expect(out.exitCode).toBe(1);
      expect(out.stderr.toString()).toContain(`--user can't be combined with ${extra[0]}`);
      expect(out.stdout.toString()).toContain("--user <login>");
    });
  }
});
