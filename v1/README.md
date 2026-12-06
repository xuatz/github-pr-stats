## GitHub PR review stats

Who opens PRs and who reviews them, for PRs created in a date window.

The token comes from `$GITHUB_TOKEN`, or from `gh auth token` if that is unset.

```sh
deno task stats --org my-org --team my-team                  # last 90 days, team members' PRs
deno task stats --org my-org --author alice --since 2026-10-01
deno task stats --org my-org --repo my-repo --json out.json     # every author, one repo
deno task stats --help
```

It prints three tables: PR authors, reviewers, and the most common author → reviewer pairs. `--json` also writes the raw PRs with their reviews.

The script uses one GraphQL search request per 50 PRs, with reviews included in the same request. A 90-day run for a 54-person team (about 2,300 PRs) takes about 3 minutes and uses about 200 GraphQL points out of the 5,000/hour limit.
