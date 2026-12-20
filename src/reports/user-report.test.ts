// Consumer: main.ts's `--user <login>` personal report (console, --html, --json),
// and the full report (#31), which builds one per person with buildUserReport().
import { describe, expect, test } from "bun:test";
import type { PR, Review } from "./aggregate.ts";
import { renderCardHtml, renderUserHtml } from "../output/html.ts";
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
  includeBots: false, now: new Date("2026-12-10T12:00:00Z"), timeZone: "UTC",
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
        reviews: [{ ...review("alice", "APPROVED", "2026-11-02T15:00:00Z"), createdAt: "2026-11-02T14:00:00Z" }],
      }),
      pr("carol", {
        createdAt: "2026-11-04T09:00:00Z",
        reviews: [review("alice", "COMMENTED", "2026-11-04T19:00:00Z")],
      }),
    ]);
    expect(r.reviews.prs.map((p) => [p.author, p.turnaroundHours, p.startEvent])).toEqual([
      ["bob", 1, "ready for review"],
      ["carol", 10, "created"],
    ]);
    expect(r.reviews.medianTurnaroundHours).toBe(5.5);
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
    expect(r.reviews.leadingShare).toBe(0);
    expect(renderUserHtml(r)).toContain("Possible rubber stamps");
  });

  test("leading and follow-on percentages include possible rubber stamps in the total", () => {
    const r = build([
      pr("bob", { additions: 200, reviews: [review("alice", "APPROVED", "2026-11-02T09:30:00Z")] }),
      pr("bob", { reviews: [review("alice", "APPROVED", "2026-11-03T09:00:00Z")] }),
      pr("carol", {
        reviews: [
          review("dave", "APPROVED", "2026-11-03T09:00:00Z"),
          review("alice", "APPROVED", "2026-11-04T09:00:00Z"),
        ],
      }),
    ]);
    expect([r.reviews.leadingApprovals, r.reviews.followOnApprovals]).toEqual([1, 1]);
    const html = renderUserHtml(r);
    expect(html).toContain("1 of 3 (33%)");
    expect(html).toContain("(leading)");
    expect(html).toContain("(follow-on)");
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
        ["bun", "run", "stats", "--org", "acme", "--user", "alice", ...extra],
        { cwd: `${import.meta.dir}/../..`, env: { ...process.env, GITHUB_TOKEN: "unused" } },
      );
      expect(out.exitCode).toBe(1);
      expect(out.stderr.toString()).toContain(`--user can't be combined with ${extra[0]}`);
      expect(out.stdout.toString()).toContain("--user <login>");
    });
  }
});

// Consumer: the person page and --user HTML highlight cards.
describe("personal review recap", () => {
  test("the card shows only the next two eligible reviewers, sharing medals for ties", () => {
    const r = build(Array.from({ length: 4 }, (_, i) => pr("alice", {
      reviews: ["dan", "bob", ...(i < 3 ? ["carol"] : []), ...(i < 2 ? ["eve"] : [])]
        .map(login => review(login, "COMMENTED", "2026-11-02T10:00:00Z")),
    })));
    const card = renderCardHtml(r).replace(/<[^>]+>/g, "");
    expect(card).toContain("bob (tied with 1 more)");
    expect(card).toContain("🥇 dan · 4 PRs");
    expect(card).toContain("🥉 carol · 3 PRs");
    expect(card).not.toContain("eve · 2 PRs");
  });

  test("fastest uses each reviewer's first review per PR and requires five distinct PRs", () => {
    const opened = Array.from({ length: 6 }, (_, i) => pr("alice", {
      readyForReviewAt: "2026-11-03T10:00:00Z",
      reviews: [
        review("bot[bot]", "APPROVED", "2026-11-03T10:01:00Z", true),
        review("bob", "COMMENTED", "2026-11-03T12:00:00Z"),
        ...(i < 5 ? [
          review("carol", "APPROVED", "2026-11-04T12:00:00Z"),
          review(i === 1 ? "Carol" : "carol", "COMMENTED", i < 3 ? "2026-11-03T10:15:00Z" : "2026-11-04T10:00:00Z"),
        ] : []),
        ...(i < 4 ? [
          review("dan", "COMMENTED", "2026-11-03T10:02:00Z"),
          review("dan", "APPROVED", "2026-11-03T10:03:00Z"),
        ] : []),
      ],
    }));
    const r = build([...opened, opened[0]], { includeBots: true });
    expect(r.recap.mvp).toMatchObject({ login: "bob", received: 6 });
    expect(r.recap.fastest).toMatchObject({ login: "carol", medianHours: 0.25, received: 5 });
    const html = renderUserHtml(r);
    expect(html).toContain("Reviewed 6 of your 6 PRs (100%). You waited a median of 2.0h for their first review.");
    expect(html).toContain("Reviewed 5 of your 6 PRs (83%). You waited a median of 15 min for their first review.");
  });

  test("Speed demon prioritizes frequent reviewers when their PR counts stand apart", () => {
    const report = (bob: number, carol: number) => build(Array.from({ length: 215 }, (_, i) => pr("alice", {
      reviews: [
        ...(i < 6 ? [review("dan", "APPROVED", "2026-11-02T09:07:00Z")] : []),
        ...(i < carol ? [review("carol", "COMMENTED", "2026-11-02T09:15:00Z")] : []),
        ...(i < bob ? [review("bob", "APPROVED", "2026-11-02T10:00:00Z")] : []),
      ],
    })));

    const frequent = report(75, 62).recap.fastest;
    expect(frequent).toMatchObject({ login: "carol", received: 62 });
    expect(frequent?.runnersUp.map(p => p.login)).toEqual(["bob"]);
    const similar = report(12, 10);
    expect(similar.recap.fastest).toMatchObject({ login: "dan", received: 6 });
    expect(renderCardHtml(similar)).toContain("carol · 15 min median");
  });

  test("the strongest partnership maximizes the smaller count, including reviews of older PRs", () => {
    const pair = (login: string, received: number, given: number) => [
      ...Array.from({ length: received }, () => pr("alice", {
        reviews: [review(login, "APPROVED", "2026-11-02T11:00:00Z")],
      })),
      ...Array.from({ length: given }, () => pr(login, {
        createdAt: "2026-10-30T10:00:00Z",
        reviews: [review("alice", "COMMENTED", "2026-11-02T11:00:00Z"), review("alice", "APPROVED", "2026-11-03T10:00:00Z")],
      })),
    ];
    const r = build([...pair("bob", 10, 2), ...pair("carol", 3, 4)]);
    expect(r.recap.soulmate).toMatchObject({ login: "carol", given: 4, received: 3 });
    expect(renderCardHtml(r)).toContain("bob · 2 of theirs, 10 of yours");
  });

  test("rescues require the first human review in range after strictly more than a day of waiting", () => {
    const mine = review("alice", "APPROVED", "2026-11-03T10:00:00Z");
    const r = build([
      pr("bob", { reviews: [review("ci[bot]", "COMMENTED", "2026-11-02T09:01:00Z", true), mine] }),
      pr("bob", { createdAt: "2026-11-02T05:00:00Z", reviews: [mine] }),
      pr("bob", { readyForReviewAt: "2026-11-02T10:00:00Z", reviews: [mine] }),
      pr("carol", { repo: "api", reviews: [mine, review("dan", "COMMENTED", "2026-11-02T14:00:00Z")] }),
      pr("carol", { createdAt: "2026-10-20T10:00:00Z", reviews: [review("alice", "COMMENTED", "2026-10-30T12:00:00Z"), mine] }),
      pr("deps[bot]", { repo: "docs", isBot: true, reviews: [mine] }),
      pr("eve", { reviews: [review("alice", "COMMENTED", "2026-12-02T12:00:00Z")] }),
    ], { includeBots: true });
    expect(r.recap).toMatchObject({ rescues: 2, authors: 2, repos: 2 });
    const card = renderCardHtml(r).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(card).toContain(
      "To the rescue 2 PRs You stepped in when these PRs had been waiting more than 24 hours " +
      "for a first human review, excluding weekends. The median wait was 27.0h.",
    );
  });

  test("the rescue card skips local weekends for the cutoff, median and three longest waits", () => {
    const waited = (start: string, end: string) => pr("bob", {
      createdAt: start, reviews: [review("alice", "APPROVED", end)],
    });
    // In Tokyo the weekend runs from Friday 15:00 UTC to Sunday 15:00 UTC.
    const short = waited("2026-11-05T12:00:00Z", "2026-11-07T12:00:00Z"); // 27h
    const across = waited("2026-11-05T09:00:00Z", "2026-11-09T00:00:00Z"); // 39h
    const longest = waited("2026-11-09T00:00:00Z", "2026-11-10T18:00:00Z"); // 42h
    const saturday = waited("2026-11-07T08:00:00Z", "2026-11-09T23:00:00Z"); // 32h
    const below = waited("2026-11-06T10:00:00Z", "2026-11-09T05:00:00Z"); // 19h
    const card = renderCardHtml(build([short, across, longest, saturday, below], { timeZone: "Asia/Tokyo" }));
    expect(card.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")).toContain("To the rescue 4 PRs");
    expect(card).toContain("The median wait was 35.5h.");
    expect([...card.matchAll(/href="([^"]+)">web#\d+<\/a> · ([\d.]+h)/g)].map(m => m.slice(1))).toEqual([
      [longest.url, "42.0h"], [across.url, "39.0h"], [saturday.url, "32.0h"],
    ]);
  });

  test("personal JSON keeps multi-record PRs even when the profile has no highlights", () => {
    const hit = pr("alice", { title: "Fix <header> & footer", state: "MERGED", mergedAt: "2026-11-12T09:00:00Z",
      reviews: [
        review("bob", "COMMENTED", "2026-11-02T10:00:00Z"),
        review("bob", "APPROVED", "2026-11-03T10:00:00Z"),
        review("carol", "APPROVED", "2026-11-04T10:00:00Z"),
      ],
    });
    const r = build([hit, pr("alice")]);
    expect(r.recap.stories).toEqual([
      expect.objectContaining({ url: hit.url, reviewers: 2, reviews: 3, hoursToMerge: 240 }),
    ]);
    expect(renderUserHtml(r)).not.toContain("Your review recap");
  });

  test("first on the scene shows the share of all reviewed PRs and the median wait only where you were first", () => {
    const r = build([
      pr("bob", { reviews: [review("alice", "COMMENTED", "2026-11-02T09:10:00Z")] }),
      pr("bob", { reviews: [review("dan", "COMMENTED", "2026-11-02T10:00:00Z"), review("alice", "APPROVED", "2026-11-03T10:00:00Z")] }),
      // Changes requested before the range, approved in it: raised the bar, but not a first review in range.
      pr("carol", { createdAt: "2026-10-28T09:00:00Z", reviews: [
        review("alice", "CHANGES_REQUESTED", "2026-10-30T10:00:00Z"), review("alice", "APPROVED", "2026-11-03T10:00:00Z"),
      ] }),
      pr("carol", { reviews: [
        review("alice", "APPROVED", "2026-11-03T10:00:00Z"), review("alice", "CHANGES_REQUESTED", "2026-11-04T10:00:00Z"),
      ] }),
      pr("dan", { readyForReviewAt: "2026-11-03T09:30:00Z", reviews: [
        { ...review("alice", "CHANGES_REQUESTED", "2026-11-03T10:00:00Z"), createdAt: "2026-11-03T09:40:00Z" },
      ] }),
    ]);
    expect(r.recap).toMatchObject({ reviewed: 5, firstReviews: 3, raisedTheBar: 1 });
    const html = renderUserHtml(r);
    expect(html).toContain("3 PRs (60%)");
    expect(html).toContain("On those PRs, authors waited a median of 30 min.");
    expect(html).toContain("Raised the bar");
  });

  test("the profile and shareable card highlight only the comeback among merged PR records", () => {
    const merged = (createdAt: string, mergedAt: string, reviews: Review[], fields: Partial<PR> = {}) =>
      pr("alice", { createdAt, mergedAt, state: "MERGED", reviews, ...fields });
    const ok = (at: string) => review("bob", "APPROVED", at);
    const comeback = merged("2026-11-02T09:00:00Z", "2026-11-03T09:00:00Z", [
      review("bob", "CHANGES_REQUESTED", "2026-11-02T10:00:00Z"),
      review("bob", "CHANGES_REQUESTED", "2026-11-02T12:00:00Z"), ok("2026-11-02T14:00:00Z"),
    ], { title: "Fix <header> & footer" });
    const heavy = merged("2026-11-04T09:00:00Z", "2026-11-04T19:00:00Z", [ok("2026-11-04T10:00:00Z")],
      { additions: 900, deletions: 100 });
    const quick = merged("2026-11-05T09:00:00Z", "2026-11-05T09:30:00Z", [ok("2026-11-05T09:10:00Z")]);
    const unreviewed = merged("2026-11-06T09:00:00Z", "2026-11-06T09:01:00Z", []);

    const r = build([comeback, heavy, quick, unreviewed]);
    for (const html of [renderUserHtml(r).split('<section id="reviews">')[0], renderCardHtml(r)]) {
      expect(html).toContain("Comeback");
      expect(html).toContain(comeback.url);
      expect(html).toContain("Merged after 2 change requests. Fix &lt;header&gt; &amp; footer");
      expect(html).not.toMatch(/PR hall of fame|Most reviews|Heavyweight|Speedrun|Code footprint/);
    }
    expect(r.recap.stories).toContainEqual(expect.objectContaining({ url: heavy.url, lines: 1000 }));
    expect(r.recap.stories).toContainEqual(expect.objectContaining({ url: quick.url, speedrunHours: 0.5 }));
    // Two reviewed merges are too few for a speedrun to mean anything.
    expect(build([comeback, quick, unreviewed]).recap.stories.some(p => p.speedrunHours !== undefined)).toBe(false);
  });

  test("rhythm facts use the chosen time zone", () => {
    // Thursday 15:00 UTC is Friday midnight in Tokyo.
    const prs = Array.from({ length: 10 }, () => pr("alice", { createdAt: "2026-11-05T15:00:00Z" }));
    expect(build(prs).recap.rhythm).toMatchObject({
      favouriteDay: { day: "Thursday", share: 1 }, timeOfDay: { kind: "day", peakHour: 15 },
    });
    expect(build(prs, { timeZone: "Asia/Tokyo" }).recap.rhythm).toMatchObject({
      favouriteDay: { day: "Friday", share: 1 }, timeOfDay: { kind: "night", share: 1 },
    });
  });

  test("a streak runs over weekends but breaks on a quiet working day, and the busiest month needs three months", () => {
    const days = ["2026-09-15", "2026-10-15", "2026-11-05", "2026-11-06", "2026-11-09", "2026-11-10", "2026-11-11",
      "2026-11-13", "2026-11-13"];
    const prs = days.map((d) => pr("alice", { createdAt: `${d}T09:00:00Z` }));
    const { rhythm } = build(prs, { since: "2026-09-01" }).recap;
    expect(rhythm.streak).toEqual({ days: 5, from: "2026-11-05", to: "2026-11-11" });
    expect(rhythm.busiestMonth).toEqual({ month: "2026-11", prs: 7 });
    expect(build(prs.slice(2)).recap.rhythm.busiestMonth).toBeNull();
  });

  test("the card leads with a persona from the strongest pattern and names the time zone", () => {
    // Reviews across five repos would also make an Explorer; the review ratio wins.
    const reviewed = Array.from({ length: 10 }, (_, i) => pr(`dev${i}`, {
      repo: `repo${i % 5}`, reviews: [review("alice", "APPROVED", "2026-11-03T10:00:00Z")],
    }));
    const r = build([...reviewed, pr("alice")], { timeZone: "Asia/Tokyo" });
    expect(r.recap.persona).toMatchObject({ title: "The Guardian", reason: "You reviewed 10 PRs for every one you opened." });
    const card = renderCardHtml(r);
    expect(card.split("</header>")[0]).toContain("The Guardian");
    expect(card).toContain("Times in Asia/Tokyo.");
  });

  test("secret admirer counts PRs approved by someone never asked, leaving out PRs with a team request", () => {
    const request = (login: string, removed = false) => ({ login, isBot: false, at: "2026-11-02T09:01:00Z", removed });
    const approved = (...logins: string[]) => logins.map((l) => review(l, "APPROVED", "2026-11-02T12:00:00Z"));
    const r = build([
      pr("alice", { requests: { events: [request("bob")], outstanding: [] }, reviews: approved("bob", "carol", "dan") }),
      pr("alice", { requests: { events: [request("bob")], outstanding: [] }, reviews: approved("bob", "carol", "carol") }),
      // A request later removed still asked them.
      pr("alice", { requests: { events: [request("dan"), request("dan", true)], outstanding: [] }, reviews: approved("dan") }),
      // Any member of a requested team may have been asked, and a PR without request history can't tell.
      pr("alice", { requests: { events: [], outstanding: [], teamRequested: true }, reviews: approved("dan", "eve") }),
      pr("alice", { reviews: approved("dan", "eve") }),
    ]);
    expect(r.recap.secretAdmirer).toEqual({ login: "carol", approved: 2, tied: 0, runnersUp: [] });
    expect(renderUserHtml(r)).toContain("Approved 2 of your PRs without being asked to review them");
  });

  test("a single routine review doesn't get an award", () => {
    const r = build([pr("alice", { reviews: [review("bob", "APPROVED", "2026-11-02T10:00:00Z")] })]);
    expect(renderUserHtml(r)).not.toContain("Your review recap");
  });
});

describe("comparison with the previous period", () => {
  // 2026-11-01..2026-11-30 is 30 days, so the previous period is 2026-10-02..2026-10-31.
  const before = [
    pr("alice", { createdAt: "2026-10-10T09:00:00Z", additions: 90, deletions: 10,
      reviews: [review("bob", "APPROVED", "2026-10-10T13:00:00Z")] }),
    pr("carol", { createdAt: "2026-10-12T09:00:00Z", reviews: [review("alice", "APPROVED", "2026-10-12T10:00:00Z")] }),
    // The day before the previous period: frank isn't a friend from then.
    pr("frank", { createdAt: "2026-10-01T09:00:00Z", reviews: [review("alice", "APPROVED", "2026-10-01T10:00:00Z")] }),
  ];
  const now = [
    pr("alice", { additions: 30, deletions: 10, reviews: [
      review("bob", "APPROVED", "2026-11-02T10:00:00Z"), review("dan", "COMMENTED", "2026-11-02T11:00:00Z"),
    ] }),
    pr("eve", { repo: "api", reviews: [review("alice", "APPROVED", "2026-11-03T10:00:00Z")] }),
    pr("frank", { reviews: [review("alice", "APPROVED", "2026-11-03T10:00:00Z")] }),
  ];

  test("names new collaborators and repos, and how the person's numbers moved", () => {
    const { recap } = build(now, { previous: [...before, ...now] });
    expect(recap.newFriends).toEqual(["dan", "eve", "frank"]);
    expect(recap.changes).toEqual({
      since: "2026-10-02", until: "2026-10-31",
      medianLines: { now: 40, before: 100 },
      medianHoursToFirstReview: { now: 1, before: 4 },
      authorsReviewed: { now: 2, before: 1 },
      reposReviewed: { now: 2, before: 1 },
      collaborators: { now: 4, before: 2 },
      newRepos: ["api"],
    });
    expect(renderUserHtml(build(now, { previous: [...before, ...now] }))).toContain("Down from 100 lines.");
  });

  test("is left out when the store doesn't cover the previous period", () => {
    const { recap } = build(now, { previous: null });
    expect(recap).toMatchObject({ newFriends: null, changes: null });
    expect(renderUserHtml(build(now))).not.toContain("Since the previous period");
  });

  test("the card shows only what improved; the page shows every change", () => {
    // Slower first reviews than before: true on the page, left off the shareable card.
    const slower = [pr("alice", { createdAt: "2026-10-10T09:00:00Z", reviews: [review("bob", "APPROVED", "2026-10-10T09:30:00Z")] })];
    const r = build(now, { previous: [...slower, ...now] });
    expect(renderUserHtml(r)).toContain("Time to first review");
    const card = renderCardHtml(r);
    expect(card).not.toContain("Time to first review");
    expect(card).toContain("New repositories");
  });
});

test("personal turnaround shows timed PR counts and fastest repositories first", () => {
  const { reviews } = build([
    pr("bob", { reviews: [review("alice", "APPROVED", "2026-11-02T17:00:00Z")] }),
    pr("bob", { reviews: [review("alice", "COMMENTED", "2026-11-02T13:00:00Z")] }),
    pr("bob", { repo: "api", reviews: [review("alice", "COMMENTED", "2026-11-02T11:00:00Z")] }),
    pr("bob", {
      createdAt: "2026-10-20T09:00:00Z",
      reviews: [
        review("alice", "COMMENTED", "2026-10-21T09:00:00Z"),
        review("alice", "APPROVED", "2026-11-02T09:00:00Z"),
      ],
    }),
  ]);
  expect(reviews.timedPRs).toBe(3);
  expect(reviews.medianTurnaroundHours).toBe(4);
  expect(reviews.turnaroundByRepo).toEqual([
    { repo: "api", timedPRs: 1, medianTurnaroundHours: 2 },
    { repo: "web", timedPRs: 2, medianTurnaroundHours: 6 },
  ]);
});

describe("personal HTML report", () => {
  test("keeps both summaries above the collapsed PR lists, even for reviews without a turnaround", () => {
    const html = renderUserHtml(build([
      pr("alice", { title: "Add pagination" }),
      pr("bob", {
        title: "Fix search", createdAt: "2026-10-20T09:00:00Z",
        reviews: [
          review("alice", "COMMENTED", "2026-10-21T09:00:00Z"),
          review("alice", "APPROVED", "2026-11-02T09:00:00Z"),
        ],
      }),
    ]));
    const [summary, lists] = html.split('<section id="pr-details">');
    expect(summary).toContain("<dt>PRs reviewed</dt><dd>1</dd>");
    expect(summary).toContain("<dt>PRs opened</dt><dd>1</dd>");
    expect(summary).not.toContain("starts reviewing, by repository");
    const [created, reviewed] = lists.split("</details>");
    expect(created).toContain("<details><summary>PRs created (1)</summary>");
    expect(created).toContain("Add pagination");
    expect(reviewed).toContain("<details><summary>Reviews by PR (1)</summary>");
    expect(reviewed).toContain("Fix search");
    expect(reviewed).toContain("first review before range");
  });

  test("shows well-sampled repositories by default, and the rest behind Show all", () => {
    // One fast PR in each of three repos, and five slower PRs in "subgraph".
    const quick = ["tvm-web", "cosmo", "galileo"].map((repo) =>
      pr("bob", { repo, reviews: [review("alice", "APPROVED", "2026-11-02T09:30:00Z")] }));
    const sampled = Array.from({ length: 5 }, () =>
      pr("bob", { repo: "subgraph", reviews: [review("alice", "APPROVED", "2026-11-02T15:00:00Z")] }));
    const html = renderUserHtml(build([...quick, ...sampled]));
    const rows = html.split('<tbody>').find((b) => b.includes("subgraph"))!.split("</tbody>")[0].split("</tr>");
    expect(rows[0]).toMatch(/^<tr><th scope="row">.*subgraph/);
    expect(rows.slice(1, 4).every((row) => row.startsWith('<tr class="more">'))).toBe(true);
    expect(html).toContain("Show all 4 repositories");
  });

  test("without a well-sampled repository, shows the ten fastest", () => {
    const prs = Array.from({ length: 11 }, (_, i) => pr("bob", {
      repo: `service-${i}`,
      reviews: [review("alice", "APPROVED", `2026-11-02T${10 + i}:00:00Z`)],
    }));
    expect(renderUserHtml(build(prs.slice(0, 10)))).not.toContain("Show all 10 repositories");
    const html = renderUserHtml(build(prs));
    expect(html).toContain("Show all 11 repositories");
    expect(html).toContain('<tr class="more"><th scope="row">service-10</th>');
  });
});
