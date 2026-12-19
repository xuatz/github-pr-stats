// Review requests on PRs created in the report range, through the latest sync.
import { countedPRs, hours, isReview, median, type PR } from "./aggregate.ts";

type Request = Pick<PR, "repo" | "number" | "url"> & {
  login: string;
  requestedAt: string | null;
  status: "Answered" | "Removed" | "Outstanding" | "Unanswered";
  responseHours: number | null;
};

export function reviewRequests(prs: PR[], includeBots: boolean, login?: string) {
  const people = new Map<string, { login: string; requests: Request[]; reviewed: number; unsolicited: number }>();
  const counted = countedPRs(prs, includeBots);
  let missing = 0;
  for (const pr of counted) {
    if (!pr.requests || pr.reviewsTruncated) {
      missing++;
      continue;
    }
    const accepts = (name: string, bot: boolean) =>
      name.toLowerCase() !== pr.author.toLowerCase() && (includeBots || !bot) &&
      (!login || login.toLowerCase() === name.toLowerCase());
    const person = (name: string) => {
      const key = name.toLowerCase();
      if (!people.has(key)) people.set(key, { login: name, requests: [], reviewed: 0, unsolicited: 0 });
      return people.get(key)!;
    };
    const active = new Map<string, Request>();
    const reviewed = new Set<string>();
    const request = (name: string, requestedAt: string | null) => {
      const row: Request = {
        repo: pr.repo, number: pr.number, url: pr.url, login: name,
        requestedAt, status: "Unanswered", responseHours: null,
      };
      person(name).requests.push(row);
      active.set(name.toLowerCase(), row);
      return row;
    };
    const reviews = pr.reviews.filter((r) => isReview(pr, r, includeBots))
      .map((r) => ({ login: r.author!, at: r.submittedAt!, isBot: r.isBot }));
    // Merge by submission time. A request at the same second precedes the review.
    for (const event of [...pr.requests.events, ...reviews].sort((a, b) => a.at.localeCompare(b.at))) {
      if (!accepts(event.login, event.isBot)) continue;
      const key = event.login.toLowerCase();
      const current = active.get(key);
      if ("removed" in event) {
        if (event.removed) {
          if (current) current.status = "Removed";
          active.delete(key);
        } else if (!current) request(event.login, event.at);
      } else {
        if (!reviewed.has(key)) {
          const row = person(event.login);
          row.reviewed++;
          if (!current) row.unsolicited++;
          reviewed.add(key);
        }
        if (current) {
          current.status = "Answered";
          current.responseHours = hours(current.requestedAt!, event.at);
          active.delete(key);
        }
      }
    }
    for (const r of pr.requests.outstanding) {
      if (!accepts(r.login, r.isBot)) continue;
      const row = active.get(r.login.toLowerCase()) ?? request(r.login, null);
      if (pr.state === "OPEN") row.status = "Outstanding";
    }
  }
  const rows = [...people.values()].map((p) => {
    const times = p.requests.flatMap((r) => r.responseHours === null ? [] : [r.responseHours]);
    const removed = p.requests.filter((r) => r.status === "Removed").length;
    return {
      ...p, answered: times.length, removed, unanswered: p.requests.length - removed - times.length,
      medianResponseHours: median(times),
    };
  }).sort((a, b) => b.requests.length - a.requests.length || b.reviewed - a.reviewed);
  return { rows, missing, total: counted.length };
}
