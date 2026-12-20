// Consumer: main.ts, which maps the raw GraphQL nodes read from the PR store to `PR`s.
import { describe, expect, test } from "bun:test";
import { SEARCH_QUERY, SEARCH_QUERY_VERSION, toPR } from "./pr-node.ts";
import { rawPR } from "./test-fixtures.ts";

describe("toPR", () => {
  test("maps a raw node to a PR, naming the repo by its name in a one-owner scope", () => {
    expect(toPR(rawPR(), false)).toEqual({
      id: "PR_1", repo: "web", number: 7, title: "Add thing", url: "https://github.com/acme/web/pull/7",
      author: "alice", isBot: false, state: "MERGED", createdAt: "2026-10-01T10:00:00Z",
      mergedAt: "2026-10-02T10:00:00Z", reviewsTruncated: false,
      reviews: [{ author: "bob", isBot: false, state: "APPROVED", submittedAt: "2026-10-01T12:00:00Z" }],
      isDraft: false, readyForReviewAt: null, mergedBy: "alice", commentsTruncated: false, comments: [],
      additions: 10, deletions: 2, changedFiles: 1,
    });
  });

  test("owner/name in a multi-owner scope", () => {
    expect(toPR(rawPR(), true).repo).toBe("acme/web");
  });

  test("detects bots by type or [bot] suffix, and survives deleted accounts", () => {
    const pr = toPR(rawPR({
      author: { login: "renovate", __typename: "Bot" },
      reviews: { totalCount: 3, nodes: [{ state: "COMMENTED", submittedAt: null, author: { login: "ci[bot]", __typename: "User" } }] },
      comments: { totalCount: 1, nodes: [{ author: null }] },
      mergedBy: null,
      timelineItems: { nodes: [{ createdAt: "2026-10-01T11:00:00Z" }] },
    }), false);
    expect(pr.isBot).toBe(true);
    expect(pr.reviews[0].isBot).toBe(true);
    expect(pr.reviewsTruncated).toBe(true);
    expect(pr.comments).toEqual([{ author: null, isBot: false }]);
    expect(pr.mergedBy).toBeNull();
    expect(pr.readyForReviewAt).toBe("2026-10-01T11:00:00Z");
  });

  test("notes a team request, whose members can't be told apart, and keeps people's requests", () => {
    const team: { __typename: string; login?: string } = { __typename: "Team" };
    const bob = { __typename: "User", login: "bob" };
    const node = (requestEvents: { __typename: "ReviewRequestedEvent"; createdAt: string; requestedReviewer: typeof bob | typeof team }[]) =>
      toPR(rawPR({
        reviewRequests: { totalCount: 1, nodes: [{ requestedReviewer: bob }] },
        requestEvents: { pageInfo: { hasNextPage: false }, nodes: requestEvents },
      }), false).requests;
    const at = "2026-10-01T10:05:00Z";
    expect(node([{ __typename: "ReviewRequestedEvent", createdAt: at, requestedReviewer: team }])).toEqual({
      teamRequested: true, outstanding: [{ login: "bob", isBot: false }], events: [],
    });
    expect(node([{ __typename: "ReviewRequestedEvent", createdAt: at, requestedReviewer: bob }])?.teamRequested).toBe(false);
  });
});

describe("SEARCH_QUERY_VERSION", () => {
  test("is a short hash of the query, and the query fetches updatedAt for the store", () => {
    expect(SEARCH_QUERY_VERSION).toMatch(/^[0-9a-f]{12}$/);
    expect(SEARCH_QUERY).toContain("updatedAt");
  });
});
