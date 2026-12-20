// ---------- personal report (issue #27) ----------
// Pure: no I/O. `--user <login>` prints this instead of the team report, and
// the full report (#31) builds one per person from the PRs it already fetched.
// Reviews are counted with the shared rules in aggregate.ts (`isReview`,
// `countedPRs`, `waitStart`, `classifyApprovals`), never re-derived.

import { reviewRequests } from "./requests.ts";
import {
  type ApprovalKind, approvalShares, classifyApprovals, countedPRs, DEFAULT_RUBBER_STAMP, finalPRSize, firstApproval, hours, hoursToFirstReview,
  isReview, isRubberStamp, median, type PR, type Review, reviewStartedAt, type RubberStampThresholds, waitStart,
} from "./aggregate.ts";
import { buildRecap, type Period, type Reviewed } from "./recap.ts";
import { dayWindow, previousPeriod } from "../github/search-range.ts";

export type UserReportOptions = {
  /** The person the report is about. Matched case-insensitively, as GitHub does. */
  login: string;
  org: string;
  /** YYYY-MM-DD, whole UTC days: `since` from 00:00:00Z, `until` through 23:59:59Z. */
  since: string;
  until: string;
  /** Human-readable repository scope for the header, e.g. `describeScope()`. */
  scope: string;
  includeBots: boolean;
  now: Date;
  /** Thresholds for the PR-level rubber-stamp flag on authored PRs; `DEFAULT_RUBBER_STAMP` if left out. */
  rubberStamp?: RubberStampThresholds;
  /** IANA time zone for the recap's calendar facts (busiest month, weekday, hour, streak). */
  timeZone: string;
  /**
   * PRs read for the period of the same length before `since`, as for this one,
   * or null when the PR store doesn't cover all of it. The recap compares the
   * two periods only when these are given.
   */
  previous?: PR[] | null;
};

export type AuthoredPR = {
  repo: string; number: number; title: string; url: string; createdAt: string;
  state: "merged" | "open" | "closed";
  /** Final PR size: additions + deletions as the PR stands now. */
  finalLines: number;
  /** **Time to first review**; null if nobody has reviewed it. */
  hoursToFirstReview: number | null;
  /** The PR's first approval was a possible **Rubber-stamp approval** (about the PR, not any reviewer). */
  possibleRubberStamp: boolean;
};

/** What started the turnaround clock: `waitStart()` picked the ready-for-review event or creation. */
export type StartEvent = "ready for review" | "created";

export type ReviewedPR = {
  repo: string; number: number; title: string; url: string;
  author: string;
  /** The user's reviews on this PR submitted in the range, in order. */
  states: Review["state"][];
  /** The user's first review submission on this PR, ever (it may be before the range). */
  firstReviewAt: string;
  /**
   * Hours from `waitStart()` to the user's earliest review start on this PR. Null when
   * that first review was before the range: it belongs to an earlier period.
   */
  turnaroundHours: number | null;
  startEvent: StartEvent | null;
  /**
   * What the user's approval on this PR was, if they gave it in the range:
   * a possible **Rubber-stamp approval**, a **Leading approval** or a
   * **Follow-on approval**. Null when they didn't approve it in the range.
   */
  approval: ApprovalKind | null;
};

export type ReviewStateCounts = {
  approved: number; changesRequested: number; commented: number; dismissed: number;
};

/** Everything the personal report shows. Plain data, so it serializes as-is for `--json`. */
export type UserReport = {
  requests: ReturnType<typeof reviewRequests>;
  login: string; org: string; since: string; until: string; scope: string; includeBots: boolean;
  generatedAt: string;
  rubberStamp: RubberStampThresholds;
  recap: ReturnType<typeof buildRecap>;
  /** PRs the user authored that were created in the range. */
  authored: {
    opened: number;
    /** Merged so far (any time up to now), as in the team report. */
    merged: number;
    medianHoursToFirstReview: number | null;
    prs: AuthoredPR[];
  };
  /** The user's **Reviews** submitted in the range, on anyone else's PRs, whenever those were created. */
  reviews: {
    prsReviewed: number;
    /** Every review in the range, not distinct PRs. */
    byState: ReviewStateCounts;
    medianTurnaroundHours: number | null;
    timedPRs: number;
    /** Repositories with at least `MIN_REPO_PRS` timed PRs first, then the rest; fastest median first within each. */
    turnaroundByRepo: { repo: string; timedPRs: number; medianTurnaroundHours: number }[];
    /** Possible **Rubber-stamp approvals** the person gave in the range. */
    rubberStampApprovals: number;
    /** **Leading** / **Follow-on approvals** given in the range. */
    leadingApprovals: number;
    followOnApprovals: number;
    leadingShare: number | null;
    followOnShare: number | null;
    prs: ReviewedPR[];
  };
};

/** The repository scope for the header: the org, the repos searched, and the repos left out. */
export function describeScope(o: { org: string; repos: string[]; excludeRepos: string[] }): string {
  const base = o.repos.length ? `${o.org}: ${o.repos.join(", ")}` : `all repos in ${o.org}`;
  return o.excludeRepos.length ? `${base}, excluding ${o.excludeRepos.join(", ")}` : base;
}

const byTime = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);

/**
 * The recap's inputs for one period, people only: human PRs `isUser` opened in
 * it, and human PRs by others with a Review by `isUser` submitted in it.
 */
function recapPeriod(unique: (PR & { author: string })[], isUser: (x: string | null) => boolean, inRange: (ts: string) => boolean,
  includeBots: boolean): Period {
  const opened = unique.filter((pr) => isUser(pr.author) && inRange(pr.createdAt));
  const reviewed: Reviewed[] = [];
  for (const pr of unique) {
    if (isUser(pr.author) || pr.isBot) continue;
    const mine = pr.reviews
      .filter((r) => isUser(r.author) && isReview(pr, r, includeBots))
      .sort((x, y) => byTime(x.submittedAt!, y.submittedAt!));
    const inRangeReviews = mine.filter((r) => inRange(r.submittedAt!));
    if (!inRangeReviews.length || mine[0].isBot) continue;
    const firstAt = mine[0].submittedAt!;
    reviewed.push({
      pr, firstReviewAt: firstAt, mine, inRange: inRangeReviews,
      turnaroundHours: inRange(firstAt) ? hours(waitStart(pr, firstAt), firstAt) : null,
    });
  }
  return { opened, reviewed };
}

/**
 * The personal report for `opts.login` from already-fetched PRs. Pass every
 * PR in scope so missing request histories count toward coverage, or supply
 * the person's precomputed requests when building all reports together.
 * It picks out
 * - authored PRs and individual requests on PRs **created** in the range, and
 * - the user's **Reviews** **submitted** in the range, on any PR in `prs`
 *   whatever its creation date, never on the user's own PRs.
 * Bot-authored PRs and bot reviews count only with `includeBots`, as in the team report.
 */
export function buildUserReport(prs: PR[], opts: UserReportOptions, requests?: UserReport["requests"]): UserReport {
  const { includeBots } = opts;
  const rubberStamp = opts.rubberStamp ?? DEFAULT_RUBBER_STAMP;
  const login = opts.login.toLowerCase();
  const isUser = (x: string | null) => x?.toLowerCase() === login;
  const range = dayWindow(opts.since, opts.until);
  const inRange = (ts: string) => ts >= range.from && ts <= range.to;

  const unique = countedPRs([...new Map(prs.map((p) => [p.id, p])).values()], includeBots);

  // ---- authored ----
  const opened = unique
    .filter((pr) => isUser(pr.author) && inRange(pr.createdAt))
    .sort((x, y) => byTime(x.createdAt, y.createdAt));
  const authoredPRs: AuthoredPR[] = opened.map((pr) => {
    const a = firstApproval(pr, includeBots);
    return {
      repo: pr.repo, number: pr.number, title: pr.title, url: pr.url, createdAt: pr.createdAt,
      state: pr.state === "MERGED" ? "merged" : pr.state === "OPEN" ? "open" : "closed",
      finalLines: finalPRSize(pr),
      hoursToFirstReview: hoursToFirstReview(pr, includeBots),
      possibleRubberStamp: !!a && isRubberStamp(pr, a, rubberStamp),
    };
  });
  const ttfr = authoredPRs.map((p) => p.hoursToFirstReview).filter((h): h is number => h !== null);

  // ---- reviews ----
  const byState: ReviewStateCounts = { approved: 0, changesRequested: 0, commented: 0, dismissed: 0 };
  const reviewedPRs: ReviewedPR[] = [];
  const approvals = { rubberStamps: 0, leading: 0, followOn: 0 };
  for (const pr of unique) {
    if (isUser(pr.author)) continue; // a Review is by someone other than the author
    const mine = pr.reviews
      .filter((r) => isUser(r.author) && isReview(pr, r, includeBots))
      .sort((x, y) => byTime(x.submittedAt!, y.submittedAt!));
    const inRangeReviews = mine.filter((r) => inRange(r.submittedAt!));
    if (!inRangeReviews.length) continue;

    for (const r of inRangeReviews) {
      if (r.state === "APPROVED") byState.approved++;
      else if (r.state === "CHANGES_REQUESTED") byState.changesRequested++;
      else if (r.state === "COMMENTED") byState.commented++;
      else if (r.state === "DISMISSED") byState.dismissed++;
    }
    let approvalKind: ApprovalKind | null = null;
    for (const { approval, kind } of classifyApprovals(pr, includeBots, rubberStamp)) {
      if (!isUser(approval.author) || !inRange(approval.submittedAt!)) continue;
      approvalKind = kind;
      if (kind === "rubber-stamp") approvals.rubberStamps++;
      else if (kind === "leading") approvals.leading++;
      else approvals.followOn++;
    }

    const firstAt = mine[0].submittedAt!;
    const counts = inRange(firstAt);
    const startedAt = mine.map(reviewStartedAt).reduce((a, b) => a < b ? a : b);
    const start = waitStart(pr, startedAt);
    reviewedPRs.push({
      repo: pr.repo, number: pr.number, title: pr.title, url: pr.url, author: pr.author,
      states: inRangeReviews.map((r) => r.state),
      firstReviewAt: firstAt,
      turnaroundHours: counts ? hours(start, startedAt) : null,
      startEvent: counts ? (start === pr.createdAt ? "created" : "ready for review") : null,
      approval: approvalKind,
    });
  }
  const timed = reviewedPRs.flatMap(({ repo, turnaroundHours }) =>
    turnaroundHours === null ? [] : [{ repo, hours: turnaroundHours }]);
  const turnaroundByRepo = Array.from(Map.groupBy(timed, (p) => p.repo), ([repo, samples]) => ({
    repo, timedPRs: samples.length, medianTurnaroundHours: median(samples.map((p) => p.hours))!,
  })).sort((a, b) =>
    Number(b.timedPRs >= MIN_REPO_PRS) - Number(a.timedPRs >= MIN_REPO_PRS) ||
    a.medianTurnaroundHours - b.medianTurnaroundHours || a.repo.localeCompare(b.repo));

  reviewedPRs.sort((x, y) => byTime(x.firstReviewAt, y.firstReviewAt));

  const { leadingShare, followOnShare } = approvalShares(approvals);
  const current = recapPeriod(unique, isUser, inRange, includeBots);
  let previous = null;
  if (opts.previous) {
    const period = previousPeriod(opts.since, opts.until);
    const window = dayWindow(period.since, period.until);
    const earlier = countedPRs([...new Map(opts.previous.map((p) => [p.id, p])).values()], includeBots);
    previous = { ...period, ...recapPeriod(earlier, isUser, (ts) => ts >= window.from && ts <= window.to, includeBots) };
  }

  return {
    requests: requests ?? reviewRequests(unique.filter((p) => inRange(p.createdAt)), includeBots, login),
    login: opts.login, org: opts.org, since: opts.since, until: opts.until, scope: opts.scope,
    includeBots, generatedAt: opts.now.toISOString(), rubberStamp,
    recap: buildRecap(current.opened, current.reviewed, opts.timeZone, previous),
    authored: {
      opened: authoredPRs.length,
      merged: authoredPRs.filter((p) => p.state === "merged").length,
      medianHoursToFirstReview: median(ttfr),
      prs: authoredPRs,
    },
    reviews: {
      prsReviewed: reviewedPRs.length,
      byState,
      medianTurnaroundHours: median(timed.map((p) => p.hours)),
      timedPRs: timed.length,
      turnaroundByRepo,
      rubberStampApprovals: approvals.rubberStamps,
      leadingApprovals: approvals.leading,
      followOnApprovals: approvals.followOn,
      leadingShare,
      followOnShare,
      prs: reviewedPRs,
    },
  };
}

/** Review states as the report prints them. */
export const STATE_LABEL: Record<Review["state"], string> = {
  APPROVED: "approved", CHANGES_REQUESTED: "changes requested", COMMENTED: "commented",
  DISMISSED: "dismissed", PENDING: "pending",
};

/**
 * Repositories with fewer timed PRs than this sort after the rest in
 * `turnaroundByRepo`: a median of one or two PRs says little about a reviewer.
 */
export const MIN_REPO_PRS = 5;

/** One line on what turnaround is measured from, shown under every review list. */
export const TURNAROUND_NOTE =
  "Turnaround is how long a PR waited before the reviewer started their first review on it, " +
  "whether or not they were asked. The wait starts when the PR is marked ready for review, " +
  "or when it was opened if it was never a draft or was reviewed as a draft. " +
  "A review starts when GitHub created it (older data uses when it was submitted). " +
  "Request response time is different: the wait from each review request to the requested person's review.";
