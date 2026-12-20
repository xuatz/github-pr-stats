// ---------- aggregation ----------
// Pure: no I/O, so tests can import it without running main.ts.

export type Review = {
  author: string | null;
  isBot: boolean;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
  createdAt?: string; // absent from older stored reviews
  submittedAt: string | null;
};

export type PR = {
  id: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string | null;
  isBot: boolean;
  state: "OPEN" | "CLOSED" | "MERGED";
  createdAt: string;
  mergedAt: string | null;
  /** Missing on older store rows or incomplete histories. */
  requests?: {
    events: { login: string; isBot: boolean; at: string; removed: boolean }[];
    outstanding: { login: string; isBot: boolean }[];
    /** A team was asked at some point. Its members aren't fetched, so any of them may have been asked. */
    teamRequested?: boolean;
  };
  reviewsTruncated: boolean;
  reviews: Review[];
  // Draft-adjusted review timing and the unreviewed-PR split.
  isDraft: boolean;
  /** First ReadyForReviewEvent; null if the PR was never a draft, or still is one. */
  readyForReviewAt: string | null;
  mergedBy: string | null;
  /** PR conversation comments, first 50. */
  comments: { author: string | null; isBot: boolean }[];
  commentsTruncated: boolean;
  // PR size (issue #12)
  additions: number;
  deletions: number;
  changedFiles: number;
};

export const median = (xs: number[]) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
export const hours = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 3600_000;

/**
 * Why a PR has no Review, one bucket per PR, checked in this order: comments
 * from someone other than its author, then how it ended.
 */
export type UnreviewedSplit = {
  commented: number;
  selfMerged: number;
  mergedByOther: number;
  draft: number;
  open: number;
  closed: number;
};

export type AuthorStats = {
  opened: number;
  merged: number;
  open: number;
  noReview: number;
  unreviewed: UnreviewedSplit;
  /** From ready-for-review (or creation, if never a draft) to the first Review. */
  hoursToFirstReview: number[];
  /** Same, but always from creation, draft time included. */
  hoursToFirstReviewFromCreated: number[];
  hoursToMerge: number[];
};
export type ReviewerStats = {
  prsReviewed: Set<string>;
  // distinct PRs, so re-approving after a push counts once
  approved: Set<string>;
  changesRequested: Set<string>;
  commented: Set<string>;
  hoursToFirstReview: number[];
  hoursToFirstReviewFromCreated: number[];
};

/**
 * When a PR started waiting for review: when it was marked ready for review,
 * unless the review came while it was still a draft (then from creation).
 */
export const waitStart = (pr: PR, reviewedAt: string) =>
  pr.readyForReviewAt && pr.readyForReviewAt > pr.createdAt && pr.readyForReviewAt <= reviewedAt
    ? pr.readyForReviewAt
    : pr.createdAt;

/** Earliest observable start of a submitted review. Legacy rows only have submission time. */
export const reviewStartedAt = (r: Review) =>
  r.createdAt && r.createdAt < r.submittedAt! ? r.createdAt : r.submittedAt!;

/** A **Review** as GLOSSARY.md defines it: submitted, by someone other than the PR author. */
export const isReview = (pr: PR, r: Review, includeBots: boolean) =>
  !!r.author && r.author !== pr.author && !!r.submittedAt && r.state !== "PENDING" &&
  (includeBots || !r.isBot);

/** The PRs every table counts: known author, and no bots unless asked. */
export const countedPRs = (prs: PR[], includeBots: boolean) =>
  prs.filter((pr): pr is PR & { author: string } => !!pr.author && (includeBots || !pr.isBot));

/**
 * **Time to first review** for one PR, in hours, or null for an **Unreviewed PR**.
 * The same value `aggregate()` collects per author in `hoursToFirstReview`.
 */
export function hoursToFirstReview(pr: PR, includeBots: boolean): number | null {
  const firstAt = pr.reviews
    .filter((r) => isReview(pr, r, includeBots))
    .map((r) => r.submittedAt!)
    .sort()[0];
  return firstAt ? hours(waitStart(pr, firstAt), firstAt) : null;
}

// ---------- approvals (issue #26) ----------

/**
 * The first review in state APPROVED by someone other than the PR author
 * (bots only with `includeBots`), or null if nobody approved it. Comments and
 * change requests before it don't count.
 */
export function firstApproval(pr: PR, includeBots: boolean): Review | null {
  return pr.reviews
    .filter((r) => r.state === "APPROVED" && isReview(pr, r, includeBots))
    .reduce<Review | null>((x, y) => (x && x.submittedAt! <= y.submittedAt! ? x : y), null);
}

/**
 * Hours from `waitStart()` to a submitted review, the same clock as
 * **Time to first review**: an approval given while still a draft counts from creation.
 */
export const hoursToApproval = (pr: PR, approval: Review) =>
  hours(waitStart(pr, approval.submittedAt!), approval.submittedAt!);

/** **Time to first approval** for one PR, in hours, or null if nobody approved it. */
export function hoursToFirstApproval(pr: PR, includeBots: boolean): number | null {
  const a = firstApproval(pr, includeBots);
  return a ? hoursToApproval(pr, a) : null;
}

/** The two **Rubber-stamp approval** thresholds: `--rubber-stamp-min-lines` and `--rubber-stamp-max-hours`. */
export type RubberStampThresholds = {
  /** The PR's final size must be more than this many lines. */
  minLines: number;
  /** The approval must come this many hours after `waitStart()`, or sooner. */
  maxHours: number;
};
export const DEFAULT_RUBBER_STAMP: RubberStampThresholds = { minLines: 50, maxHours: 1.25 };

/**
 * Whether `approval` is a **Rubber-stamp approval**: an APPROVED review on a
 * PR whose final size is more than `minLines`, given within `maxHours` of
 * `waitStart()`. It takes any approval, not only the first, so a per-approval
 * breakdown can classify each one. The caller decides who counts (`isReview`).
 * It only measures elapsed time: a prompt to look at the PR, not a verdict.
 */
export const isRubberStamp = (pr: PR, approval: Review, t: RubberStampThresholds = DEFAULT_RUBBER_STAMP) =>
  approval.state === "APPROVED" && !!approval.submittedAt &&
  finalPRSize(pr) > t.minLines && hoursToApproval(pr, approval) <= t.maxHours;

export type RubberStampPR = {
  repo: string; number: number; title: string; url: string; author: string;
  /** Final PR size (additions + deletions), not the size when it was approved. */
  finalLines: number;
  changedFiles: number;
  hoursToFirstApproval: number;
};

/**
 * PRs whose first approval was a **Rubber-stamp approval**, largest first.
 * The flag is per PR: the approver is left out on purpose.
 */
export function rubberStampPRs(
  prs: PR[],
  includeBots: boolean,
  t: RubberStampThresholds = DEFAULT_RUBBER_STAMP,
): RubberStampPR[] {
  return countedPRs(prs, includeBots)
    .flatMap((pr) => {
      const a = firstApproval(pr, includeBots);
      if (!a || !isRubberStamp(pr, a, t)) return [];
      return [{
        repo: pr.repo, number: pr.number, title: pr.title, url: pr.url, author: pr.author,
        finalLines: finalPRSize(pr), changedFiles: pr.changedFiles, hoursToFirstApproval: hoursToApproval(pr, a),
      }];
    })
    .sort((x, y) => y.finalLines - x.finalLines || x.hoursToFirstApproval - y.hoursToFirstApproval);
}

// ---------- leading vs follow-on approvals (issue #29) ----------

export type ApprovalKind = "rubber-stamp" | "leading" | "follow-on";

/**
 * Each counted approval on a PR in `submittedAt` order, sorted into exactly
 * one group: a **Rubber-stamp approval** (checked wherever it falls in the
 * order); a **Follow-on approval** (someone else already gave an approval that
 * wasn't a rubber stamp); otherwise a **Leading approval**, including one that
 * comes after only rubber stamps. Only APPROVED reviews count (a dismissed
 * approval is DISMISSED, so it never does), only each person's first approval,
 * and the author and bots are left out as for any **Review**. Which commit an
 * approval was made on isn't fetched, so one after new commits is still a
 * follow-on.
 */
export function classifyApprovals(
  pr: PR,
  includeBots: boolean,
  t: RubberStampThresholds = DEFAULT_RUBBER_STAMP,
): { approval: Review; kind: ApprovalKind }[] {
  // login -> their first approval; a Map keeps submittedAt order.
  const firstByPerson = new Map<string, Review>();
  for (
    const r of pr.reviews
      .filter((r) => r.state === "APPROVED" && isReview(pr, r, includeBots))
      .sort((x, y) => (x.submittedAt! < y.submittedAt! ? -1 : x.submittedAt! > y.submittedAt! ? 1 : 0))
  ) {
    if (!firstByPerson.has(r.author!)) firstByPerson.set(r.author!, r);
  }
  let realApprovalSeen = false;
  return [...firstByPerson.values()]
    .map((approval) => {
      if (isRubberStamp(pr, approval, t)) return { approval, kind: "rubber-stamp" as const };
      const kind = realApprovalSeen ? "follow-on" as const : "leading" as const;
      realApprovalSeen = true;
      return { approval, kind };
    });
}

export type ApproverStats = {
  /** Every counted approval: one per PR, rubber stamps included. */
  approvals: number;
  /** Possible **Rubber-stamp approvals** this reviewer gave. */
  rubberStamps: number;
  leading: number;
  followOn: number;
};

/**
 * Approvals per reviewer, sorted into possible rubber stamps, leading and
 * follow-on approvals (see classifyApprovals).
 */
export function approverStats(
  prs: PR[],
  includeBots: boolean,
  t: RubberStampThresholds = DEFAULT_RUBBER_STAMP,
): Record<string, ApproverStats> {
  const approvers: Record<string, ApproverStats> = {};
  for (const pr of countedPRs(prs, includeBots)) {
    for (const { approval, kind } of classifyApprovals(pr, includeBots, t)) {
      const s = (approvers[approval.author!] ??= { approvals: 0, rubberStamps: 0, leading: 0, followOn: 0 });
      s.approvals++;
      if (kind === "rubber-stamp") s.rubberStamps++;
      else if (kind === "leading") s.leading++;
      else s.followOn++;
    }
  }
  return approvers;
}

/** Possible rubber stamps as a share of all of a reviewer's approvals. */
export const rubberStampShare = (s: ApproverStats) => (s.approvals ? s.rubberStamps / s.approvals : null);

/** Both percentages exclude possible rubber stamps. */
export function approvalShares(leading: number, followOn: number) {
  const total = leading + followOn;
  return {
    leadingShare: total ? leading / total : null,
    followOnShare: total ? followOn / total : null,
  };
}

/** Approvers by possible rubber stamps, most first, then by approvals, then by login. */
export const sortedApprovers = (approvers: Record<string, ApproverStats>) =>
  Object.entries(approvers).sort(([a, x], [b, y]) =>
    y.rubberStamps - x.rubberStamps || y.approvals - x.approvals || a.localeCompare(b)
  );

function unreviewedBucket(pr: PR, includeBots: boolean): keyof UnreviewedSplit {
  const commentedByOther = pr.comments.some(
    (c) => c.author && c.author !== pr.author && (includeBots || !c.isBot),
  );
  if (commentedByOther) return "commented";
  if (pr.state === "MERGED") return pr.mergedBy === pr.author ? "selfMerged" : "mergedByOther";
  if (pr.state === "OPEN") return pr.isDraft ? "draft" : "open";
  return "closed";
}

export function aggregate(prs: PR[], includeBots: boolean) {
  const authors: Record<string, AuthorStats> = {};
  const reviewers: Record<string, ReviewerStats> = {};
  // pairs[author][reviewer] = number of the author's PRs that reviewer reviewed
  const pairs: Record<string, Record<string, number>> = {};

  for (const pr of countedPRs(prs, includeBots)) {
    const a = (authors[pr.author] ??= {
      opened: 0, merged: 0, open: 0, noReview: 0,
      unreviewed: { commented: 0, selfMerged: 0, mergedByOther: 0, draft: 0, open: 0, closed: 0 },
      hoursToFirstReview: [], hoursToFirstReviewFromCreated: [], hoursToMerge: [],
    });
    a.opened++;
    if (pr.state === "MERGED" && pr.mergedAt) {
      a.merged++;
      a.hoursToMerge.push(hours(pr.createdAt, pr.mergedAt));
    }
    if (pr.state === "OPEN") a.open++;

    // Self "reviews" are replies to comments, so isReview leaves them out.
    const reviews = pr.reviews.filter((r) => isReview(pr, r, includeBots));
    if (reviews.length === 0) {
      a.noReview++;
      a.unreviewed[unreviewedBucket(pr, includeBots)]++;
      continue;
    }
    const first = reviews.reduce((x, y) => (x.submittedAt! < y.submittedAt! ? x : y));
    a.hoursToFirstReview.push(hoursToFirstReview(pr, includeBots)!);
    a.hoursToFirstReviewFromCreated.push(hours(pr.createdAt, first.submittedAt!));

    const firstByReviewer = new Map<string, string>();
    for (const r of reviews) {
      const login = r.author!;
      const s = (reviewers[login] ??= {
        prsReviewed: new Set(), approved: new Set(), changesRequested: new Set(), commented: new Set(),
        hoursToFirstReview: [], hoursToFirstReviewFromCreated: [],
      });
      s.prsReviewed.add(pr.id);
      if (r.state === "APPROVED") s.approved.add(pr.id);
      else if (r.state === "CHANGES_REQUESTED") s.changesRequested.add(pr.id);
      else if (r.state === "COMMENTED") s.commented.add(pr.id);
      const prev = firstByReviewer.get(login);
      const startedAt = reviewStartedAt(r);
      if (!prev || startedAt < prev) firstByReviewer.set(login, startedAt);
    }
    for (const [login, at] of firstByReviewer) {
      reviewers[login].hoursToFirstReview.push(hours(waitStart(pr, at), at));
      reviewers[login].hoursToFirstReviewFromCreated.push(hours(pr.createdAt, at));
      (pairs[pr.author] ??= {})[login] = (pairs[pr.author][login] ?? 0) + 1;
    }
  }
  return { authors, reviewers, pairs };
}

// ---------- PR size (issue #12) ----------

/**
 * Size buckets by lines changed (additions + deletions), smallest first.
 * A PR goes in the first bucket whose `maxLines` it does not exceed.
 */
export const SIZE_BUCKETS = [
  { name: "S", maxLines: 50 },
  { name: "M", maxLines: 250 },
  { name: "L", maxLines: 1000 },
  { name: "XL", maxLines: Infinity },
] as const;
export type SizeBucketName = (typeof SIZE_BUCKETS)[number]["name"];

/**
 * Final PR size: additions + deletions as fetched, not at the time of any
 * review (which commit a review was made on isn't fetched).
 */
export function finalPRSize(pr: PR) {
  return pr.additions + pr.deletions;
}
const sizeBucket = (lines: number): SizeBucketName =>
  SIZE_BUCKETS.find((b) => lines <= b.maxLines)!.name;

export type SizeBucketStats = {
  prs: number;
  hoursToFirstReview: number[];
  /** **Time to first approval** of each approved PR; its length is the approved PR count. */
  hoursToFirstApproval: number[];
  hoursToMerge: number[];
};

/** Median PR size per author, and time to first review / approval / merge per size bucket. */
export function sizeStats(prs: PR[], includeBots: boolean) {
  const linesByAuthor: Record<string, number[]> = {};
  const buckets = Object.fromEntries(
    SIZE_BUCKETS.map((b): [SizeBucketName, SizeBucketStats] => [
      b.name, { prs: 0, hoursToFirstReview: [], hoursToFirstApproval: [], hoursToMerge: [] },
    ]),
  ) as Record<SizeBucketName, SizeBucketStats>;

  for (const pr of countedPRs(prs, includeBots)) {
    const lines = finalPRSize(pr);
    (linesByAuthor[pr.author] ??= []).push(lines);
    const b = buckets[sizeBucket(lines)];
    b.prs++;
    const firstAt = pr.reviews
      .filter((r) => isReview(pr, r, includeBots))
      .map((r) => r.submittedAt!)
      .sort()[0];
    if (firstAt) b.hoursToFirstReview.push(hours(waitStart(pr, firstAt), firstAt));
    const approvalHours = hoursToFirstApproval(pr, includeBots);
    if (approvalHours !== null) b.hoursToFirstApproval.push(approvalHours);
    if (pr.state === "MERGED" && pr.mergedAt) b.hoursToMerge.push(hours(pr.createdAt, pr.mergedAt));
  }

  const authors: Record<string, { prs: number; medianLines: number }> = Object.fromEntries(
    Object.entries(linesByAuthor).map(([login, ls]) => [login, { prs: ls.length, medianLines: median(ls)! }]),
  );
  return { authors, buckets };
}

// ---------- repo review health (issue #14) ----------

/** Flag a repo when more than this share of its merged PRs are **Unreviewed PRs**. */
export const UNREVIEWED_SHARE_THRESHOLD = 0.5;
/** Flag a repo when one reviewer has more than this share of its reviews (bus factor). */
export const TOP_REVIEWER_SHARE_THRESHOLD = 0.5;
/** Flag a repo whose reviews all come from this many distinct reviewers or fewer. */
export const FEW_REVIEWERS_MAX = 2;
/**
 * Minimum sample before a repo is flagged: merged PRs for "mostly-unreviewed",
 * reviewed PRs for the two reviewer flags. Keeps a repo with one or two PRs
 * in the window from being flagged on noise.
 */
export const MIN_PRS_FOR_FLAGS = 5;

export type RepoFlag = "mostly-unreviewed" | "top-reviewer-majority" | "few-reviewers";

export type RepoHealth = {
  prs: number;
  merged: number;
  /** merged PRs with no **Review** */
  mergedUnreviewed: number;
  /** PRs with at least one **Review** */
  reviewedPRs: number;
  /** reviewer login -> number of this repo's PRs they reviewed */
  reviewers: Record<string, number>;
  /** the reviewer of the most PRs; `share` is of all (PR, reviewer) pairs in the repo */
  topReviewer: { login: string; prs: number; share: number } | null;
  flags: RepoFlag[];
};

/**
 * Per-repo review health. A reviewer counts once per PR, as in the reviewers
 * table, so "reviews" here means (PR, reviewer) pairs.
 */
export function repoHealth(prs: PR[], includeBots: boolean): Record<string, RepoHealth> {
  const repos: Record<string, RepoHealth> = {};
  for (const pr of countedPRs(prs, includeBots)) {
    const h = (repos[pr.repo] ??= {
      prs: 0, merged: 0, mergedUnreviewed: 0, reviewedPRs: 0, reviewers: {}, topReviewer: null, flags: [],
    });
    h.prs++;
    const reviewers = new Set(
      pr.reviews.filter((r) => isReview(pr, r, includeBots)).map((r) => r.author!),
    );
    if (pr.state === "MERGED") {
      h.merged++;
      if (reviewers.size === 0) h.mergedUnreviewed++;
    }
    if (reviewers.size) h.reviewedPRs++;
    for (const login of reviewers) h.reviewers[login] = (h.reviewers[login] ?? 0) + 1;
  }

  for (const h of Object.values(repos)) {
    const counts = Object.entries(h.reviewers).sort(([, x], [, y]) => y - x);
    const total = counts.reduce((n, [, c]) => n + c, 0);
    if (counts.length) h.topReviewer = { login: counts[0][0], prs: counts[0][1], share: counts[0][1] / total };

    if (h.merged >= MIN_PRS_FOR_FLAGS && h.mergedUnreviewed / h.merged > UNREVIEWED_SHARE_THRESHOLD) {
      h.flags.push("mostly-unreviewed");
    }
    if (h.reviewedPRs >= MIN_PRS_FOR_FLAGS) {
      if (h.topReviewer!.share > TOP_REVIEWER_SHARE_THRESHOLD) h.flags.push("top-reviewer-majority");
      if (counts.length <= FEW_REVIEWERS_MAX) h.flags.push("few-reviewers");
    }
  }
  return repos;
}
