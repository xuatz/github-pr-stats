import type { GraphQL } from "../github/github.ts";
import { REQUEST_FIELDS, REVIEW_FIELDS, type RawPullRequest } from "../github/pr-node.ts";
import { fetchWithRetry } from "../github/retry.ts";
import type { PRStore, SyncTarget } from "./store.ts";

// Legacy reviews have no IDs. Replace the connection together with its request
// history so a changed review list cannot attach timestamps to the wrong people.
const QUERY = `
query ($ids: [ID!]!) {
  rateLimit { cost remaining resetAt }
  nodes(ids: $ids) {
    ... on PullRequest {
      id
      ${REVIEW_FIELDS}
      ${REQUEST_FIELDS}
    }
  }
}`;

type Patch = Pick<RawPullRequest, "id" | "reviews" | "reviewRequests" | "requestEvents">;
const complete = (pr: Patch) =>
  pr.reviewRequests && pr.requestEvents && pr.reviews?.nodes.every((r) => r.createdAt);

type BatchResult = { nodes: (Patch | null)[] };

async function fetchBatch(graphql: GraphQL, ids: string[]): Promise<BatchResult> {
  try {
    return await graphql<BatchResult>(QUERY, { ids });
  } catch (error) {
    // Octokit throws even when only one ID was unavailable. Save the other
    // nodes, but still fail the sync below for the missing PR.
    const e = error as { errors?: { type: string }[]; data?: BatchResult };
    if (e?.data?.nodes?.includes(null) && e.errors?.every((err) => err.type === "NOT_FOUND")) return e.data;
    throw error;
  }
}

/** The new fields themselves mark completed work, including across overlapping targets. */
export async function enrichTarget(
  store: PRStore, target: SyncTarget, graphql: GraphQL, log: (line: string) => void,
): Promise<void> {
  let enriched = 0;
  for (const page of store.scan(target)) {
    const pending = page.filter((pr) => !complete(pr));
    while (pending.length) {
      // If GitHub times out, retry fewer IDs and leave the rest for the next batch.
      const { nodes, batch } = await fetchWithRetry(async (size) => {
        const batch = pending.slice(0, size);
        const data = await fetchBatch(graphql, batch.map((pr) => pr.id));
        return { nodes: data?.nodes, batch };
      }, { isValid: (result) => Array.isArray(result.nodes), warn: log });
      pending.splice(0, batch.length);
      const patches = new Map(nodes.map((p) => [p?.id, p]));
      const ready: RawPullRequest[] = [];
      const missing: string[] = [];
      for (const pr of batch) {
        const patch = patches.get(pr.id);
        if (patch && complete(patch)) ready.push({ ...pr, ...patch });
        else missing.push(pr.url);
      }
      if (ready.length) {
        store.write(ready, new Date().toISOString().slice(0, 19) + "Z");
        enriched += ready.length;
        log(`${target}: added review data to ${enriched} PRs`);
      }
      if (missing.length) {
        throw new Error(`${target}: GitHub did not return complete review data for ${missing.join(", ")}. Retry or use --resync.`);
      }
    }
  }
}
