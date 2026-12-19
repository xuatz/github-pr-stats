import type { GraphQL } from "./github.ts";
import { pullRequests, SEARCH_QUERY, type SearchResponse } from "./pr-node.ts";
import { fetchWithRetry } from "./retry.ts";
import { forEachPageInRange } from "./search-range.ts";
import type { PageSearch } from "../store/sync.ts";

export async function getToken(): Promise<string> {
  const fromEnv = process.env.GITHUB_TOKEN;
  if (fromEnv) return fromEnv;
  const out = Bun.spawnSync(["gh", "auth", "token"], { stderr: "ignore" });
  if (!out.success) {
    throw new Error("No token: set GITHUB_TOKEN or run `gh auth login`");
  }
  return out.stdout.toString().trim();
}

type FetchPage = (
  request: { query: string; variables: { q: string; cursor: string | null } },
  fetch: () => Promise<SearchResponse>,
) => Promise<SearchResponse>;

/** Stats uses its one-hour response cache. Long syncs persist the current batch in SQLite. */
export function githubSearch(
  graphql: GraphQL, page: FetchPage, log: (line: string) => void,
  onRate?: (rate: SearchResponse["rateLimit"]) => void,
): PageSearch {
  return (base, window, field, onPage) =>
    forEachPageInRange(base, window, field, async (q, cursor) => {
      const res = await page({ query: SEARCH_QUERY, variables: { q, cursor } }, () =>
        fetchWithRetry(
          (first) => graphql<SearchResponse>(SEARCH_QUERY, { q, cursor, first }),
          { isValid: (res) => Array.isArray(res.search?.nodes) },
        ));
      onRate?.(res.rateLimit);
      return { issueCount: res.search.issueCount, ...res.search.pageInfo, nodes: pullRequests(res.search.nodes) };
    }, onPage, log);
}
