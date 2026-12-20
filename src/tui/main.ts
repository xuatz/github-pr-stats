import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import * as ui from "@clack/prompts";
import { isDate } from "../github/search-range.ts";
import { defaultStorePath, oldestSync, openStore, type PRStore, type TargetCoverage } from "../store/store.ts";
import { offlineWarnings } from "../store/sync.ts";
import { loadReports, type ReportKind } from "./reports.ts";

const help = `Usage: bun run tui [--store <path>]

Choose a report, stored targets and dates, then select people for individual
HTML files. Reads the local PR store without syncing or contacting GitHub.

  --store <path>   SQLite file shared with stats, sync and serve
  -h, --help       Show this help`;

async function ask<T>(prompt: Promise<T | typeof ui.CANCEL_SYMBOL>): Promise<T> {
  const answer = await prompt;
  if (ui.isCancel(answer)) throw ui.CANCEL_SYMBOL;
  return answer;
}

async function choosePeriod(coverage: TargetCoverage[]) {
  const latest = coverage.map(c => c.syncedAt).sort().at(-1)!.slice(0, 10);
  const earliest = coverage.map(c => c.coveredFrom).sort()[0].slice(0, 10);
  const years = [];
  for (let year = Number(latest.slice(0, 4)); year >= Number(earliest.slice(0, 4)); year--) {
    years.push({ value: String(year), label: String(year), hint: "Jan 1 – Dec 31" });
  }
  const period = await ask(ui.select({
    message: "Report period (UTC)",
    options: [
      ...years,
      { value: "recent", label: "Last 90 days", hint: `through ${latest}` },
      { value: "custom", label: "Custom dates" },
    ],
  }));
  if (period === "recent") {
    const since = new Date(Date.parse(latest) - 89 * 86400_000).toISOString().slice(0, 10);
    return { since, until: latest };
  }
  if (period !== "custom") return { since: `${period}-01-01`, until: `${period}-12-31` };

  const date = (message: string, fallback: string, min?: string) => ask(ui.text({
    message, defaultValue: fallback, placeholder: fallback,
    validate: input => {
      const day = input || fallback;
      if (!isDate(day)) return "Use a calendar date in YYYY-MM-DD form.";
      if (min && day < min) return `Choose ${min} or later.`;
    },
  }));
  const since = await date("Start date", earliest);
  const until = await date("End date (inclusive)", latest, since);
  return { since, until };
}

function chooseRecipients(people: string[], initialValues: string[] = []) {
  return ask(ui.autocompleteMultiselect({
    message: `Choose recipients · ${people.length} active people`,
    options: people.map(login => ({ value: login, label: `@${login}`, hint: "Tab to toggle" })),
    filter: (search, option) => option.value.toLowerCase().includes(search.toLowerCase().replace(/^@/, "")),
    initialValues, required: true, maxItems: 10,
  }));
}

function directory(path: string) {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(path);
}

async function chooseDirectory(fallback: string) {
  const path = await ask(ui.text({
    message: "Output directory", defaultValue: fallback, placeholder: fallback,
    validate: input => {
      const value = (input || fallback).trim();
      if (!value) return "Enter a directory.";
      const dir = directory(value);
      if (existsSync(dir) && !statSync(dir).isDirectory()) return "This path is a file. Choose a directory.";
    },
  }));
  return directory(path.trim());
}

async function run(store: PRStore, stored: TargetCoverage[]) {
  const kinds: ui.Option<ReportKind>[] = [
    { value: "cards", label: "Report cards", hint: "Shareable highlights for each person" },
    { value: "personal", label: "Personal reports", hint: "PRs, reviews and requests for each person" },
    { value: "overview", label: "Overview", hint: "One report covering everyone" },
  ];
  const kind = await ask(ui.select<ReportKind>({ message: "What would you like to generate?", options: kinds }));
  const targets = stored.length === 1 ? [stored[0].target] : await ask(ui.multiselect({
    message: "Choose sync targets", required: true,
    options: stored.map(c => ({ value: c.target, hint: `synced ${c.syncedAt.slice(0, 10)}` })),
  }));
  const coverage = stored.filter(c => targets.includes(c.target));
  const asOf = oldestSync(coverage)!;
  ui.log.info(`${targets.join(", ")} · Data as of ${asOf.slice(0, 16).replace("T", " ")} UTC`);

  const range = await choosePeriod(coverage);
  for (const warning of offlineWarnings(store, targets, range.since, () => "sync this target")) {
    ui.log.warn(warning);
  }
  if (range.until > asOf.slice(0, 10)) {
    ui.log.warn("The period ends after the last sync. Results will be partial.");
  }

  ui.log.step("Reading stored PRs…");
  const reports = loadReports(store, targets, range);
  if (!reports.people.length) {
    ui.log.warn("No human authors or reviewers found. Try another period or target.");
    return ask(ui.confirm({ message: "Choose another report?" }));
  }

  const individual = kind !== "overview";
  let selected = individual ? await chooseRecipients(reports.people) : [];
  let dir = await chooseDirectory(`~/pr-reports/${range.since}_${range.until}/${kind}`);
  while (true) {
    const names = individual ? selected.map(login => `${login}.html`) : ["overview.html"];
    const existing = names.filter(name => existsSync(join(dir, name)));
    ui.note([
      `${kinds.find(k => k.value === kind)!.label} · ${targets.join(", ")}`,
      `${range.since} → ${range.until} UTC`,
      individual ? selected.map(s => "@" + s).join(", ") : `Everyone (${reports.people.length} people)`,
      join(dir, names.length === 1 ? names[0] : "<login>.html"),
    ].join("\n"), "Review export");
    const action = await ask(ui.select({
      message: "Ready to export?",
      options: [
        { value: "generate", label: `Generate ${names.length} HTML file${names.length === 1 ? "" : "s"}` },
        ...(individual ? [{ value: "edit", label: "Edit recipients" }] : []),
        { value: "directory", label: "Change output directory" },
        { value: "restart", label: "Start over" },
        { value: "cancel", label: "Cancel" },
      ],
    }));
    if (action === "cancel") throw ui.CANCEL_SYMBOL;
    if (action === "restart") return true;
    if (action === "edit") selected = await chooseRecipients(reports.people, selected);
    if (action === "directory") dir = await chooseDirectory(dir);
    if (action === "generate") {
      if (!existing.length || await ask(ui.confirm({
        message: `Replace ${existing.length} existing file${existing.length === 1 ? "" : "s"} in ${dir}?`,
        initialValue: false,
      }))) break;
    }
  }

  ui.log.step("Generating reports…");
  const files = await reports.write(dir, kind, selected);
  ui.outro(`Wrote ${files.length === 1 ? files[0] : `${files.length} files in ${dir}`}`);
  return false;
}

async function main() {
  const { values } = parseArgs({ args: Bun.argv.slice(2), options: {
    store: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) return console.log(help);
  const path = values.store ?? defaultStorePath();
  const empty = `No synced targets in ${path}. Run bun run sync --org <name> first.`;
  if (!existsSync(path)) throw new Error(empty);
  const store = openStore(path);
  try {
    const stored = store.targets();
    if (!stored.length) throw new Error(empty);
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Run bun run tui in an interactive terminal.");
    ui.intro("GitHub PR Stats  ·  Offline reports");
    while (await run(store, stored)) { /* Start over with the same store. */ }
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  main().catch(error => {
    if (ui.isCancel(error)) return ui.cancel("Cancelled. No reports written.");
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
