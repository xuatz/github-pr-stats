# 1. Keep raw PR data in a local PR store, synced incrementally

- Status: accepted
- Date: 2026-12-12
- Issue: [#33](https://github.com/xuatz/github-pr-stats/issues/33)

## Context

[#16](https://github.com/xuatz/github-pr-stats/issues/16) decided this repo is a CLI that produces **Reports**, with no hosted **Dashboard**. Part of its reasoning was that "everything is computed fresh from GitHub on each run, so no stored history is needed."

At org scale, that part no longer holds. A measured run (one org, 90 days, 5,594 PRs, December 2026) took 126 search requests and about 21 minutes with an empty cache, because each page of 50 PRs takes GitHub 5–20 seconds. The response cache ([#22](https://github.com/xuatz/github-pr-stats/issues/22)) expires after 1 hour, so every cold run pays that again.

## Decision

The rest of #16 stands: this is still a CLI that produces Reports, used mostly by the maintainer, with no server and no hosting. What changes is the data path: runs read from a local **PR store** (see `GLOSSARY.md`), and each run brings it up to date incrementally.

- **Storage**: SQLite through `bun:sqlite`, at `$XDG_DATA_HOME/github-pr-stats/store.sqlite`, or `~/.local/share/github-pr-stats/` when `XDG_DATA_HOME` is unset, on every OS including macOS. `--store <path>` overrides it. Everything is kept and nothing is pruned. Deleting the file is the reset.
- **Rows**: one per PR. Each row holds the raw GraphQL node as JSON, plus indexed `id`, `owner`, `repo`, `author`, `createdAt`, `updatedAt` and `fetchedAt` columns. Rows are mapped to `PR` when they are read, so per-run choices such as the `owner/name` repo label stay in code. The database records a version of `SEARCH_QUERY`. When the code's query changes, the run resyncs automatically and prints why.
- **Sync targets**: coverage is tracked per **Sync target**: a whole org, a user account's repos, or a single repo (for `--my-repos` repos whose owner isn't otherwise synced). `--team`, `--author`, `--exclude-*`, `--repo`, `--user` and `--until` filter the store locally. The query-length warnings and the per-team-member searches go away for owner targets.
- **Coverage**: each target records C₀ (every PR created on or after C₀ has been fetched), U₀ (every PR updated on or after U₀ has been fetched) and its last sync time. A report for `--since S` is complete when S ≥ C₀ and S ≥ U₀. That covers the team report (PRs created in range), the People section, and `--user`'s reviews on older PRs, because a PR's last update is never earlier than a review on it.
  - First fill with `--since S`: fetch `created:S..now` and `updated:S..now created:<S`, then set C₀ = U₀ = S. This replaces the separate older-PRs search.
  - Backfill to S′ < C₀: fetch `created:S′..C₀` and `updated:S′..U₀ created:<S′`, so coverage stays one contiguous range.
  - Every run first syncs `updated:>=<last sync − 1 hour>` for each target in scope. The overlap absorbs search-index lag, and overwriting rows is idempotent. `--offline` skips the sync and warns if the range isn't covered.
- **Failure handling**: rows are written page by page, and a target's C₀, U₀ and last-sync time are committed only after its whole sync has finished, so an interrupted sync never claims coverage it doesn't have. WAL mode and a busy timeout let two runs share the file at once.
- **Repair**: `--resync` deletes the rows for the targets in scope and refetches them from C₀. Deleted PRs and PRs moved to another owner are otherwise left as they are, because that's rare.
- **The response cache** stays as it is, under the sync. It speeds up resuming an interrupted fill, and it caches team members, `/user/orgs` and the `--my-repos` discovery searches. `--no-cache` keeps its meaning. Team membership isn't stored.
- **Freshness is shown**: each run prints a sync summary per target. Reports say "Data as of <last sync>", and `--json` gets `store: { targets: [{ target, coveredFrom, updatedFrom, syncedAt }] }`.
- **The store is the default** data path straight away. There's no opt-in flag and no live-only path kept alongside it.
- **Code seams**: `store.ts` owns the schema, coverage and reads, with an injected path (`:memory:` in tests). `sync.ts` takes an injected search function and clock. Mapping a row to `PR` is a pure function. Aggregation (`aggregate()`, `buildUserReport()` and the rest) doesn't change.

## Consequences

- After the first fill, reruns cost a few search pages instead of a full fetch, and every view of a synced org (teams, people, repos, other date ranges in coverage) is local.
- A team's first fill now fetches the whole org (about 21 minutes once for the measured org, against about 1.5 minutes per run before), in exchange for everything after it being cheap.
- Reports are no longer "computed fresh from GitHub"; they are as fresh as the last sync, which is why they show it.
- A store is what a later local Report server ([#34](https://github.com/xuatz/github-pr-stats/issues/34)) would read; see [ADR 0002](0002-report-server.md). A hosted Dashboard is still out of scope.
