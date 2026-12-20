// Highlights for a personal report (#39, #42). Both lists have already been
// deduplicated and filtered by their respective dates in buildUserReport.
import { finalPRSize, hours, hoursToFirstReview, isReview, median, type PR, type Review, waitStart } from "./aggregate.ts";

export const MIN_SPEED_PRS = 5;
/** Calendar facts need this many activity events before they say anything. */
export const MIN_RHYTHM_EVENTS = 10;

export type Reviewed = {
  pr: PR & { author: string };
  firstReviewAt: string;
  /** The person's reviews on this PR, ever, in submission order. */
  mine: Review[];
  /** The ones submitted in the range. */
  inRange: Review[];
};

type Story = Pick<PR, "repo" | "number" | "url" | "title"> & {
  reviewers?: number;
  reviews?: number;
  hoursToMerge?: number;
  changeRequests?: number;
  lines?: number;
  speedrunHours?: number;
};

type Partner = { login: string; received: number; given: number; medianHours: number };

/** One period's recap inputs: PRs the person opened in it, and PRs they reviewed in it. */
export type Period = { opened: PR[]; reviewed: Reviewed[] };

// Show up to three people. Ties share a rank, with names in a stable order.
function winner<T extends { login: string }>(people: T[], score: (p: T) => number) {
  const [first, ...rest] = people.sort((a, b) => score(b) - score(a) || a.login.localeCompare(b.login));
  if (!first) return null;
  const tied = rest.filter(p => score(p) === score(first)).length;
  const runnersUp = rest.slice(0, 2).map(p => ({
    ...p, rank: people.findIndex(other => score(other) === score(p)) + 1,
  }));
  return { ...first, tied, runnersUp };
}

// Compare frequent reviewers when their counts stand apart. With similar
// counts (e.g. 12, 10, 6), everyone above the minimum competes on speed.
function fastestReviewer(partners: Partner[]) {
  const ranked = partners.filter(p => p.received >= MIN_SPEED_PRS).sort((a, b) => b.received - a.received);
  const gap = ranked.findIndex((p, i) => i > 0 && p.received < ranked[i - 1].received / 2);
  return winner(gap < 0 ? ranked : ranked.slice(0, gap), p => -p.medianHours);
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const formatters = new Map<string, Intl.DateTimeFormat>();

/** Calendar date, weekday (0 = Sunday) and hour of a timestamp in `timeZone`. */
function local(ts: string, timeZone: string) {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", hourCycle: "h23",
    });
    formatters.set(timeZone, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  const date = `${p.year}-${p.month}-${p.day}`;
  return { date, weekday: new Date(`${date}T00:00:00Z`).getUTCDay(), hour: Number(p.hour) % 24 };
}

const addDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);

// Bun 1.4.5 provides Temporal, but TypeScript 5.9 doesn't declare it yet.
interface ZonedDateTime {
  dayOfWeek: number;
  epochMilliseconds: number;
  add(duration: { days: number }): ZonedDateTime;
  startOfDay(): ZonedDateTime;
}
declare const Temporal: { Instant: { from(ts: string): { toZonedDateTimeISO(zone: string): ZonedDateTime } } };

/** Count elapsed time up to each local Saturday, then resume at local Monday midnight. */
function weekdayHours(start: string, end: string, timeZone: string) {
  let cursor = Temporal.Instant.from(start).toZonedDateTimeISO(timeZone);
  const until = Date.parse(end);
  let elapsed = 0;
  while (cursor.epochMilliseconds < until) {
    const weekday = cursor.dayOfWeek <= 5;
    const next = cursor.add({ days: (weekday ? 6 : 8) - cursor.dayOfWeek }).startOfDay();
    if (weekday) elapsed += Math.min(next.epochMilliseconds, until) - cursor.epochMilliseconds;
    cursor = next;
  }
  return elapsed / 3600_000;
}

/** The longest run of consecutive working days with activity. Weekends neither break nor extend it. */
function longestStreak(dates: Set<string>) {
  const workdays = [...dates].filter(d => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay())).sort();
  let best = { days: 0, from: "", to: "" };
  let run = { days: 0, from: "", to: "" };
  for (const d of workdays) {
    const prev = run.to;
    const next = prev && addDays(prev, new Date(`${prev}T00:00:00Z`).getUTCDay() === 5 ? 3 : 1);
    run = next === d ? { ...run, days: run.days + 1, to: d } : { days: 1, from: d, to: d };
    if (run.days > best.days) best = run;
  }
  return best;
}

type Activity = { at: string; pr: string };

export function buildRhythm(events: Activity[], timeZone: string) {
  const byMonth = new Map<string, Set<string>>();
  const weekdays = Array(7).fill(0), hourly = Array(24).fill(0);
  const dates = new Set<string>();
  for (const e of events) {
    const t = local(e.at, timeZone);
    const month = t.date.slice(0, 7);
    byMonth.set(month, (byMonth.get(month) ?? new Set()).add(e.pr));
    weekdays[t.weekday]++;
    hourly[t.hour]++;
    dates.add(t.date);
  }
  const total = events.length;
  const enough = total >= MIN_RHYTHM_EVENTS;
  const share = (n: number) => n / total;

  const months = [...byMonth].map(([month, prs]) => ({ month, prs: prs.size }))
    .sort((a, b) => b.prs - a.prs || a.month.localeCompare(b.month));
  const day = weekdays.map((n, i) => ({ n, i })).sort((a, b) => b.n - a.n || a.i - b.i)[0];
  const sumHours = (hs: number[]) => hs.reduce((s, h) => s + hourly[h], 0);
  const night = share(sumHours([22, 23, 0, 1, 2, 3, 4])), early = share(sumHours([5, 6, 7, 8]));
  const peakHour = hourly.map((n, h) => ({ n, h })).sort((a, b) => b.n - a.n || a.h - b.h)[0].h;
  const streak = longestStreak(dates);

  return {
    timeZone,
    events: total,
    busiestMonth: months.length >= 3 ? months[0] : null,
    favouriteDay: enough ? { day: WEEKDAYS[day.i], share: share(day.n) } : null,
    timeOfDay: !enough ? null
      : night >= 0.2 ? { kind: "night" as const, share: night, peakHour }
      : early >= 0.2 ? { kind: "early" as const, share: early, peakHour }
      : { kind: "day" as const, share: share(hourly[peakHour]), peakHour },
    streak: streak.days >= 5 ? streak : null,
  };
}

export type Persona = { emoji: string; title: string; reason: string };

/**
 * One playful title from the strongest pattern: each candidate scores how far
 * it clears its own threshold (1 = just made it), and the highest wins, ties
 * going to the earlier one. Null when nothing stands out.
 */
function persona(s: {
  opened: number; reviewed: number; firstReviews: number; repos: number; nightShare: number; events: number;
  additions: number; deletions: number; medianLines: number | null;
}): Persona | null {
  const ratio = (a: number, b: number) => (a / b).toFixed(1).replace(/\.0$/, "");
  const candidates: [score: number, Persona][] = [];
  const add = (eligible: boolean, score: number, emoji: string, title: string, reason: string) => {
    if (eligible) candidates.push([score, { emoji, title, reason }]);
  };
  add(s.reviewed >= 10 && s.reviewed >= 3 * s.opened, s.opened ? s.reviewed / s.opened / 3 : Infinity,
    "🛡️", "The Guardian", s.opened
      ? `You reviewed ${ratio(s.reviewed, s.opened)} PRs for every one you opened.`
      : `You reviewed ${s.reviewed} PRs.`);
  add(s.firstReviews >= 10 && s.firstReviews >= s.reviewed / 2, s.firstReviews / s.reviewed / 0.5,
    "🚒", "The First Responder", `You were first to review ${s.firstReviews} of the ${s.reviewed} PRs you reviewed.`);
  add(s.events >= 20 && s.nightShare >= 0.25, s.nightShare / 0.25,
    "🦉", "The Night Owl", `${Math.round(s.nightShare * 100)}% of your activity came between 22:00 and 05:00.`);
  add(s.opened >= 10 && s.opened >= 2 * s.reviewed, s.reviewed ? s.opened / s.reviewed / 2 : Infinity,
    "🏗️", "The Builder", `You opened ${s.opened} PRs${s.reviewed ? ` and reviewed ${s.reviewed}` : ""}.`);
  add(s.deletions >= 500 && s.deletions > s.additions, s.deletions / Math.max(s.additions, 1),
    "🧹", "The Spring Cleaner", `You deleted ${(s.deletions - s.additions).toLocaleString("en-US")} more lines than you added.`);
  add(s.repos >= 5, s.repos / 5, "🧭", "The Explorer", `You reviewed code in ${s.repos} repositories.`);
  add(s.opened >= 10 && s.medianLines !== null && s.medianLines <= 50, 50 / Math.max(s.medianLines ?? 1, 1),
    "✂️", "The Minimalist", `Your median PR changed ${s.medianLines} lines.`);
  // The fallback: never outranks a real pattern.
  add(s.opened >= 5 && s.reviewed >= 5, 0, "⚖️", "The All-Rounder", `You opened ${s.opened} PRs and reviewed ${s.reviewed}.`);
  return candidates.reduce<[number, Persona] | null>((best, c) => (!best || c[0] > best[0] ? c : best), null)?.[1] ?? null;
}

/**
 * Who approved the person's PRs without ever being asked on them, by distinct PRs.
 * A team request counts as asking every member. Members aren't fetched, so PRs
 * with a team request, or without a complete request history, are left out.
 */
function secretAdmirers(opened: PR[]) {
  const admirers = new Map<string, { login: string; approved: number }>();
  for (const pr of opened) {
    if (!pr.requests || pr.requests.teamRequested) continue;
    const asked = new Set([...pr.requests.events, ...pr.requests.outstanding].map(r => r.login.toLowerCase()));
    const unasked = new Map<string, string>();
    for (const r of pr.reviews) {
      if (r.state !== "APPROVED" || !isReview(pr, r, false)) continue;
      const key = r.author!.toLowerCase();
      if (!asked.has(key)) unasked.set(key, r.author!);
    }
    for (const [key, login] of unasked) {
      const a = admirers.get(key) ?? { login, approved: 0 };
      a.approved++;
      admirers.set(key, a);
    }
  }
  return [...admirers.values()];
}

/** What a period's comparison looks at. `opened` holds human-authored PRs only. */
function periodFacts({ opened, reviewed }: Period) {
  const collaborators = new Map<string, string>();
  const repos = new Map<string, string>();
  const add = (map: Map<string, string>, name: string) => {
    if (!map.has(name.toLowerCase())) map.set(name.toLowerCase(), name);
  };
  const authored = opened.filter(pr => !pr.isBot);
  for (const pr of authored) {
    add(repos, pr.repo);
    for (const r of pr.reviews) if (isReview(pr, r, false)) add(collaborators, r.author!);
  }
  const authors = new Set<string>(), reviewedRepos = new Set<string>();
  for (const { pr } of reviewed) {
    add(collaborators, pr.author);
    add(repos, pr.repo);
    authors.add(pr.author.toLowerCase());
    reviewedRepos.add(pr.repo.toLowerCase());
  }
  const firstReviews = authored.flatMap(pr => hoursToFirstReview(pr, false) ?? []);
  return {
    collaborators, repos,
    medianLines: median(authored.map(finalPRSize)),
    medianHoursToFirstReview: median(firstReviews),
    authorsReviewed: authors.size,
    reposReviewed: reviewedRepos.size,
  };
}

/** Values for the selected period (`now`) and the one before it. */
export type Change = { now: number | null; before: number | null };

const byName = (a: string, b: string) => a.toLowerCase().localeCompare(b.toLowerCase());

/**
 * The selected period against `previous`, the one of the same length before
 * it: new collaborators, and how the person's numbers moved. Null without a
 * previous period, which the caller passes only when the store covers all of it.
 */
function compare(current: Period, previous: (Period & { since: string; until: string }) | null) {
  if (!previous) return { newFriends: null, changes: null };
  const now = periodFacts(current), before = periodFacts(previous);
  const change = (pick: (f: typeof now) => number | null): Change => ({ now: pick(now), before: pick(before) });
  return {
    /** People who reviewed the person's PRs, or whose PRs they reviewed, now but not in the previous period. */
    newFriends: [...now.collaborators].filter(([key]) => !before.collaborators.has(key)).map(([, login]) => login)
      .sort(byName),
    changes: {
      since: previous.since,
      until: previous.until,
      medianLines: change(f => f.medianLines),
      medianHoursToFirstReview: change(f => f.medianHoursToFirstReview),
      authorsReviewed: change(f => f.authorsReviewed),
      reposReviewed: change(f => f.reposReviewed),
      collaborators: change(f => f.collaborators.size),
      /** Repos the person opened or reviewed PRs in now, but not in the previous period. */
      newRepos: [...now.repos].filter(([key]) => !before.repos.has(key)).map(([, repo]) => repo).sort(byName),
    },
  };
}

export function buildRecap(
  opened: PR[], reviewed: Reviewed[], timeZone: string,
  previous: (Period & { since: string; until: string }) | null = null,
) {
  const given = new Map<string, number>();
  const repos = new Set<string>();
  const activity: Activity[] = [];
  const firstReviewWaits: number[] = [];
  const rescues: (Pick<PR, "repo" | "number" | "url"> & { waitHours: number })[] = [];
  let raisedTheBar = 0;
  for (const { pr, firstReviewAt, mine, inRange } of reviewed) {
    const author = pr.author.toLowerCase();
    given.set(author, (given.get(author) ?? 0) + 1);
    repos.add(pr.repo.toLowerCase());
    const first = inRange[0].submittedAt === firstReviewAt &&
      !pr.reviews.some(r => isReview(pr, r, false) && r.submittedAt! < firstReviewAt);
    if (first) {
      const start = waitStart(pr, firstReviewAt);
      const wait = hours(start, firstReviewAt);
      firstReviewWaits.push(wait);
      if (wait > 24) {
        const waitHours = weekdayHours(start, firstReviewAt, timeZone);
        if (waitHours > 24) rescues.push({ repo: pr.repo, number: pr.number, url: pr.url, waitHours });
      }
    }
    // Changes requested, then approved after the update: the approval is what lands in the range.
    if (inRange.some(a => a.state === "APPROVED" &&
      mine.some(c => c.state === "CHANGES_REQUESTED" && c.submittedAt! < a.submittedAt!))) raisedTheBar++;
    for (const r of inRange) activity.push({ at: r.submittedAt!, pr: pr.id });
  }

  const firstReviews = firstReviewWaits.length;
  rescues.sort((a, b) => b.waitHours - a.waitHours || a.repo.localeCompare(b.repo) || a.number - b.number);
  const received = new Map<string, { login: string; times: number[] }>();
  const records = opened.filter(pr => !pr.isBot).map(pr => {
    activity.push({ at: pr.createdAt, pr: pr.id });
    const reviews = pr.reviews.filter(r => isReview(pr, r, false))
      .sort((a, b) => a.submittedAt!.localeCompare(b.submittedAt!));
    const seen = new Set<string>();
    for (const r of reviews) {
      const key = r.author!.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const partner = received.get(key) ?? { login: r.author!, times: [] };
      partner.times.push(hours(waitStart(pr, r.submittedAt!), r.submittedAt!));
      received.set(key, partner);
    }
    const merged = !!pr.mergedAt;
    const hoursToMerge = pr.mergedAt ? hours(pr.createdAt, pr.mergedAt) : 0;
    return {
      pr, merged, reviewers: seen.size, reviews: reviews.length, hoursToMerge,
      changeRequests: merged ? reviews.filter(r => r.state === "CHANGES_REQUESTED").length : 0,
      lines: merged ? finalPRSize(pr) : 0,
      // Lower is better, so score the negated time. Only reviewed merges qualify.
      speedrunHours: merged && seen.size ? -hoursToMerge : -Infinity,
    };
  });

  const partners = [...received].map(([key, { login, times }]) => ({
    login, received: times.length, given: given.get(key) ?? 0, medianHours: median(times)!,
  }));

  // A PR can hold several records. Prefer a different PR on a tie, and
  // combine records on one row when the same PR wins outright.
  type Metric = "reviewers" | "reviews" | "hoursToMerge" | "changeRequests" | "lines" | "speedrunHours";
  const stories = new Map<string, Story>();
  function highlight(metric: Metric, minimum: number) {
    const best = records.filter(r => Number.isFinite(r[metric]) && r[metric] >= minimum).sort((a, b) =>
      b[metric] - a[metric] || Number(stories.has(a.pr.id)) - Number(stories.has(b.pr.id)) ||
      a.pr.id.localeCompare(b.pr.id))[0];
    if (!best) return;
    const { id, repo, number, url, title } = best.pr;
    const story: Story = stories.get(id) ?? { repo, number, url, title };
    story[metric] = Math.abs(best[metric]);
    stories.set(id, story);
  }
  highlight("reviewers", 2);
  highlight("reviews", 3);
  highlight("hoursToMerge", 48);
  highlight("changeRequests", 2);
  highlight("lines", 500);
  // A speedrun only means something against a few other reviewed merges.
  if (records.filter(r => r.speedrunHours > -Infinity).length >= 3) highlight("speedrunHours", -Infinity);

  const merged = records.filter(r => r.merged);
  const code = {
    merged: merged.length,
    additions: merged.reduce((s, r) => s + r.pr.additions, 0),
    deletions: merged.reduce((s, r) => s + r.pr.deletions, 0),
  };
  const rhythm = buildRhythm(activity, timeZone);
  const nightShare = rhythm.timeOfDay?.kind === "night" ? rhythm.timeOfDay.share : 0;

  return {
    opened: records.length,
    reviewed: reviewed.length,
    persona: persona({
      opened: records.length, reviewed: reviewed.length, firstReviews, repos: repos.size, nightShare,
      events: rhythm.events, ...code, medianLines: median(records.map(r => finalPRSize(r.pr))),
    }),
    mvp: winner(partners.filter(p => p.received >= 2), p => p.received),
    fastest: fastestReviewer(partners),
    soulmate: winner(partners.filter(p => p.given >= 2 && p.received >= 2), p => Math.min(p.given, p.received)),
    secretAdmirer: winner(secretAdmirers(opened.filter(pr => !pr.isBot)).filter(p => p.approved >= 2), p => p.approved),
    ...compare({ opened, reviewed }, previous),
    firstReviews, medianFirstReviewWaitHours: median(firstReviewWaits),
    rescues: rescues.length, medianRescueWaitHours: median(rescues.map(p => p.waitHours)),
    longestRescues: rescues.slice(0, 3),
    raisedTheBar, authors: given.size, repos: repos.size,
    code, rhythm, stories: [...stories.values()],
  };
}
