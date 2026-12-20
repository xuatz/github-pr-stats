# GitHub PR review stats

Who opens PRs and who reviews them, for PRs created in a date window. By default a run prints the team report followed by a [People](#people) section with a row for everyone involved; `--user <login>` prints one person's report instead.

The token comes from `$GITHUB_TOKEN`, or from `gh auth token` if that is unset.

```sh
bun run stats --org my-org --team my-team                  # last 90 days, team members' PRs
bun run stats --org my-org --author alice --since 2026-10-01
bun run stats --org my-org --repo my-repo --json out.json     # every author, one repo
bun run stats --org my-org --exclude-author bigbot --exclude-repo sandbox
bun run stats --org my-org --team my-team --html report.html # also write an HTML report
bun run stats --org org-a --org org-b --personal       # two orgs plus your own repos
bun run stats --all-orgs                                # every org you belong to
bun run stats --org my-org --user alice --html alice.html   # one person's PRs and reviews
bun run stats --my-repos                                # repos you authored or reviewed in
bun run stats --my-repos --org my-org                   # ...only those in my-org
bun run stats --org my-org --offline                    # report from the PR store, no sync
bun run stats --help
bun run sync --org my-org --since 2021-12-20             # resumable history sync, no report
bun run tui                                             # choose people or repos offline
bun run serve                                           # browse the PR store at http://localhost:4319
```

## Offline report picker

Run `bun run tui` in a terminal. It reads the [PR store](#pr-store) locally without contacting GitHub or looking up credentials. For a different store, use `bun run tui --store <path>`. If the store is empty, sync first with `bun run sync --org my-org --since 2026-01-01`.

1. Choose **Repository report cards** for highlights by repo, **Report cards** for highlights by person, **Personal reports** for detailed PR and review tables, or **Overview** for one combined report covering everyone.
2. If several sync targets are available, use **Space** to toggle them and **Enter** to continue. Repo cards default to the last 365 days ending on the latest selected sync date. All reports offer calendar years, the last 90 days and custom inclusive UTC dates. Check the sync time and any partial coverage warnings.
3. For repo cards, type to filter by `owner/name`. For individual cards and personal reports, search by login. Move with **↑/↓** and press **Tab** to toggle a selection. Use **Backspace** to change the search. Earlier selections stay checked. Press **Enter** when done.
4. Choose an output directory and review the selection. You can edit the list, change the directory or start over. Choose **Generate** to write the files. The picker asks before replacing existing files. Press **Ctrl+C** at any prompt to cancel.

The default directory is `~/pr-reports/<start>_<end>/<kind>/`. Repo cards use `repo-cards/<owner>.<name>.html`. [Individual cards](#personal-highlights-and-shareable-cards) and personal reports use `<login>.html` in separate directories. The overview uses `overview.html`. Nothing is sent or published.

The picker includes human authors and reviewers and the repositories where they opened or reviewed PRs in the period. Repo cards count PRs opened in that period and how many of those have merged as of the sync. The reviewed total counts distinct PRs with a review submitted in the period, including older PRs. Bot PRs, bot reviews and self-reviews are excluded.

### Repository report cards

Each team award shows up to five people. Ties share a rank, with logins in alphabetical order. The card also celebrates the PR that brought the most reviewers together, the largest merge, code shipped and activity streaks when available.

| Award | What counts |
| --- | --- |
| Top reviewers | Distinct PRs reviewed, even if a reviewer submitted several reviews on one PR |
| Leading approvals | PRs where the person was first to approve |
| Fastest reviewers | Shortest median [reviewer turnaround](#personal-report---user), with the number of timed PRs shown for each person |
| First responders | PRs where the person submitted the first review, including comments and requests for changes |
| Most authors supported | Distinct people whose PRs they reviewed |
| Top authors | PRs opened |

The first review and leading approval on a PR can go to different people. Both use the PR's full history to determine who came first. A later review on an older PR can still earn credit for reviewing it. The speed award uses reviewers with at least five timed PRs. If nobody reaches five, it includes everyone with a timed PR.

## Scope

The scope is which accounts' repos are searched. The script picks it in this order, and the first that applies wins:

1. **Flags**: `--org <name>` (repeatable), `--all-orgs` and/or `--personal`.
2. **`GITHUB_PR_STATS_ORG`**, if set and no scope flag is given. It works like one `--org`.
3. **Your personal repos**, if you're a member of no org. The script prints a line saying so.
4. **Otherwise it stops with an error** that lists your orgs and the flags to choose with. That includes the case where you belong to exactly one org, because you might want only your personal repos. It never prompts.

- `--org a --org b` makes one combined report over both orgs.
- `--all-orgs` is every org you're a member of, printed before fetching starts. It can't be combined with `--org`, and doesn't include your personal repos.
- `--personal` is the repos owned by your own account (`user:<login>`). On its own it's only those repos; with `--org` it adds them to that org; with `--all-orgs` it covers everything.

The script lists your orgs (`GET /user/orgs`, one request) only when the choice depends on them: with `--all-orgs`, or when no scope flag or `GITHUB_PR_STATS_ORG` is given.

When the scope covers more than one owner, repos are named `owner/name` everywhere: console tables, the HTML report and `--json` (`prs[].repo`, the keys of `repos`), so two orgs' repos with the same name aren't merged. With one owner they keep their short name. `--json` has `scope` (a readable label) and `owners` (`[{ kind: "org" | "user", login }]`).

`--repo` and `--exclude-repo` take `owner/name`, whose owner must be in the scope. A bare name works when the scope has one owner, and is an error when it has several. `--team` needs a scope of exactly one org: several owners, or only your personal repos, is an error.

## People

With no `--user`, the output is the team report plus a **People** section: a personal report (the same one as [`--user`](#personal-report---user), built with `buildUserReport()`) for everyone involved. There's no flag for it; it's the default.

- **Who's involved**: everyone who authored a PR created in the range, or submitted a review in the range on a PR in scope. Commenters who never reviewed aren't included. Bots are left out unless `--include-bots` is set. Logins are matched case-insensitively.
- **Scope flags narrow both parts**: `--team`, `--author`, `--repo`, `--my-repos` and `--exclude-*` decide which PRs are fetched, and people come only from those PRs. With `--team`, for example, the list has the team's authors and everyone who reviewed their PRs, including reviewers outside the team.
- **Console**: after the team tables, a People table with one row per person: authored PRs, merged, median time to first review, distinct PRs reviewed, approved / changes requested / commented (every review, as in the personal report) and median review turnaround. It's sorted by activity, which is authored PRs plus distinct PRs reviewed, most first, then by login. Full per-person tables are only in `--html` and `--json`.
- **`--html`**: the team report, then a People section with the same summary table. Each name links to that person's section further down the page. Sections are collapsed (`<details>`), in the same activity order, and click to expand. To keep the file reasonable at a few hundred people and thousands of PRs, each section has a one-line summary and compact tables; the notes on turnaround and rubber stamps are said once at the top of the section. About 250 people and 5,000 PRs make a file of about 4 MB.
- **`--json`**: the team report plus `users: { <login>: <personal report> }`, each in the `--user` `--json` shape, in activity order.
- Each person's possible rubber-stamp approvals are counted (the `rubber stamps` column and their section), with the same thresholds as the [approvers table](#rubber-stamp-approvers). The per-PR flag can also appear on a person's authored PRs, as in `--user`.

**Older PRs.** A review submitted in the range on a PR created before it counts too. The [PR store](#pr-store) holds every PR updated since its coverage starts, and a PR's last update is never earlier than a review on it, so the report reads PRs created in the range plus PRs created before `--since` but updated since then.

These older PRs count only toward people's review sections. The team tables, headline numbers, the `prs` list in `--json` and the authored part of each personal report count only PRs created in the range, so the team report's numbers are the same as without the People section. There are no per-person `reviewed-by:` searches.

Measured scale (a real run, December 2026): one org with 5,594 PRs created over 90 days, plus 245 older PRs, and 118 involved people. Fetched straight from GitHub (before the PR store), that took 126 search requests and about 21 minutes with an empty cache, because each page of 50 PRs with their reviews and comments takes GitHub 5–20 seconds. It used under 500 of the hourly 5,000 GraphQL points. A rerun within the hour came entirely from the cache in under a second. The HTML report was 2.5 MB and the `--json` file 12 MB.

## Personal report (`--user`)

`--user <login>` prints a personal report for one person instead of the team report, in the console, in `--html` and in `--json`. The scope works as usual (see [Scope](#scope): `--org`, `--all-orgs`, `--personal`, `GITHUB_PR_STATS_ORG`, `--my-repos`, plus `--repo`, `--exclude-repo`, `--since`, `--until`, `--include-bots`). `--team`, `--author` and `--exclude-author` pick authors for the team report, so they can't be combined with `--user`: the script exits with an error and the help text. The login is matched case-insensitively.

The header shows the login, the date range and the repository scope. The report uses PR creation dates for authored PRs and [review requests](#review-requests), and submission dates for reviews.

In HTML, **How fast `<login>` starts reviewing, by repository** shows by default the repositories where the person reviewed at least 5 PRs (timed PRs, see below), fastest median first, up to 10. A median from one or two PRs says little, so those repositories sit behind **Show all**. If no repository has 5 yet, the 10 fastest show instead. At the bottom of the page, **PR details** lets you expand **PRs created** and **Reviews by PR** independently. Both lists start collapsed.

- **PRs created in range**: PRs the person authored whose **creation date** is between `--since` and `--until`, the same rule as the team report. Summary: PRs opened, merged so far (a merge after `--until` still counts) and median time to first review. Each row has repo#number (linked), title, final PR size, time to first review (blank if not reviewed) and state (merged, open or closed). A PR can carry the per-PR possible rubber-stamp flag, because that flag is about the PR.
- **Reviews submitted in range**: the person's reviews whose **`submittedAt`** is between `--since` and `--until`, on anyone else's PR, including PRs created before the range. Reviews on their own PRs are not reviews (see `GLOSSARY.md`). Summary: distinct PRs reviewed, review counts by state (approved, changes requested, commented, plus dismissed if any; every review counts, not distinct PRs), median review turnaround, and leading and follow-on approvals (see [Rubber-stamp approvers](#rubber-stamp-approvers)). Each row has repo#number (linked), title, PR author, the person's review states on it, turnaround and what started the clock.

Turnaround is measured from when the PR started waiting for review (ready for review, or creation for a PR opened ready or reviewed while still a draft: the same clock as time to first review) to the person's **earliest review start** on that PR. GitHub's review creation timestamp is the closest available estimate of when someone began reviewing. Only submitted reviews qualify. Older records without review creation times use submission times, as do reviews with a creation time later than submission. Every review counts in the totals, but only the first on each PR gives a turnaround. If their first review on a PR was before `--since`, a later review in the range still counts in the totals, but the PR has no turnaround (it shows as "first review before range"), so the same turnaround isn't counted in two periods.

Unsolicited reviews count. The review load table uses all PRs created in the range, including reviews submitted later. Filter the overview by repo to see each reviewer's median for that repo. In People and personal reports, **Timed PRs** counts only PRs where the person's first submission fell in the range. Personal reports show the median across those PRs and by repository: repositories with at least 5 timed PRs first, then the rest, fastest median first within each. Repositories without a timed PR are omitted. In JSON, see `reviews.timedPRs` and `reviews.turnaroundByRepo` (in that order) in each personal report.

The reviews section counts the person's possible rubber-stamp approvals, leading approvals and follow-on approvals, with the same rules and thresholds as the [approvers table](#rubber-stamp-approvers). Bot-authored PRs and bot reviews count only with `--include-bots`, as in the team report. When a section has no activity it says "No matching activity" instead of showing an empty table.

It reads the same PRs from the [PR store](#pr-store) as the team report, including older PRs updated since `--since` for reviews submitted in range. With `--json`, the report gets the same `store` field as the team report.

`--json` writes the report as built by `buildUserReport()` in [`user-report.ts`](../src/reports/user-report.ts): `{ login, org, since, until, scope, includeBots, generatedAt, rubberStamp, recap, requests, authored: { opened, merged, medianHoursToFirstReview, prs: [...] }, reviews: { prsReviewed, byState: { approved, changesRequested, commented, dismissed }, medianTurnaroundHours, rubberStampApprovals, leadingApprovals, followOnApprovals, leadingShare, followOnShare, prs: [...] } }`. `rubberStamp` holds the thresholds behind the authored PRs' flag.

### Review requests

The console, HTML reports and JSON `requests` field cover individual requests on PRs **created in range**, through the latest sync. The team table includes people who were asked but never reviewed, as well as people who reviewed without being asked. Use `--user <login>` or select a reviewer on the Report server to see each request, its status and the response time by PR.

- A request ends at the person's next submitted review or when someone removes the request. Repeated requests while one is active count once. A new request after either outcome starts a new wait. **Median response** uses only answered requests and measures elapsed time from request to submission.
- **Unanswered** includes outstanding requests on open PRs and requests that went unanswered before a PR closed or merged. Removed requests appear separately. An outstanding request with no matching timeline event has an unknown start.
- **PRs reviewed** counts distinct PRs. **Unsolicited** counts those where the person's first review had no active individual request. Team requests cannot be attributed to individuals. Bot filtering follows the other review tables.
- The sync fetches up to 100 request events, 100 outstanding requests and 100 reviews per PR. This section excludes PRs with truncated or missing histories. Even for one person, the excluded count covers all eligible PRs in scope because missing history can hide who was asked. The next online sync [enriches existing PRs](#sync-without-a-report) from the previous store format.

## Personal highlights and shareable cards

The person page and `--user --html` show a review recap above the detailed tables. The personal JSON includes the same highlights under `recap`. Bots are always excluded from highlights and cards.

The first four awards show the winner and up to two more eligible people on both the recap and the shareable card. Ties share a medal, with names in alphabetical order. In JSON, each award includes the additional people and their ranks in `runnersUp`.

- **Your MVP** reviewed the most distinct PRs you opened (at least two). Both MVP and Speed demon show the share of PRs you opened in the selected period that the winner reviewed so far, and your median wait for their first review on those PRs.
- **Speed demon** goes to the reviewer with the shortest median wait for their first submitted review. We rank reviewers by how many of your PRs they reviewed (at least five), highest first. We stop before the first reviewer whose count is less than half the previous count. For example, with counts of 21, 15 and 6, only the first two compete. With 12, 10 and 6, all three compete. The clock starts when the PR is ready for review and stops when that person submits their first review. If the PR was never a draft or they reviewed it as a draft, the clock starts when you opened it.
- **Coding soulmate** maximizes the smaller of the two counts of PRs reviewed for each other, with at least two in each direction.
- **Secret admirer** approved the most of your PRs (at least two) without ever being individually requested on them; a request that was later removed still counts as asked. A team request counts as asking every member, and team members aren't fetched, so PRs with a team request are left out, as are PRs without a complete [request history](#review-requests).
- **New friendships** and **Since the previous period** compare the selected period with the one of the same length just before it (for 2026-11-01 to 2026-11-30, 2026-10-02 to 2026-10-31). New friendships names people who reviewed your PRs, or whose PRs you reviewed, now but not then. The comparison shows median final PR size and median time to first review on your PRs, how many authors, repos and collaborators you reviewed or worked with, and repos you opened or reviewed PRs in for the first time. Both appear only when every sync target in the PR store covers the whole previous period; a run never syncs further back for them, so sync an earlier `--since` first if they're missing. They're `null` in the JSON otherwise. Cards show only the changes that improved.
- **To the rescue** shows how many of your first human reviews came after more than 24 hours of waiting, their share of your first reviews, and the median wait for those PRs. It links to the three longest waits. Only this highlight skips Saturdays and Sundays in the report's time zone. All weekday hours count.
- **Review passport** shows how many authors and repos you reviewed when either count exceeds one. Reviews you give count by submission date, even on older PRs.
- **First on the scene** appears when you submitted the first human review on at least three PRs. It shows the count, the percentage of all PRs you reviewed, and the median wait for your submission on just the PRs where you were first. The clock starts as in **Speed demon**.
- **Raised the bar** counts PRs where you requested changes and later approved, with the approval in the period.
- **Your rhythm** reads PRs you opened and reviews you submitted in a time zone: the system's for `bun stats`, the server's for `bun run serve`. **Busiest month** needs activity in at least three months. **Favourite day** and **Night owl** (at least 20% of activity from 22:00 to 05:00), **Early bird** (05:00 to 09:00) or **Peak hour** need at least ten events. **Longest streak** counts consecutive working days with activity, from five; weekends neither break nor extend it.
- **Comeback** links to the merged PR of yours that received the most change requests (at least two).
- **Spring cleaner** shows up when you merged at least three PRs and removed more lines than you added across them. Generated files count too.
- A **persona** heads the recap and the card, such as The Guardian (at least three PRs reviewed per PR opened), The Builder, The First Responder, The Night Owl, The Spring Cleaner, The Explorer, The Minimalist or The All-Rounder. Each has a threshold. The one that clears its threshold by the widest margin wins, and The All-Rounder only when nothing else qualifies.

The personal JSON also includes line totals for merged PRs in `recap.code` and all six PR records in `recap.stories` when they qualify. Alongside **Comeback**, these cover the most distinct reviewers (at least two), most submitted reviews (at least three), longest time from opening to merge (at least two days), largest merged PR (at least 500 lines changed) and quickest reviewed merge (at least three reviewed merges). A PR that holds multiple records appears once.

Use `--cards` to write a separate, self-contained HTML file per active person. Run these examples from the repository root.

```sh
bun run stats --org my-org --team my-team --since 2026-01-01 --until 2026-12-31 --cards ~/pr-cards/2026
bun run stats --org my-org --user alice --since 2026-10-01 --until 2026-12-31 --cards ~/pr-cards/q4
```

For cards, `--team` and `--author` select recipients. Their reviews of other authors' PRs across the selected repos still count. `--exclude-author` removes recipients and their authored PRs. Without a recipient filter, all active human authors and reviewers get a card. Each file is named `<login>.html`. Reusing a directory replaces matching files and leaves other files in place.

Share the individual files with their recipients. Cards include totals, collaborator names and selected PR titles and links. They omit detailed tables and rubber-stamp flags. Nothing is sent or published.

## Your active repos (`--my-repos`)

`--my-repos` reports only on the repos you're active in. Before the main fetch it runs two searches over the date range: PRs you authored (`is:pr author:<you>`) and PRs you reviewed (`is:pr reviewed-by:<you>`). The distinct `owner/name` repos from both become the scope, as if you had passed `--repo owner/name` for each one. It prints how many repos it found and the first 10 before fetching. If you authored or reviewed no PR in the range, it stops with a message saying so instead of running an empty report.

- It counts as a scope by itself, across every owner you can see, so it needs no org choice and ignores `GITHUB_PR_STATS_ORG`.
- With `--org`, `--all-orgs` or `--personal` it keeps only the active repos owned by those accounts.
- Repos are named `owner/name` when the active repos have more than one owner. `--team` works when they all belong to one org.
- `--exclude-repo` still applies. Without `--org`/`--personal` it takes any `owner/name`, or a bare name when the active repos have one owner.
- It can't be combined with `--repo`.
- The two searches fetch only each PR's repo (100 per page), are split by date like the main search, and are cached like every other response.

## Sync without a report

Run from the repository root. To extend an existing store, point the command at the same file and choose an earlier date. Both commands below use the default store.

```sh
bun run sync --org my-org --since 2021-12-20
bun run serve
```

Use the date filter in the browser to see the older PRs. The default view still covers the last 90 days. You can also run `bun run stats --org my-org --since 2021-12-20 --offline` after the sync.

- Repeat `--org` for several organizations, or set `GITHUB_PR_STATS_ORG` for one. The default start date is 90 days ago. Pass `--store <path>` to sync, serve and stats to share a different file.
- The command works backwards in 30-day batches. Each finished batch extends the usable range. Set `--batch-days 7` for smaller steps. Logs show coverage, page counts and a rough estimate based on completed batches. Expect variation with PR volume and waits.
- **Pause and resume** with Ctrl-C and the same command. Use an explicit `--since` for a multi-day run. SQLite retains the active batch's search responses across restarts, so already fetched pages replay locally even after the one-hour stats cache expires. The batch is cleared after success. Changing the range, batch size or rebuild mode, or advancing coverage through another sync, can restart that batch. Completed coverage stays available.
- **Rate limits.** Requests run serially. The command checks the live GraphQL quota before starting and pauses at or below 500 remaining points until reset. Set `--reserve 1000` to leave more room for other work. A request can cross the threshold. Secondary limits use the server's retry delay or increasing waits, with up to three retries. If a retry fails permanently, rerun the same command after resolving the error.
- **Existing PRs.** Both sync and online stats upgrade the previous store format in place. They look up stored GitHub node IDs in groups of up to 50, adding review creation times, outstanding requests and request history. Old reviews have no IDs, so each PR's review list is refreshed together with its requests. Other fields stay intact until the normal update search refreshes that PR. Completed PRs are skipped on retry. An unavailable PR stops the upgrade and identifies the affected URL. Check access before considering a full replacement.
- **Full replacement.** Use `--resync` only for repair. It fetches at least the entire previously covered range before replacing it, even with a small batch size. A PR no longer visible to your token can disappear from the replacement. Ordinary history backfills need no such flag.

## PR store

Runs read from a local **PR store**: raw PRs fetched from GitHub and kept between runs, in SQLite at `$XDG_DATA_HOME/github-pr-stats/store.sqlite`, or `~/.local/share/github-pr-stats/store.sqlite` when `XDG_DATA_HOME` isn't set (on macOS too). `--store <path>` uses another file. Ordinary syncs retain older rows. See [ADR 0001](../docs/adr/0001-pr-store.md) for why.

**Sync targets.** The store syncs and tracks coverage per **Sync target**: a whole org (`org:x`) or your account's repos (`user:x`) for each owner in scope. With `--my-repos`, each repo is its own target (`repo:x/y`) unless its owner is already synced as a whole. `--team`, `--author`, `--exclude-author`, `--repo`, `--exclude-repo`, `--user`, `--until` and bot filtering are applied to the store locally, so a team's report, a person's report or another repo of a synced org needs no extra searches.

**Coverage.** Each target records when its coverage starts: every PR created on or after it, and every PR updated on or after it, has been fetched. A report for `--since` is complete when `--since` is on or after that point.

- **First fill**: the first run for a target fetches PRs created since `--since` and PRs created before it but updated since, then covers from `--since`. For a team this means fetching the whole org once: about 21 minutes for the org measured under [People](#people), against about 1.5 minutes per run for just the team before.
- **Every run** first fetches each target's PRs updated since an hour before its last sync, overwriting the stored rows. The hour's overlap absorbs GitHub's search-index lag. After the first fill this is usually one or two search pages.
- **Backfill**: an earlier `--since` than the target's coverage fetches only the gap, so coverage stays one range.
- Coverage advances after each successful sync batch. The dedicated sync command saves unfinished search pages in SQLite. Online stats uses the one-hour [response cache](#response-cache).
- Known additive query upgrades use [enrichment](#sync-without-a-report). An incompatible query change triggers a full replacement.
- Reports can read the store during a sync. Run one sync at a time per target to keep progress consistent.

Each run prints a line per target, such as `org:my-org: 37 PRs updated since 2026-12-11 08:14, covered from 2026-09-13`, then `Data as of <last sync>`. The HTML report's header says the same, and `--json` gets `store: { targets: [{ target, coveredFrom, updatedFrom, syncedAt }] }`, with UTC timestamps.

- `--offline` skips the sync and reports from what's stored, warning about each target that was never synced, doesn't cover `--since`, or was stored with an older query.
- `--resync` stages freshly fetched rows and swaps them into the store with their coverage in one transaction after the target finishes. A failed replacement leaves the original rows available. Otherwise a PR deleted on GitHub, or moved to another owner, stays in the store as it was.

## Response cache

For `bun run stats`, each raw GitHub response (every GraphQL search page, the team member list for `--team`, your org list and the `--my-repos` searches) is saved as one JSON file in `$XDG_CACHE_HOME/github-pr-stats/`, or `~/.cache/github-pr-stats/` when `XDG_CACHE_HOME` isn't set. A rerun within an hour of the same request reuses the saved response instead of asking GitHub again, so rerunning over the same date range is quick and doesn't use up the rate limit. The cache is per user, so it is shared across checkouts and worktrees.

- Entries expire 1 hour after they were written. There's no option to change this. An expired file is deleted when the script finds it.
- `--no-cache` fetches everything from GitHub, and still saves the fresh responses for the next run.
- Files are named by a sha256 of the request (the GraphQL query and its variables, or the REST endpoint and its params). Your token is never stored in them.
- Deleting the directory is always safe. A corrupt file or a directory that can't be written doesn't stop a run: the script fetches from GitHub and at most prints a warning.

When some responses came from the cache, the script says how many, and the GraphQL rate limit it prints may be from a cached response.

`--exclude-author <login>` and `--exclude-repo <name>` (both repeatable; `--exclude-repo` also takes `owner/name`, see [Scope](#scope)) leave out PRs by that author or in that repo, for example one prolific author or a repo that doesn't use reviews, so they don't dominate the totals and medians. They are applied to the [PR store](#pr-store) locally, so the excluded PRs are still synced but never counted. With `--team` or `--author` an excluded login is dropped from the author list, and with `--repo` an excluded repo is dropped from the repo list.

It prints these tables, then the [People](#people) table: PR authors, unreviewed PRs by what happened instead (comments from others, self-merged, merged by someone else, draft, open, closed), reviewers, the most common author → reviewer pairs, PR size, approvers (possible rubber stamps, leading and follow-on approvals per reviewer), and repo review health. `--json` also writes the raw PRs with their reviews, plus the size stats (`sizes`), the PRs whose first approval was a possible rubber stamp (`rubberStamps`), the approvers table (`approvers`), repo health (`repos`) and each person's report (`users`).

## HTML report

`--html <path>` writes a report as one self-contained HTML file: no scripts, fonts or external data, charts drawn as inline SVG, and a light or dark color scheme that follows the viewer's system setting. It can be used together with `--json`. Its sections:

- Headline numbers: PRs opened and merged, the share of merged PRs with no review, the median time to first review and the share of reviews done by the top 5 reviewers.
- Weekly trends: PRs opened and merged per week, and the median time to first review of the PRs opened each week. Weeks start on Monday (UTC). Merges are counted only for PRs created in the date window.
- **Activity seasonality** overlays January–June and July–December for PRs opened and distinct PRs reviewed per reviewer. Each point shows the trailing 28-day count divided by four, sampled four times a month. Reviews count by submission date even on older PRs. The monthly heatmap scales each contributor’s counts to their own average. For complete half-years the table shows each two-month period’s share of monthly counts. A PR reviewed in two months counts in both. On person pages and in `--user --html`, the dashed line shows the selected scope’s average at each position in the half-year, scaled to the person’s mean.
  - With no explicit start date, this section uses up to 24 complete UTC months already synced for all selected targets. Other sections still default to 90 days. Set `--since` or the form’s start date to restrict the comparison. To fill in earlier history, run `bun run stats --org my-org --since 2024-12-01` with the desired start date. No extra GitHub requests are made for the charts.
- Review timing: the time-to-first-review distribution, and reviews by hour of day in the time zone of the machine that ran the script.
- Review load: PRs reviewed and median turnaround per reviewer, plus a load-concentration curve (the share of all reviews done by the top N reviewers).
- Author × reviewer: a heatmap of the top 15 authors and reviewers, and the busiest pairs with whether they review each other.
- Repos: the repo review health table below, plus review, approval and merge time by final PR size.
- Approvers: the per-reviewer table of possible rubber stamps, leading and follow-on approvals, described under [Rubber-stamp approvers](#rubber-stamp-approvers).
- People: the summary table and a collapsed section per person, described under [People](#people).

## Report server (`bun run serve`)

`bun run serve` starts a local web server that shows Reports from the [PR store](#pr-store) in your browser, at `http://localhost:4319`. It listens on 127.0.0.1 only and answers only requests addressed to `localhost`, `127.0.0.1` or `[::1]`, so another web page can't read it by pointing its own domain at your machine. It never talks to GitHub and needs no token: run `bun run stats` to sync the store first, and again to refresh it. See [ADR 0002](../docs/adr/0002-report-server.md).

- **Overview** (`/`): the same sections as the [HTML report](#html-report), computed for each page request. The People table links to a page per person instead of a collapsed section per person, so the page stays small.
- **Person** (`/person/<login>`): that person's report, as with `--user`. In the reviews table, each PR they gave a possible rubber-stamp approval on is marked, as it now is in `--html` too (`approval` on each reviewed PR in `--json`: `rubber-stamp`, `leading`, `follow-on` or null).
- **Filters**: a form at the top of every page sets the date range (default the last 90 days), the [Sync targets](#pr-store) (default every stored one), repos, authors and whether bots count, as in `--since`, `--until`, `--repo`, `--author` and `--include-bots`. Repo names, reviewers and authors link to the filtered overview or their person page, keeping the other filters. Filters are in the URL, so a page can be bookmarked or reloaded. A person page has no author filter: like `--user`, it shows the PRs that person authored, reviewed or was asked to review. `--team` isn't offered, because team membership comes from GitHub and isn't stored.
- **Sorting**: click a table header to sort by that column, and click again to reverse. This is the only script on the page.
- **Freshness**: each page says "Data as of" the oldest last sync of its targets, and warns, with the `bun run stats` command to run, when the date range starts before a target's coverage or a target was stored with an older search query.

Options: `--port <n>` (default 4319), `--store <path>`, `--rubber-stamp-min-lines <n>` and `--rubber-stamp-max-hours <h>`, as for `bun run stats`. `--html` stays the single-file report to share.

## PR size

Size is lines changed: additions + deletions. It is the final PR size, as the PR stands when the script runs, not the size when it was reviewed or approved (which commit a review was made on isn't fetched). The script reports each author's median PR size, and for each size bucket the PR count, the median time to first review, the number of approved PRs, the median time to first approval and the median time to merge:

| Bucket | Lines changed |
| ------ | ------------- |
| S      | 0–50          |
| M      | 51–250        |
| L      | 251–1000      |
| XL     | 1001+         |

The buckets are `SIZE_BUCKETS` in [`aggregate.ts`](../src/reports/aggregate.ts).

Time to first approval is the time to the first review in state approved by someone other than the author, with the same clock as time to first review: from ready for review, or from creation for a PR opened ready or approved while still a draft. Comments and change requests before it don't stop the clock. Bot approvals count only with `--include-bots`.

## Rubber-stamp approvers

This table shows who is potentially giving out rubber-stamp approvals, and who mostly approves PRs that someone else had already approved properly. Each PR's approvals are taken in the order they were submitted, and each one lands in exactly one group:

1. Possible rubber stamp: the approval came soon after the PR started waiting for review, and the PR is large. By default that is within 75 minutes, on a final PR size of more than 50 lines (exactly 50 lines doesn't count; exactly 75 minutes does). It is checked wherever the approval falls in the order.
2. Follow-on: not a rubber stamp, and someone else had already given an approval on this PR that wasn't a rubber stamp.
3. Leading: anything else. That's the first real approval, including one that comes after only rubber stamps.

Change the rubber-stamp thresholds with:

- `--rubber-stamp-min-lines <n>`: the PR must be more than `n` lines (default 50).
- `--rubber-stamp-max-hours <h>`: the approval must come within `h` hours (default 1.25; fractions such as `0.5` work).

Only reviews in state approved count; dismissed approvals are ignored. If one person approves the same PR twice, only their first approval counts. Approvals by the PR author don't count, and bot approvals count only with `--include-bots`.

The table shows one row per reviewer, sorted by possible rubber stamps and then by total approvals, highest first. It shows `approvals` and a count and percentage for each category. **All three percentages use the reviewer's total counted approvals**, including possible rubber stamps. For example, 48 possible rubber stamps, 32 leading approvals and 20 follow-on approvals give 48%, 32% and 20% respectively. The percentages add up to 100% before rounding.

The rubber-stamp flag measures elapsed time only, so treat a high count as a prompt to look at that reviewer's approvals, not as a verdict. With `--team` the table gets the same `team` column (`in-team` or `external`) as the reviewer table. It is printed in the console, is a section in the `--html` report, and is `approvers` in `--json` (`{ login: { approvals, rubberStamps, leading, followOn, rubberStampShare, leadingShare, followOnShare, inTeam? } }`).

The console and HTML don't list the individual PRs. `--json` keeps the PRs whose first approval was a possible rubber stamp as `rubberStamps` (`{ thresholds: { minLines, maxHours }, prs: [...] }`, each with repo#number, title, author, final PR size, files changed and time to first approval), for looking into a reviewer's approvals.

Known limitation: which commit an approval was made on isn't fetched, so an approval given after new commits were pushed still counts as a follow-on, even though it looked at code the earlier approval didn't.

## Repo review health

One row per repo, with these flags (thresholds are constants in [`aggregate.ts`](../src/reports/aggregate.ts)):

- `mostly-unreviewed`: more than half of the repo's merged PRs are unreviewed PRs (no review by anyone but the author). Branch protection may be missing.
- `top-reviewer-majority`: one reviewer has more than half of the repo's reviews (bus factor). A reviewer counts once per PR, as in the reviewers table.
- `few-reviewers`: all of the repo's reviews come from one or two people.

A repo needs at least 5 merged PRs in the window for `mostly-unreviewed`, and at least 5 reviewed PRs for the two reviewer flags, so a repo with a couple of PRs isn't flagged on noise.

Time to first review starts when a PR was marked ready for review, so time spent as a draft doesn't count. A review given while the PR was still a draft is timed from creation. `--json` also has the creation-based times, as `hoursToFirstReviewFromCreated`.

`--team` only picks the PR authors; reviewers can be anyone. With `--team`, the reviewer table gets a `team` column (`in-team` or `external`) and a line under it with how many reviews came from team members and how many from others. A review here is one reviewer on one PR, as in the `PRs reviewed` column. In `--json`, the top level gets `team` (the slug), `teamMembers` (every member's login) and `reviewLoad` (`{ inTeam, external }`), and each entry under `reviewers` gets `inTeam: true|false`. `teamMembers` is the whole team, including members left out with `--exclude-author`: their PRs are not counted, but their reviews still count as in-team. An `--author` who is not on the team is included as usual but counts as external when reviewing. Bot reviewers are left out unless you pass `--include-bots`; with it, they count as external, because bots aren't team members. Without `--team` the output is unchanged.

The script uses one GraphQL search request per 50 PRs, with reviews included in the same request. When a page takes longer than GitHub's roughly 10-second limit, GitHub answers with an empty response. The script retries it after a short wait, dropping to 25 and then 10 PRs per page if it keeps timing out, and never caches an empty response. The sync searches each target as a whole, never per team member or author. The first page of each search also gives the hit count, so a date range is split (and that page discarded) only when it has more than 1,000 hits. A first fill costs 2 GraphQL points per page of 50 PRs, out of the 5,000/hour limit (under 500 for the 90-day org measured under [People](#people)); later runs cost a few points each. GitHub caps a search query at 256 characters. Sync queries name only a target and a date range, so they stay under it even for the longest owner and repo names, but the script still warns if one wouldn't.
