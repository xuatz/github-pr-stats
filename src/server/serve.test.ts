// Consumer: the Report server's Bun.serve (serve.ts's entry point), and through it the browser.
import { describe, expect, test } from "bun:test";
import { SEARCH_QUERY_VERSION } from "../github/pr-node.ts";
import { createHandler } from "./serve.ts";
import { openStore, type SyncTarget } from "../store/store.ts";
import { rawPR } from "../github/test-fixtures.ts";

const NOW = new Date("2026-12-18T15:00:00Z");

/** A store with `org:acme` synced from 2026-09-01: alice's PR acme/web#7, approved by bob. */
function setup(prs = [rawPR({ createdAt: "2026-11-02T10:00:00Z", updatedAt: "2026-11-03T09:00:00Z" })]) {
  const store = openStore(":memory:");
  store.write(prs, "2026-12-18T14:00:00Z");
  const synced = (target: SyncTarget, coveredFrom = "2026-09-01T00:00:00Z") =>
    store.saveCoverage({
      target, coveredFrom, updatedFrom: coveredFrom, syncedAt: "2026-12-18T14:00:00Z",
      queryVersion: SEARCH_QUERY_VERSION, fullFetchSeconds: 60,
    });
  synced("org:acme");
  const handle = createHandler({
    store, storePath: "/data/store.sqlite", now: () => NOW, timeZone: "UTC",
    rubberStamp: { minLines: 50, maxHours: 1 },
  });
  const get = async (path: string, host = "127.0.0.1:4319") => {
    const res = await handle(new Request(`http://${host}${path}`));
    return { status: res.status, type: res.headers.get("content-type"), html: await res.text() };
  };
  return { store, synced, get };
}

describe("Report server: overview", () => {
  test("serves the team report for every stored target over the last 90 days, from the store", async () => {
    const { get } = setup();
    const { status, type, html } = await get("/");
    expect(status).toBe(200);
    expect(type).toBe("text/html; charset=utf-8");
    expect(html).toContain("<h1>PR review report</h1>");
    expect(html).toContain("PRs by acme, created 2026-09-19 to 2026-12-18");
    expect(html).toContain("Data as of 2026-12-18 14:00 UTC.");
    // One PR opened, merged, reviewed by bob.
    expect(html).toMatch(/<dt>PRs opened<\/dt><dd>1<\/dd><dd class="muted">1 merged<\/dd>/);
  });

  test("links each person and repo to its page, keeping the filters, instead of collapsing everyone into the page", async () => {
    const { get } = setup();
    const { html } = await get("/?since=2026-10-01&until=2026-11-30&bots=1");
    const keep = "since=2026-10-01&amp;until=2026-11-30";
    expect(html).toContain(`<a href="/person/alice?${keep}&amp;bots=1">alice</a>`);
    expect(html).toContain(`<a href="/person/bob?${keep}&amp;bots=1">bob</a>`);
    expect(html).toContain(`<a href="/?${keep}&amp;repo=web&amp;bots=1">web</a>`);
    expect(html).not.toContain('<details class="person"');
  });

  test("has a filter form holding the current filters, and a script to sort tables", async () => {
    const { get, synced } = setup();
    synced("user:xuatz");
    const { html } = await get("/?since=2026-10-01&target=org:acme&author=alice,bob");
    expect(html).toContain('<form method="get" action="/"');
    expect(html).toContain('name="since" value="2026-10-01"');
    expect(html).toContain('name="author" value="alice, bob"');
    expect(html).toContain('<input type="checkbox" name="target" value="org:acme" checked>');
    expect(html).toContain('<input type="checkbox" name="target" value="user:xuatz">');
    expect(html).toContain("<script>");
  });
});

describe("Report server: person page", () => {
  test("is the person's report for the same filters, linking back to the overview", async () => {
    const { get } = setup();
    const { status, html } = await get("/person/alice?since=2026-10-01");
    expect(status).toBe(200);
    expect(html).toContain("<h1>PR report for alice</h1>");
    expect(html).toContain('<a href="https://github.com/acme/web/pull/7">web#7</a>');
    expect(html).toContain('<form method="get" action="/person/alice"');
    expect(html).toContain('<a href="/?since=2026-10-01&amp;until=2026-12-18">← Overview</a>');
  });

  test("person links and pages leave out the author filter: the person picks the PRs, as with --user", async () => {
    const { get } = setup();
    const overview = (await get("/?since=2026-10-01&author=alice&repo=web")).html;
    expect(overview).toContain("<h1>PR review report for web</h1>");
    expect(overview).toContain('<a href="/person/bob?since=2026-10-01&amp;until=2026-12-18&amp;repo=web">bob</a>');
    const page = (await get("/person/bob?since=2026-10-01&author=alice")).html;
    expect(page).toContain('<a href="https://github.com/acme/web/pull/7">web#7</a>');
    expect(page).not.toContain('name="author"');
  });

  test("marks each PR the reviewer gave a possible rubber-stamp approval on", async () => {
    const quick = { totalCount: 1, nodes: [{ state: "APPROVED" as const, submittedAt: "2026-11-02T10:30:00Z", author: { login: "bob", __typename: "User" } }] };
    const { get } = setup([
      rawPR({ id: "big", number: 8, url: "https://github.com/acme/web/pull/8", additions: 300, createdAt: "2026-11-02T10:00:00Z", reviews: quick }),
      rawPR({ id: "small", number: 9, url: "https://github.com/acme/web/pull/9", additions: 3, createdAt: "2026-11-02T10:00:00Z", reviews: quick }),
    ]);
    const { html } = await get("/person/BOB");
    expect(html).toContain("<h1>PR report for BOB</h1>");
    const row = (n: number) => html.match(new RegExp(`<tr><th scope="row"><a href="https://github.com/acme/web/pull/${n}">.*?</tr>`))![0];
    expect(row(8)).toContain("possible rubber stamp");
    expect(row(9)).not.toContain("possible rubber stamp");
  });
});

describe("Report server: what it can't answer", () => {
  test("warns when the range starts before what the store covers, saying how to backfill", async () => {
    const { get } = setup();
    const { status, html } = await get("/?since=2026-08-01");
    expect(status).toBe(200);
    expect(html).toContain(
      '<p class="warn">org:acme: only covered from 2026-09-01, so PRs from 2026-08-01 are incomplete; run bun stats --org acme --since 2026-08-01 to backfill</p>',
    );
    expect((await get("/?since=2026-09-01")).html).not.toContain('class="warn"');
  });

  test("an empty store says to run bun stats first", async () => {
    const handle = createHandler({
      store: openStore(":memory:"), storePath: "/data/store.sqlite", now: () => NOW, timeZone: "UTC",
      rubberStamp: { minLines: 50, maxHours: 1 },
    });
    const res = await handle(new Request("http://localhost:4319/"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("The PR store at /data/store.sqlite is empty. Run <code>bun stats</code> to sync it first.");
  });

  test.each([
    ["/?since=nope", 400, "since must be a date (YYYY-MM-DD), got &quot;nope&quot;"],
    ["/?target=org:other", 400, "org:other isn&#39;t in the PR store. Run <code>bun stats --org other</code> to sync it."],
    ["/?target=org:acme&target=user:xuatz&repo=web", 400, "repo web is ambiguous"],
    ["/nope", 404, "Not found"],
    ["/person/a/b", 404, "Not found"],
    ["/person/%E0", 404, "Not found"],
  ])("%s is a %i", async (path, status, text) => {
    const { get, synced } = setup();
    synced("user:xuatz");
    const res = await get(path);
    expect(res.status).toBe(status);
    expect(res.html).toContain(text);
  });

  test("answers only requests addressed to localhost, so another site can't read it through DNS rebinding", async () => {
    const { get } = setup();
    for (const host of ["localhost:4319", "127.0.0.1:4319", "[::1]:4319", "LOCALHOST"]) {
      expect((await get("/", host)).status).toBe(200);
    }
    for (const host of ["evil.example:4319", "localhost.evil.example"]) {
      expect((await get("/", host)).status).toBe(403);
    }
  });
});

describe("Activity seasonality on the overview and person pages", () => {
  test("the default overlay reaches beyond the headline range and compares complete halves only", async () => {
    const { get, synced } = setup([rawPR({
      createdAt: "2025-04-24T10:00:00Z", updatedAt: "2025-04-25T10:00:00Z", reviews: { nodes: [], totalCount: 0 },
    })]);
    synced("org:acme", "2024-01-01T00:00:00Z");
    const { html } = await get("/?repo=web");
    expect(html).toContain("<dt>PRs opened</dt><dd>0</dd>");
    expect(html).toContain("2024-12 to 2026-11");
    expect(html).toContain("2025-04-30 · 0.25 per week");
    expect(html).toContain('<th scope="row">2025 H1</th><td class="num">0%</td><td class="num">100%</td>');
    expect(html).not.toContain('<th scope="row">2026 H2</th>');
    const filtered = await get("/?repo=web&since=2026-09-19");
    expect(filtered.html).toContain("2026-10 to 2026-11");
    expect(filtered.html).not.toContain("2025-04-30");
  });

  test("the person sees distinct reviewed PRs on older work and a baseline for the selected repo", async () => {
    const review = rawPR().reviews.nodes[0];
    const { get } = setup([rawPR({
      createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-10-25T00:00:00Z",
      reviews: { totalCount: 2, nodes: [
        { ...review, state: "COMMENTED", submittedAt: "2026-10-15T10:00:00Z" },
        { ...review, submittedAt: "2026-10-24T10:00:00Z" },
      ] },
    })]);
    const { html } = await get("/person/BOB?repo=web");
    expect(html).toContain("Scope average (scaled)");
    expect(html).toContain("Oct 2026 · 1 · 3.0× average");
    expect(html).toContain("2026-10-31 · 0.25 per week");
    expect((await get("/person/bob?repo=api")).html).not.toContain("Oct 2026 · 1");
  });
});

test("the recap links to the MVP with the same date and repository filters", async () => {
  const { get } = setup([rawPR(), rawPR({ id: "PR_2", number: 8, url: "https://github.com/acme/web/pull/8" }),
    rawPR({ id: "PR_3", repository: { name: "api", nameWithOwner: "acme/api" } })]);
  const { html } = await get("/person/alice?since=2026-10-01&repo=web");
  expect(html).toContain('<a href="/person/bob?since=2026-10-01&amp;until=2026-12-18&amp;repo=web">bob</a>');
  expect(html).toContain("Reviewed 2 of your 2 PRs");
});

test("request responses use the latest active request and show outstanding requests even for non-reviewers", async () => {
  const bob = { login: "bob", __typename: "User" };
  const eve = { login: "eve", __typename: "User" };
  const { get } = setup([rawPR({
    state: "OPEN", mergedAt: null, mergedBy: null,
    requestEvents: { pageInfo: { hasNextPage: false }, nodes: [
      { __typename: "ReviewRequestedEvent", createdAt: "2026-10-01T10:00:00Z", requestedReviewer: bob },
      { __typename: "ReviewRequestRemovedEvent", createdAt: "2026-10-01T10:10:00Z", requestedReviewer: bob },
      { __typename: "ReviewRequestedEvent", createdAt: "2026-10-01T11:30:00Z", requestedReviewer: bob },
      { __typename: "ReviewRequestedEvent", createdAt: "2026-10-01T13:00:00Z", requestedReviewer: eve },
    ] },
    reviewRequests: { totalCount: 1, nodes: [{ requestedReviewer: eve }] },
  })]);
  const section = async (url: string) =>
    (await get(url)).html.split('<section id="requests">')[1]?.split("</section>")[0];
  const overview = await section("/?repo=web");
  expect(overview).toContain("0.5h");
  expect(overview).toContain("/person/eve?");
  const person = await section("/person/EVE");
  expect(person).toContain("web#7");
  expect(person).toContain("Outstanding");
  expect(person).not.toContain("0.5h");
});

test("a review after removal is unsolicited, and unknown histories do not count as unsolicited", async () => {
  const requestedReviewer = { login: "bob", __typename: "User" };
  const { get } = setup([rawPR({
    requestEvents: { pageInfo: { hasNextPage: false }, nodes: [
      { __typename: "ReviewRequestedEvent", createdAt: "2026-10-01T10:00:00Z", requestedReviewer },
      { __typename: "ReviewRequestRemovedEvent", createdAt: "2026-10-01T11:00:00Z", requestedReviewer },
    ] },
    reviewRequests: { totalCount: 0, nodes: [] },
  }), rawPR({ id: "old", number: 8 })]);
  const section = (await get("/")).html.split('<section id="requests">')[1].split("</section>")[0];
  expect(section).toContain("Excluded 1 of 2 PRs");
  expect(section.replace(/<[^>]+>/g, " ")).toMatch(/bob\s+1\s+0\s+0\s+1\s+–\s+1\s+1/);
});
