// Consumer: main.ts's default run (no --user), the full report of #31: the
// team report plus a People section (console, --html, --json).
import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCards } from "../output/cards.ts";
import { aggregate, type PR, type Review } from "./aggregate.ts";
import { renderHtml } from "../output/html.ts";
import { buildPeople, byActivity, involvedUsers, type PersonSummary, prsCreatedInRange } from "./people.ts";
import { buildReport } from "./report.ts";
import { buildUserReport } from "./user-report.ts";

// PRs in the shape searchPRs() builds, as in aggregate.test.ts.
let nextNumber = 100;
function pr(author: string, fields: Partial<PR> = {}): PR {
  const number = nextNumber++;
  return {
    id: `PR_kwDOAbc${number}`,
    repo: "web",
    number,
    title: `Change ${number}`,
    url: `https://github.com/acme/web/pull/${number}`,
    author,
    isBot: false,
    state: "OPEN",
    createdAt: "2026-11-02T09:00:00Z",
    mergedAt: null,
    reviewsTruncated: false,
    reviews: [],
    isDraft: false,
    readyForReviewAt: null,
    mergedBy: null,
    comments: [],
    commentsTruncated: false,
    additions: 30,
    deletions: 10,
    changedFiles: 2,
    ...fields,
  };
}

const review = (author: string, state: Review["state"], submittedAt: string, isBot = false): Review =>
  ({ author, isBot, state, submittedAt });

const range = { since: "2026-11-01", until: "2026-11-30" };
const opts = {
  org: "acme", ...range, scope: "all repos in acme", includeBots: false, now: new Date("2026-12-10T12:00:00Z"),
  timeZone: "UTC",
};
const reportOpts = { scope: "acme", ...range, includeBots: false, now: opts.now, timeZone: "UTC" };

describe("involved users", () => {
  const prs = () => [
    pr("alice", {
      reviews: [review("bob", "APPROVED", "2026-11-02T10:00:00Z"), review("ci[bot]", "COMMENTED", "2026-11-02T10:00:00Z", true)],
      comments: [{ author: "carol", isBot: false }], // a commenter who never reviewed
    }),
    pr("dependabot[bot]", { isBot: true, reviews: [review("dave", "APPROVED", "2026-11-03T10:00:00Z")] }),
    // An older PR: its author isn't involved, but erin's review in the range is.
    pr("frank", { createdAt: "2026-09-01T00:00:00Z", reviews: [review("erin", "COMMENTED", "2026-11-05T00:00:00Z")] }),
    // A review before the range doesn't make gina involved.
    pr("Alice", { reviews: [review("gina", "APPROVED", "2026-10-30T00:00:00Z")] }),
  ];

  test("authors of PRs created in range plus reviewers in range; commenters and bots left out", () => {
    expect(involvedUsers(prs(), { ...range, includeBots: false }).sort()).toEqual(["alice", "bob", "erin"]);
  });

  test("logins are de-duplicated case-insensitively", () => {
    const users = involvedUsers(prs(), { ...range, includeBots: false });
    expect(users.filter((u) => u.toLowerCase() === "alice")).toHaveLength(1);
  });

  test("--include-bots brings bot authors and reviewers (and reviews on bot PRs) in", () => {
    expect(involvedUsers(prs(), { ...range, includeBots: true }).sort())
      .toEqual(["alice", "bob", "ci[bot]", "dave", "dependabot[bot]", "erin"]);
  });
});

describe("older PRs", () => {
  const inRange = () => [
    pr("alice", {
      createdAt: "2026-11-02T09:00:00Z", state: "MERGED", mergedAt: "2026-11-03T00:00:00Z",
      reviews: [review("bob", "APPROVED", "2026-11-02T12:00:00Z")],
    }),
    pr("bob", { createdAt: "2026-11-20T09:00:00Z", reviews: [review("carol", "CHANGES_REQUESTED", "2026-11-21T00:00:00Z")] }),
  ];
  // Created before --since, reviewed in the range (and once before it).
  const older = () => [
    pr("dave", {
      createdAt: "2026-10-01T09:00:00Z", state: "MERGED", mergedAt: "2026-11-10T00:00:00Z",
      reviews: [review("bob", "COMMENTED", "2026-10-02T00:00:00Z"), review("bob", "APPROVED", "2026-11-09T00:00:00Z"),
        review("carol", "APPROVED", "2026-11-09T01:00:00Z")],
    }),
  ];

  test("count toward review sections only", () => {
    const people = buildPeople([...inRange(), ...older()], opts);
    expect(Object.keys(people.users).sort()).toEqual(["alice", "bob", "carol"]); // dave authored only the older PR
    const bob = people.users.bob;
    expect(bob.authored.opened).toBe(1);
    expect(bob.reviews.prsReviewed).toBe(2);
    expect(bob.reviews.byState).toEqual({ approved: 2, changesRequested: 0, commented: 0, dismissed: 0 });
    // bob's first review on the older PR was before the range: no turnaround from it.
    expect(bob.reviews.prs.find((p) => p.author === "dave")?.turnaroundHours).toBeNull();
    expect(people.users.carol.reviews.prsReviewed).toBe(2);
  });

  test("leave the team tables unchanged", () => {
    const created = inRange();
    const team = prsCreatedInRange([...older(), ...created], range.since, range.until);
    expect(team).toEqual(created);
    expect(aggregate(team, false)).toEqual(aggregate(created, false));
    const strip = (r: ReturnType<typeof buildReport>) => JSON.parse(JSON.stringify(r));
    expect(strip(buildReport(team, reportOpts))).toEqual(strip(buildReport(created, reportOpts)));
  });
});

describe("People summary", () => {
  test("is sorted by authored plus PRs reviewed, then login", () => {
    const people = buildPeople([
      pr("zoe"), pr("zoe"), pr("zoe"),
      pr("amy", { reviews: [review("zoe", "APPROVED", "2026-11-03T00:00:00Z")] }),
      pr("bea", { reviews: [review("amy", "APPROVED", "2026-11-03T00:00:00Z")] }),
      pr("cal"),
    ], opts);
    expect(people.summary.map((p) => [p.login, p.activity])).toEqual([
      ["zoe", 4], ["amy", 2], ["bea", 1], ["cal", 1],
    ]);
    expect(Object.keys(people.users)).toEqual(["zoe", "amy", "bea", "cal"]);
  });

  test("byActivity breaks ties by login, case-insensitively", () => {
    const row = (login: string, activity: number) => ({ login, activity }) as PersonSummary;
    expect([row("b", 1), row("A", 1), row("c", 2)].sort(byActivity).map((r) => r.login)).toEqual(["c", "A", "b"]);
  });

  test("counts each person's possible rubber-stamp approvals", () => {
    // 200 lines approved 10 minutes after creation: a possible rubber stamp by bob.
    const people = buildPeople([
      pr("alice", { additions: 150, deletions: 50, reviews: [review("bob", "APPROVED", "2026-11-02T09:10:00Z")] }),
    ], opts);
    const bob = people.summary.find((p) => p.login === "bob")!;
    expect(bob.approved).toBe(1);
    expect(bob.rubberStamps).toBe(1);
    expect(people.summary.find((p) => p.login === "alice")!.rubberStamps).toBe(0);
    expect(people.users.alice.authored.prs[0].possibleRubberStamp).toBe(true);
  });
});

describe("HTML People section", () => {
  const prs = () => [
    pr("alice", { reviews: [review("<b>bob</b>", "APPROVED", "2026-11-02T10:00:00Z")] }),
    pr("carol", { additions: 150, deletions: 50, reviews: [review("alice", "APPROVED", "2026-11-02T09:10:00Z")] }),
  ];
  const html = () => {
    const all = prs();
    return renderHtml(buildReport(prsCreatedInRange(all, range.since, range.until), reportOpts), buildPeople(all, opts));
  };
  const people = (h: string) => h.slice(h.indexOf('<section id="people">'));

  test("each person has a collapsed section, linked from the summary table", () => {
    const h = people(html());
    for (const login of ["alice", "carol"]) {
      expect(h).toContain(`<details class="person" id="p-${login}">`);
      expect(h).toContain(`<a href="#p-${login}">${login}</a>`);
    }
    expect(h).toContain('<details class="person" id="p-&lt;b&gt;bob&lt;/b&gt;">');
    expect(h).not.toContain("<b>bob</b>");
    expect(h).not.toMatch(/<details[^>]*\bopen\b/);
    // Sections follow the summary's activity order.
    const order = [...h.matchAll(/<details class="person" id="p-([^"]+)"/g)].map((m) => m[1]);
    expect(order).toEqual(["alice", "&lt;b&gt;bob&lt;/b&gt;", "carol"]);
  });

  test("the nav links to it, and it isn't there without people", () => {
    expect(html()).toContain('<a href="#people">People</a>');
    const plain = renderHtml(buildReport(prs(), reportOpts));
    expect(plain).not.toContain('id="people"');
  });

  test("shows each person's possible rubber stamps", () => {
    const h = people(html());
    expect(h).toMatch(/<th[^>]*>Rubber stamps<\/th>/);
    const alice = h.slice(h.indexOf('id="p-alice"'), h.indexOf("</details>", h.indexOf('id="p-alice"')));
    expect(alice).toContain("Reviews submitted in range");
    expect(alice).toContain("1 possible rubber stamps");
  });

  test("stays compact at ~250 people and 5k PRs", () => {
    const logins = Array.from({ length: 250 }, (_, i) => `user${i}`);
    const many = Array.from({ length: 5000 }, (_, i) =>
      pr(logins[i % 250], {
        createdAt: `2026-11-${String(1 + (i % 28)).padStart(2, "0")}T09:00:00Z`,
        title: `A reasonably descriptive pull request title number ${i}`,
        reviews: [
          review(logins[(i + 1) % 250], "COMMENTED", `2026-11-${String(1 + (i % 28)).padStart(2, "0")}T12:00:00Z`),
          review(logins[(i + 2) % 250], "APPROVED", `2026-11-${String(1 + (i % 28)).padStart(2, "0")}T13:00:00Z`),
        ],
      })
    );
    const p = buildPeople(many, opts);
    expect(p.summary).toHaveLength(250);
    const h = renderHtml(buildReport(many, reportOpts), p);
    // 15k table rows (5k authored + 10k reviewed); the CSS and notes appear once.
    expect(h.length).toBeLessThan(6_000_000);
    expect(h.split("<style>").length).toBe(2);
    expect(h.split("Request response time is different").length).toBe(2);
  });
});

describe("JSON users", () => {
  test("personal reports include unanswered requests and count missing histories across the whole scope", () => {
    const bob = { login: "Bob", isBot: false };
    const prs = [
      pr("bob", { requests: { events: [], outstanding: [] } }),
      pr("alice", { requests: {
        events: [{ ...bob, at: "2026-11-02T10:00:00Z", removed: false }],
        outstanding: [bob],
      } }),
      pr("carol"), // Legacy row. We cannot know whether Bob was asked.
    ];
    expect(buildPeople(prs, opts).users.bob.requests).toMatchObject({
      total: 3, missing: 1,
      rows: [{ unanswered: 1, reviewed: 0, requests: [{ number: prs[1].number, status: "Outstanding" }] }],
    });
  });

  test("maps each login to its personal report, as buildUserReport builds it", () => {
    const prs = [
      pr("alice", { reviews: [review("bob", "APPROVED", "2026-11-02T10:00:00Z")] }),
      pr("bob", { createdAt: "2026-10-01T00:00:00Z", reviews: [review("alice", "COMMENTED", "2026-11-04T00:00:00Z")] }),
    ];
    // The period before, for the recap's comparison: each person gets their own share of it.
    const previous = [
      pr("alice", { createdAt: "2026-10-10T00:00:00Z", reviews: [review("carol", "APPROVED", "2026-10-10T02:00:00Z")] }),
      pr("dan", { createdAt: "2026-10-10T00:00:00Z", reviews: [review("bob", "APPROVED", "2026-10-10T02:00:00Z")] }),
    ];
    const json = JSON.parse(JSON.stringify({ users: buildPeople(prs, { ...opts, previous }).users }));
    expect(Object.keys(json.users).sort()).toEqual(["alice", "bob"]);
    for (const login of ["alice", "bob"]) {
      expect(json.users[login]).toEqual(JSON.parse(JSON.stringify(buildUserReport(prs, { ...opts, login, previous }))));
      expect(Object.keys(json.users[login])).toEqual(expect.arrayContaining(["login", "authored", "reviews"]));
    }
    expect(json.users.alice.reviews.prsReviewed).toBe(1); // on bob's older PR
    expect(json.users.alice.recap.changes.collaborators).toEqual({ now: 1, before: 1 });
    expect(json.users.bob.recap.newFriends).toEqual(["alice"]);
  });
});

// Consumer: main.ts --team <slug> --cards <dir>, shared one file at a time.
test("cards go only to active recipients, including reviewers of other teams' work, without detailed flags", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pr-cards-"));
  try {
    const otherTeam = pr("outside", { title: "Outside team details", additions: 250,
      reviews: [review("alice", "APPROVED", "2026-11-02T09:10:00Z")] });
    const own = pr("bob", {
      title: "Release <v2>", state: "MERGED", mergedAt: "2026-11-02T14:00:00Z",
      reviews: [
        review("outside", "CHANGES_REQUESTED", "2026-11-02T10:00:00Z"),
        review("outside", "CHANGES_REQUESTED", "2026-11-02T11:00:00Z"),
        review("alice", "APPROVED", "2026-11-02T12:00:00Z"),
        review("outside", "APPROVED", "2026-11-02T13:00:00Z"),
      ],
    });
    await writeCards(dir, [own, otherTeam, pr("excluded"), pr("ci[bot]", { isBot: true })],
      { ...opts, since: "2026-01-01", until: "2026-12-31", includeBots: true },
      ["Alice", "bob", "inactive", "excluded", "ci[bot]"], ["Excluded"]);
    expect((await readdir(dir)).sort()).toEqual(["alice.html", "bob.html"]);
    const alice = await Bun.file(join(dir, "alice.html")).text();
    expect(alice).toContain("2026 in review");
    expect(alice).toContain("2 authors");
    expect(alice).not.toMatch(/rubber|outside team details|<script|<table|\/person\/|Release &lt;v2&gt;/i);
    const bob = await Bun.file(join(dir, "bob.html")).text();
    expect(bob).toContain("Release &lt;v2&gt;");
    expect(bob).toContain(own.url);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
