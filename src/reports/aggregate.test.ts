import { describe, expect, test } from "bun:test";
import {
  aggregate, approverStats, classifyApprovals, firstApproval, followOnShare, hoursToFirstApproval, isRubberStamp,
  type PR, repoHealth, type Review, rubberStampPRs, rubberStampShare, sizeStats, sortedApprovers,
} from "./aggregate.ts";

// PRs in the shape searchPRs() builds and `--json` dumps under "prs".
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

describe("aggregate", () => {
  test("author stats count opened, merged and open PRs with hours to merge", () => {
    const { authors } = aggregate([
      pr("alice", {
        state: "MERGED",
        mergedAt: "2026-11-03T09:00:00Z",
        mergedBy: "alice",
        reviews: [review("bob", "APPROVED", "2026-11-02T13:00:00Z")],
      }),
      pr("alice", { state: "OPEN" }),
      pr("alice", { state: "CLOSED" }),
    ], false);

    expect(authors.alice).toEqual({
      opened: 3,
      merged: 1,
      open: 1,
      noReview: 2,
      unreviewed: { commented: 0, selfMerged: 0, mergedByOther: 0, draft: 0, open: 1, closed: 1 },
      hoursToFirstReview: [4],
      hoursToFirstReviewFromCreated: [4],
      hoursToMerge: [24],
    });
  });

  test("an author's replies to review comments are not reviews", () => {
    // GitHub records an author's reply in a review thread as a COMMENTED review.
    const { authors, reviewers, pairs } = aggregate([
      pr("alice", { reviews: [review("alice", "COMMENTED", "2026-11-02T10:00:00Z")] }),
    ], false);

    expect(authors.alice.noReview).toBe(1);
    expect(authors.alice.hoursToFirstReview).toEqual([]);
    expect(reviewers).toEqual({});
    expect(pairs).toEqual({});
  });

  test("PENDING reviews are not counted", () => {
    // A review started but not submitted has state PENDING and no submittedAt.
    const { authors, reviewers } = aggregate([
      pr("alice", { reviews: [review("bob", "PENDING", null)] }),
    ], false);

    expect(authors.alice.noReview).toBe(1);
    expect(reviewers).toEqual({});
  });

  test("bot PRs and bot reviews are dropped by default", () => {
    const { authors, reviewers, pairs } = aggregate([
      pr("dependabot", {
        isBot: true,
        reviews: [review("bob", "APPROVED", "2026-11-02T10:00:00Z")],
      }),
      pr("alice", {
        reviews: [review("copilot-pull-request-reviewer", "COMMENTED", "2026-11-02T09:05:00Z", true)],
      }),
    ], false);

    expect(Object.keys(authors)).toEqual(["alice"]);
    expect(authors.alice.noReview).toBe(1);
    expect(reviewers).toEqual({});
    expect(pairs).toEqual({});
  });

  test("--include-bots keeps bot PRs and bot reviews", () => {
    const { authors, reviewers, pairs } = aggregate([
      pr("dependabot", {
        isBot: true,
        reviews: [review("bob", "APPROVED", "2026-11-02T10:00:00Z")],
      }),
      pr("alice", {
        reviews: [review("copilot-pull-request-reviewer", "COMMENTED", "2026-11-02T09:05:00Z", true)],
      }),
    ], true);

    expect(Object.keys(authors).sort()).toEqual(["alice", "dependabot"]);
    expect(Object.keys(reviewers).sort()).toEqual(["bob", "copilot-pull-request-reviewer"]);
    expect(pairs).toEqual({
      dependabot: { bob: 1 },
      alice: { "copilot-pull-request-reviewer": 1 },
    });
  });

  test("a reviewer's repeated reviews on one PR count it once", () => {
    // bob comments, alice pushes, bob approves, alice pushes again, bob re-approves.
    const { reviewers, pairs } = aggregate([
      pr("alice", {
        reviews: [
          review("bob", "COMMENTED", "2026-11-02T11:00:00Z"),
          review("bob", "APPROVED", "2026-11-02T15:00:00Z"),
          review("bob", "APPROVED", "2026-11-03T10:00:00Z"),
        ],
      }),
    ], false);

    const bob = reviewers.bob;
    expect(bob.prsReviewed.size).toBe(1);
    expect(bob.approved.size).toBe(1);
    expect(bob.commented.size).toBe(1);
    expect(bob.changesRequested.size).toBe(0);
    // response time is from bob's first review only
    expect(bob.hoursToFirstReview).toEqual([2]);
    expect(pairs).toEqual({ alice: { bob: 1 } });
  });

  test("first-review time uses the earliest review by someone other than the author", () => {
    // Reviews arrive out of order; alice's own reply comes before anyone else's review.
    const { authors, reviewers } = aggregate([
      pr("alice", {
        reviews: [
          review("bob", "APPROVED", "2026-11-02T14:00:00Z"),
          review("alice", "COMMENTED", "2026-11-02T10:00:00Z"),
          review("carol", "CHANGES_REQUESTED", "2026-11-02T12:00:00Z"),
        ],
      }),
    ], false);

    expect(authors.alice.hoursToFirstReview).toEqual([3]);
    expect(reviewers.carol.hoursToFirstReview).toEqual([3]);
    expect(reviewers.bob.hoursToFirstReview).toEqual([5]);
  });

  test("pairs count how many of an author's PRs each reviewer reviewed", () => {
    const { reviewers, pairs } = aggregate([
      pr("alice", { reviews: [review("bob", "APPROVED", "2026-11-02T10:00:00Z")] }),
      pr("alice", {
        reviews: [
          review("bob", "CHANGES_REQUESTED", "2026-11-02T10:00:00Z"),
          review("carol", "APPROVED", "2026-11-02T11:00:00Z"),
        ],
      }),
      pr("dave", { reviews: [review("bob", "APPROVED", "2026-11-02T10:00:00Z")] }),
    ], false);

    expect(pairs).toEqual({
      alice: { bob: 2, carol: 1 },
      dave: { bob: 1 },
    });
    expect(reviewers.bob.prsReviewed.size).toBe(3);
    expect(reviewers.bob.approved.size).toBe(2);
    expect(reviewers.bob.changesRequested.size).toBe(1);
  });

  test("first-review time starts when a draft PR was marked ready for review", () => {
    // Opened as a draft on Monday, marked ready Wednesday 09:00, reviewed 2h later.
    const { authors, reviewers } = aggregate([
      pr("alice", {
        createdAt: "2026-11-02T09:00:00Z",
        readyForReviewAt: "2026-11-04T09:00:00Z",
        reviews: [review("bob", "APPROVED", "2026-11-04T11:00:00Z")],
      }),
    ], false);

    expect(authors.alice.hoursToFirstReview).toEqual([2]);
    expect(reviewers.bob.hoursToFirstReview).toEqual([2]);
    // the creation-based figure is kept alongside, for --json
    expect(authors.alice.hoursToFirstReviewFromCreated).toEqual([50]);
  });

  test("a review given while the PR was still a draft is timed from creation", () => {
    // carol reviews the draft early; bob reviews after it is marked ready.
    const { authors, reviewers } = aggregate([
      pr("alice", {
        createdAt: "2026-11-02T09:00:00Z",
        readyForReviewAt: "2026-11-04T09:00:00Z",
        reviews: [
          review("carol", "COMMENTED", "2026-11-03T09:00:00Z"),
          review("bob", "APPROVED", "2026-11-04T10:00:00Z"),
        ],
      }),
    ], false);

    expect(authors.alice.hoursToFirstReview).toEqual([24]);
    expect(reviewers.carol.hoursToFirstReview).toEqual([24]);
    expect(reviewers.bob.hoursToFirstReview).toEqual([1]);
  });

  test("unreviewed PRs are split by comments from others, then by how they ended", () => {
    const merged = { state: "MERGED", mergedAt: "2026-11-03T09:00:00Z" } as const;
    const { authors } = aggregate([
      // bob discussed it in the PR conversation; alice then merged it herself
      pr("alice", {
        ...merged,
        mergedBy: "alice",
        comments: [{ author: "bob", isBot: false }, { author: "alice", isBot: false }],
      }),
      // only alice and a deploy-preview bot commented, and alice merged it
      pr("alice", {
        ...merged,
        mergedBy: "alice",
        comments: [{ author: "vercel", isBot: true }, { author: "alice", isBot: false }],
      }),
      pr("alice", { ...merged, mergedBy: "carol" }),
      pr("alice", { state: "OPEN", isDraft: true }),
      pr("alice", { state: "OPEN" }),
      pr("alice", { state: "CLOSED" }),
    ], false);

    expect(authors.alice.noReview).toBe(6);
    expect(authors.alice.unreviewed).toEqual({
      commented: 1, selfMerged: 1, mergedByOther: 1, draft: 1, open: 1, closed: 1,
    });
  });
});

// Sizes as the search API returns them: additions and deletions add up to lines changed.
const lines = (additions: number, deletions = 0) => ({ additions, deletions });

describe("sizeStats", () => {
  // Consumer: the "Review and merge time by PR size" table and the bucket ranges in README.md.
  test("buckets PRs by additions + deletions at the documented edges", () => {
    const merged = (n: number, d: number, reviewedAt: string, mergedAt: string) =>
      pr("alice", {
        ...lines(n, d),
        state: "MERGED",
        mergedAt,
        reviews: [
          review("alice", "COMMENTED", "2026-11-02T09:30:00Z"),
          review("bob", "APPROVED", reviewedAt),
        ],
      });
    const { buckets } = sizeStats([
      merged(40, 10, "2026-11-02T10:00:00Z", "2026-11-02T11:00:00Z"), // 50 -> S
      merged(41, 10, "2026-11-02T12:00:00Z", "2026-11-03T09:00:00Z"), // 51 -> M
      merged(200, 50, "2026-11-02T13:00:00Z", "2026-11-04T09:00:00Z"), // 250 -> M
      merged(900, 100, "2026-11-03T09:00:00Z", "2026-11-05T09:00:00Z"), // 1000 -> L
      pr("alice", { ...lines(1001) }), // 1001 -> XL, open and unreviewed
    ], false);

    expect(buckets).toEqual({
      S: { prs: 1, hoursToFirstReview: [1], hoursToFirstApproval: [1], hoursToMerge: [2] },
      M: { prs: 2, hoursToFirstReview: [3, 4], hoursToFirstApproval: [3, 4], hoursToMerge: [24, 48] },
      L: { prs: 1, hoursToFirstReview: [24], hoursToFirstApproval: [24], hoursToMerge: [72] },
      XL: { prs: 1, hoursToFirstReview: [], hoursToFirstApproval: [], hoursToMerge: [] },
    });
  });

  test("first-review time starts when a draft PR was marked ready for review", () => {
    // Opened as a draft on Monday, marked ready Wednesday 09:00, reviewed 2h later.
    const { buckets } = sizeStats([
      pr("alice", {
        ...lines(30, 10),
        createdAt: "2026-11-02T09:00:00Z",
        readyForReviewAt: "2026-11-04T09:00:00Z",
        reviews: [review("bob", "APPROVED", "2026-11-04T11:00:00Z")],
      }),
    ], false);

    expect(buckets.S.hoursToFirstReview).toEqual([2]);
  });

  test("buckets count approved PRs with their time to first approval", () => {
    const { buckets } = sizeStats([
      pr("alice", {
        ...lines(30, 10),
        reviews: [
          review("bob", "COMMENTED", "2026-11-02T10:00:00Z"),
          review("bob", "APPROVED", "2026-11-02T14:00:00Z"),
        ],
      }),
      pr("alice", { ...lines(30, 10), reviews: [review("bob", "CHANGES_REQUESTED", "2026-11-02T10:00:00Z")] }),
      pr("alice", { ...lines(30, 10) }),
    ], false);

    expect(buckets.S.prs).toBe(3);
    expect(buckets.S.hoursToFirstReview).toEqual([1, 1]);
    expect(buckets.S.hoursToFirstApproval).toEqual([5]);
  });

  // Consumer: the "PR size by author" table.
  test("median lines changed per author, without bot PRs by default", () => {
    const { authors } = sizeStats([
      pr("alice", lines(10, 2)),
      pr("alice", lines(100, 20)),
      pr("alice", lines(300, 0)),
      pr("bob", lines(5, 5)),
      pr("bob", lines(15, 5)),
      pr("dependabot", { ...lines(4000, 3000), isBot: true }),
    ], false);

    expect(authors).toEqual({
      alice: { prs: 3, medianLines: 120 },
      bob: { prs: 2, medianLines: 15 },
    });
  });
});

// Consumers: the by-size table, the rubber-stamp list, and the follow-on approvals table (#29).
describe("time to first approval", () => {
  test("approved after ready for review: timed from ready for review", () => {
    const p = pr("alice", {
      createdAt: "2026-11-02T09:00:00Z",
      readyForReviewAt: "2026-11-04T09:00:00Z",
      reviews: [review("bob", "APPROVED", "2026-11-04T12:00:00Z")],
    });
    expect(hoursToFirstApproval(p, false)).toBe(3);
  });

  test("approved while still a draft: timed from creation", () => {
    const p = pr("alice", {
      createdAt: "2026-11-02T09:00:00Z",
      readyForReviewAt: "2026-11-04T09:00:00Z",
      reviews: [review("bob", "APPROVED", "2026-11-03T09:00:00Z")],
    });
    expect(hoursToFirstApproval(p, false)).toBe(24);
  });

  test("a change request or comment before the approval doesn't stop the clock", () => {
    const p = pr("alice", {
      reviews: [
        review("carol", "APPROVED", "2026-11-02T15:00:00Z"),
        review("bob", "CHANGES_REQUESTED", "2026-11-02T10:00:00Z"),
        review("dave", "COMMENTED", "2026-11-02T11:00:00Z"),
        review("bob", "APPROVED", "2026-11-02T13:00:00Z"),
      ],
    });
    expect(firstApproval(p, false)?.author).toBe("bob");
    expect(hoursToFirstApproval(p, false)).toBe(4);
  });

  test("approvals by the author or a bot are ignored; a bot counts with includeBots", () => {
    const p = pr("alice", {
      reviews: [
        review("alice", "APPROVED", "2026-11-02T09:10:00Z"),
        review("renovate", "APPROVED", "2026-11-02T09:20:00Z", true),
        review("bob", "APPROVED", "2026-11-02T11:00:00Z"),
      ],
    });
    expect(hoursToFirstApproval(p, false)).toBe(2);
    expect(firstApproval(p, true)?.author).toBe("renovate");
  });

  test("a PR with no approval has none", () => {
    const p = pr("alice", { reviews: [review("bob", "CHANGES_REQUESTED", "2026-11-02T10:00:00Z")] });
    expect(firstApproval(p, false)).toBeNull();
    expect(hoursToFirstApproval(p, false)).toBeNull();
  });
});

describe("rubber-stamp approvals", () => {
  // Opened ready at 09:00; approved by bob at `at`.
  const approvedAt = (size: number, at: string, fields: Partial<PR> = {}) =>
    pr("alice", { ...lines(size), reviews: [review("bob", "APPROVED", at)], ...fields });

  test("more than 50 lines and within 1h: exactly 50 lines is not, exactly 1h is", () => {
    const cases: [number, string, boolean][] = [
      [51, "2026-11-02T10:00:00Z", true], // exactly 1h
      [50, "2026-11-02T09:30:00Z", false], // exactly 50 lines
      [51, "2026-11-02T10:00:01Z", false], // just over 1h
      [5000, "2026-11-02T09:05:00Z", true],
    ];
    for (const [size, at, flagged] of cases) {
      const p = approvedAt(size, at);
      expect(isRubberStamp(p, firstApproval(p, false)!)).toBe(flagged);
    }
  });

  test("thresholds can be changed", () => {
    const p = approvedAt(120, "2026-11-02T10:30:00Z"); // 1.5h
    expect(isRubberStamp(p, p.reviews[0])).toBe(false);
    expect(isRubberStamp(p, p.reviews[0], { minLines: 50, maxHours: 2 })).toBe(true);
    expect(isRubberStamp(p, p.reviews[0], { minLines: 120, maxHours: 2 })).toBe(false);
  });

  test("timed from ready for review, or from creation if approved as a draft", () => {
    // Draft for two days, approved 30 min after ready for review: flagged.
    const afterReady = approvedAt(300, "2026-11-04T09:30:00Z", { readyForReviewAt: "2026-11-04T09:00:00Z" });
    // Approved while still a draft, 20 min after creation: flagged.
    const asDraft = approvedAt(300, "2026-11-02T09:20:00Z", { readyForReviewAt: "2026-11-04T09:00:00Z" });
    // Approved as a draft a day after creation: not flagged.
    const lateDraft = approvedAt(300, "2026-11-03T09:00:00Z", { readyForReviewAt: "2026-11-04T09:00:00Z" });
    // Same size, so the quicker approval comes first.
    expect(rubberStampPRs([afterReady, asDraft, lateDraft], false).map((p) => [p.number, p.hoursToFirstApproval]))
      .toEqual([[asDraft.number, 1 / 3], [afterReady.number, 0.5]]);
  });

  test("lists PRs whose first approval was a rubber stamp, largest first, with no approver", () => {
    const small = approvedAt(40, "2026-11-02T09:10:00Z");
    const big = pr("alice", {
      ...lines(800, 200), changedFiles: 14, title: "Big change",
      reviews: [
        review("carol", "CHANGES_REQUESTED", "2026-11-02T09:05:00Z"),
        review("bob", "APPROVED", "2026-11-02T09:30:00Z"),
      ],
    });
    const medium = approvedAt(120, "2026-11-02T09:45:00Z");
    // First approval was slow; a later quick-looking one doesn't matter.
    const slow = pr("alice", {
      ...lines(500),
      reviews: [review("bob", "APPROVED", "2026-11-02T15:00:00Z"), review("carol", "APPROVED", "2026-11-02T16:00:00Z")],
    });
    // Only the author and a bot approved quickly.
    const selfAndBot = pr("alice", {
      ...lines(500),
      reviews: [
        review("alice", "APPROVED", "2026-11-02T09:05:00Z"),
        review("renovate", "APPROVED", "2026-11-02T09:06:00Z", true),
      ],
    });
    const unapproved = pr("alice", { ...lines(500) });

    const flagged = rubberStampPRs([small, big, medium, slow, selfAndBot, unapproved], false);
    expect(flagged).toEqual([
      {
        repo: "web", number: big.number, title: "Big change", url: big.url, author: "alice",
        finalLines: 1000, changedFiles: 14, hoursToFirstApproval: 0.5,
      },
      {
        repo: "web", number: medium.number, title: medium.title, url: medium.url, author: "alice",
        finalLines: 120, changedFiles: 2, hoursToFirstApproval: 0.75,
      },
    ]);
    expect(rubberStampPRs([selfAndBot], true).map((p) => p.number)).toEqual([selfAndBot.number]);
  });
});

describe("leading vs follow-on approvals", () => {
  // Opened ready at 09:00 with 200 lines: an approval within 1h is a rubber stamp.
  const approved = (reviews: Review[], fields: Partial<PR> = {}) =>
    pr("alice", { additions: 200, deletions: 0, reviews, ...fields });
  const kinds = (p: PR, includeBots = false) =>
    classifyApprovals(p, includeBots).map(({ approval, kind }) => [approval.author, kind]);

  test("a single approval is leading", () => {
    expect(kinds(approved([review("bob", "APPROVED", "2026-11-02T12:00:00Z")])))
      .toEqual([["bob", "leading"]]);
  });

  test("two approvals are leading then follow-on, in submittedAt order", () => {
    // Listed out of order: sorting is by submittedAt, not by position.
    expect(kinds(approved([
      review("carol", "APPROVED", "2026-11-02T15:00:00Z"),
      review("bob", "APPROVED", "2026-11-02T12:00:00Z"),
    ]))).toEqual([["bob", "leading"], ["carol", "follow-on"]]);
  });

  test("a rubber stamp then an approval are rubber stamp then leading", () => {
    expect(kinds(approved([
      review("bob", "APPROVED", "2026-11-02T09:10:00Z"),
      review("carol", "APPROVED", "2026-11-02T12:00:00Z"),
    ]))).toEqual([["bob", "rubber-stamp"], ["carol", "leading"]]);
  });

  test("a rubber stamp, an approval, then an approval are rubber stamp, leading, follow-on", () => {
    expect(kinds(approved([
      review("bob", "APPROVED", "2026-11-02T09:10:00Z"),
      review("carol", "APPROVED", "2026-11-02T12:00:00Z"),
      review("dave", "APPROVED", "2026-11-02T13:00:00Z"),
    ]))).toEqual([["bob", "rubber-stamp"], ["carol", "leading"], ["dave", "follow-on"]]);
  });

  test("a rubber stamp is checked wherever it falls: after a leading approval it is still a rubber stamp", () => {
    // 30 lines: under the size threshold, so nothing is a rubber stamp.
    expect(kinds(approved([
      review("bob", "APPROVED", "2026-11-02T09:10:00Z"),
      review("carol", "APPROVED", "2026-11-02T09:20:00Z"),
    ], { additions: 30 }))).toEqual([["bob", "leading"], ["carol", "follow-on"]]);
    // Same timing on 200 lines: both are rubber stamps, so there is no leading approval.
    expect(kinds(approved([
      review("bob", "APPROVED", "2026-11-02T09:10:00Z"),
      review("carol", "APPROVED", "2026-11-02T09:20:00Z"),
    ]))).toEqual([["bob", "rubber-stamp"], ["carol", "rubber-stamp"]]);
  });

  test("one person approving twice counts only their first approval", () => {
    // bob's quick first approval is a rubber stamp; his later one is ignored, so carol leads.
    expect(kinds(approved([
      review("bob", "APPROVED", "2026-11-02T09:10:00Z"),
      review("bob", "APPROVED", "2026-11-02T12:00:00Z"),
      review("carol", "APPROVED", "2026-11-02T13:00:00Z"),
    ]))).toEqual([["bob", "rubber-stamp"], ["carol", "leading"]]);
    expect(approverStats([approved([
      review("bob", "APPROVED", "2026-11-02T12:00:00Z"),
      review("bob", "APPROVED", "2026-11-02T14:00:00Z"),
    ])], false)).toEqual({ bob: { approvals: 1, rubberStamps: 0, leading: 1, followOn: 0 } });
  });

  test("a dismissed approval is ignored, as are comments and change requests", () => {
    expect(kinds(approved([
      review("bob", "DISMISSED", "2026-11-02T12:00:00Z"),
      review("erin", "CHANGES_REQUESTED", "2026-11-02T12:30:00Z"),
      review("frank", "COMMENTED", "2026-11-02T12:45:00Z"),
      review("carol", "APPROVED", "2026-11-02T13:00:00Z"),
    ]))).toEqual([["carol", "leading"]]);
  });

  test("approvals by the author or a bot are ignored; a bot counts with includeBots", () => {
    const p = approved([
      review("alice", "APPROVED", "2026-11-02T11:00:00Z"),
      review("renovate", "APPROVED", "2026-11-02T12:00:00Z", true),
      review("carol", "APPROVED", "2026-11-02T13:00:00Z"),
    ]);
    expect(kinds(p)).toEqual([["carol", "leading"]]);
    expect(kinds(p, true)).toEqual([["renovate", "leading"], ["carol", "follow-on"]]);
  });

  test("the rubber-stamp thresholds it is given decide what is a rubber stamp", () => {
    // Approved 1.5h after ready for review: not a rubber stamp by default, one with maxHours 2.
    const p = approved([
      review("bob", "APPROVED", "2026-11-02T10:30:00Z"),
      review("carol", "APPROVED", "2026-11-02T13:00:00Z"),
    ]);
    expect(kinds(p)).toEqual([["bob", "leading"], ["carol", "follow-on"]]);
    expect(classifyApprovals(p, false, { minLines: 50, maxHours: 2 }).map((a) => a.kind))
      .toEqual(["rubber-stamp", "leading"]);
  });

  test("approverStats counts each reviewer's possible rubber stamps, leading and follow-on approvals", () => {
    const approvers = approverStats([
      approved([review("bob", "APPROVED", "2026-11-02T09:10:00Z"), review("carol", "APPROVED", "2026-11-02T12:00:00Z")]),
      approved([review("carol", "APPROVED", "2026-11-02T12:00:00Z"), review("bob", "APPROVED", "2026-11-02T13:00:00Z")]),
      approved([review("dave", "APPROVED", "2026-11-02T12:00:00Z"), review("bob", "APPROVED", "2026-11-02T13:00:00Z")]),
      // A bot PR is not counted by default.
      pr("renovate[bot]", { isBot: true, reviews: [review("bob", "APPROVED", "2026-11-02T12:00:00Z")] }),
    ], false);
    expect(approvers).toEqual({
      bob: { approvals: 3, rubberStamps: 1, leading: 0, followOn: 2 },
      carol: { approvals: 2, rubberStamps: 0, leading: 2, followOn: 0 },
      dave: { approvals: 1, rubberStamps: 0, leading: 1, followOn: 0 },
    });
    expect(rubberStampShare(approvers.bob)).toBe(1 / 3);
    expect(rubberStampShare(approvers.carol)).toBe(0);
    // Follow-on % is out of leading plus follow-on, so rubber stamps don't dilute it.
    expect(followOnShare(approvers.bob)).toBe(1);
    expect(followOnShare(approvers.carol)).toBe(0);
    expect(followOnShare({ approvals: 2, rubberStamps: 2, leading: 0, followOn: 0 })).toBeNull();
  });

  test("sortedApprovers puts the most possible rubber stamps first, then most approvals, then login", () => {
    expect(sortedApprovers({
      amy: { approvals: 9, rubberStamps: 1, leading: 8, followOn: 0 },
      bob: { approvals: 3, rubberStamps: 3, leading: 0, followOn: 0 },
      cat: { approvals: 5, rubberStamps: 1, leading: 4, followOn: 0 },
      dan: { approvals: 5, rubberStamps: 1, leading: 4, followOn: 0 },
    }).map(([login]) => login)).toEqual(["bob", "amy", "cat", "dan"]);
  });
});

describe("repoHealth", () => {
  const inRepo = (repo: string, reviewers: string[], state: PR["state"] = "MERGED") =>
    pr("alice", {
      repo,
      state,
      mergedAt: state === "MERGED" ? "2026-11-03T09:00:00Z" : null,
      reviews: reviewers.map((r) => review(r, "APPROVED", "2026-11-02T12:00:00Z")),
    });
  const times = (n: number, make: () => PR) => Array.from({ length: n }, make);

  // Consumer: the "Repo review health" table and `repos` in --json.
  test("flags a repo when more than half of its merged PRs are unreviewed PRs", () => {
    const repos = repoHealth([
      // 3 of 5 merged unreviewed (an author's own reply is not a review); the open PR doesn't count
      ...times(2, () => inRepo("api", [])),
      pr("alice", {
        repo: "api", state: "MERGED", mergedAt: "2026-11-03T09:00:00Z",
        reviews: [review("alice", "COMMENTED", "2026-11-02T10:00:00Z")],
      }),
      ...times(2, () => inRepo("api", ["bob"])),
      inRepo("api", [], "OPEN"),
      // exactly half: not flagged
      ...times(3, () => inRepo("web", [])),
      ...times(3, () => inRepo("web", ["bob", "carol", "dave"])),
      // all unreviewed but under MIN_PRS_FOR_FLAGS merged PRs: not flagged
      ...times(4, () => inRepo("sandbox", [])),
    ], false);

    expect(repos.api).toEqual({
      prs: 6,
      merged: 5,
      mergedUnreviewed: 3,
      reviewedPRs: 2,
      reviewers: { bob: 2 },
      topReviewer: { login: "bob", prs: 2, share: 1 },
      flags: ["mostly-unreviewed"],
    });
    expect(repos.web.flags).toEqual([]);
    expect(repos.sandbox.flags).toEqual([]);
  });

  test("flags a repo when one reviewer has more than half of its reviews", () => {
    const repos = repoHealth([
      // bob 4 of 7 reviews
      ...times(2, () => inRepo("api", ["bob", "carol"])),
      ...times(2, () => inRepo("api", ["bob"])),
      inRepo("api", ["dave"]),
      // bob exactly 3 of 6: not flagged
      ...times(2, () => inRepo("web", ["bob", "carol"])),
      inRepo("web", ["bob"]),
      inRepo("web", ["dave"]),
      inRepo("web", ["erin"]),
    ], false);

    expect(repos.api.topReviewer).toEqual({ login: "bob", prs: 4, share: 4 / 7 });
    expect(repos.api.flags).toEqual(["top-reviewer-majority"]);
    expect(repos.web.flags).toEqual([]);
  });

  test("flags a repo whose reviews come from only one or two people", () => {
    const repos = repoHealth([
      // two reviewers, evenly split: few-reviewers only
      ...times(3, () => inRepo("api", ["bob"])),
      ...times(3, () => inRepo("api", ["carol"])),
      // one reviewer on every PR: both reviewer flags
      ...times(5, () => inRepo("infra", ["bob"])),
      // one reviewer but under MIN_PRS_FOR_FLAGS reviewed PRs: not flagged
      ...times(4, () => inRepo("sandbox", ["bob"])),
    ], false);

    expect(repos.api.flags).toEqual(["few-reviewers"]);
    expect(repos.infra.flags).toEqual(["top-reviewer-majority", "few-reviewers"]);
    expect(repos.sandbox.flags).toEqual([]);
  });
});
