import { describe, expect, test } from "bun:test";
import { aggregate, type PR, type Review } from "./aggregate.ts";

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
      hoursToFirstReview: [4],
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
});
