import { describe, expect, test } from "bun:test";
import { aggregate, type PR, repoHealth, type Review, sizeStats } from "./aggregate.ts";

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
      S: { prs: 1, hoursToFirstReview: [1], hoursToMerge: [2] },
      M: { prs: 2, hoursToFirstReview: [3, 4], hoursToMerge: [24, 48] },
      L: { prs: 1, hoursToFirstReview: [24], hoursToMerge: [72] },
      XL: { prs: 1, hoursToFirstReview: [], hoursToMerge: [] },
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
