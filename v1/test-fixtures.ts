// Shared test data: not a test file itself.
import type { RawPullRequest } from "./pr-node.ts";

/** A raw search node as SEARCH_QUERY returns it, merged PR acme/web#7 by alice, approved by bob. */
export function rawPR(over: Partial<RawPullRequest> = {}): RawPullRequest {
  return {
    id: "PR_1", number: 7, title: "Add thing", url: "https://github.com/acme/web/pull/7",
    state: "MERGED", createdAt: "2026-10-01T10:00:00Z", updatedAt: "2026-10-03T09:00:00Z",
    mergedAt: "2026-10-02T10:00:00Z",
    repository: { name: "web", nameWithOwner: "acme/web" },
    author: { login: "alice", __typename: "User" },
    reviews: { totalCount: 1, nodes: [{ state: "APPROVED", submittedAt: "2026-10-01T12:00:00Z", author: { login: "bob", __typename: "User" } }] },
    isDraft: false,
    mergedBy: { login: "alice", __typename: "User" },
    timelineItems: { nodes: [] },
    comments: { totalCount: 0, nodes: [] },
    additions: 10, deletions: 2, changedFiles: 1,
    ...over,
  };
}
