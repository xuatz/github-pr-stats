import { expect, test } from "bun:test";
import { aggregate, type PR } from "./aggregate.ts";
import { splitReviewers } from "./team.ts";

// Consumer: main.ts's `--team` reviewer table ("in-team"/"external" column and the
// "Reviews by team ... by others ..." line) and `--json`'s reviewers[].inTeam / reviewLoad.
test("--team splits reviewers and their reviews into team members and others", () => {
  const pr = (number: number, author: string, reviews: [string, PR["reviews"][number]["state"], string][]): PR => ({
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
    reviews: reviews.map(([login, state, submittedAt]) => ({ author: login, isBot: false, state, submittedAt })),
    isDraft: false,
    readyForReviewAt: null,
    mergedBy: null,
    comments: [],
    commentsTruncated: false,
    additions: 30,
    deletions: 10,
    changedFiles: 2,
  });
  const { reviewers } = aggregate([
    // Bob reviews twice on one PR: still one review of that PR.
    pr(1, "alice", [
      ["Bob", "COMMENTED", "2026-11-02T10:00:00Z"],
      ["Bob", "APPROVED", "2026-11-02T12:00:00Z"],
      ["mallory", "APPROVED", "2026-11-02T11:00:00Z"],
    ]),
    pr(2, "alice", [["mallory", "CHANGES_REQUESTED", "2026-11-02T10:00:00Z"]]),
  ], false);

  // The team API and review authors can disagree on login case.
  const { inTeam, load } = splitReviewers(reviewers, ["alice", "bob"]);

  expect(inTeam).toEqual({ Bob: true, mallory: false });
  expect(load).toEqual({ inTeam: 1, external: 2 });
});
