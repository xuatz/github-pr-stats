## GitHub PR review stats

Who opens PRs and who reviews them, for PRs created in a date window.

The token comes from `$GITHUB_TOKEN`, or from `gh auth token` if that is unset.

```sh
deno task stats --org my-org --team my-team                  # last 90 days, team members' PRs
deno task stats --org my-org --author alice --since 2026-10-01
deno task stats --org my-org --repo my-repo --json out.json     # every author, one repo
deno task stats --org my-org --exclude-author bigbot --exclude-repo sandbox
deno task stats --help
```

`--exclude-author <login>` and `--exclude-repo <name>` (both repeatable) leave out PRs by that author or in that repo, for example one prolific author or a repo that doesn't use reviews, so they don't dominate the totals and medians. On an org-wide search they become `-author:` / `-repo:` search qualifiers, so the excluded PRs are never fetched. With `--team` or `--author` an excluded login is dropped from the author list instead, and with `--repo` an excluded repo is dropped from the repo list. GitHub caps a search query at 256 characters, and over that limit it can return no results without an error, so the script warns when a query is too long. That happens after roughly 7 exclusions of long names.

It prints three tables: PR authors, reviewers, and the most common author → reviewer pairs. `--json` also writes the raw PRs with their reviews.

The script uses one GraphQL search request per 50 PRs, with reviews included in the same request. `--team` runs one search per member, in sequence. The first page of each search also gives the hit count, so a date range is split (and that page discarded) only when it has more than 1,000 hits. A 90-day run for a 54-person team (about 2,300 PRs) takes about 1.5 minutes and uses under 200 GraphQL points out of the 5,000/hour limit.
