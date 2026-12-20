# GitHub PR Stats

A tool that measures pull-request and code-review health across a GitHub org. Each run syncs recent changes from GitHub into a local **PR store** and computes its report from that.

## Language

**Report**:
An artifact produced by a single run of the tool from the date range it queried: console tables, JSON, an HTML file, a chat post, or a page the **Report server** computes for one request.
_Avoid_: Dashboard (for anything produced by a run)

**Dashboard**:
A hosted, always-on app that people open in a browser to see stats without running anything themselves.
_Avoid_: Report, page

**Report server**:
A local process, started by hand with `bun run serve`, that computes **Reports** from the **PR store** for each page request and serves them on localhost only. It never talks to GitHub and has no auth, stored tokens or hosting, which is what keeps it from being a **Dashboard**. See `docs/adr/0002-report-server.md`.
_Avoid_: Dashboard, web app, UI (for the Report server)

**PR store**:
Raw pull-request data fetched from GitHub and kept on disk between runs, updated incrementally on each run. **Reports** are computed from it. It holds PRs, not requests, and is kept, unlike the response cache, which holds raw responses for an hour and is always safe to delete. See `docs/adr/0001-pr-store.md`.
_Avoid_: Cache, mirror, snapshot, database (for the PR store)

**Sync target**:
What the **PR store** syncs and tracks coverage for as a unit: a whole org (`org:x`), a user account's repos (`user:x`), or a single repo (`repo:x/y`) when its owner isn't synced as a whole. Filters such as `--team`, `--author` and `--repo` are applied to the store locally, not to the sync.
_Avoid_: Scope (the scope is which accounts a run reports on; it decides the sync targets)

**Review**:
A review formally submitted on a pull request by someone other than its author. Comments without a submitted review are informal feedback, not a **Review**.
_Avoid_: Feedback, comment (as synonyms for review)

**Unreviewed PR**:
A pull request with no **Review**. Reports split unreviewed PRs by what happened instead, taking the first that applies: someone other than the author left a PR conversation comment (informal feedback); the author merged it (a self-merge); someone else merged it; it is still an open draft; it is still open; it was closed unmerged. Inline code comments always belong to a review on GitHub, so an unreviewed PR's informal feedback can only be conversation comments.
_Avoid_: No review, unreviewed (as a loose adjective for "nobody looked")

**Time to first review**:
Hours from when a pull request started waiting for review to its first **Review**. A PR opened as a draft starts waiting when it is marked ready for review; time spent as a draft doesn't count. A **Review** given while the PR was still a draft is timed from creation.
_Avoid_: Response time measured from creation (for draft PRs)

**Reviewer turnaround**:
Hours from when a PR was ready for review to the earliest start of a submitted **Review** by that person, including unsolicited reviews. The clock starts at PR creation if the PR opened ready or the reviewer started while it was a draft. GitHub’s review creation time estimates when the reviewer started. If it is missing or later than submission, the report uses submission time instead.

**Time to first approval**:
Hours from when a pull request started waiting for review (the same start as **Time to first review**) to its first **Review** in state approved. Approvals by the author don't count, and bot approvals count only with `--include-bots`. Comments and change requests before it don't stop the clock.
_Avoid_: Approval time measured from creation (for draft PRs), time to first review (for approvals)

**Rubber-stamp approval**:
An approval given soon after a large pull request started waiting for review: by default, on a PR of more than 50 lines (final PR size: additions + deletions as the PR stands now) within 75 minutes. It measures elapsed time only, so it is a prompt to look at the PR and its review context, not a verdict on the review. It is counted per reviewer (who gave it), and a PR whose first approval was one is flagged in `--json`.
_Avoid_: Bad review, lazy approval

**Leading approval**:
The first approval on a pull request, in the order approvals were submitted, that is not a **Rubber-stamp approval**, including one that comes after only rubber stamps. The same approvals count as for **Time to first approval** (not the author's; bots only with `--include-bots`), only each person's first approval on the PR counts, and dismissed approvals never count. Leading percentage is the number of leading approvals divided by all of the reviewer’s counted approvals, including possible rubber stamps.
_Avoid_: First approval (the first one may be a rubber stamp)

**Follow-on approval**:
An approval, not a **Rubber-stamp approval**, given after someone else had already given a **Leading approval** on the same pull request. Follow-on percentage is the number of follow-on approvals divided by all of the reviewer’s counted approvals, including possible rubber stamps. Which commit an approval was made on isn't fetched, so an approval given after new commits still counts as a follow-on.
_Avoid_: Second approval, redundant approval

**Review request**:
A request for one person to review a PR. It remains active until that person submits a **Review** or the request is removed. A later request starts another wait. Team requests are excluded. An **Unsolicited review** in request reports means a person's first review on a PR came without an active individual request.

**Request response time**:
Elapsed hours from an individual **Review request** to the requested person's next submitted **Review** while the request was active. Only answered requests contribute to the median.

**Previous period**:
The whole UTC days of the same length that end the day before a **Report**'s range starts. Personal recaps compare against it only when every **Sync target**'s coverage in the **PR store** includes all of it, never from partial data.
_Avoid_: Last period, prior range
