// Consumer: serve.ts, which turns each page request's URL into a report query.
import { describe, expect, test } from "bun:test";
import { parseQuery, queryHref, type ServeQuery } from "./serve-query.ts";

const NOW = new Date("2026-12-18T15:00:00Z");
const parse = (qs: string) => parseQuery(new URLSearchParams(qs), NOW);

describe("parseQuery", () => {
  test("defaults to the last 90 days, every stored target, no filters, bots left out", () => {
    expect(parse("")).toEqual({
      query: { since: "2026-09-19", until: "2026-12-18", targets: [], repos: [], authors: [], includeBots: false },
    });
  });

  test("reads lists from repeated params or comma-separated ones, as a form's text box sends them", () => {
    expect(parse("since=2026-10-01&until=2026-10-31&target=org:acme&target=user:xuatz&repo=web,+acme/api&repo=&author=alice&author=bob,carol&bots=1")).toEqual({
      query: {
        since: "2026-10-01", until: "2026-10-31", targets: ["org:acme", "user:xuatz"],
        repos: ["web", "acme/api"], authors: ["alice", "bob", "carol"], includeBots: true,
      },
    });
  });

  test("an empty date box means the default", () => {
    expect(parse("since=&until=")).toMatchObject({ query: { since: "2026-09-19", until: "2026-12-18" } });
  });

  test.each([
    ["since=2026-13-01", "since must be a date (YYYY-MM-DD), got \"2026-13-01\""],
    ["until=yesterday", "until must be a date (YYYY-MM-DD), got \"yesterday\""],
    ["since=2026-11-01&until=2026-10-01", "since (2026-11-01) is after until (2026-10-01)"],
    ["target=acme", "target must be org:<org>, user:<login> or repo:<owner>/<name>, got \"acme\""],
  ])("%s is an error", (qs, error) => {
    expect(parse(qs)).toEqual({ error });
  });

  test("links write the query back so the next page parses to the same filters, with overrides", () => {
    const q: ServeQuery = {
      since: "2026-10-01", until: "2026-10-31", targets: ["org:acme"], repos: ["acme/web", "api"],
      authors: ["alice"], includeBots: true,
    };
    const href = queryHref("/person/a%20b", q, { repos: ["acme/web&x"] });
    expect(href.startsWith("/person/a%20b?")).toBe(true);
    expect(parseQuery(new URL(href, "http://localhost").searchParams, NOW)).toEqual({ query: { ...q, repos: ["acme/web&x"] } });
    expect(queryHref("/", { ...q, targets: [], repos: [], authors: [], includeBots: false }))
      .toBe("/?since=2026-10-01&until=2026-10-31");
  });
});
