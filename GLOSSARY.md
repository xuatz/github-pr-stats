# GitHub PR Stats

A tool that measures pull-request and code-review health across a GitHub org, computed fresh from GitHub on each run.

## Language

**Report**:
An artifact produced by a single run of the tool from the date range it queried: console tables, JSON, an HTML file or a chat post.
_Avoid_: Dashboard (for anything produced by a run)

**Dashboard**:
A hosted, always-on app that people open in a browser to see stats without running anything themselves.
_Avoid_: Report, page

**Review**:
A review formally submitted on a pull request by someone other than its author. Comments without a submitted review are informal feedback, not a **Review**.
_Avoid_: Feedback, comment (as synonyms for review)

**Unreviewed PR**:
A pull request with no **Review**. It may still have informal feedback from others, or have been merged by its author (a self-merge).
_Avoid_: No review, unreviewed (as a loose adjective for "nobody looked")
