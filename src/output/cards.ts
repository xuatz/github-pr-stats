import { join } from "node:path";
import { renderCardHtml } from "./html.ts";
import { buildPeople } from "../reports/people.ts";
import type { PR } from "../reports/aggregate.ts";
import type { UserReport, UserReportOptions } from "../reports/user-report.ts";

/** --team and --author select recipients. Keep reviews on other authors' PRs. */
export async function writeCards(dir: string, prs: PR[], opts: Omit<UserReportOptions, "login">,
  recipients: string[] | null, excluded: string[]) {
  const include = recipients && new Set(recipients.map(login => login.toLowerCase()));
  const skip = new Set(excluded.map(login => login.toLowerCase()));
  const people = buildPeople(prs, { ...opts, includeBots: false }, login => {
    const key = login.toLowerCase();
    return (!include || include.has(key)) && !skip.has(key);
  });
  return writePeopleHtml(dir, Object.values(people.users), renderCardHtml);
}

export async function writePeopleHtml(dir: string, reports: UserReport[], render: (report: UserReport) => string) {
  const files: string[] = [];
  for (const r of reports) {
    if (!/^[a-z0-9_-]+$/i.test(r.login)) throw new Error(`Invalid report filename for ${r.login}`);
    const path = join(dir, `${r.login}.html`);
    await Bun.write(path, render(r));
    files.push(path);
  }
  return files;
}
