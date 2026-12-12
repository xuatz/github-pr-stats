// Consumer: main.ts's --my-repos flow (#32): discover the repos you authored or
// reviewed in, narrow them to --org/--personal, print them, then report on them.
import { describe, expect, test } from "bun:test";
import {
  activeRepos, discoverActiveRepos, discoveryQueries, type RepoNode, repoListSummary, resolveMyRepos,
} from "./my-repos.ts";
import { localFilter, needsOrgList, type Owner, resolveScope, type ScopeInput } from "./scope.ts";

const hit = (owner: string, name: string): RepoNode => ({ repository: { name, owner: { login: owner } } });
const org = (login: string): Owner => ({ kind: "org", login });
const me: Owner = { kind: "user", login: "me" };
const range = { since: "2026-09-01", until: "2026-11-30" };

describe("discovery", () => {
  test("searches PRs you authored and PRs you reviewed", () => {
    expect(discoveryQueries("me")).toEqual(["is:pr author:me", "is:pr reviewed-by:me"]);
  });

  test("the repo set is the union of both searches, de-duplicated case-insensitively", async () => {
    const results: Record<string, RepoNode[]> = {
      "is:pr author:me": [hit("acme", "api"), hit("acme", "api"), hit("me", "dotfiles"), {}],
      "is:pr reviewed-by:me": [hit("ACME", "API"), hit("foo", "web"), null],
    };
    const seen: string[] = [];
    const repos = await discoverActiveRepos("me", async (base) => {
      seen.push(base);
      return results[base];
    });
    expect(seen).toEqual(["is:pr author:me", "is:pr reviewed-by:me"]);
    expect(repos).toEqual([
      { owner: "acme", name: "api" },
      { owner: "foo", name: "web" },
      { owner: "me", name: "dotfiles" },
    ]);
  });

  test("non-PR hits are skipped", () => {
    expect(activeRepos([{}, null])).toEqual([]);
  });
});

describe("resolveMyRepos", () => {
  const active = [
    { owner: "acme", name: "api" },
    { owner: "foo", name: "web" },
    { owner: "me", name: "dotfiles" },
  ];

  test("alone: every active repo; owners from the repos, your account as personal", () => {
    expect(resolveMyRepos({ active, scopeOwners: [], login: "me", ...range })).toEqual({
      owners: [org("acme"), org("foo"), me],
      repos: active,
    });
  });

  test("with --org: only that org's active repos, owner spelled as in the scope", () => {
    expect(resolveMyRepos({ active, scopeOwners: [org("ACME")], login: "me", ...range })).toEqual({
      owners: [org("ACME")],
      repos: [{ owner: "ACME", name: "api" }],
    });
  });

  test("with --personal: only your own active repos", () => {
    expect(resolveMyRepos({ active, scopeOwners: [me], login: "me", ...range })).toEqual({
      owners: [me],
      repos: [{ owner: "me", name: "dotfiles" }],
    });
  });

  test("with --org and --personal: owners are those with active repos, in scope order", () => {
    const r = resolveMyRepos({ active, scopeOwners: [org("foo"), org("bar"), me], login: "me", ...range });
    expect(r).toEqual({
      owners: [org("foo"), me],
      repos: [{ owner: "foo", name: "web" }, { owner: "me", name: "dotfiles" }],
    });
  });

  test("no active repos in the range: a clear message naming the range", () => {
    const r = resolveMyRepos({ active: [], scopeOwners: [], login: "me", ...range });
    expect("error" in r && r.error).toBe(
      "--my-repos: you didn't author or review any PR created 2026-09-01..2026-11-30, " +
        "so there are no repos to report on. Try a wider --since/--until.",
    );
  });

  test("none within the scope: the message names the scope", () => {
    const r = resolveMyRepos({ active, scopeOwners: [org("bar")], login: "me", ...range });
    expect("error" in r && r.error).toContain("2026-09-01..2026-11-30 within bar,");
  });

  test("the store is filtered to the active repos, as with --repo; --exclude-repo still applies", () => {
    const r = resolveMyRepos({ active, scopeOwners: [], login: "me", ...range });
    if ("error" in r) throw new Error(r.error);
    const f = localFilter({ authors: [], repos: r.repos, excludeAuthors: [], excludeRepos: [{ owner: "foo", name: "web" }] });
    const pr = (nameWithOwner: string) => ({ repository: { nameWithOwner }, author: { login: "me" } });
    expect(["acme/api", "me/dotfiles", "foo/web", "acme/other"].filter((n) => f.keep(pr(n))))
      .toEqual(["acme/api", "me/dotfiles"]);
  });
});

describe("repoListSummary", () => {
  const repos = Array.from({ length: 12 }, (_, i) => ({ owner: "acme", name: `r${i + 1}` }));
  test("lists up to 10 repos, then how many more", () => {
    expect(repoListSummary(repos, false)).toBe(
      "Your active repos (12): r1, r2, r3, r4, r5, r6, r7, r8, r9, r10, and 2 more",
    );
  });
  test("owner/name when the repos span several owners", () => {
    expect(repoListSummary([{ owner: "acme", name: "api" }, { owner: "me", name: "x" }], true))
      .toBe("Your active repos (2): acme/api, me/x");
  });
});

describe("--my-repos as a scope", () => {
  const input = (over: Partial<ScopeInput> = {}): ScopeInput => ({
    orgs: [], allOrgs: false, personal: false, envOrg: undefined, myRepos: true,
    memberOrgs: ["acme", "foo"], login: "me", ...over,
  });

  test("alone: no owner limit, no ambiguous-scope error, no org list needed", () => {
    expect(resolveScope(input())).toEqual({ owners: [], notes: [] });
    expect(needsOrgList(input())).toBe(false);
  });

  test("explicit, so GITHUB_PR_STATS_ORG is ignored", () => {
    expect(resolveScope(input({ envOrg: "foo" }))).toEqual({ owners: [], notes: [] });
  });

  test("with --org/--personal: those owners, to narrow to", () => {
    expect(resolveScope(input({ orgs: ["acme"], personal: true }))).toEqual({ owners: [org("acme"), me], notes: [] });
  });

  test("with --all-orgs: still needs the org list", () => {
    expect(needsOrgList(input({ allOrgs: true }))).toBe(true);
  });
});
