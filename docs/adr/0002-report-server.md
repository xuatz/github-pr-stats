# 2. Browse Reports with a local Report server, rendered on the server from the PR store

- Status: accepted
- Date: 2026-12-18
- Issue: [#34](https://github.com/xuatz/github-pr-stats/issues/34)

## Context

The `--html` **Report** is a static file with no scripts. At org scale it is 2.5–4 MB, with a collapsed section for every person. Changing the date range, repo or person means another run. Since [ADR 0001](0001-pr-store.md), runs read from a local **PR store**, so any view of a synced org can be computed locally in about a second.

[#16](https://github.com/xuatz/github-pr-stats/issues/16) ruled out a hosted **Dashboard**. That still stands.

## Decision

`bun run serve` (`src/server/serve.ts`) is a **Report server** (see `GLOSSARY.md`).

- **Server-rendered**: `Bun.serve` computes each page from the store per request with the existing pure functions (`buildReport`, `buildPeople`, `buildUserReport`) and renders it with `html.ts`. There's no JSON API, client app or build step. Filters are a plain GET form and links, so every page is a URL. A `served` render option adds person and repo links, the filter form and a short inline script that sorts tables. Without that option, `--html` stays the shareable single-file report, unchanged except that person review tables, there too, mark each PR the person gave a possible rubber-stamp approval on. Person links drop the author filter: a person's page picks their PRs itself, as `--user` does.
- **Store only**: it never syncs or calls GitHub, and needs no token. `bun stats` refreshes the store. Pages show "Data as of" and the same coverage warnings as `--offline`, naming the `bun stats` command to run. Team membership isn't stored, so there is no team filter.
- **Localhost only**: it listens on 127.0.0.1 and refuses requests whose Host isn't `localhost`, `127.0.0.1` or `[::1]`, against DNS rebinding.
- **First views**: the overview (the team report, with a linked People table instead of every person's section), a page per person (`/person/<login>`, with possible rubber-stamp approvals marked per PR), and repo drill-down (the overview filtered to one repo).
- **Seam**: `createHandler()` takes the store, clock and options and maps a `Request` to a `Response`. It is tested with a `:memory:` store. `serve-query.ts` reads the filters from a URL and writes them back into links.

## Consequences

- Browsing another date range, repo or person costs nothing extra once the store covers it.
- Every page is recomputed per request, with no caching. At the measured org scale (about 5,600 PRs) that takes on the order of a second, which is fine for one local user.
- A hosted, multi-user Dashboard is still out of scope.
