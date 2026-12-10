// ---------- --my-repos: the repos you authored or reviewed in (issue #32) ----------
// I/O comes in through an injected search, so tests run without GitHub. main.ts
// passes a cached, range-splitting GraphQL search and then scopes the normal
// report to the result, as if each repo were given with --repo owner/name.

import { type Owner, type RepoRef, repoLabel, scopeLabel } from "./scope.ts";

/** A search hit reduced to its repo; a non-PR hit comes back as `{}`. */
export type RepoNode = { repository?: { name: string; owner: { login: string } } } | null;

/** The two discovery searches, without the `created:` range: PRs you authored, PRs you reviewed. */
export const discoveryQueries = (login: string) => [`is:pr author:${login}`, `is:pr reviewed-by:${login}`];

const repoKey = (r: RepoRef) => `${r.owner}/${r.name}`.toLowerCase();

/** Distinct repos from the hits of both searches, case-insensitively, sorted by owner/name. */
export function activeRepos(nodes: RepoNode[]): RepoRef[] {
  const byKey = new Map<string, RepoRef>();
  for (const n of nodes) {
    if (!n?.repository) continue;
    const repo = { owner: n.repository.owner.login, name: n.repository.name };
    if (!byKey.has(repoKey(repo))) byKey.set(repoKey(repo), repo);
  }
  return [...byKey.values()].sort((a, b) => repoKey(a).localeCompare(repoKey(b)));
}

/** Run both discovery searches through `search` and collect the distinct repos. */
export async function discoverActiveRepos(
  login: string,
  search: (base: string) => Promise<RepoNode[]>,
): Promise<RepoRef[]> {
  const nodes: RepoNode[] = [];
  for (const base of discoveryQueries(login)) nodes.push(...await search(base));
  return activeRepos(nodes);
}

export type MyReposResult =
  | { owners: Owner[]; repos: RepoRef[] }
  | { error: string };

/**
 * The active repos to report on, and their owners (which set how repos are named).
 *
 * `scopeOwners` are the owners from `--org`/`--all-orgs`/`--personal`; empty
 * means no owner limit. With them, only active repos owned by one of them are
 * kept, with the owner spelled as in the scope. The owners returned are those of
 * the repos kept, in scope order, or sorted when there is no limit: your own
 * account is `user`, every other owner `org`.
 */
export function resolveMyRepos(opts: {
  active: RepoRef[];
  scopeOwners: Owner[];
  login: string;
  since: string;
  until: string;
}): MyReposResult {
  const { scopeOwners, login } = opts;
  const scoped = scopeOwners.length > 0;
  const inScope = (owner: string) => scopeOwners.find((o) => o.login.toLowerCase() === owner.toLowerCase());
  const repos = scoped
    ? opts.active.flatMap((r) => {
      const o = inScope(r.owner);
      return o ? [{ owner: o.login, name: r.name }] : [];
    })
    : opts.active;

  if (!repos.length) {
    const where = scoped ? ` within ${scopeLabel(scopeOwners)}` : "";
    return {
      error: `--my-repos: you didn't author or review any PR created ${opts.since}..${opts.until}${where}, ` +
        `so there are no repos to report on. Try a wider --since/--until.`,
    };
  }

  const ownerLogins = new Set(repos.map((r) => r.owner.toLowerCase()));
  const owners: Owner[] = scoped
    ? scopeOwners.filter((o) => ownerLogins.has(o.login.toLowerCase()))
    : [...new Map(repos.map((r) => [r.owner.toLowerCase(), r.owner])).values()]
      .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
      .map((o) => ({ kind: o.toLowerCase() === login.toLowerCase() ? "user" : "org", login: o }));
  return { owners, repos };
}

/** The line printed before fetching: the count, then up to `max` repos and how many more. */
export function repoListSummary(repos: RepoRef[], showOwner: boolean, max = 10): string {
  const names = repos.map((r) => repoLabel({ name: r.name, nameWithOwner: `${r.owner}/${r.name}` }, showOwner));
  const shown = names.slice(0, max).join(", ");
  const more = names.length > max ? `, and ${names.length - max} more` : "";
  return `Your active repos (${repos.length}): ${shown}${more}`;
}
