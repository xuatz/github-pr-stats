# GitHub PR Stats

A small CLI that measures pull-request and code-review health across a GitHub org: who opens PRs, who reviews them, and who reviews whose. `bun run stats` syncs recent changes from GitHub into a local PR store (a SQLite file) and prints a report computed from it. `bun run serve` shows the same reports from that store in your browser on localhost; there is no hosted server.

Run `bun install` from the repository root with [Bun](https://bun.sh) 1.4.5 or later. The offline report picker and local report server need no token. For syncing, the GitHub token comes from `$GITHUB_TOKEN`, or from `gh auth token` if that is unset.

## Command cheat sheet

Replace `my-org`, `my-repo`, `my-team` (team slug) and `alice` (GitHub login) with your own values. **`stats` syncs automatically** and defaults to the last 90 days. Use `sync` on its own to load data without generating a report.

| Task | Command |
| --- | --- |
| Sync recent changes | `bun run sync --org my-org` |
| Backfill history or resume an interrupted backfill | `bun run sync --org my-org --since 2021-12-20` |
| Pick reports for people or repositories offline | `bun run tui` |
| Browse stored reports at [localhost:4319](http://localhost:4319) | `bun run serve` |
| Entire organization | `bun run stats --org my-org` |
| One repository | `bun run stats --org my-org --repo my-repo` |
| PRs authored by one team's members | `bun run stats --org my-org --team my-team` |
| One person's PRs, reviews and review requests | `bun run stats --org my-org --user alice` |
| Only PRs authored by one person | `bun run stats --org my-org --author alice` |
| Repositories where you opened or reviewed PRs | `bun run stats --my-repos` |
| Recalculate from stored PRs without syncing | `bun run stats --org my-org --offline` |
| Save HTML and JSON reports | `bun run stats --org my-org --html report.html --json report.json` |

### Year-end reports and cards

Run `bun run tui` to generate cards from synced PRs. Choose **Repository report cards** for one HTML card per repo, or **Report cards** for one per person. Repo cards default to the last 365 days through the latest selected sync date. They celebrate [six team awards](docs/usage.md#repository-report-cards), including the top five reviewers, leading approvers and fastest reviewers.

To change the period, pick a calendar year or custom dates. Type to search, press **Tab** to toggle selections and **Enter** to continue. The picker also generates detailed personal reports or one overview for everyone. See the [offline report picker](docs/usage.md#offline-report-picker) for details.

To sync and generate one HTML report for the organization and a separate `<login>.html` card for each active human author or reviewer, run the following command.

```sh
bun run stats --org my-org --since 2026-01-01 --until 2026-12-31 \
  --html report-2026.html --cards ~/pr-cards/2026
```

Add `--team my-team` to limit cards to team members or `--user alice` for one person's report and card. Add `--offline` to reuse stored PRs if the store already covers the year. Rerunning replaces matching files. Nothing is sent or published.

See `bun run stats --help`, `bun run sync --help` or the [usage guide](docs/usage.md) for more options and output formats.

## Development

Run `bun test` and `bun run typecheck` from the repository root. Tests live alongside the modules they exercise.

## Repo layout

- [`src/main.ts`](src/main.ts) runs the CLI.
- [`src/tui/`](src/tui/) runs the offline report picker.
- [`src/scope/`](src/scope/) selects owners and repos and filters PRs.
- [`src/github/`](src/github/) handles GitHub search, retries and response caching.
- [`src/store/`](src/store/) manages the SQLite PR store and incremental sync.
- [`src/reports/`](src/reports/) computes team and personal reports.
- [`src/output/`](src/output/) renders HTML reports and shareable cards.
- [`src/server/`](src/server/) serves reports locally and handles URL filters.
- [`GLOSSARY.md`](GLOSSARY.md) defines project terms. [`docs/adr/`](docs/adr/) records design decisions.
- [`AGENTS.md`](AGENTS.md) and [`docs/agents/`](docs/agents/) cover setup for coding agents.

Issues are tracked in [GitHub Issues](https://github.com/xuatz/github-pr-stats/issues).
