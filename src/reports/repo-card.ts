import { dayWindow } from "../github/search-range.ts";
import {
  classifyApprovals, countedPRs, finalPRSize, firstApproval, hours, hoursToFirstReview, isReview,
  isRubberStamp, median, reviewStartedAt, waitStart, type PR, type Review,
} from "./aggregate.ts";
import { buildRhythm, MIN_SPEED_PRS } from "./recap.ts";

type AuthoredPR = PR & { author: string };
type RepoActivity = {
  repo: string;
  opened: AuthoredPR[];
  reviewed: { pr: AuthoredPR; reviews: Review[] }[];
};

/** Like personal cards, count openings and review submissions on their own dates. */
export function repoActivity(prs: PR[], since: string, until: string) {
  const { from, to } = dayWindow(since, until);
  const inRange = (at: string) => at >= from && at <= to;
  const repos = new Map<string, RepoActivity>();
  for (const pr of countedPRs(prs, false)) {
    const opened = inRange(pr.createdAt);
    const reviews = pr.reviews.filter(r => isReview(pr, r, false) && inRange(r.submittedAt!));
    if (!opened && !reviews.length) continue;
    const key = pr.repo.toLowerCase();
    const activity: RepoActivity = repos.get(key) ?? { repo: pr.repo, opened: [], reviewed: [] };
    if (opened) activity.opened.push(pr);
    if (reviews.length) activity.reviewed.push({ pr, reviews });
    repos.set(key, activity);
  }
  return repos;
}

// Match the PR-level flag in the full report. Exclude the entire PR from awards,
// including other people's contributions, without changing repository totals.
function eligible(pr: PR) {
  const approval = firstApproval(pr, false);
  return !approval || !isRubberStamp(pr, approval);
}

type Score = { login: string; value: number; sample?: number };

function topFive(scores: Score[], order: "most" | "fastest" = "most") {
  const fastest = order === "fastest";
  const sorted = scores.filter(s => fastest || s.value > 0).sort((a, b) =>
    (fastest ? a.value - b.value : b.value - a.value) || a.login.localeCompare(b.login));
  return sorted.slice(0, 5).map(s => ({ ...s, rank: sorted.findIndex(p => p.value === s.value) + 1 }));
}

type Reviewer = {
  login: string; prs: number; leading: number; first: number; authors: Set<string>; turnaround: number[];
};

function reviewerAwards(reviewed: RepoActivity["reviewed"]) {
  const people = new Map<string, Reviewer>();
  let teamwork: { pr: PR; reviewers: number } | null = null;
  for (const { pr, reviews } of reviewed) {
    if (!eligible(pr)) continue;
    // Establish who went first from the whole history, then credit only
    // submissions in the selected period, including those on older PRs.
    const inPeriod = new Set(reviews);
    const history = pr.reviews.filter(r => isReview(pr, r, false))
      .sort((a, b) => a.submittedAt!.localeCompare(b.submittedAt!));
    const leading = classifyApprovals(pr, false).find(a => a.kind === "leading")?.approval;
    const byPerson = Map.groupBy(history, r => r.author!.toLowerCase());
    let reviewers = 0;
    for (const [key, mine] of byPerson) {
      if (!mine.some(r => inPeriod.has(r))) continue;
      reviewers++;
      const person: Reviewer = people.get(key) ?? {
        login: mine[0].author!, prs: 0, leading: 0, first: 0, authors: new Set(), turnaround: [],
      };
      person.prs++;
      person.authors.add(pr.author.toLowerCase());
      if (leading && inPeriod.has(leading) && leading.author!.toLowerCase() === key) person.leading++;
      if (inPeriod.has(mine[0])) {
        if (mine[0].submittedAt === history[0].submittedAt) person.first++;
        const start = mine.map(reviewStartedAt).reduce((a, b) => a < b ? a : b);
        person.turnaround.push(hours(waitStart(pr, start), start));
      }
      people.set(key, person);
    }
    if (reviewers > (teamwork?.reviewers ?? 1)) teamwork = { pr, reviewers };
  }
  const all = [...people.values()];
  const most = (score: (r: Reviewer) => number) => topFive(all.map(r => ({ login: r.login, value: score(r) })));
  const timed = all.filter(r => r.turnaround.length);
  const frequent = timed.filter(r => r.turnaround.length >= MIN_SPEED_PRS);
  // Rank at the same precision shown on the card so equal times share a medal.
  const fastest = topFive((frequent.length ? frequent : timed).map(r => ({
    login: r.login, value: Math.round(median(r.turnaround)! * 3600), sample: r.turnaround.length,
  })), "fastest");
  return {
    reviewers: most(r => r.prs), leading: most(r => r.leading), fastest,
    speedMinimum: frequent.length ? MIN_SPEED_PRS : 1,
    first: most(r => r.first), supported: most(r => r.authors.size),
    teamwork: teamwork && { ...story(teamwork.pr), reviewers: teamwork.reviewers },
  };
}

function story({ repo, number, url, title }: PR) {
  return { repo, number, url, title };
}

export function buildRepoCard({ repo, opened, reviewed }: RepoActivity, timeZone: string) {
  const merged = opened.filter(pr => pr.state === "MERGED" && pr.mergedAt);
  const contenders = merged.filter(eligible);
  const largest = contenders.length > 1 ? contenders.reduce((best, pr) =>
    finalPRSize(pr) > finalPRSize(best) ? pr : best) : null;
  const events = opened.map(pr => ({ at: pr.createdAt, pr: pr.id }));
  const reviewers = new Set<string>();
  for (const { pr, reviews } of reviewed) {
    for (const r of reviews) {
      events.push({ at: r.submittedAt!, pr: pr.id });
      reviewers.add(r.author!.toLowerCase());
    }
  }
  const authors = Map.groupBy(opened, pr => pr.author.toLowerCase());
  const topAuthors = topFive([...authors.values()].map(prs => ({
    login: prs[0].author, value: prs.filter(eligible).length,
  })));
  return {
    repo, opened: opened.length, merged: merged.length, reviewed: reviewed.length,
    authorCount: authors.size, reviewerCount: reviewers.size, topAuthors, ...reviewerAwards(reviewed),
    additions: merged.reduce((sum, pr) => sum + pr.additions, 0),
    deletions: merged.reduce((sum, pr) => sum + pr.deletions, 0),
    largest: largest && { ...story(largest), lines: finalPRSize(largest) },
    medianHoursToFirstReview: median(opened.flatMap(pr => hoursToFirstReview(pr, false) ?? [])),
    rhythm: buildRhythm(events, timeZone),
  };
}

export type RepoCard = ReturnType<typeof buildRepoCard>;
