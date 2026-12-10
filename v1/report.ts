// ---------- HTML report data (issue #10) ----------
// Pure: no I/O. Everything the `--html` report shows beyond the console
// tables is computed here; html.ts only renders it. Reviews are counted with
// the shared rule in aggregate.ts (`isReview`, `countedPRs`), never re-derived.

import {
  aggregate, approverStats, countedPRs, DEFAULT_RUBBER_STAMP, hoursToFirstReview, isReview, median, type PR,
  repoHealth, type ReviewerStats, rubberStampPRs, type RubberStampThresholds, sizeStats,
} from "./aggregate.ts";

const DAY_MS = 86400_000;

/** Monday (UTC) of the week containing `iso`, as YYYY-MM-DD. */
export function weekStart(iso: string): string {
  const d = new Date(iso.slice(0, 10) + "T00:00:00Z");
  const back = (d.getUTCDay() + 6) % 7; // Sunday -> 6, Monday -> 0
  return new Date(d.getTime() - back * DAY_MS).toISOString().slice(0, 10);
}

export type WeekPoint = {
  /** Monday of the week, YYYY-MM-DD (UTC). */
  week: string;
  opened: number;
  /** PRs from the run merged during this week. */
  merged: number;
  /** Median time to first review of the PRs opened this week; null if none were reviewed. */
  medianHoursToFirstReview: number | null;
};

/**
 * One point per week from the week of `since` to the week of `until`.
 * PRs are only fetched by creation date, so `merged` counts merges of those
 * PRs; a merge after the last week is left out.
 */
export function weeklySeries(prs: PR[], includeBots: boolean, since: string, until: string): WeekPoint[] {
  const weeks = new Map<string, { opened: number; merged: number; ttfr: number[] }>();
  for (let t = Date.parse(weekStart(since)); t <= Date.parse(weekStart(until)); t += 7 * DAY_MS) {
    weeks.set(new Date(t).toISOString().slice(0, 10), { opened: 0, merged: 0, ttfr: [] });
  }
  for (const pr of countedPRs(prs, includeBots)) {
    const opened = weeks.get(weekStart(pr.createdAt));
    if (opened) {
      opened.opened++;
      const h = hoursToFirstReview(pr, includeBots);
      if (h !== null) opened.ttfr.push(h);
    }
    if (pr.state === "MERGED" && pr.mergedAt) {
      const merged = weeks.get(weekStart(pr.mergedAt));
      if (merged) merged.merged++;
    }
  }
  return [...weeks].map(([week, w]) => ({
    week, opened: w.opened, merged: w.merged, medianHoursToFirstReview: median(w.ttfr),
  }));
}

/** Time-to-first-review histogram bins: a value goes in the first bin whose `maxHours` it is under. */
export const TTFR_BINS = [
  { label: "<1h", maxHours: 1 },
  { label: "1–4h", maxHours: 4 },
  { label: "4–8h", maxHours: 8 },
  { label: "8–24h", maxHours: 24 },
  { label: "1–3d", maxHours: 72 },
  { label: "3–7d", maxHours: 168 },
  { label: "7d+", maxHours: Infinity },
] as const;

export function ttfrHistogram(hours: number[]): { label: string; count: number }[] {
  const counts = TTFR_BINS.map((b) => ({ label: b.label as string, count: 0 }));
  for (const h of hours) counts[TTFR_BINS.findIndex((b) => h < b.maxHours)].count++;
  return counts;
}

/** Hour of day (0–23) in `timeZone` when each **Review** was submitted. */
export function reviewHourOfDay(prs: PR[], includeBots: boolean, timeZone: string): number[] {
  const fmt = new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone });
  const counts = Array<number>(24).fill(0);
  for (const pr of countedPRs(prs, includeBots)) {
    for (const r of pr.reviews) {
      if (isReview(pr, r, includeBots)) counts[Number(fmt.format(new Date(r.submittedAt!))) % 24]++;
    }
  }
  return counts;
}

export type ReviewerLoad = {
  /** Reviewers by PRs reviewed, most first. */
  reviewers: { login: string; prs: number }[];
  /** Reviews: (PR, reviewer) pairs, as in the reviewers table. */
  total: number;
  /** cumulative[i] = share of all reviews done by the top i + 1 reviewers. */
  cumulative: number[];
  /** Share of reviews done by the top 5 reviewers (all of them if fewer). */
  top5Share: number | null;
};

export function reviewerLoad(reviewers: Record<string, Pick<ReviewerStats, "prsReviewed">>): ReviewerLoad {
  const list = Object.entries(reviewers)
    .map(([login, s]) => ({ login, prs: s.prsReviewed.size }))
    .sort((x, y) => y.prs - x.prs || x.login.localeCompare(y.login));
  const total = list.reduce((n, r) => n + r.prs, 0);
  let run = 0;
  const cumulative = list.map((r) => (run += r.prs) / total);
  return {
    reviewers: list, total, cumulative,
    top5Share: cumulative.length ? cumulative[Math.min(5, cumulative.length) - 1] : null,
  };
}

export type ReviewPair = {
  /** Logins in alphabetical order. */
  a: string;
  b: string;
  /** PRs by `b` that `a` reviewed, and the other way round. */
  aReviewedB: number;
  bReviewedA: number;
  /** Both have reviewed the other. */
  mutual: boolean;
};

/** Every pair of people where one reviewed the other, busiest first. */
export function reviewPairs(pairs: Record<string, Record<string, number>>): ReviewPair[] {
  const byKey = new Map<string, ReviewPair>();
  for (const [author, rs] of Object.entries(pairs)) {
    for (const [reviewer, n] of Object.entries(rs)) {
      const [a, b] = [author, reviewer].sort();
      const p = byKey.get(`${a}\0${b}`) ??
        { a, b, aReviewedB: 0, bReviewedA: 0, mutual: false };
      if (reviewer === a) p.aReviewedB += n;
      else p.bReviewedA += n;
      p.mutual = p.aReviewedB > 0 && p.bReviewedA > 0;
      byKey.set(`${a}\0${b}`, p);
    }
  }
  return [...byKey.values()].sort((x, y) =>
    y.aReviewedB + y.bReviewedA - (x.aReviewedB + x.bReviewedA) || x.a.localeCompare(y.a)
  );
}

/** Open PRs older than this are listed as stale. */
export const STALE_OPEN_DAYS = 21;

export type StaleOpenPR = {
  repo: string; number: number; title: string; url: string; author: string;
  isDraft: boolean; ageDays: number; reviewed: boolean;
};

/**
 * Open PRs created more than `STALE_OPEN_DAYS` days before `asOf`, oldest first.
 * `state` is the PR's state now, so with a past `--until` a PR merged since
 * then is not listed.
 */
export function staleOpenPRs(prs: PR[], includeBots: boolean, asOf: Date): StaleOpenPR[] {
  return countedPRs(prs, includeBots)
    .filter((pr) => pr.state === "OPEN")
    .map((pr) => ({
      repo: pr.repo, number: pr.number, title: pr.title, url: pr.url, author: pr.author,
      isDraft: pr.isDraft,
      ageDays: Math.floor((asOf.getTime() - Date.parse(pr.createdAt)) / DAY_MS),
      reviewed: hoursToFirstReview(pr, includeBots) !== null,
    }))
    .filter((p) => p.ageDays > STALE_OPEN_DAYS)
    .sort((x, y) => y.ageDays - x.ageDays);
}

/** The time a stale PR's age is measured to: the end of `until`, or now if that is later. */
export const reportAsOf = (until: string, now: Date) =>
  new Date(Math.min(now.getTime(), Date.parse(until.slice(0, 10) + "T00:00:00Z") + DAY_MS));

export type ReportOptions = {
  /** Human-readable scope: the org, or every owner for a multi-owner run (`scopeLabel`). */
  scope: string;
  since: string;
  until: string;
  includeBots: boolean;
  now: Date;
  /** IANA time zone for the review hour-of-day chart. */
  timeZone: string;
  team?: { slug: string; inTeam: Record<string, boolean> };
  /** **Rubber-stamp approval** thresholds; `DEFAULT_RUBBER_STAMP` if left out. */
  rubberStamp?: RubberStampThresholds;
};

/** Everything the HTML report shows, from the PRs one run fetched. */
export function buildReport(prs: PR[], opts: ReportOptions) {
  const { includeBots } = opts;
  const { authors, reviewers, pairs } = aggregate(prs, includeBots);
  const repos = repoHealth(prs, includeBots);
  const sizes = sizeStats(prs, includeBots);
  const load = reviewerLoad(reviewers);
  const allTtfr = Object.values(authors).flatMap((a) => a.hoursToFirstReview);
  const asOf = reportAsOf(opts.until, opts.now);
  const stale = staleOpenPRs(prs, includeBots, asOf);
  const rubberStamp = opts.rubberStamp ?? DEFAULT_RUBBER_STAMP;

  const repoList = Object.values(repos);
  const merged = repoList.reduce((n, h) => n + h.merged, 0);
  const mergedUnreviewed = repoList.reduce((n, h) => n + h.mergedUnreviewed, 0);
  const opened = Object.values(authors).reduce((n, a) => n + a.opened, 0);

  return {
    ...opts,
    asOf,
    headline: {
      opened,
      merged,
      mergedUnreviewed,
      medianHoursToFirstReview: median(allTtfr),
      top5ReviewerShare: load.top5Share,
      reviewers: load.reviewers.length,
      staleOpen: stale.length,
    },
    weekly: weeklySeries(prs, includeBots, opts.since, opts.until),
    ttfrHistogram: ttfrHistogram(allTtfr),
    hourOfDay: reviewHourOfDay(prs, includeBots, opts.timeZone),
    load,
    authors,
    pairs,
    reviewPairs: reviewPairs(pairs),
    repos,
    sizes,
    stale,
    rubberStamp,
    rubberStamps: rubberStampPRs(prs, includeBots, rubberStamp),
    /** Leading vs follow-on approvals per reviewer, with the same rubber-stamp thresholds. */
    approvers: approverStats(prs, includeBots, rubberStamp),
  };
}

export type Report = ReturnType<typeof buildReport>;
