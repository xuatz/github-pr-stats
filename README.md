# GitHub PR Stats

A small CLI that measures pull-request and code-review health across a GitHub org: who opens PRs, who reviews them, and who reviews whose. Each run syncs recent changes from GitHub into a local PR store (a SQLite file) and prints a report computed from it. `bun run serve` shows the same reports from that store in your browser on localhost; there is no hosted server.

Run these commands from the repository root with [Bun](https://bun.sh) 1.4.5 or later.

```sh
bun install
bun run stats --org my-org --team my-team    # last 90 days, team members' PRs
bun run stats --help
bun run sync --org my-org --since 2021-12-20 # resumable backfill without a report
bun run serve                                # browse the PR store at http://localhost:4319
```

The GitHub token comes from `$GITHUB_TOKEN`, or from `gh auth token` if that is unset. See the [usage guide](docs/usage.md) for options and output formats.

## Development

Run `bun test` and `bun run typecheck` from the repository root. Tests live alongside the modules they exercise.

## Repo layout

- [`src/main.ts`](src/main.ts) runs the CLI.
- [`src/scope/`](src/scope/) selects owners and repos and filters PRs.
- [`src/github/`](src/github/) handles GitHub search, retries and response caching.
- [`src/store/`](src/store/) manages the SQLite PR store and incremental sync.
- [`src/reports/`](src/reports/) computes team and personal reports.
- [`src/output/`](src/output/) renders HTML reports and shareable cards.
- [`src/server/`](src/server/) serves reports locally and handles URL filters.
- [`GLOSSARY.md`](GLOSSARY.md) defines project terms. [`docs/adr/`](docs/adr/) records design decisions.
- [`AGENTS.md`](AGENTS.md) and [`docs/agents/`](docs/agents/) cover setup for coding agents.

Issues are tracked in [GitHub Issues](https://github.com/xuatz/github-pr-stats/issues).
