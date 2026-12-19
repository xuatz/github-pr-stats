import { afterEach, beforeEach, expect, test } from "bun:test";
import { reviewStartedAt } from "../reports/aggregate.ts";
import { enrichTarget } from "./enrich.ts";
import type { GraphQL } from "../github/github.ts";
import { toPR } from "../github/pr-node.ts";
import { reviewRequests } from "../reports/requests.ts";
import { openStore, type PRStore } from "./store.ts";
import { rawPR } from "../github/test-fixtures.ts";

let store: PRStore;
beforeEach(() => { store = openStore(":memory:"); });
afterEach(() => store.close());

const target = "repo:acme/web";
const fetchedAt = "2026-10-04T00:00:00Z";
const reviewer = { login: "eve", __typename: "User" };
const patch = (id: string) => ({
  id,
  reviews: { totalCount: 1, nodes: [{
    state: "APPROVED", author: reviewer, createdAt: "2026-10-01T11:30:00Z", submittedAt: "2026-10-01T12:00:00Z",
  }] },
  reviewRequests: { totalCount: 0, nodes: [] },
  requestEvents: { pageInfo: { hasNextPage: false }, nodes: [{
    __typename: "ReviewRequestedEvent", requestedReviewer: reviewer, createdAt: "2026-10-01T11:00:00Z",
  }] },
});
const run = (graphql: GraphQL) => enrichTarget(store, target, graphql, () => {});

test("reports attribute a replacement review and its start time to the current reviewer", async () => {
  store.write([rawPR()], fetchedAt);
  await run(async <T>() => ({ nodes: [patch("PR_1")] }) as T);
  const [node] = store.read([target], { from: "2026-10-01T00:00:00Z", to: fetchedAt });
  const pr = toPR(node, true);
  expect(pr.title).toBe("Add thing");
  expect(reviewStartedAt(pr.reviews[0])).toBe("2026-10-01T11:30:00Z");
  expect(reviewRequests([pr], false).rows).toMatchObject([{ login: "eve", answered: 1, medianResponseHours: 1 }]);
});

test("an unavailable PR blocks coverage while a retry only fetches unfinished rows in scope", async () => {
  store.write([
    rawPR(),
    rawPR({ id: "PR_2", number: 8, url: "https://github.com/acme/web/pull/8" }),
    rawPR({ id: "PR_3", repository: { name: "api", nameWithOwner: "acme/api" } }),
  ], fetchedAt);
  await expect(run(async () => {
    throw Object.assign(new Error("Could not resolve node PR_2"), {
      errors: [{ type: "NOT_FOUND" }], data: { nodes: [patch("PR_1"), null] },
    });
  })).rejects.toThrow("acme/web/pull/8");
  const retried: unknown[] = [];
  await run(async <T>(_query: string, variables: Record<string, unknown>) => {
    retried.push(variables.ids);
    return { nodes: [patch("PR_2")] } as T;
  });
  expect(retried).toEqual([["PR_2"]]);
});
