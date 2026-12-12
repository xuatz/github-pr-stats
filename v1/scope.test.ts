// Consumer: main.ts's chooseScope() (which owners to search), the repo names every
// output shows, `--repo`/`--exclude-repo`/`--team` checks and the local filters on the PR store.
import { describe, expect, test } from "bun:test";
import {
  localFilter, needsOrgList, type Owner, repoLabel, resolveRepoRefs, resolveScope, type ScopeInput, scopeLabel,
  showsOwner, teamOrg,
} from "./scope.ts";

const input = (over: Partial<ScopeInput> = {}): ScopeInput => ({
  orgs: [], allOrgs: false, personal: false, envOrg: undefined,
  memberOrgs: ["acme", "foo", "bar"], login: "me", ...over,
});
const org = (login: string): Owner => ({ kind: "org", login });
const me: Owner = { kind: "user", login: "me" };

describe("resolveScope", () => {
  test("1. explicit --org wins; repeatable, de-duplicated case-insensitively", () => {
    expect(resolveScope(input({ orgs: ["acme", "foo", "ACME"] }))).toEqual({ owners: [org("acme"), org("foo")], notes: [] });
  });

  test("1. --org needn't be one the user belongs to (GitHub decides what they can see)", () => {
    expect(resolveScope(input({ orgs: ["elsewhere"], memberOrgs: [] }))).toEqual({ owners: [org("elsewhere")], notes: [] });
  });

  test("1. --all-orgs is every member org, printed, without personal repos", () => {
    const r = resolveScope(input({ allOrgs: true }));
    expect(r).toEqual({ owners: [org("acme"), org("foo"), org("bar")], notes: ["All orgs you belong to (3): acme, foo, bar"] });
  });

  test("--all-orgs with --org is an error", () => {
    const r = resolveScope(input({ allOrgs: true, orgs: ["acme"] }));
    expect("error" in r && r.error).toContain("--all-orgs can't be combined with --org");
  });

  test("--all-orgs with no member orgs is an error, unless --personal is also given", () => {
    expect("error" in resolveScope(input({ allOrgs: true, memberOrgs: [] }))).toBe(true);
    const r = resolveScope(input({ allOrgs: true, personal: true, memberOrgs: [] }));
    expect("owners" in r && r.owners).toEqual([me]);
  });

  describe("--personal combinations", () => {
    test("alone: personal repos only, even with orgs to choose from", () => {
      expect(resolveScope(input({ personal: true }))).toEqual({ owners: [me], notes: [] });
    });
    test("with --org: that org plus personal repos", () => {
      expect(resolveScope(input({ personal: true, orgs: ["foo"] }))).toEqual({ owners: [org("foo"), me], notes: [] });
    });
    test("with --all-orgs: everything", () => {
      const r = resolveScope(input({ personal: true, allOrgs: true }));
      expect("owners" in r && r.owners).toEqual([org("acme"), org("foo"), org("bar"), me]);
    });
    test("with --org naming your own login: searched once, as your account", () => {
      expect(resolveScope(input({ personal: true, orgs: ["ME"] }))).toEqual({ owners: [me], notes: [] });
    });
  });

  test("2. GITHUB_PR_STATS_ORG is used when no scope flag is given, as one --org", () => {
    expect(resolveScope(input({ envOrg: "foo" }))).toEqual({ owners: [org("foo")], notes: [] });
  });

  test("the env var loses to every explicit flag", () => {
    expect(resolveScope(input({ envOrg: "foo", orgs: ["acme"] }))).toEqual({ owners: [org("acme")], notes: [] });
    expect(resolveScope(input({ envOrg: "foo", personal: true }))).toEqual({ owners: [me], notes: [] });
    const r = resolveScope(input({ envOrg: "foo", allOrgs: true, memberOrgs: ["acme"] }));
    expect("owners" in r && r.owners).toEqual([org("acme")]);
  });

  test("an empty env var counts as unset", () => {
    expect("error" in resolveScope(input({ envOrg: "  " }))).toBe(true);
  });

  test("3. no orgs: falls back to personal repos and says so in one line", () => {
    expect(resolveScope(input({ memberOrgs: [] }))).toEqual({
      owners: [me],
      notes: ["You aren't a member of any org, so using repos owned by your account (me)."],
    });
  });

  test("4. several orgs: an error listing them and the flags to pick one", () => {
    const r = resolveScope(input());
    expect(r).toEqual({
      error: [
        "You're a member of 3 orgs: acme, foo, bar. Pick a scope:",
        "  --org acme          one org (repeatable)",
        "  --all-orgs          every org you belong to",
        "  --personal          only repos owned by your account (me)",
        "Or set GITHUB_PR_STATS_ORG to skip this.",
      ].join("\n"),
    });
  });

  test("4. exactly one org is still an error: they may want personal repos only", () => {
    const r = resolveScope(input({ memberOrgs: ["acme"] }));
    expect("error" in r && r.error.split("\n")[0]).toBe("You're a member of 1 org: acme. Pick a scope:");
  });
});

describe("needsOrgList", () => {
  test("only when the choice depends on the user's orgs", () => {
    expect(needsOrgList(input())).toBe(true);
    expect(needsOrgList(input({ allOrgs: true }))).toBe(true);
    expect(needsOrgList(input({ orgs: ["acme"] }))).toBe(false);
    expect(needsOrgList(input({ personal: true }))).toBe(false);
    expect(needsOrgList(input({ envOrg: "acme" }))).toBe(false);
  });
});

describe("repo names", () => {
  const repo = { name: "web", nameWithOwner: "acme/web" };

  test("a single-owner report shows the short name", () => {
    expect(showsOwner([org("acme")])).toBe(false);
    expect(repoLabel(repo, showsOwner([org("acme")]))).toBe("web");
    expect(repoLabel({ name: "dots", nameWithOwner: "me/dots" }, showsOwner([me]))).toBe("dots");
  });

  test("a multi-owner report shows owner/name, so same-named repos stay apart", () => {
    const owners = [org("acme"), org("foo")];
    expect(repoLabel(repo, showsOwner(owners))).toBe("acme/web");
    expect(repoLabel({ name: "web", nameWithOwner: "foo/web" }, showsOwner(owners))).toBe("foo/web");
    expect(repoLabel(repo, showsOwner([org("acme"), me]))).toBe("acme/web");
  });

  test("scopeLabel names every owner, marking the personal account", () => {
    expect(scopeLabel([org("acme")])).toBe("acme");
    expect(scopeLabel([org("acme"), org("foo"), me])).toBe("acme, foo, me (personal)");
  });
});

describe("resolveRepoRefs", () => {
  test("a bare name is accepted with one owner", () => {
    expect(resolveRepoRefs("--repo", ["web"], [org("acme")])).toEqual({ repos: [{ owner: "acme", name: "web" }] });
  });

  test("owner/name picks the owner, matched case-insensitively and spelled as in the scope", () => {
    expect(resolveRepoRefs("--repo", ["FOO/web", "acme/api"], [org("acme"), org("foo")])).toEqual({
      repos: [{ owner: "foo", name: "web" }, { owner: "acme", name: "api" }],
    });
  });

  test("a bare name is an error when the scope has several owners", () => {
    const r = resolveRepoRefs("--exclude-repo", ["web"], [org("acme"), me]);
    expect("error" in r && r.error).toContain("--exclude-repo web is ambiguous");
    expect("error" in r && r.error).toContain("acme/web");
  });

  test("an owner outside the scope is an error", () => {
    const r = resolveRepoRefs("--repo", ["other/web"], [org("acme")]);
    expect("error" in r && r.error).toContain("outside the scope");
  });

  test("anyOwner (--my-repos with no owner limit) keeps an owner/name outside the owners as typed", () => {
    expect(resolveRepoRefs("--exclude-repo", ["other/web", "ACME/api"], [org("acme")], { anyOwner: true })).toEqual({
      repos: [{ owner: "other", name: "web" }, { owner: "acme", name: "api" }],
    });
  });
});

describe("teamOrg", () => {
  test("--team needs exactly one org", () => {
    expect(teamOrg([org("acme")])).toEqual({ org: "acme" });
    expect("error" in teamOrg([org("acme"), org("foo")])).toBe(true);
    expect("error" in teamOrg([org("acme"), me])).toBe(true);
    expect("error" in teamOrg([me])).toBe(true);
  });
});

describe("localFilter", () => {
  // The search-based filters fetched exactly these PRs; the store is filtered locally to match.
  const base = { authors: [], repos: [], excludeAuthors: [], excludeRepos: [] };
  const pr = (nameWithOwner: string, author: string | null) => ({
    repository: { nameWithOwner }, author: author === null ? null : { login: author },
  });
  const prs = [
    pr("acme/web", "alice"), pr("acme/web", "bob"), pr("acme/api", "Alice"),
    pr("foo/web", "carol"), pr("foo/sandbox", "alice"), pr("acme/web", null),
  ];
  const kept = (f: ReturnType<typeof localFilter>) =>
    prs.filter(f.keep).map((p) => `${p.repository.nameWithOwner} ${p.author?.login ?? "ghost"}`);

  test("no filters keeps everything, deleted authors included", () => {
    expect(kept(localFilter(base))).toHaveLength(prs.length);
  });

  test("--exclude-author and --exclude-repo drop matching PRs, case-insensitively, only in that owner", () => {
    const f = localFilter({ ...base, excludeAuthors: ["ALICE"], excludeRepos: [{ owner: "FOO", name: "Sandbox" }] });
    expect(kept(f)).toEqual(["acme/web bob", "foo/web carol", "acme/web ghost"]);
  });

  test("an author list (--author, --team) keeps only their PRs, minus excluded authors", () => {
    const f = localFilter({ ...base, authors: ["alice", "bob"], excludeAuthors: ["bob"] });
    expect(kept(f)).toEqual(["acme/web alice", "acme/api Alice", "foo/sandbox alice"]);
    expect(f.notes).toEqual(["Excluded 1 of 2 authors from the author list"]);
  });

  test("a repo list keeps only those repos, minus excluded ones, times authors", () => {
    const f = localFilter({
      ...base,
      authors: ["alice", "bob"],
      repos: [{ owner: "acme", name: "web" }, { owner: "foo", name: "web" }],
      excludeRepos: [{ owner: "FOO", name: "WEB" }],
    });
    expect(kept(f)).toEqual(["acme/web alice", "acme/web bob"]);
    expect(f.notes).toEqual(["Excluded 1 of 2 repos from the repo list"]);
  });

  test("nothing to report when every listed author or repo is excluded", () => {
    const web = { owner: "acme", name: "web" };
    expect(localFilter({ ...base, repos: [web], excludeRepos: [web] }).empty).toBe(true);
    expect(localFilter({ ...base, authors: ["a"], excludeAuthors: ["A"] }).empty).toBe(true);
    expect(localFilter(base).empty).toBe(false);
  });
});
