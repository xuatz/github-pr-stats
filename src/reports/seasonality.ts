import { countedPRs, isReview, type PR } from "./aggregate.ts";
import { toPR, type RawPullRequest } from "../github/pr-node.ts";
import { dayWindow } from "../github/search-range.ts";
import type { PRStore, SyncTarget } from "../store/store.ts";

const DAY = 86400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const monthStart = (ms: number, offset = 0) => {
  const d = new Date(ms);
  d.setUTCMonth(d.getUTCMonth() + offset, 1);
  return Date.parse(iso(d.getTime()));
};

type Event = { time: number; login: string; pr: string };
type Options = {
  since?: string;
  until: string;
  includeBots: boolean;
  login?: string;
  keep: (node: RawPullRequest) => boolean;
};

/** Only complete UTC months common to every selected target. Never widen a GitHub sync. */
export function seasonality(store: PRStore, targets: SyncTarget[], o: Options) {
  let start = Date.parse(o.since ?? "0001-01-01");
  let end = Date.parse(o.until) + DAY;
  if (!targets.length) return null;
  for (const target of targets) {
    const coverage = store.coverage(target);
    if (!coverage) return null;
    start = Math.max(start, Date.parse(coverage.coveredFrom), Date.parse(coverage.updatedFrom));
    end = Math.min(end, Date.parse(coverage.syncedAt));
  }
  end = monthStart(end);
  start = Math.max(monthStart(start, start > monthStart(start) ? 1 : 0), monthStart(end, -24));
  if (start >= end) return null;

  const months: string[] = [];
  for (let t = start; t < end; t = monthStart(t, 1)) months.push(iso(t).slice(0, 7));
  const nodes = store.read(targets, dayWindow(iso(start), iso(end - DAY)));
  const opened: Event[] = [], reviewed: Event[] = [];
  const add = (events: Event[], date: string, login: string, pr: PR) => {
    const time = Date.parse(date);
    if (time >= start && time < end) events.push({ time, login: login.toLowerCase(), pr: pr.id });
  };
  for (const pr of countedPRs(nodes.filter(o.keep).map(n => toPR(n, true)), o.includeBots)) {
    add(opened, pr.createdAt, pr.author, pr);
    for (const r of pr.reviews) {
      if (isReview(pr, r, o.includeBots)) add(reviewed, r.submittedAt!, r.author!, pr);
    }
  }
  const login = o.login?.toLowerCase();
  function metric(events: Event[]) {
    // One PR per reviewer within each month, even if they submitted several reviews.
    const rows = new Map<string, number[]>();
    const seen = new Set<string>();
    for (const e of events) {
      if (login && login !== e.login) continue;
      const i = months.indexOf(iso(e.time).slice(0, 7));
      const key = JSON.stringify([i, e.login, e.pr]);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!rows.has(e.login)) rows.set(e.login, months.map(() => 0));
      rows.get(e.login)![i]++;
    }
    const totals = months.map(() => 0);
    for (const row of rows.values()) row.forEach((n, i) => totals[i] += n);

    // Sample four trailing 28-day windows per calendar month. A window can
    // cross half-years but must never extend outside the covered history.
    events.sort((a, b) => a.time - b.time);
    let first = 0;
    const points = months.flatMap((month, i) => {
      const next = monthStart(start, i + 1);
      return [21, 14, 7, 0].flatMap((offset, sample) => {
        const to = next - offset * DAY;
        const from = to - 28 * DAY;
        if (from < start) return [];
        const scope = new Set<string>(), personal = new Set<string>();
        while (first < events.length && events[first].time < from) first++;
        for (let j = first; j < events.length && events[j].time < to; j++) {
          const e = events[j];
          const key = e.login + ":" + e.pr;
          scope.add(key);
          if (e.login === login) personal.add(key);
        }
        const index = ((Number(month.slice(5)) - 1) % 6) * 4 + sample;
        return [{ month, index, date: iso(to - DAY), value: (login ? personal : scope).size / 4, scope: scope.size / 4 }];
      });
    });
    return { rows, totals, points };
  }
  return { months, login, opened: metric(opened), reviewed: metric(reviewed) };
}

export type Seasonality = NonNullable<ReturnType<typeof seasonality>>;
