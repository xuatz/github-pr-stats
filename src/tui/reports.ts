import { join } from "node:path";
import { toPR } from "../github/pr-node.ts";
import { dayWindow } from "../github/search-range.ts";
import { writeCards, writePeopleHtml } from "../output/cards.ts";
import { renderHtml, renderUserHtml } from "../output/html.ts";
import { buildPeople, involvedUsers, prsCreatedInRange } from "../reports/people.ts";
import { buildReport } from "../reports/report.ts";
import { prepareSeasonality } from "../reports/seasonality.ts";
import { oldestSync, parseTarget, readPreviousPeriod, type PRStore, type SyncTarget } from "../store/store.ts";

export type ReportKind = "cards" | "personal" | "overview";

/** Keep all authors' PRs in scope. Picking a reviewer only changes who gets a file. */
export function loadReports(store: PRStore, targets: SyncTarget[], range: { since: string; until: string }) {
  const { since, until } = range;
  const showOwner = new Set(targets.map(t => parseTarget(t).owner.toLowerCase())).size > 1;
  const scope = targets.map(t => t.startsWith("user:") ? `${parseTarget(t).owner} (personal)` : t.slice(t.indexOf(":") + 1)).join(", ");
  const dataAsOf = oldestSync(targets.map(t => store.coverage(t)));
  const prs = store.read(targets, dayWindow(since, until)).map(n => toPR(n, showOwner));
  const options = { ...range, includeBots: false, org: scope, scope, now: new Date(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const people = involvedUsers(prs, options).sort((a, b) => a.localeCompare(b));

  async function write(dir: string, kind: ReportKind, selected: string[]) {
    const previous = readPreviousPeriod(store, targets, since, until)?.map(n => toPR(n, showOwner)) ?? null;
    const opts = { ...options, previous };
    if (kind === "cards") return writeCards(dir, prs, opts, selected, []);

    const activity = prepareSeasonality(store, targets, { ...range, includeBots: false, keep: () => true });
    if (kind === "overview") {
      const report = buildReport(prsCreatedInRange(prs, since, until), options);
      const path = join(dir, "overview.html");
      await Bun.write(path, renderHtml(report, buildPeople(prs, opts), { dataAsOf, seasonality: activity?.() ?? null }));
      return [path];
    }

    const recipients = new Set(selected.map(s => s.toLowerCase()));
    const { users } = buildPeople(prs, opts, login => recipients.has(login.toLowerCase()));
    return writePeopleHtml(dir, Object.values(users), r => renderUserHtml(r, {
      dataAsOf, seasonality: activity?.(r.login) ?? null,
    }));
  }
  return { people, write };
}
