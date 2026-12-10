// ---------- aggregation ----------
// Pure: no I/O, so tests can import it without running main.ts.

export type Review = {
  author: string | null;
  isBot: boolean;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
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
  reviewsTruncated: boolean;
  reviews: Review[];
};

export const median = (xs: number[]) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const hours = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 3600_000;

export type AuthorStats = {
  opened: number;
  merged: number;
  open: number;
  noReview: number;
  hoursToFirstReview: number[];
  hoursToMerge: number[];
};
export type ReviewerStats = {
  prsReviewed: Set<string>;
  // distinct PRs, so re-approving after a push counts once
  approved: Set<string>;
  changesRequested: Set<string>;
  commented: Set<string>;
  hoursToFirstReview: number[];
};

export function aggregate(prs: PR[], includeBots: boolean) {
  const authors: Record<string, AuthorStats> = {};
  const reviewers: Record<string, ReviewerStats> = {};
  // pairs[author][reviewer] = number of the author's PRs that reviewer reviewed
  const pairs: Record<string, Record<string, number>> = {};

  for (const pr of prs) {
    if (!pr.author || (!includeBots && pr.isBot)) continue;
    const a = (authors[pr.author] ??= {
      opened: 0, merged: 0, open: 0, noReview: 0,
      hoursToFirstReview: [], hoursToMerge: [],
    });
    a.opened++;
    if (pr.state === "MERGED" && pr.mergedAt) {
      a.merged++;
      a.hoursToMerge.push(hours(pr.createdAt, pr.mergedAt));
    }
    if (pr.state === "OPEN") a.open++;

    // Reviews by someone other than the author (self "reviews" are replies to comments).
    const reviews = pr.reviews.filter(
      (r) => r.author && r.author !== pr.author && r.submittedAt &&
        r.state !== "PENDING" && (includeBots || !r.isBot),
    );
    if (reviews.length === 0) {
      a.noReview++;
      continue;
    }
    const first = reviews.reduce((x, y) => (x.submittedAt! < y.submittedAt! ? x : y));
    a.hoursToFirstReview.push(hours(pr.createdAt, first.submittedAt!));

    const firstByReviewer = new Map<string, string>();
    for (const r of reviews) {
      const login = r.author!;
      const s = (reviewers[login] ??= {
        prsReviewed: new Set(), approved: new Set(), changesRequested: new Set(), commented: new Set(),
        hoursToFirstReview: [],
      });
      s.prsReviewed.add(pr.id);
      if (r.state === "APPROVED") s.approved.add(pr.id);
      else if (r.state === "CHANGES_REQUESTED") s.changesRequested.add(pr.id);
      else if (r.state === "COMMENTED") s.commented.add(pr.id);
      const prev = firstByReviewer.get(login);
      if (!prev || r.submittedAt! < prev) firstByReviewer.set(login, r.submittedAt!);
    }
    for (const [login, at] of firstByReviewer) {
      reviewers[login].hoursToFirstReview.push(hours(pr.createdAt, at));
      (pairs[pr.author] ??= {})[login] = (pairs[pr.author][login] ?? 0) + 1;
    }
  }
  return { authors, reviewers, pairs };
}
