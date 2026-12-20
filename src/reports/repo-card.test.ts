// Consumer: the TUI's repository card, shared as a standalone HTML file.
import { expect, test } from "bun:test";
import { toPR, type RawPullRequest, type RawReview } from "../github/pr-node.ts";
import { rawPR } from "../github/test-fixtures.ts";
import { renderRepoCardHtml } from "../output/html.ts";
import type { PR } from "./aggregate.ts";
import { buildRepoCard, repoActivity } from "./repo-card.ts";

const range = { since: "2026-10-01", until: "2026-10-31" };
const at = (time: string) => `2026-10-01T${time}:00Z`;
const review = (login: string, time: string, state: RawReview["state"] = "APPROVED"): RawReview => ({
  author: { login, __typename: "User" }, state, submittedAt: at(time),
});
function pr(number: number, nodes: RawReview[], overrides: Partial<RawPullRequest> = {}) {
  return toPR(rawPR({
    id: `PR_${number}`, number, url: `https://github.com/acme/web/pull/${number}`,
    reviews: { nodes, totalCount: nodes.length }, ...overrides,
  }), true);
}
function card(prs: PR[]) {
  const activity = repoActivity(prs, range.since, range.until);
  return buildRepoCard(activity.get("acme/web")!, "UTC");
}

test("the five most active reviewers share ranks on ties and earn credit once per PR", () => {
  const names = ["zoe", "ben", "amy", "dan", "eve", "frank"];
  const r = card([
    pr(1, names.map((login, i) => review(login, `12:0${i}`, "COMMENTED"))),
    pr(2, [review("zoe", "10:15", "COMMENTED"), review("amy", "12:00"), review("zoe", "13:00"), review("ben", "14:00")]),
    pr(3, [review("zoe", "12:00")], { author: { login: "carol", __typename: "User" } }),
  ]);
  expect(r.reviewers.map(s => [s.rank, s.login, s.value])).toEqual([
    [1, "zoe", 3], [2, "amy", 2], [2, "ben", 2], [4, "dan", 1], [4, "eve", 1],
  ]);
  expect(r.leading.map(s => s.login)).toEqual(["amy", "zoe"]);
  expect(r.first[0]).toMatchObject({ login: "zoe", value: 3 });
  expect(r.supported[0]).toMatchObject({ login: "zoe", value: 2 });
});

test("a flagged PR contributes to totals but nobody earns an award for it", () => {
  const r = card([
    pr(1, [review("bob", "12:00")]),
    pr(2, [review("kim", "10:10", "COMMENTED"), review("pat", "11:15"), review("sam", "13:00")], {
      additions: 500, title: "Large import", author: { login: "taylor", __typename: "User" },
    }),
  ]);
  expect(r).toMatchObject({ opened: 2, merged: 2, reviewed: 2 });
  const html = renderRepoCardHtml(r, range, null);
  expect(html).toContain("@bob");
  expect(html).not.toMatch(/@kim|@pat|@sam|@taylor|Large import|rubber.stamp/i);
});

test("repeat reviews on an older PR count without awarding a second first review, approval or turnaround", () => {
  const r = card([pr(1, [
    { ...review("bob", "12:00"), submittedAt: "2026-09-30T12:00:00Z" },
    review("bob", "10:30"), review("carol", "11:00"),
  ], { createdAt: "2026-09-30T10:00:00Z" })]);
  expect(r.reviewers.map(s => s.login)).toEqual(["bob", "carol"]);
  expect(r.leading).toEqual([]);
  expect(r.first).toEqual([]);
  expect(r.fastest.map(s => s.login)).toEqual(["carol"]);
});

test("fastest reviewers use median time from ready to review start with one sample per PR", () => {
  const r = card(["11:05", "11:10", "11:20", "11:21", "11:40", "19:00"].map((time, i) =>
    pr(i + 1, [
      review("carol", "11:30"),
      { ...review("bob", "20:00", "COMMENTED"), createdAt: at(time) },
      review("bob", "21:00"),
    ], { timelineItems: { nodes: [{ createdAt: at("11:00") }] } })));
  const html = renderRepoCardHtml(r, range, null).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  expect(html).toContain("🥇 @bob 20m 30s 6 PRs 🥈 @carol 30m 6 PRs");
});
