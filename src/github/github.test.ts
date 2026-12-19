import { expect, test } from "bun:test";
import { rateLimitedGraphQL } from "./github.ts";
import { SEARCH_QUERY } from "./pr-node.ts";

const now = Date.parse("2026-09-01T10:59:00Z");
const quota = (remaining: number) => ({ limit: 5000, remaining, resetAt: "2026-09-01T11:00:00Z" });
const page = { rateLimit: quota(10), search: { nodes: [], issueCount: 0 } };

function syncClient(...responses: unknown[]) {
  const events: (string | number)[] = [];
  const graphql = rateLimitedGraphQL({
    graphql: async <T>(query: string) => {
      events.push(query === SEARCH_QUERY ? "page" : "check");
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response as T;
    },
    reserve: 10, log: () => {}, now: () => now,
    sleep: async (ms) => { events.push(ms); },
  });
  return { events, fetch: (cursor: string | null = null) =>
    graphql(SEARCH_QUERY, { q: "org:acme is:pr", cursor, first: 50 }) };
}

test("sync waits before the first live page when the token is already below reserve", async () => {
  const client = syncClient({ rateLimit: quota(5) }, page);
  expect(await client.fetch()).toEqual(page);
  expect(client.events).toEqual(["check", 60_000, "page"]);
});

test("sync uses the last page's remaining points to pause at the reserve", async () => {
  const client = syncClient({ rateLimit: quota(11) }, page, page);
  await client.fetch();
  await client.fetch("next");
  expect(client.events).toEqual(["check", "page", 60_000, "page"]);
});

test("an impossible reserve fails before sync waits or fetches a page", async () => {
  const client = syncClient({ rateLimit: { ...quota(9), limit: 10 } });
  await expect(client.fetch()).rejects.toThrow(/reserve/i);
  expect(client.events).toEqual(["check"]);
});

test("a GraphQL rate error during the quota check waits for the token reset", async () => {
  const error = Object.assign(new Error("Request failed"), {
    errors: [{ type: "RATE_LIMITED" }],
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 30) },
  });
  const client = syncClient(error, { rateLimit: quota(5000) }, page);
  expect(await client.fetch()).toEqual(page);
  expect(client.events).toEqual(["check", 30_000, "check", "page"]);
});

test("a persistent secondary limit honors Retry-After and eventually fails sync", async () => {
  const error = Object.assign(new Error("Forbidden"), {
    status: 403, response: { headers: { "retry-after": "15" } },
  });
  const client = syncClient({ rateLimit: quota(500) }, error, error, error, error);
  await expect(client.fetch()).rejects.toBe(error);
  expect(client.events).toEqual(["check", "page", 15000, "page", 15000, "page", 15000, "page"]);
});

test("permission errors fail the page immediately", async () => {
  const error = Object.assign(new Error("Forbidden"), { status: 403 });
  const client = syncClient({ rateLimit: quota(500) }, error);
  await expect(client.fetch()).rejects.toBe(error);
  expect(client.events).toEqual(["check", "page"]);
});
