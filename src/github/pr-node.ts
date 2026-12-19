// ---------- the PR search query and its raw nodes ----------
// Pure: no I/O. The PR store keeps each raw node as JSON; toPR() maps one to
// a `PR` when it is read, so per-run choices (the repo label) stay in code.

import { createHash } from "node:crypto";
import type { PR, Review } from "../reports/aggregate.ts";

export const SEARCH_QUERY = `
query ($q: String!, $cursor: String, $first: Int!) {
  rateLimit { cost remaining resetAt }
  search(type: ISSUE, query: $q, first: $first, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        id number title url state createdAt updatedAt mergedAt
        additions deletions changedFiles
        repository { name nameWithOwner }
        author { login __typename }
        reviews(first: 100) {
          totalCount
          nodes { state submittedAt author { login __typename } }
        }
        # Draft-adjusted review timing and the unreviewed-PR split.
        isDraft
        mergedBy { login __typename }
        timelineItems(itemTypes: [READY_FOR_REVIEW_EVENT], first: 1) {
          nodes { ... on ReadyForReviewEvent { createdAt } }
        }
        comments(first: 50) { totalCount nodes { author { login __typename } } }
      }
    }
  }
}`;

/**
 * The version of SEARCH_QUERY the PR store records per sync target. Any edit
 * to the query changes it, and a target stored with another version is
 * resynced, so stored nodes always have the shape below.
 */
export const SEARCH_QUERY_VERSION = createHash("sha256").update(SEARCH_QUERY).digest("hex").slice(0, 12);

// Raw shapes returned by SEARCH_QUERY. Keep these in step with the query.

/** `author { login __typename }`; null when the account has been deleted. */
export type RawActor = { login: string; __typename: string } | null;

export type RawReview = {
  state: Review["state"];
  submittedAt: string | null;
  author: RawActor;
};

export type RawPullRequest = {
  id: string;
  number: number;
  title: string;
  url: string;
  state: PR["state"];
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  repository: { name: string; nameWithOwner: string };
  author: RawActor;
  reviews: { totalCount: number; nodes: RawReview[] };
  // Draft-adjusted review timing and the unreviewed-PR split.
  isDraft: boolean;
  mergedBy: RawActor;
  timelineItems: { nodes: { createdAt: string }[] };
  comments: { totalCount: number; nodes: { author: RawActor }[] };
  additions: number;
  deletions: number;
  changedFiles: number;
};

/** A search hit that is not a PullRequest matches no fragment and comes back as `{}`. */
export type RawSearchNode = RawPullRequest | { id?: undefined } | null;

export type SearchResponse = {
  rateLimit: { cost: number; remaining: number; resetAt: string };
  search: {
    issueCount: number;
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: RawSearchNode[];
  };
};

/** The PRs among a page's hits. */
export const pullRequests = (nodes: RawSearchNode[]): RawPullRequest[] =>
  nodes.filter((n): n is RawPullRequest => !!n?.id);

const isBotActor = (a: RawActor) => !!a && (a.__typename === "Bot" || a.login.endsWith("[bot]"));

/** A stored node as a `PR`; the repo is `owner/name` when `showOwner` (a multi-owner scope). */
export function toPR(n: RawPullRequest, showOwner: boolean): PR {
  return {
    id: n.id,
    repo: showOwner ? n.repository.nameWithOwner : n.repository.name,
    number: n.number,
    title: n.title,
    url: n.url,
    author: n.author?.login ?? null,
    isBot: isBotActor(n.author),
    state: n.state,
    createdAt: n.createdAt,
    mergedAt: n.mergedAt,
    reviewsTruncated: n.reviews.totalCount > n.reviews.nodes.length,
    reviews: n.reviews.nodes.map((r) => ({
      author: r.author?.login ?? null,
      isBot: isBotActor(r.author),
      state: r.state,
      submittedAt: r.submittedAt,
    })),
    isDraft: n.isDraft,
    readyForReviewAt: n.timelineItems.nodes[0]?.createdAt ?? null,
    mergedBy: n.mergedBy?.login ?? null,
    commentsTruncated: n.comments.totalCount > n.comments.nodes.length,
    comments: n.comments.nodes.map((c) => ({
      author: c.author?.login ?? null,
      isBot: isBotActor(c.author),
    })),
    additions: n.additions,
    deletions: n.deletions,
    changedFiles: n.changedFiles,
  };
}
