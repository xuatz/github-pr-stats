// ---------- People section of the full report (issue #31) ----------
// Pure: no I/O. The default run (no `--user`) is the team report plus one
// personal report per involved person, each built with buildUserReport()
// from #27 out of the PRs the run already fetched: no per-person searches.

import { countedPRs, isReview, type PR } from "./aggregate.ts";
import { dayWindow } from "../github/search-range.ts";
import { reviewRequests } from "./requests.ts";
import { buildUserReport, type UserReport, type UserReportOptions } from "./user-report.ts";

/**
 * The PRs whose **creation date** is in `--since`..`--until`: the only PRs the
 * team report's tables count. The extra older-PRs search feeds people's review
 * sections, never these.
 */
export function prsCreatedInRange(prs: PR[], since: string, until: string): PR[] {
  const { from, to } = dayWindow(since, until);
  return prs.filter((p) => p.createdAt >= from && p.createdAt <= to);
}

/**
 * Everyone involved in the scope, case-insensitively de-duplicated (keeping
 * the first spelling seen), in no particular order:
 * - the author of every counted PR **created** in the range, and
 * - everyone who submitted a counted **Review** in the range on any PR passed,
 *   including PRs created before the range.
 * Commenters who never reviewed are left out. Bots are left out unless
 * `includeBots`, through the same `countedPRs`/`isReview` rules as the team report.
 */
export function involvedUsers(prs: PR[], o: { since: string; until: string; includeBots: boolean }): string[] {
  const { from, to } = dayWindow(o.since, o.until);
  const inRange = (ts: string) => ts >= from && ts <= to;
  const seen = new Map<string, string>();
  const add = (login: string) => {
    if (!seen.has(login.toLowerCase())) seen.set(login.toLowerCase(), login);
  };
  for (const pr of countedPRs(prs, o.includeBots)) {
    if (inRange(pr.createdAt)) add(pr.author);
    for (const r of pr.reviews) {
      if (r.author && isReview(pr, r, o.includeBots) && inRange(r.submittedAt!)) add(r.author);
    }
  }
  return [...seen.values()];
}

/** One row of the People summary table. */
export type PersonSummary = {
  login: string;
  authored: number;
  merged: number;
  medianHoursToFirstReview: number | null;
  /** Distinct PRs reviewed in the range. */
  prsReviewed: number;
  approved: number;
  changesRequested: number;
  commented: number;
  /** Possible rubber-stamp approvals given in the range. */
  rubberStamps: number;
  timedPRs: number;
  medianTurnaroundHours: number | null;
  /** Sort key: authored PRs plus distinct PRs reviewed. */
  activity: number;
};

export const personSummary = (r: UserReport): PersonSummary => ({
  login: r.login,
  authored: r.authored.opened,
  merged: r.authored.merged,
  medianHoursToFirstReview: r.authored.medianHoursToFirstReview,
  prsReviewed: r.reviews.prsReviewed,
  approved: r.reviews.byState.approved,
  changesRequested: r.reviews.byState.changesRequested,
  commented: r.reviews.byState.commented,
  rubberStamps: r.reviews.rubberStampApprovals,
  timedPRs: r.reviews.timedPRs,
  medianTurnaroundHours: r.reviews.medianTurnaroundHours,
  activity: r.authored.opened + r.reviews.prsReviewed,
});

/** Most active first (authored plus distinct PRs reviewed), then by login. */
export const byActivity = (x: PersonSummary, y: PersonSummary) =>
  y.activity - x.activity || x.login.toLowerCase().localeCompare(y.login.toLowerCase());

export type People = {
  /** Includes people who were asked but never authored or reviewed a PR. */
  requests: UserReport["requests"];
  /** Summary rows, most active first. */
  summary: PersonSummary[];
  /** Each person's personal report, keyed by login, in the same order as `summary`. */
  users: Record<string, UserReport>;
};

/**
 * A personal report for every involved person. Pass every PR the run
 * fetched: those created in the range and the older ones updated in it.
 * Compute requests across the whole scope once. A PR with missing history
 * could have asked anyone. Only authored and reviewed PRs are needed for
 * the rest of each person's report.
 */
export function buildPeople(prs: PR[], opts: Omit<UserReportOptions, "login">,
  includePerson: (login: string) => boolean = () => true): People {
  const unique = [...new Map(prs.map((p) => [p.id, p])).values()];
  const requests = reviewRequests(prsCreatedInRange(unique, opts.since, opts.until), opts.includeBots);
  const byReviewer = new Map(requests.rows.map((row) => [row.login.toLowerCase(), row]));
  const logins = involvedUsers(unique, opts).filter(includePerson);
  // Each person needs only the PRs they authored or reviewed, in either period.
  const byPerson = (list: PR[]) => {
    const byLogin = new Map<string, PR[]>(logins.map((l) => [l.toLowerCase(), []]));
    for (const pr of list) {
      const people = new Set<string>();
      if (pr.author) people.add(pr.author.toLowerCase());
      for (const r of pr.reviews) if (r.author) people.add(r.author.toLowerCase());
      for (const p of people) byLogin.get(p)?.push(pr);
    }
    return byLogin;
  };
  const current = byPerson(unique);
  const previous = opts.previous ? byPerson(opts.previous) : null;
  const reports = logins.map((login) => {
    const key = login.toLowerCase();
    const row = byReviewer.get(key);
    return buildUserReport(current.get(key)!, { ...opts, login, previous: previous?.get(key) ?? null },
      { ...requests, rows: row ? [row] : [] });
  });
  const summary = reports.map(personSummary).sort(byActivity);
  const byKey = new Map(reports.map((r) => [r.login, r]));
  return { requests, summary, users: Object.fromEntries(summary.map((s) => [s.login, byKey.get(s.login)!])) };
}
