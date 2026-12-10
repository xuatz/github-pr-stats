## GitHub PR review stats

Who opens PRs and who reviews them, for PRs created in a date window.

The token comes from `$GITHUB_TOKEN`, or from `gh auth token` if that is unset.

```sh
bun run stats --org my-org --team my-team                  # last 90 days, team members' PRs
bun run stats --org my-org --author alice --since 2026-10-01
bun run stats --org my-org --repo my-repo --json out.json     # every author, one repo
bun run stats --org my-org --exclude-author bigbot --exclude-repo sandbox
bun run stats --help
```

`--exclude-author <login>` and `--exclude-repo <name>` (both repeatable) leave out PRs by that author or in that repo, for example one prolific author or a repo that doesn't use reviews, so they don't dominate the totals and medians. On an org-wide search they become `-author:` / `-repo:` search qualifiers, so the excluded PRs are never fetched. With `--team` or `--author` an excluded login is dropped from the author list instead, and with `--repo` an excluded repo is dropped from the repo list. GitHub caps a search query at 256 characters, and over that limit it can return no results without an error, so the script warns when a query is too long. That happens after roughly 7 exclusions of long names.

It prints these tables: PR authors, unreviewed PRs by what happened instead (comments from others, self-merged, merged by someone else, draft, open, closed), reviewers, the most common author → reviewer pairs, PR size, and repo review health. `--json` also writes the raw PRs with their reviews, plus the size stats (`sizes`) and repo health (`repos`).

### PR size

Size is lines changed: additions + deletions. The script reports each author's median PR size, and the median time to first review and to merge for each size bucket:

| Bucket | Lines changed |
| ------ | ------------- |
| S      | 0–50          |
| M      | 51–250        |
| L      | 251–1000      |
| XL     | 1001+         |

The buckets are `SIZE_BUCKETS` in `aggregate.ts`.

### Repo review health

One row per repo, with these flags (thresholds are constants in `aggregate.ts`):

- `mostly-unreviewed`: more than half of the repo's merged PRs are unreviewed PRs (no review by anyone but the author). Branch protection may be missing.
- `top-reviewer-majority`: one reviewer has more than half of the repo's reviews (bus factor). A reviewer counts once per PR, as in the reviewers table.
- `few-reviewers`: all of the repo's reviews come from one or two people.

A repo needs at least 5 merged PRs in the window for `mostly-unreviewed`, and at least 5 reviewed PRs for the two reviewer flags, so a repo with a couple of PRs isn't flagged on noise.

Time to first review starts when a PR was marked ready for review, so time spent as a draft doesn't count. A review given while the PR was still a draft is timed from creation. `--json` also has the creation-based times, as `hoursToFirstReviewFromCreated`.

`--team` only picks the PR authors; reviewers can be anyone. With `--team`, the reviewer table gets a `team` column (`in-team` or `external`) and a line under it with how many reviews came from team members and how many from others. A review here is one reviewer on one PR, as in the `PRs reviewed` column. In `--json`, the top level gets `team` (the slug), `teamMembers` (every member's login) and `reviewLoad` (`{ inTeam, external }`), and each entry under `reviewers` gets `inTeam: true|false`. `teamMembers` is the whole team, including members left out with `--exclude-author`: their PRs are not counted, but their reviews still count as in-team. An `--author` who is not on the team is searched as usual but counts as external when reviewing. Bot reviewers are left out unless you pass `--include-bots`; with it, they count as external, because bots aren't team members. Without `--team` the output is unchanged.

The script uses one GraphQL search request per 50 PRs, with reviews included in the same request. `--team` runs one search per member, in sequence. The first page of each search also gives the hit count, so a date range is split (and that page discarded) only when it has more than 1,000 hits. A 90-day run for a 54-person team (about 2,300 PRs) takes about 1.5 minutes and uses under 400 GraphQL points out of the 5,000/hour limit (2 points per page of 50 PRs).
