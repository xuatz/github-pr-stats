export type GraphQL = <T>(query: string, variables: Record<string, unknown>) => Promise<T>;

type Quota = { remaining: number; resetAt: string };
const CHECK_QUOTA = "query { rateLimit { limit remaining resetAt } }";

// Octokit exposes headers directly for GraphQL errors and under response for HTTP errors.
function rateLimitDelay(error: unknown, now: number, attempt: number): number | undefined {
  if (!error || typeof error !== "object") return;
  type Headers = Record<string, string>;
  const e = error as {
    status?: number; message?: string; headers?: Headers; response?: { headers?: Headers };
    errors?: { type?: string }[];
  };
  const headers = e.headers ?? e.response?.headers ?? {};
  const retryAfter = Number(headers["retry-after"]) * 1000;
  const exhausted = headers["x-ratelimit-remaining"] === "0";
  const limited = e.errors?.some((err) => err.type === "RATE_LIMITED") ||
    /secondary rate limit|API rate limit exceeded|abuse detection/i.test(e.message ?? "");
  if (!limited && e.status !== 429 && !(e.status === 403 && (exhausted || retryAfter > 0))) return;

  const reset = Number(headers["x-ratelimit-reset"]) * 1000 - now;
  if (exhausted && reset > 0) return Math.max(reset, retryAfter || 0);
  return retryAfter > 0 ? retryAfter : 60_000 * 2 ** attempt;
}

/** Share the latest live quota across sequential sync requests, inside the response cache. */
export function rateLimitedGraphQL(o: {
  graphql: GraphQL;
  reserve: number;
  log: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): GraphQL {
  const { reserve, now = Date.now, sleep = (ms) => Bun.sleep(ms) } = o;
  if (!Number.isSafeInteger(reserve) || reserve < 0) throw new Error("Reserve must be a non-negative integer");
  let quota: Quota | undefined;

  async function pause(ms: number) {
    o.log(`Pausing for GitHub rate limits until ${new Date(now() + ms).toISOString()}`);
    await sleep(ms);
  }

  async function request<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await o.graphql<T>(query, variables);
      } catch (error) {
        const delay = rateLimitDelay(error, now(), attempt);
        if (delay === undefined || attempt >= 3) throw error;
        await pause(delay);
      }
    }
  }

  return async <T>(query: string, variables: Record<string, unknown>) => {
    if (!quota) {
      const check = await request<{ rateLimit: Quota & { limit: number } }>(CHECK_QUOTA, {});
      if (!check?.rateLimit) throw new Error("GitHub returned no GraphQL rate limit");
      if (reserve >= check.rateLimit.limit) {
        throw new Error(`Reserve must be below GitHub's GraphQL limit of ${check.rateLimit.limit}`);
      }
      quota = check.rateLimit;
      o.log(`GitHub GraphQL: ${quota.remaining} points remaining, reset at ${quota.resetAt}`);
    }
    if (quota.remaining <= reserve) {
      const delay = Date.parse(quota.resetAt) - now();
      if (!Number.isFinite(delay)) throw new Error("Invalid GitHub rate limit reset time");
      if (delay > 0) await pause(delay);
    }
    const result = await request<T>(query, variables);
    quota = (result as { rateLimit?: Quota } | undefined)?.rateLimit;
    return result;
  };
}
