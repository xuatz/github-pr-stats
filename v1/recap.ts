// Highlights for a personal report (#39). Both lists have already been
// deduplicated and filtered by their respective dates in buildUserReport.
import { hours, isReview, median, type PR, waitStart } from "./aggregate.ts";

export const MIN_SPEED_PRS = 5;
type Reviewed = { pr: PR & { author: string }; firstReviewAt: string; turnaroundHours: number | null };

type Story = Pick<PR, "repo" | "number" | "url" | "title"> & {
  reviewers?: number;
  reviews?: number;
  hoursToMerge?: number;
};

type Partner = { login: string; received: number; given: number; medianHours: number };

// Name one winner and say when it's a tie. Never depend on store order.
function winner(people: Partner[], score: (p: Partner) => number) {
  const [first, ...rest] = people.sort((a, b) => score(b) - score(a) || a.login.localeCompare(b.login));
  return first ? { ...first, tied: rest.filter(p => score(p) === score(first)).length } : null;
}

export function buildRecap(opened: PR[], reviewed: Reviewed[]) {
  const given = new Map<string, number>();
  const repos = new Set<string>();
  let rescues = 0;
  for (const { pr, firstReviewAt, turnaroundHours } of reviewed) {
    const author = pr.author.toLowerCase();
    given.set(author, (given.get(author) ?? 0) + 1);
    repos.add(pr.repo.toLowerCase());
    if (turnaroundHours !== null && turnaroundHours > 24 &&
        !pr.reviews.some(r => isReview(pr, r, false) && r.submittedAt! < firstReviewAt)) rescues++;
  }

  const received = new Map<string, { login: string; times: number[] }>();
  const records = opened.filter(pr => !pr.isBot).map(pr => {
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
    return { pr, reviewers: seen.size, reviews: reviews.length,
      hoursToMerge: pr.mergedAt ? hours(pr.createdAt, pr.mergedAt) : 0 };
  });

  const partners = [...received].map(([key, { login, times }]) => ({
    login, received: times.length, given: given.get(key) ?? 0, medianHours: median(times)!,
  }));

  // A PR can hold several records. Prefer a different PR on a tie, and
  // combine records on one row when the same PR wins outright.
  const stories = new Map<string, Story>();
  function highlight(metric: "reviewers" | "reviews" | "hoursToMerge", minimum: number) {
    const best = records.filter(r => r[metric] >= minimum).sort((a, b) =>
      b[metric] - a[metric] || Number(stories.has(a.pr.id)) - Number(stories.has(b.pr.id)) ||
      a.pr.id.localeCompare(b.pr.id))[0];
    if (!best) return;
    const { id, repo, number, url, title } = best.pr;
    const story: Story = stories.get(id) ?? { repo, number, url, title };
    story[metric] = best[metric];
    stories.set(id, story);
  }
  highlight("reviewers", 2);
  highlight("reviews", 3);
  highlight("hoursToMerge", 48);

  return {
    opened: records.length,
    mvp: winner(partners.filter(p => p.received >= 2), p => p.received),
    fastest: winner(partners.filter(p => p.received >= MIN_SPEED_PRS), p => -p.medianHours),
    soulmate: winner(partners.filter(p => p.given >= 2 && p.received >= 2), p => Math.min(p.given, p.received)),
    rescues, authors: given.size, repos: repos.size, stories: [...stories.values()],
  };
}
