// ---------- Scope: which owners' repos a run covers (issue #30) ----------
// Pure: no I/O. main.ts fetches the user's login and org list, then asks this
// module which owners to search, how to name repos and which queries to run.

/** An account whose repos are searched: an org (`org:`) or the user's own account (`user:`). */
export type Owner = { kind: "org" | "user"; login: string };

/** A repo in scope, with its owner spelled as in the scope. */
export type RepoRef = { owner: string; name: string };

export type ScopeFlags = {
  /** `--org`, repeatable. */
  orgs: string[];
  /** `--all-orgs`. */
  allOrgs: boolean;
  /** `--personal`. */
  personal: boolean;
  /** `GITHUB_PR_STATS_ORG`; empty counts as unset. */
  envOrg?: string;
  /**
   * `--my-repos` (#32): an explicit scope by itself, covering every repo the user
   * authored or reviewed a PR in. Alone, resolveScope() returns no owners (no
   * owner limit); with `--org`/`--all-orgs`/`--personal` it narrows to those owners.
   */
  myRepos?: boolean;
};

export type ScopeInput = ScopeFlags & {
  /** Orgs the authenticated user is a member of (`GET /user/orgs`). */
  memberOrgs: string[];
  /** The authenticated user's login. */
  login: string;
};

export type ScopeResult =
  | { owners: Owner[]; notes: string[] }
  | { error: string };

const hasExplicitScope = (f: ScopeFlags) => f.orgs.length > 0 || f.allOrgs || f.personal;

/** Whether resolveScope() needs the user's org list, so main can skip that request otherwise. */
export const needsOrgList = (f: ScopeFlags) =>
  f.allOrgs || (!hasExplicitScope(f) && !f.myRepos && !f.envOrg?.trim());

/** De-duplicated case-insensitively, keeping the first spelling. */
const uniqCI = (xs: string[]) => xs.filter((x, i) => xs.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Which owners a run covers, in this order:
 * 1. explicit `--org` (repeatable), `--all-orgs` and/or `--personal`;
 * 2. else `GITHUB_PR_STATS_ORG`, as one `--org`;
 * 3. else, if the user is in no orgs, their personal repos (with a note saying so);
 * 4. else an error listing their orgs and the flags to pick one, even for exactly
 *    one org, since they may want personal repos only. Never prompts.
 *
 * `--my-repos` counts as an explicit scope: without the other flags it returns no
 * owners (every owner the user can see) and ignores `GITHUB_PR_STATS_ORG`.
 */
export function resolveScope(input: ScopeInput): ScopeResult {
  const orgs = input.orgs.map((o) => o.trim());
  if (orgs.some((o) => o === "")) return { error: "--org needs an org name" };
  if (input.allOrgs && orgs.length) {
    return { error: "--all-orgs can't be combined with --org: --all-orgs already covers every org you belong to" };
  }
  const user: Owner = { kind: "user", login: input.login };
  const asOrgs = (names: string[]): Owner[] => uniqCI(names).map((login) => ({ kind: "org", login }));

  if (hasExplicitScope(input)) {
    const notes: string[] = [];
    let owners: Owner[] = [];
    if (input.allOrgs) {
      owners = asOrgs(input.memberOrgs);
      if (!owners.length && !input.personal) {
        return { error: "--all-orgs: you aren't a member of any org. Use --personal for your own repos." };
      }
      notes.push(
        owners.length
          ? `All orgs you belong to (${owners.length}): ${owners.map((o) => o.login).join(", ")}`
          : "--all-orgs: you aren't a member of any org",
      );
    } else {
      owners = asOrgs(orgs);
    }
    // `--org <your login>` already names your account: don't search it twice.
    const login = input.login.toLowerCase();
    if (input.personal) owners = [...owners.filter((o) => o.login.toLowerCase() !== login), user];
    return { owners, notes };
  }

  if (input.myRepos) return { owners: [], notes: [] };

  const envOrg = input.envOrg?.trim();
  if (envOrg) return { owners: [{ kind: "org", login: envOrg }], notes: [] };

  const member = uniqCI(input.memberOrgs);
  if (!member.length) {
    return {
      owners: [user],
      notes: [`You aren't a member of any org, so using repos owned by your account (${input.login}).`],
    };
  }
  return {
    error: [
      `You're a member of ${plural(member.length, "org")}: ${member.join(", ")}. Pick a scope:`,
      `  --org ${member[0].padEnd(13)} one org (repeatable)`,
      `  --all-orgs          every org you belong to`,
      `  --personal          only repos owned by your account (${input.login})`,
      `Or set GITHUB_PR_STATS_ORG to skip this.`,
    ].join("\n"),
  };
}

/** Repos are shown as `owner/name` when the scope spans more than one owner. */
export const showsOwner = (owners: Owner[]) => owners.length > 1;

/** How a repo is named in every output: `owner/name` for a multi-owner scope, else its name. */
export const repoLabel = (repo: { name: string; nameWithOwner: string }, showOwner: boolean) =>
  showOwner ? repo.nameWithOwner : repo.name;

/** Human-readable scope for headers: `acme, foo` or `acme + xuatz (personal)`. */
export function scopeLabel(owners: Owner[]): string {
  return owners.map((o) => (o.kind === "user" ? `${o.login} (personal)` : o.login)).join(", ");
}

/**
 * `--repo`/`--exclude-repo` values as repos in scope. `owner/name` must name an
 * owner in scope; a bare name is accepted only when the scope has one owner.
 * With `anyOwner` (`--my-repos` with no owner limit), an `owner/name` whose owner
 * isn't in `owners` is kept as typed instead of being an error.
 */
export function resolveRepoRefs(
  flag: string,
  values: string[],
  owners: Owner[],
  opts: { anyOwner?: boolean } = {},
): { repos: RepoRef[] } | { error: string } {
  const repos: RepoRef[] = [];
  const list = owners.map((o) => o.login).join(", ");
  for (const value of values) {
    const slash = value.indexOf("/");
    if (slash === -1) {
      if (owners.length !== 1) {
        return {
          error: `${flag} ${value} is ambiguous: the scope has ${owners.length} owners (${list}). ` +
            `Use owner/name, e.g. ${flag} ${owners[0]?.login ?? "owner"}/${value}`,
        };
      }
      repos.push({ owner: owners[0].login, name: value });
      continue;
    }
    const ownerPart = value.slice(0, slash).toLowerCase();
    const name = value.slice(slash + 1);
    const owner = owners.find((o) => o.login.toLowerCase() === ownerPart) ??
      (opts.anyOwner ? { kind: "org" as const, login: value.slice(0, slash) } : undefined);
    if (!owner || !name || name.includes("/")) {
      return {
        error: owner
          ? `${flag} ${value} isn't owner/name`
          : `${flag} ${value} is outside the scope (${list}). Add its owner with --org, or --personal for your own repos.`,
      };
    }
    repos.push({ owner: owner.login, name });
  }
  return { repos };
}

/** The org `--team` belongs to: the scope must be exactly one org. */
export function teamOrg(owners: Owner[]): { org: string } | { error: string } {
  if (owners.length === 1 && owners[0].kind === "org") return { org: owners[0].login };
  if (owners.length === 1) return { error: "--team needs an org, but the scope is only your personal repos" };
  return { error: `--team needs exactly one org, but the scope has ${owners.length} owners: ${scopeLabel(owners)}` };
}

const ownerQualifier = (o: Owner) => `${o.kind}:${o.login}`;
const repoKey = (r: RepoRef) => `${r.owner}/${r.name}`.toLowerCase();

/**
 * The search queries to run, without the `created:` range.
 *
 * One query per owner (or per `--repo`), times one per author when there is an
 * author list. Exclusions that name something we'd search for one query each
 * (an `--author`/team member, a `--repo`) drop it from that list, so no query is
 * spent on it. The rest become `-author:`/`-repo:` qualifiers, so excluded PRs
 * aren't fetched at all; a `-repo:` goes only into its owner's query. Logins and
 * repo names are matched case-insensitively, as GitHub does.
 */
export function buildSearchBases(opts: {
  owners: Owner[];
  authors: string[];
  repos: RepoRef[];
  excludeAuthors: string[];
  excludeRepos: RepoRef[];
}): { queries: string[]; notes: string[] } {
  const notes: string[] = [];
  const exAuthors = new Set(opts.excludeAuthors.map((a) => a.toLowerCase()));
  const exRepos = new Set(opts.excludeRepos.map(repoKey));
  const uniqRepos = [...new Map(opts.repos.map((r) => [repoKey(r), r])).values()];
  const allAuthors = uniqCI(opts.authors);

  const authors = allAuthors.filter((a) => !exAuthors.has(a.toLowerCase()));
  const repos = uniqRepos.filter((r) => !exRepos.has(repoKey(r)));
  if (opts.authors.length && exAuthors.size) {
    notes.push(`Excluded ${allAuthors.length - authors.length} of ${allAuthors.length} authors from the author list`);
  }
  if (opts.repos.length && exRepos.size) {
    notes.push(`Excluded ${uniqRepos.length - repos.length} of ${uniqRepos.length} repos from the repo list`);
  }
  if ((opts.authors.length && !authors.length) || (opts.repos.length && !repos.length)) {
    return { queries: [], notes };
  }

  // With an author list each query already names one author, so -author: adds nothing.
  const negAuthors = authors.length ? [] : [...exAuthors].map((a) => `-author:${a}`);
  // With a repo list each query already names one repo, so -repo: adds nothing.
  const ownerNegRepos = (o: Owner) =>
    opts.excludeRepos
      .filter((r) => r.owner.toLowerCase() === o.login.toLowerCase())
      .map((r) => `-repo:${r.owner}/${r.name}`);
  const scopes = repos.length
    ? repos.map((r) => ({ scope: `repo:${r.owner}/${r.name}`, negRepos: [] as string[] }))
    : opts.owners.map((o) => ({ scope: ownerQualifier(o), negRepos: uniqCI(ownerNegRepos(o)) }));
  const authorScopes = authors.length ? authors.map((a) => `author:${a}`) : [""];
  const queries = scopes.flatMap(({ scope, negRepos }) =>
    authorScopes.map((author) =>
      [scope, "is:pr", author, ...negAuthors, ...negRepos].join(" ").trim().replace(/\s+/g, " ")
    )
  );
  return { queries, notes };
}
