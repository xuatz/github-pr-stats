# GitHub PR Stats

A small CLI that measures pull-request and code-review health across a GitHub org: who opens PRs, who reviews them, and who reviews whose. Each run syncs recent changes from GitHub into a local PR store (a SQLite file) and prints a report computed from it. `bun run serve` shows the same reports from that store in your browser on localhost; there is no hosted server.

The script lives in [`v1/`](v1/). It runs on [Bun](https://bun.sh):

```sh
cd v1
bun install
bun run stats --org my-org --team my-team    # last 90 days, team members' PRs
bun run stats --help
bun run serve                                # browse the PR store at http://localhost:4319
```

The GitHub token comes from `$GITHUB_TOKEN`, or from `gh auth token` if that is unset. See [`v1/README.md`](v1/README.md) for the options and output.

## Repo layout

- `v1/`: the CLI.
- `GLOSSARY.md`: the terms this project uses (report, review, unreviewed PR).
- `AGENTS.md` and `docs/agents/`: setup for coding agents (issue tracker, triage labels, domain docs).

Issues are tracked in [GitHub Issues](https://github.com/xuatz/github-pr-stats/issues).
