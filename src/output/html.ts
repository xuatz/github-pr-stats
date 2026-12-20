// ---------- HTML report rendering (issue #10) ----------
// Turns buildReport()'s data into one self-contained page: no scripts, fonts
// or external data, charts as inline SVG. Every user-controlled string
// (logins, titles, repo names, org/team) goes through esc(). The Report server
// (#34, serve.ts) renders the same pages with `served` links, a filter form
// and a small table-sorting script.

import { approvalShares, median, SIZE_BUCKETS, sortedApprovers } from "../reports/aggregate.ts";
import { type Change, MIN_SPEED_PRS } from "../reports/recap.ts";
import type { Seasonality } from "../reports/seasonality.ts";
import type { People } from "../reports/people.ts";
import type { RepoCard } from "../reports/repo-card.ts";
import type { Report } from "../reports/report.ts";
import { MIN_REPO_PRS, STATE_LABEL, TURNAROUND_NOTE, type UserReport } from "../reports/user-report.ts";

export const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!
  );

const fmtH = (h: number | null) =>
  h === null ? "–" : h < 48 ? `${h.toFixed(1)}h` : `${(h / 24).toFixed(1)}d`;
const pct = (x: number | null) => (x === null || Number.isNaN(x) ? "–" : `${Math.round(x * 100)}%`);
const shortDate = (d: string) => d.slice(5); // MM-DD

// ---------- SVG charts ----------

const W = 720, H = 240, ML = 48, MR = 12, MT = 12, MB = 36;
const PW = W - ML - MR, PH = H - MT - MB;

/** A round axis maximum and ~4 tick values from 0 to it. */
function niceTicks(max: number): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const ticks: number[] = [];
  for (let v = 0; v < max + step - 1e-9; v += step) ticks.push(v);
  return ticks;
}

function axes(ticks: number[], y: (v: number) => number, fmt: (v: number) => string,
  labels: string[], x: (i: number) => number, labelEvery: number) {
  const grid = ticks.map((t) =>
    `<line class="grid" x1="${ML}" x2="${W - MR}" y1="${y(t)}" y2="${y(t)}"/>` +
    `<text class="tick" x="${ML - 6}" y="${y(t) + 4}" text-anchor="end">${esc(fmt(t))}</text>`
  ).join("");
  const xl = labels.map((l, i) =>
    i % labelEvery === 0
      ? `<text class="tick" x="${x(i)}" y="${H - MB + 16}" text-anchor="middle">${esc(l)}</text>`
      : ""
  ).join("");
  return grid + xl + `<line class="axis" x1="${ML}" x2="${W - MR}" y1="${MT + PH}" y2="${MT + PH}"/>`;
}

type Series = { name: string; cls: string; values: number[] };

function columnChart(o: {
  title: string; labels: string[]; series: Series[];
  fmt?: (v: number) => string; tipLabels?: string[];
}) {
  const fmt = o.fmt ?? ((v: number) => String(v));
  const ticks = niceTicks(Math.max(0, ...o.series.flatMap((s) => s.values)));
  const top = ticks[ticks.length - 1];
  const y = (v: number) => MT + PH - (v / top) * PH;
  const slot = PW / o.labels.length;
  const gap = 2;
  const barW = Math.max(1, Math.min(28, (slot * 0.8 - gap * (o.series.length - 1)) / o.series.length));
  const groupW = barW * o.series.length + gap * (o.series.length - 1);
  const x = (i: number) => ML + slot * i + slot / 2;
  const every = Math.ceil(o.labels.length / 12);
  const bars = o.labels.map((label, i) =>
    o.series.map((s, k) => {
      const v = s.values[i];
      const bx = x(i) - groupW / 2 + k * (barW + gap);
      const tip = `${o.tipLabels?.[i] ?? label} · ${s.name}: ${fmt(v)}`;
      return `<rect class="${s.cls}" x="${bx.toFixed(1)}" y="${y(v).toFixed(1)}" width="${barW.toFixed(1)}" ` +
        `height="${(MT + PH - y(v)).toFixed(1)}" rx="2"><title>${esc(tip)}</title></rect>`;
    }).join("")
  ).join("");
  return figure(o.title, o.series.length > 1 ? o.series : [],
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(o.title)}">` +
      axes(ticks, y, fmt, o.labels, x, every) + bars + `</svg>`);
}

function lineChart(o: {
  title: string; labels: string[]; values: (number | null)[]; cls: string; name: string;
  fmt: (v: number) => string; yMax?: number; diagonal?: boolean; tipLabels?: string[];
}) {
  const ticks = niceTicks(o.yMax ?? Math.max(0, ...o.values.filter((v): v is number => v !== null)));
  const top = o.yMax ?? ticks[ticks.length - 1];
  const y = (v: number) => MT + PH - (v / top) * PH;
  const n = o.labels.length;
  const x = (i: number) => ML + (PW / n) * (i + 0.5);
  // Break the line at weeks with no value instead of bridging them.
  const segs: string[] = [];
  let cur: string[] = [];
  o.values.forEach((v, i) => {
    if (v === null) { if (cur.length) segs.push(cur.join(" ")); cur = []; return; }
    cur.push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`);
  });
  if (cur.length) segs.push(cur.join(" "));
  const lines = segs.map((p) => `<polyline class="line ${o.cls}" points="${p}"/>`).join("");
  const dots = n <= 60
    ? o.values.map((v, i) =>
      v === null ? "" : `<circle class="dot ${o.cls}" cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="4">` +
        `<title>${esc(`${o.tipLabels?.[i] ?? o.labels[i]} · ${o.name}: ${o.fmt(v)}`)}</title></circle>`
    ).join("")
    : "";
  const diag = o.diagonal
    ? `<line class="ref" x1="${x(0)}" y1="${y(top / n)}" x2="${x(n - 1)}" y2="${y(top)}"/>`
    : "";
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(o.title)}">` +
    axes(o.yMax ? niceTicks(top).filter((t) => t <= top) : ticks, y, o.fmt, o.labels, x, Math.ceil(n / 12)) +
    diag + lines + dots + `</svg>`;
}

function figure(title: string, legend: Series[], svg: string, caption = "") {
  const lg = legend.length
    ? `<p class="legend">${legend.map((s) => `<span><i class="sw ${s.cls}"></i>${esc(s.name)}</span>`).join("")}</p>`
    : "";
  return `<figure><figcaption><strong>${esc(title)}</strong>${caption ? ` <span class="muted">${caption}</span>` : ""}</figcaption>${lg}${svg}</figure>`;
}

/** A semantic table; the first cell of each row is its header. `numeric` columns are right-aligned. */
const table = (headers: string[], rows: string[][], numeric: number[]) =>
  `<div class="scroll"><table><thead><tr>${
    headers.map((h, i) => `<th scope="col"${numeric.includes(i) ? ' class="num"' : ""}>${h}</th>`).join("")
  }</tr></thead><tbody>${
    rows.map((r) =>
      `<tr>${r.map((c, i) => (i === 0 ? `<th scope="row">${c}</th>` : `<td${numeric.includes(i) ? ' class="num"' : ""}>${c}</td>`)).join("")}</tr>`
    ).join("")
  }</tbody></table></div>`;

const dataTable = (headers: string[], rows: string[][]) =>
  `<details><summary>Data table</summary>${table(headers, rows, headers.map((_, i) => i).slice(1))}</details>`;

const monthNames = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const half = (month: string) => month.slice(0, 4) + (Number(month.slice(5)) <= 6 ? " H1" : " H2");
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

function seasonalChart(title: string, points: Seasonality["opened"]["points"], personal: boolean) {
  const colors = ["var(--s1)", "var(--s2)", "#0d9488", "#a574df", "#db527d"];
  const groups = Map.groupBy(points, p => half(p.month));
  const x = (i: number) => ML + (i + 0.5) * PW / 24;
  // Compare the typical shape across the selected scope at the person's own scale.
  const scale = sum(points.map(p => p.value)) / (sum(points.map(p => p.scope)) || 1);
  const baseline = personal ? [...Map.groupBy(points, p => p.index)].sort(([a], [b]) => a - b)
    .map(([i, ps]) => ({ i, value: scale * sum(ps.map(p => p.scope)) / ps.length })) : [];
  const ticks = niceTicks(Math.max(...points.map(p => p.value), ...baseline.map(p => p.value)));
  const y = (v: number) => MT + PH - v * PH / ticks.at(-1)!;
  const labels = monthNames.slice(0, 6).map((m, i) => m + " / " + monthNames[i + 6]);
  let svg = axes(ticks, y, v => String(+v.toFixed(2)), labels, i => x(i * 4 + 1.5), 1);
  let legend = "";
  if (baseline.length && scale) {
    svg += `<path class="line ref" d="${baseline.map(({ i, value }, j) =>
      (j && baseline[j - 1].i === i - 1 ? "L" : "M") + x(i) + "," + y(value)).join(" ")}"/>`;
    legend += "<span>┄ Scope average (scaled)</span>";
  }
  [...groups].forEach(([name, ps], i) => {
    const color = colors[i];
    legend += `<span><i class="sw" style="background:${color}"></i>${name}</span>`;
    svg += `<polyline class="line" stroke="${color}" points="${ps.map(p => x(p.index) + "," + y(p.value)).join(" ")}"/>`;
    svg += ps.map(p => `<circle fill="${color}" cx="${x(p.index)}" cy="${y(p.value)}" r="3">` +
      `<title>${p.date} · ${p.value} per week</title></circle>`).join("");
  });
  return `<figure><figcaption><strong>${title}</strong> · weekly average over 28 days</figcaption>` +
    `<p class="legend">${legend}</p><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${title} by half-year">${svg}</svg></figure>`;
}

function seasonalMetric(s: Seasonality, title: string, metric: Seasonality["opened"]) {
  const { months } = s;
  if (!metric.rows.size) return `<h3>${title}</h3><p class="muted">No matching activity.</p>`;
  const years = [...new Set(months.map(m => m.slice(0, 4)))];
  const rows = [...metric.rows].sort(([a], [b]) => a.localeCompare(b)).map(([login, counts]) => {
    const mean = sum(counts) / months.length;
    return years.map(year => {
      const cells = monthNames.map((name, i) => {
        const j = months.indexOf(year + "-" + String(i + 1).padStart(2, "0"));
        if (j < 0) return '<td class="muted">–</td>';
        const ratio = counts[j] / mean;
        const intensity = Math.min(80, Math.round(40 * ratio));
        return `<td class="cell" style="--k:${intensity}%" title="${name} ${year} · ${counts[j]} · ${ratio.toFixed(1)}× average">${counts[j]}</td>`;
      });
      return `<tr><th scope="row">${s.login ? "" : esc(login) + " "}${year}</th>${cells.join("")}</tr>`;
    }).join("");
  }).join("");
  const heat = `<div class="scroll"><table class="heatmap"><thead><tr><th>${s.login ? "Year" : "Contributor"}</th>` +
    monthNames.map(m => `<th>${m}</th>`).join("") + `</tr></thead><tbody>${rows}</tbody></table></div>`;
  const shares = [...Map.groupBy(months, half)].flatMap(([name, ms]) => {
    if (ms.length !== 6) return [];
    const values = ms.map(m => metric.totals[months.indexOf(m)]);
    const total = sum(values);
    return [[name, ...[0, 2, 4].map(i => total ? pct((values[i] + values[i + 1]) / total) : "–")]];
  });
  const distribution = shares.length ? table(["Half-year", "Jan–Feb / Jul–Aug", "Mar–Apr / Sep–Oct", "May–Jun / Nov–Dec"], shares, [1, 2, 3]) : "";
  return seasonalChart(title, metric.points, !!s.login) +
    `<details${s.login ? " open" : ""}><summary>Monthly counts · ${title}</summary>${heat}</details>` +
    (distribution ? `<details><summary>Share of monthly counts by two-month period</summary>${distribution}</details>` : "");
}

function seasonalSection(s: Seasonality | null | undefined) {
  if (s === undefined) return "";
  const heading = '<h2 id="seasonality">Activity seasonality</h2>';
  if (!s) return heading + '<p class="muted">No complete month of shared history. Check the date range and sync coverage.</p>';
  return heading + `<p class="muted">${s.months[0]} to ${s.months.at(-1)} · complete UTC months only, up to 24 months. ` +
    "Each PR counts once per reviewer per window or month. Darker cells indicate higher counts relative to that person’s monthly average. A dash means unavailable." +
    (s.login ? " The dashed line averages all selected activity by position in the half-year, scaled to this person’s average." : "") +
    "</p>" + seasonalMetric(s, "PRs opened", s.opened) + seasonalMetric(s, "PRs reviewed", s.reviewed);
}

// ---------- sections ----------

function headline(r: Report) {
  const h = r.headline;
  const tiles: [string, string, string][] = [
    ["PRs opened", String(h.opened), `${h.merged} merged`],
    ["Merged with no review", pct(h.merged ? h.mergedUnreviewed / h.merged : null),
      `${h.mergedUnreviewed} of ${h.merged} merged PRs`],
    ["Median time to first review", fmtH(h.medianHoursToFirstReview), "from ready for review"],
    ["Review load of top 5 reviewers", pct(h.top5ReviewerShare), `${h.reviewers} reviewers in all`],
  ];
  return `<section id="headline"><h2>Headline numbers</h2><dl class="tiles">${
    tiles.map(([k, v, sub]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd><dd class="muted">${esc(sub)}</dd></div>`).join("")
  }</dl></section>`;
}

function trends(r: Report) {
  const labels = r.weekly.map((w) => shortDate(w.week));
  const tips = r.weekly.map((w) => `Week of ${w.week}`);
  return `<section id="trends"><h2>Weekly trends</h2>` +
    columnChart({
      title: "PRs opened and merged per week", labels, tipLabels: tips,
      series: [
        { name: "Opened", cls: "s1", values: r.weekly.map((w) => w.opened) },
        { name: "Merged", cls: "s2", values: r.weekly.map((w) => w.merged) },
      ],
    }) +
    figure("Median time to first review, by week opened", [],
      lineChart({
        title: "Median time to first review, by week opened", labels, tipLabels: tips,
        values: r.weekly.map((w) => w.medianHoursToFirstReview), cls: "s1", name: "Median",
        fmt: (v) => fmtH(v),
      }),
      "Weeks start on Monday (UTC). Recent weeks only count PRs reviewed so far.") +
    dataTable(["Week of", "Opened", "Merged", "Median time to first review"],
      r.weekly.map((w) => [esc(w.week), String(w.opened), String(w.merged), fmtH(w.medianHoursToFirstReview)])) +
    `</section>`;
}

function timing(r: Report) {
  const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0"));
  return `<section id="timing"><h2>Review timing</h2>` +
    columnChart({
      title: "Time to first review", labels: r.ttfrHistogram.map((b) => b.label),
      series: [{ name: "Reviewed PRs", cls: "s1", values: r.ttfrHistogram.map((b) => b.count) }],
    }) +
    columnChart({
      title: `Review submissions by hour of day (${r.timeZone})`, labels: hours,
      tipLabels: hours.map((h) => `${h}:00–${h}:59`),
      series: [{ name: "Submissions", cls: "s1", values: r.hourOfDay }],
    }) +
    dataTable(["Hour", "Submissions"], r.hourOfDay.map((n, i) => [`${hours[i]}:00`, String(n)])) +
    `</section>`;
}

function requestSection(data: Report["requests"], o: RenderOptions, personal = false) {
  const { rows, missing, total } = data;
  const coverage = missing
    ? `<p class="muted">Excluded ${missing} of ${total} PRs with unavailable or incomplete request or review history.</p>`
    : "";
  const details = rows.flatMap((p) => p.requests
    .filter((req) => personal || req.status === "Outstanding" || req.status === "Unanswered")
    .map((req) => [prLink(req), who(p.login, o), esc(req.requestedAt?.replace("T", " ").slice(0, 16) ?? "Unknown"),
      req.status, fmtH(req.responseHours)]));
  return `<section id="requests"><h2>Review requests</h2>` + coverage +
    `<p class="muted">Individual requests on PRs created in range, through the latest sync. Each request runs until the next submitted review by that person or removal. Unanswered includes outstanding requests and excludes removals. Reviewed and unsolicited count distinct PRs. Unsolicited means the first review had no active individual request.</p>` +
    (rows.length ? table(["Reviewer", "Requests", "Answered", "Unanswered", "Removed", "Median response", "PRs reviewed", "Unsolicited"],
      rows.map((p) => [who(p.login, o), String(p.requests.length), String(p.answered), String(p.unanswered),
        String(p.removed), fmtH(p.medianResponseHours), String(p.reviewed), String(p.unsolicited)]),
      [1, 2, 3, 4, 5, 6, 7]) : missing === total && total ? "" : "<p>No activity in covered PRs.</p>") +
    (details.length ? `<details${details.length <= 10 ? " open" : ""}><summary>${personal ? "Request history" : "Unanswered requests"} (${details.length})</summary>` +
      table(["PR", "Reviewer", "Requested (UTC)", "Status", "Response"], details, [4]) + "</details>" : "") +
    "</section>";
}

function load(r: Report, o: RenderOptions) {
  const { reviewers, cumulative, total } = r.load;
  const max = reviewers[0]?.prs ?? 0;
  const team = r.team;
  const rows = reviewers.map((rv, i) => [
    who(rv.login, o),
    ...(team ? [team.inTeam[rv.login] ? "in-team" : "external"] : []),
    `<span class="bar" style="--w:${max ? ((rv.prs / max) * 100).toFixed(1) : 0}%"></span>${rv.prs}`,
    pct(rv.prs / total),
    pct(cumulative[i]),
    fmtH(rv.medianTurnaroundHours),
  ]);
  const curve = figure("Load concentration", [],
    lineChart({
      title: "Load concentration", labels: reviewers.map((_, i) => String(i + 1)),
      values: [...cumulative.map((c) => c * 100)], cls: "s1", name: "Share of reviews",
      tipLabels: reviewers.map((rv, i) => `Top ${i + 1} (through ${rv.login})`),
      fmt: (v) => `${Math.round(v)}%`, yMax: 100, diagonal: reviewers.length > 1,
    }),
    "Share of review load handled by the top N reviewers. The dashed line is an even spread.");
  return `<section id="load"><h2>Review load</h2>` +
    `<p class="muted">On PRs created in range, each reviewer counts once per PR, even if they submit several reviews. ${total} distinct reviewer–PR pairs across ${reviewers.length} reviewers.</p>` +
    curve +
    `<details${reviewers.length <= 25 ? " open" : ""}><summary>PRs per reviewer</summary>` +
    `<p class="muted">Median turnaround is the time from ready for review to each reviewer's first review start, ` +
    `including unsolicited reviews. Review creation estimates the start, with submission time used for older records.</p>` +
    table(["Reviewer", ...(team ? ["Team"] : []), "PRs reviewed", "Share", "Cumulative", "Median turnaround"],
      rows, team ? [2, 3, 4, 5] : [1, 2, 3, 4]) +
    `</details></section>`;
}

const HEATMAP_MAX = 15;

function pairings(r: Report) {
  const reviewersTop = r.load.reviewers.slice(0, HEATMAP_MAX).map((x) => x.login);
  const authorsTop = Object.entries(r.pairs)
    .map(([a, rs]) => [a, Object.values(rs).reduce((n, c) => n + c, 0)] as const)
    .sort(([, x], [, y]) => y - x)
    .slice(0, HEATMAP_MAX)
    .map(([a]) => a);
  const max = Math.max(1, ...authorsTop.flatMap((a) => reviewersTop.map((rv) => r.pairs[a]?.[rv] ?? 0)));
  const head = `<tr><th scope="col">Author ↓ / Reviewer →</th>${
    reviewersTop.map((rv) => `<th scope="col" class="vert"><span>${esc(rv)}</span></th>`).join("")
  }</tr>`;
  const body = authorsTop.map((a) =>
    `<tr><th scope="row">${esc(a)}</th>${
      reviewersTop.map((rv) => {
        const n = r.pairs[a]?.[rv] ?? 0;
        if (!n) return `<td class="cell"></td>`;
        const mutual = (r.pairs[rv]?.[a] ?? 0) > 0;
        const k = Math.round(15 + (n / max) * 85);
        const tip = `${rv} reviewed ${n} of ${a}'s PRs${mutual ? " (mutual)" : ""}`;
        return `<td class="cell${k > 55 ? " dark" : ""}" style="--k:${k}%" title="${esc(tip)}">${n}${mutual ? "<sup>↔</sup>" : ""}</td>`;
      }).join("")
    }</tr>`
  ).join("");
  const pairs = r.reviewPairs;
  const mutual = pairs.filter((p) => p.mutual).length;
  const rows = pairs.slice(0, 25).map((p) => [
    `${esc(p.a)} ↔ ${esc(p.b)}`, String(p.aReviewedB), String(p.bReviewedA), p.mutual ? "yes" : "no",
  ]);
  return `<section id="pairings"><h2>Author × reviewer</h2>` +
    `<figure><figcaption><strong>PRs reviewed, by author and reviewer</strong> <span class="muted">Top ${HEATMAP_MAX} authors and reviewers. ↔ marks pairs who review each other.</span></figcaption>` +
    `<div class="scroll"><table class="heatmap"><thead>${head}</thead><tbody>${body}</tbody></table></div></figure>` +
    `<h3>Do pairs review each other?</h3><p>${mutual} of ${pairs.length} reviewing pairs are mutual. Busiest pairs:</p>` +
    table(["Pair (A ↔ B)", "A reviewed B's PRs", "B reviewed A's PRs", "Mutual"], rows, [1, 2]) +
    `</section>`;
}

function repos(r: Report, o: RenderOptions) {
  const rows = Object.entries(r.repos)
    .sort(([, x], [, y]) => y.flags.length - x.flags.length || y.prs - x.prs)
    .map(([repo, h]) => [
      repoLink(repo, o), String(h.prs), String(h.merged),
      h.merged ? `${pct(h.mergedUnreviewed / h.merged)} (${h.mergedUnreviewed})` : "–",
      String(Object.keys(h.reviewers).length),
      h.topReviewer ? `${esc(h.topReviewer.login)} (${pct(h.topReviewer.share)})` : "–",
      h.flags.map(esc).join(", ") || "–",
    ]);
  const sizeRows = SIZE_BUCKETS.map((b, i) => {
    const s = r.sizes.buckets[b.name];
    const from = i === 0 ? 0 : SIZE_BUCKETS[i - 1].maxLines + 1;
    return [b.name, b.maxLines === Infinity ? `${from}+` : `${from}–${b.maxLines}`, String(s.prs),
      fmtH(median(s.hoursToFirstReview)), String(s.hoursToFirstApproval.length),
      fmtH(median(s.hoursToFirstApproval)), fmtH(median(s.hoursToMerge))];
  });
  return `<section id="repos"><h2>Repos</h2>` +
    table(["Repo", "PRs", "Merged", "Merged unreviewed", "Distinct reviewers", "Top reviewer (share)", "Flags"], rows, [1, 2, 3, 4]) +
    `<h3>Review, approval and merge time by final PR size</h3>` +
    `<p class="muted">Final PR size is lines changed (additions + deletions) as the PR stands now, not when it was reviewed.</p>` +
    table(["Size", "Lines changed (final)", "PRs", "Median 1st review", "Approved PRs", "Median 1st approval", "Median merge"],
      sizeRows, [2, 3, 4, 5, 6]) +
    `</section>`;
}

function approvals(r: Report, o: RenderOptions) {
  const team = r.team;
  const { minLines, maxHours } = r.rubberStamp;
  const rows = sortedApprovers(r.approvers).map(([login, s]) => {
    const { rubberStampShare, leadingShare, followOnShare } = approvalShares(s);
    return [
      who(login, o),
      ...(team ? [team.inTeam[login] ? "in-team" : "external"] : []),
      String(s.approvals), String(s.rubberStamps), pct(rubberStampShare),
      String(s.leading), pct(leadingShare),
      String(s.followOn), pct(followOnShare),
    ];
  });
  const nums = team ? [2, 3, 4, 5, 6, 7, 8] : [1, 2, 3, 4, 5, 6, 7];
  return `<section id="approvals"><h2>Approvers: possible rubber stamps</h2>` +
    `<p class="muted">Each reviewer's approvals, most possible rubber stamps first. A <em>possible rubber stamp</em> ` +
    `is an approval given within ${esc(maxHours)}h of the PR being ready for review, on a PR whose final size is ` +
    `over ${esc(minLines)} lines. It measures elapsed time only: treat it as a prompt to look at that reviewer's ` +
    `approvals, not as a verdict. A <em>leading</em> approval is the first on a PR that wasn't a possible rubber ` +
    `stamp. A <em>follow-on</em> approval came after someone else's leading approval. All three percentages use ` +
    `each reviewer's total approvals, counting only their first approval per PR. Which commit an approval was made ` +
    `on isn't fetched, so an approval after new commits still counts as a follow-on.</p>` +
    (rows.length
      ? table(["Reviewer", ...(team ? ["Team"] : []), "Approvals", "Possible rubber stamps", "Rubber-stamp %",
        "Leading", "Leading %", "Follow-on", "Follow-on %"], rows, nums)
      : `<p>None.</p>`) +
    `</section>`;
}

const RECAP_CSS = `
#recap{overflow-wrap:anywhere}
.awards{display:flex;flex-wrap:wrap;gap:12px;margin:0}
.awards div{flex:1 1 250px;display:flex;flex-direction:column;background:var(--surface);padding:14px 16px;border-radius:10px}
.awards dt{font-weight:600;font-size:.9rem}
.awards dd{margin:4px 0 0;font-size:.9rem}
.awards strong{font-size:1.25rem}.awards small{font-weight:400;font-size:.8rem}
.awards .runners-up{margin-top:auto;padding-top:10px;font-size:.825rem}
.runners-up ul{list-style:none;margin:0;padding:7px 0 0;border-top:1px solid var(--grid)}
.runners-up li+li{margin-top:3px}
#recap details{font-size:.85rem}
#recap h3{margin:20px 0 8px}
.persona{font-size:1.05rem;margin:0 0 4px}
`;

const REPO_LIMIT = 10;

const CSS = `
:root{color-scheme:light;--bg:#fff;--fg:#191919;--muted:#666;--grid:#e6e6e6;--line:#d0d0d0;--surface:#f6f6f6;--s1:#257de0;--s2:#f47230}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#191919;--fg:#efefef;--muted:#9c9c9c;--grid:#333;--line:#444;--surface:#222;--s1:#338ced;--s2:#e76624}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:960px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:1.6rem;margin:0 0 4px}h2{font-size:1.25rem;margin:40px 0 12px;border-bottom:1px solid var(--line);padding-bottom:4px}h3{font-size:1rem;margin:24px 0 8px}
a{color:var(--s1)}tbody th a{white-space:nowrap}
.muted{color:var(--muted)}
nav{margin:12px 0}nav a{margin-right:12px;white-space:nowrap}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin:0}
.tiles div{background:var(--surface);border-radius:8px;padding:12px}
.tiles dt{font-size:.85rem;color:var(--muted)}.tiles dd{margin:0}.tiles dd:nth-of-type(1){font-size:1.8rem;font-weight:600}
.tiles dd.muted{font-size:.8rem}
${RECAP_CSS}
figure{margin:16px 0}figcaption{margin-bottom:4px}
svg{width:100%;height:auto;display:block}
svg text{fill:var(--muted);font-size:11px}
.grid{stroke:var(--grid)}.axis{stroke:var(--line)}.ref{stroke:var(--muted);stroke-dasharray:4 4}
rect.s1,circle.s1,.sw.s1{fill:var(--s1);background:var(--s1)}rect.s2,.sw.s2{fill:var(--s2);background:var(--s2)}
.line{fill:none;stroke-width:2}.line.s1{stroke:var(--s1)}.dot{stroke:var(--bg);stroke-width:2}
.legend{margin:0 0 4px;font-size:.85rem}.legend span{margin-right:16px}.sw{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px}
.scroll{overflow-x:auto}
table{border-collapse:collapse;font-size:.88rem;width:100%}
th,td{padding:4px 8px;border-bottom:1px solid var(--grid);text-align:left;vertical-align:top}
thead th{border-bottom:1px solid var(--line);font-weight:600}
tbody th{font-weight:normal}
.num{text-align:right;font-variant-numeric:tabular-nums}
.bar{display:inline-block;height:8px;width:calc(var(--w) * .8);max-width:80px;background:var(--s1);border-radius:2px;margin-right:6px;vertical-align:middle}
details{margin:8px 0}summary{cursor:pointer;color:var(--muted)}
.all-repos:not(:checked) ~ .scroll tr.more{display:none}
#pr-details summary{color:var(--fg);font-weight:600}
.heatmap{width:auto}.heatmap td,.heatmap th{border:1px solid var(--bg)}
.heatmap .cell{min-width:28px;text-align:center;font-variant-numeric:tabular-nums;background:color-mix(in srgb,var(--s1) var(--k,0%),var(--surface))}
.heatmap .cell.dark{color:#fff}
.heatmap th.vert{vertical-align:bottom;height:120px;padding:4px 2px}.heatmap th.vert span{writing-mode:vertical-rl;transform:rotate(180deg);white-space:nowrap}
sup{font-size:.65em;margin-left:1px}
.person{border-top:1px solid var(--grid);padding-top:4px}.person summary{color:var(--fg)}.person:target summary{background:var(--surface)}
.person h3{font-size:.95rem;margin:12px 0 4px}.person p{margin:4px 0}
`;

/** Extra CSS for served pages: sortable table headers. */
const SERVED_CSS = `
thead th{cursor:pointer;user-select:none}thead th[data-dir=asc]::after{content:" ▲"}thead th[data-dir=desc]::after{content:" ▼"}
.heatmap thead th{cursor:default}
form.filters{background:var(--surface);border-radius:8px;padding:12px;margin:12px 0;display:flex;flex-wrap:wrap;gap:8px 16px;align-items:end}
form.filters label{display:flex;flex-direction:column;font-size:.85rem;color:var(--muted)}
form.filters fieldset{border:0;margin:0;padding:0;font-size:.85rem}form.filters fieldset label{display:inline;color:var(--fg);margin-right:12px}
form.filters input[type=text],form.filters input[type=date]{font:inherit;padding:2px 6px}
.warn{border-left:3px solid var(--s2);padding:4px 12px;background:var(--surface)}
`;

/**
 * Click a table header to sort its rows, again to reverse. Durations (`1.5h`,
 * `2.0d`), percentages (`45% (3)`) and counts sort as numbers, other text as
 * text (`2026-12-01`, `123abc`); `–` and empty cells go last.
 */
const SORT_SCRIPT = `document.addEventListener("click", (e) => {
  const th = e.target.closest && e.target.closest("thead th");
  const table = th && th.closest("table");
  if (!table || table.classList.contains("heatmap")) return;
  const i = [...th.parentNode.children].indexOf(th);
  const dir = th.dataset.dir === "asc" ? "desc" : "asc";
  for (const h of th.parentNode.children) delete h.dataset.dir;
  th.dataset.dir = dir;
  const key = (c) => {
    const t = c ? c.textContent.trim() : "";
    if (t === "" || t === "–") return null;
    const m = t.match(/^(-?\\d+(?:\\.\\d+)?)(h|d|%)?(?:\\s|$)/);
    return m ? parseFloat(m[1]) * (m[2] === "d" ? 24 : 1) : t.toLowerCase();
  };
  const body = table.tBodies[0];
  const rows = [...body.rows].sort((a, b) => {
    const x = key(a.cells[i]), y = key(b.cells[i]);
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    return dir === "asc" ? c : -c;
  });
  body.append(...rows);
});`;

const repoLink = (repo: string, o: RenderOptions) =>
  o.served ? `<a href="${esc(o.served.repoHref(repo))}">${esc(repo)}</a>` : esc(repo);

/** A login, linked to the person's page on served pages. */
const who = (login: string, o: RenderOptions) =>
  o.served ? `<a href="${esc(o.served.personHref(login))}">${esc(login)}</a>` : esc(login);

/** The anchor of one person's section in the People section. */
const personId = (login: string) => `p-${login.toLowerCase()}`;

/**
 * The full report's People section (#31): a summary table, most active first,
 * whose rows link to each person's collapsed section further down. The notes
 * that `renderUserHtml` repeats per section are said once here, so the page
 * stays reasonable at ~250 people.
 */
function peopleSection(r: Report, people: People, o: RenderOptions) {
  const rows = people.summary.map((p) => [
    o.served ? who(p.login, o) : `<a href="#${esc(encodeURIComponent(personId(p.login)))}">${esc(p.login)}</a>`,
    String(p.authored), String(p.merged), fmtH(p.medianHoursToFirstReview), String(p.prsReviewed),
    String(p.approved), String(p.rubberStamps), String(p.changesRequested), String(p.commented),
    String(p.timedPRs), fmtH(p.medianTurnaroundHours),
  ]);
  const sections = o.served ? "" : people.summary.map((p) => {
    const u = people.users[p.login];
    return `<details class="person" id="${esc(personId(p.login))}"><summary><strong>${esc(p.login)}</strong> · ` +
      `${p.authored} authored, ${p.prsReviewed} reviewed</summary>` +
      userAuthored(u, "compact") + userReviews(u, "compact", o) + prDetails(u, "compact", o) + "</details>";
  }).join("\n");
  return `<section id="people"><h2>People</h2>` +
    `<p class="muted">Everyone who authored a PR created in the range or submitted a review in the range on a PR ` +
    `in scope${r.includeBots ? "" : ", bots left out"}. Commenters who never reviewed aren't listed. ` +
    `Reviews count when they were submitted in the range, including on PRs created before it; ` +
    `those older PRs count only here, never in the tables above. Sorted by activity: PRs authored plus PRs reviewed.</p>` +
    `<p class="muted">Both times are medians. First review received measures the wait for a submission on the person’s own PRs. First review started measures their turnaround on other people’s PRs. ${esc(TURNAROUND_NOTE)} Rubber stamps: possible rubber-stamp approvals given in the range, ` +
    `with the same thresholds as the approvers table.</p>` +
    (rows.length
      ? table(["Person", "Authored", "Merged", "First review received", "PRs reviewed", "Approved", "Rubber stamps",
        "Changes req.", "Commented", "Timed PRs", "First review started"], rows, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) +
        (o.served
          ? `<p class="muted">Click a name for their page.</p>`
          : `<h3>Each person</h3><p class="muted">Click a name to expand.</p>${sections}`)
      : `<p>No matching activity.</p>`) +
    `</section>`;
}

/** What the Report server adds to a page; leave it out for a static `--html` file. */
export type Served = {
  /** HTML shown under the page header: the filter form and any coverage warnings. */
  top: string;
  repoFilter?: string[];
  /** The overview with the same filters. */
  overviewHref: string;
  personHref(login: string): string;
  /** A repo as the report names it (`name`, or `owner/name` for several owners). */
  repoHref(repo: string): string;
};

export type RenderOptions = {
  /** How fresh the PR store's data was: the oldest last sync among the run's Sync targets. */
  dataAsOf?: string | null;
  served?: Served;
  seasonality?: Seasonality | null;
};

/** The head's styles, and the served extras before </main>. */
const servedStyle = (o: RenderOptions) => (o.served ? `<style>${SERVED_CSS}</style>` : "");
const servedTail = (o: RenderOptions) => (o.served ? `<script>${SORT_SCRIPT}</script>` : "");

const dataAsOfNote = (o: RenderOptions) =>
  o.dataAsOf ? ` Data as of ${esc(o.dataAsOf.slice(0, 16).replace("T", " "))} UTC.` : "";

/** The team report; with `people` (the default run, #31) it ends with the People section. */
export function renderHtml(r: Report, people?: People, o: RenderOptions = {}): string {
  const reposInFilter = o.served?.repoFilter;
  const heading = reposInFilter?.length ? `PR review report for ${esc(reposInFilter.join(", "))}` : "PR review report";
  const scope = r.team ? `team ${esc(r.team.slug)} in ${esc(r.scope)}` : esc(r.scope);
  const sections: [string, string][] = [
    ["headline", "Headline"], ["trends", "Weekly trends"],
    ...(o.seasonality !== undefined ? [["seasonality", "Activity seasonality"] as [string, string]] : []),
    ["timing", "Review timing"], ["load", "Review load"], ["requests", "Review requests"],
    ["pairings", "Author × reviewer"], ["repos", "Repos"], ["approvals", "Rubber-stamp approvers"],
    ...(people ? [["people", "People"] as [string, string]] : []),
  ];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${heading}: ${scope}, ${esc(r.since)} to ${esc(r.until)}</title>
<style>${CSS}</style>${servedStyle(o)}</head>
<body><main>
<header><h1>${heading}</h1>
<p class="muted">PRs by ${scope}, created ${esc(r.since)} to ${esc(r.until)}${r.includeBots ? ", bots included" : ""}. Generated ${esc(r.now.toISOString().slice(0, 16).replace("T", " "))} UTC.${dataAsOfNote(o)}
A <em>review</em> is a formal submission by someone other than the PR's author. Time to first review runs from ready for review to first submission.${people ? " Only the People section includes reviews on PRs created before the range." : ""}</p>
<nav>${sections.map(([id, name]) => `<a href="#${id}">${name}</a>`).join("")}</nav></header>
${o.served?.top ?? ""}
${headline(r)}
${trends(r)}
${seasonalSection(o.seasonality)}
${timing(r)}
${load(r, o)}
${requestSection(r.requests, o)}
${pairings(r)}
${repos(r, o)}
${approvals(r, o)}
${people ? peopleSection(r, people, o) : ""}
</main>${servedTail(o)}</body></html>
`;
}

// ---------- personal report (issue #27) ----------

const tiles = (items: [string, string, string][]) =>
  `<dl class="tiles">${
    items.map(([k, v, sub]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd><dd class="muted">${esc(sub)}</dd></div>`).join("")
  }</dl>`;

const prLink = (p: { url: string; repo: string; number: number }) =>
  `<a href="${esc(p.url)}">${esc(p.repo)}#${p.number}</a>`;

const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
const clock = (h: number) => `${String(h).padStart(2, "0")}:00`;
const monthName = (month: string) =>
  new Date(`${month}-15T00:00:00Z`).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const dayName = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const duration = (h: number) => h < 1 / 60 ? "under a minute" : h < 1 ? `${Math.round(h * 60)} min` : fmtH(h);

/** The persona line, or "" when nothing stands out. Shared by the person page and the card header. */
const personaLine = (r: UserReport) => {
  const p = r.recap.persona;
  return p ? `<p class="persona"><span aria-hidden="true">${p.emoji}</span> <strong>${esc(p.title)}</strong> · ${esc(p.reason)}</p>` : "";
};

/** Up to five names, then how many more. */
function someOf(names: string[], show: (name: string) => string) {
  const shown = names.slice(0, 5).map(show);
  const rest = names.length - shown.length;
  return rest ? `${shown.join(", ")} and ${rest} more` : shown.length > 1
    ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`
    : shown.join("");
}

const award = (icon: string, label: string, value: string, detail: string, extra = "") =>
  `<div><dt><span aria-hidden="true">${icon}</span> ${label}</dt><dd><strong>${value}</strong></dd>` +
  `<dd>${detail}</dd>${extra}</div>`;

function reviewRecap(r: UserReport, o: RenderOptions, standalone = false) {
  const {
    mvp, fastest, soulmate, secretAdmirer, newFriends, changes, opened, reviewed, rescues, firstReviews, raisedTheBar,
    medianFirstReviewWaitHours, medianRescueWaitHours, longestRescues, authors, repos, code, rhythm, stories,
  } = r.recap;
  const groups: [string, string[]][] = [];
  let cards: string[] = [];
  const group = (title: string) => groups.push([title, cards = []]);
  const card = (icon: string, label: string, value: string, detail: string, extra = "") =>
    cards.push(award(icon, label, value, detail, extra));
  const name = (p: { login: string; tied: number }) => who(p.login, o) +
    (p.tied ? ` <small class="muted">(tied with ${p.tied} more)</small>` : "");
  const rankedList = (rows: string[], heading = "") =>
    `<dd class="runners-up muted">${heading ? `<b>${heading}</b>` : ""}<ul>${rows.join("")}</ul></dd>`;
  const runnersUp = <T extends { login: string; rank: number }>(people: T[], metric: (p: T) => string) => {
    if (!people.length) return "";
    const medals = ["🥇", "🥈", "🥉"];
    const rows = people.map(p => `<li><span role="img" aria-label="Rank ${p.rank}">${medals[p.rank - 1]}</span> ` +
      `${who(p.login, o)} · ${metric(p)}</li>`);
    return rankedList(rows);
  };

  group("Your people");
  const reviewerDetail = ({ received, medianHours }: { received: number; medianHours: number }) =>
    `Reviewed ${received} of your ${opened} PRs (${pct(received / opened)}). ` +
    `You waited a median of ${duration(medianHours)} for their first review.`;
  if (mvp) card("🏆", "Your MVP", name(mvp), reviewerDetail(mvp),
    runnersUp(mvp.runnersUp, p => `${p.received} PRs`));
  if (fastest) card("⚡", "Speed demon", name(fastest), reviewerDetail(fastest),
    runnersUp(fastest.runnersUp, p => `${duration(p.medianHours)} median`));
  if (soulmate) card("🤝", "Coding soulmate", name(soulmate),
    `You reviewed ${soulmate.given} of their PRs. They reviewed ${soulmate.received} of yours.`,
    runnersUp(soulmate.runnersUp, p => `${p.given} of theirs, ${p.received} of yours`));
  if (secretAdmirer) card("💌", "Secret admirer", name(secretAdmirer),
    `Approved ${secretAdmirer.approved} of your PRs without being asked to review them`,
    runnersUp(secretAdmirer.runnersUp, p => `${p.approved} PRs approved`));
  if (newFriends?.length) card("🌱", "New friendships", plural(newFriends.length, "new collaborator"),
    `${someOf(newFriends, (login) => who(login, o))}: you reviewed each other's PRs this period but not in the one before.`);

  group("Your reviews");
  if (firstReviews >= 3 && medianFirstReviewWaitHours !== null) card("🚨", "First on the scene",
    `${plural(firstReviews, "PR")} (${pct(firstReviews / reviewed)})`,
    `You were first on ${firstReviews} of the ${reviewed} PRs you reviewed. ` +
    `On those PRs, authors waited a median of ${duration(medianFirstReviewWaitHours)}.`);
  if (medianRescueWaitHours !== null) card("🛟", "To the rescue", plural(rescues, "PR"),
    `You stepped in when ${rescues === 1 ? "this PR" : "these PRs"} had been waiting more than 24 hours for a first human review, excluding weekends. ` +
    `The median wait was ${duration(medianRescueWaitHours)}.`,
    rankedList(longestRescues.map(p => `<li>${prLink(p)} · ${duration(p.waitHours)}</li>`), "Longest waits"));
  if (raisedTheBar) card("🎯", "Raised the bar", plural(raisedTheBar, "PR"),
    "You requested changes, then approved the update.");
  if (authors > 1 || repos > 1) card("🌍", "Review passport", plural(authors, "author"),
    `You reviewed their code across ${repos === 1 ? "1 repository" : `${repos} repositories`}.`);

  group("Your rhythm");
  if (rhythm.busiestMonth) card("📅", "Busiest month", esc(monthName(rhythm.busiestMonth.month)),
    `You opened or reviewed ${plural(rhythm.busiestMonth.prs, "PR")}.`);
  if (rhythm.favouriteDay) card("🗓️", "Favourite day", rhythm.favouriteDay.day,
    `${pct(rhythm.favouriteDay.share)} of your activity landed on a ${rhythm.favouriteDay.day}.`);
  const t = rhythm.timeOfDay;
  if (t?.kind === "night") card("🦉", "Night owl", pct(t.share), "of your activity came between 22:00 and 05:00.");
  else if (t?.kind === "early") card("🐦", "Early bird", pct(t.share), "of your activity came between 05:00 and 09:00.");
  else if (t) card("☀️", "Peak hour", `${clock(t.peakHour)}–${clock((t.peakHour + 1) % 24)}`,
    `${pct(t.share)} of your activity came in this hour.`);
  if (rhythm.streak) card("🔥", "Longest streak", plural(rhythm.streak.days, "working day"),
    `In a row with a PR opened or reviewed, ${esc(dayName(rhythm.streak.from))} to ${esc(dayName(rhythm.streak.to))}.`);

  if (changes) {
    group(`Since the previous period <small class="muted">${esc(changes.since)} to ${esc(changes.until)}</small>`);
    // Cards keep the positive framing: they show only what improved. The page shows every change.
    const compared = (icon: string, label: string, c: Change, show: (n: number) => string, better: "up" | "down") => {
      if (c.now === null || c.before === null || (!c.now && !c.before)) return;
      const way = c.now > c.before ? "up" : c.now < c.before ? "down" : null;
      if (standalone && way !== better) return;
      card(icon, label, show(c.now), way ? `${way === "up" ? "Up" : "Down"} from ${show(c.before)}.` : "The same as before.");
    };
    compared("⏱️", "Time to first review", changes.medianHoursToFirstReview, fmtH, "down");
    compared("📏", "Median PR size", changes.medianLines, (n) => plural(Math.round(n), "line"), "down");
    compared("👥", "Authors you reviewed", changes.authorsReviewed, String, "up");
    compared("📦", "Repositories you reviewed", changes.reposReviewed, String, "up");
    compared("🤗", "Collaborators", changes.collaborators, String, "up");
    if (changes.newRepos.length) card("🗺️", "New repositories", `${changes.newRepos.length} ${changes.newRepos.length === 1 ? "repository" : "repositories"}`,
      `${someOf(changes.newRepos, (repo) => repoLink(repo, o))}: you opened or reviewed PRs there this period but not in the one before.`);
  }

  group("Your code");
  const comeback = stories.find(p => p.changeRequests);
  if (comeback) card("🥊", "Comeback", prLink(comeback),
    `Merged after ${comeback.changeRequests} change requests. ${esc(comeback.title)}`);
  if (code.merged >= 3 && code.deletions > code.additions) {
    card("🧹", "Spring cleaner",
      `+${code.additions.toLocaleString("en-US")} / −${code.deletions.toLocaleString("en-US")}`,
      `Lines added and removed across ${plural(code.merged, "merged PR")}.`);
  }

  const filled = groups.filter(([, c]) => c.length);
  const persona = standalone ? "" : personaLine(r);
  if (!filled.length && !persona) return "";

  const highlights = `<section id="recap"><h2>Your review recap</h2>` + persona +
    filled.map(([title, c]) => `<h3>${title}</h3><dl class="awards">${c.join("")}</dl>`).join("");
  if (standalone) return highlights + "</section>";
  return highlights + `<details><summary>How the highlights work</summary><p>Only people count here, even when bots are included elsewhere. ` +
    `We count PRs you opened in this period and reviews you submitted in this period, including on older PRs. ` +
    `Each partnership counts distinct PRs. Coding soulmate uses the smaller of the two counts. ` +
    `For Speed demon, we rank people who reviewed at least ${MIN_SPEED_PRS} of your PRs by PR count, highest first. ` +
    `We stop before the first person who reviewed less than half as many as the person above them. ` +
    `The shortest median wait for a first submitted review wins. ` +
    `The clock starts when your PR is ready for review, or when you opened it if it was never a draft or they reviewed it as a draft. ` +
    `That includes any time before you requested a review. Secret admirer counts PRs approved by someone who was never ` +
    `individually requested on them; a team request counts as asking every member, so PRs with one are left out. ` +
    `To the rescue skips Saturdays and Sundays in ${esc(rhythm.timeZone)}. Other review times include weekends. ` +
    `${changes ? "New friendships and the comparison use the previous period of the same length. " : ""}Rhythm facts use ${esc(rhythm.timeZone)} and count each PR ` +
    `opened and each review submitted; a streak skips weekends. Line counts are each merged PR's final size, ` +
    `generated files included.</p></details></section>`;
}

/**
 * How a person's two sections render. `full` is the `--user` page: section
 * ids, tiles and the explanatory notes. `compact` is one person inside the
 * full report's People section, repeated ~250 times: a one-line summary per
 * section and no notes, which the People section says once.
 */
type PersonStyle = "full" | "compact";

function userAuthored(r: UserReport, style: PersonStyle) {
  const a = r.authored;
  const full = style === "full";
  const summary = full
    ? tiles([
      ["PRs opened", String(a.opened), `${a.merged} merged so far`],
      ["Median time to first review", fmtH(a.medianHoursToFirstReview), "from ready for review"],
    ])
    : `<p>Opened ${a.opened}, merged ${a.merged} so far, median time to first review ${fmtH(a.medianHoursToFirstReview)}.</p>`;
  const body = a.prs.length ? summary : `<p>No matching activity.</p>`;
  return full
    ? `<section id="authored"><h2>PRs created in range</h2>` +
      `<p class="muted">PRs ${esc(r.login)} opened from ${esc(r.since)} to ${esc(r.until)}. Merged counts merges up to now.</p>` +
      body + `</section>`
    : `<h3>PRs created in range</h3>${body}`;
}

function repoTurnaround(r: UserReport, style: PersonStyle, o: RenderOptions) {
  const repos = r.reviews.turnaroundByRepo;
  if (!repos.length) return "";
  // Rows come well-sampled first. Show up to REPO_LIMIT of those, or of the
  // fastest when no repository has enough PRs yet.
  const sampled = repos.filter((row) => row.timedPRs >= MIN_REPO_PRS).length;
  const shown = Math.min(sampled || repos.length, REPO_LIMIT);
  const id = `all-repos-${esc(r.login)}`;
  // Keep a single table so sorting still includes the hidden rows; they carry a class, not a position.
  const toggle = repos.length > shown
    ? `<input type="checkbox" class="all-repos" id="${id}"> <label for="${id}">Show all ${repos.length} repositories</label>`
    : "";
  const caption = style === "full"
    ? `<p class="muted">The middle (median) wait from a PR being ready for review to ${esc(r.login)} starting to review it. ` +
      (sampled
        ? `Showing repositories where ${esc(r.login)} reviewed at least ${MIN_REPO_PRS} PRs, fastest first.`
        : `No repository has ${MIN_REPO_PRS} reviewed PRs yet, so these are the fastest.`) + `</p>`
    : "";
  const rows = repos.map((row, i) =>
    `<tr${i < shown ? "" : ' class="more"'}><th scope="row">${repoLink(row.repo, o)}</th>` +
    `<td class="num">${row.timedPRs}</td><td class="num">${fmtH(row.medianTurnaroundHours)}</td></tr>`);
  return `<div><h4>How fast ${esc(r.login)} starts reviewing, by repository</h4>` + caption + toggle +
    `<div class="scroll"><table><thead><tr><th scope="col">Repository</th><th scope="col" class="num">PRs reviewed</th>` +
    `<th scope="col" class="num">Median wait</th></tr></thead><tbody>${rows.join("")}</tbody></table></div></div>`;
}

function userReviews(r: UserReport, style: PersonStyle, o: RenderOptions) {
  const v = r.reviews;
  const s = v.byState;
  const totalApprovals = v.rubberStampApprovals + v.leadingApprovals + v.followOnApprovals;
  const full = style === "full";
  const states = `${s.approved} approved, ${s.changesRequested} changes requested, ${s.commented} commented` +
    (s.dismissed ? `, ${s.dismissed} dismissed` : "");
  const summary = full
    ? tiles([
      ["PRs reviewed", String(v.prsReviewed), states],
      ["Median review turnaround", fmtH(v.medianTurnaroundHours), `to first review start · ${v.timedPRs} PRs`],
      ["Possible rubber stamps", String(v.rubberStampApprovals),
        `approvals within ${r.rubberStamp.maxHours}h on PRs over ${r.rubberStamp.minLines} lines`],
      ["Leading approvals", totalApprovals ? `${v.leadingApprovals} of ${totalApprovals} (${pct(v.leadingShare)})` : "–",
        `${v.followOnApprovals} follow-on (${pct(v.followOnShare)}). Counts your first approval on each PR, including possible rubber stamps.`],
    ])
    : `<p>${v.prsReviewed} PRs reviewed: ${states}. Median turnaround ${fmtH(v.medianTurnaroundHours)} (${v.timedPRs} timed PRs). ` +
      `Approvals: ${v.rubberStampApprovals} possible rubber stamps, ${v.leadingApprovals} leading (${pct(v.leadingShare)}), ` +
      `${v.followOnApprovals} follow-on (${pct(v.followOnShare)}).</p>`;
  const body = v.prs.length
    ? summary +
      repoTurnaround(r, style, o) +
      (full
        ? `<p class="muted">${esc(TURNAROUND_NOTE)} Totals count every review; the wait uses only their first review on each PR.</p>`
        : "")
    : `<p>No matching activity.</p>`;
  return full
    ? `<section id="reviews"><h2>Reviews submitted in range</h2>` +
      `<p class="muted">Reviews ${esc(r.login)} submitted from ${esc(r.since)} to ${esc(r.until)} on other people's PRs, ` +
      `including PRs created before the range.</p>` +
      body + `</section>`
    : `<h3>Reviews submitted in range</h3>${body}`;
}

function prDetails(r: UserReport, style: PersonStyle, o: RenderOptions) {
  const { authored: a, reviews: v } = r;
  const authored = a.prs.length
    ? `<details><summary>PRs created (${a.prs.length})</summary>` +
      table(["PR", "Title", "Final PR size (lines)", "Time to first review", "State"],
        a.prs.map((p) => [
          prLink(p),
          esc(p.title) + (p.possibleRubberStamp ? ` <span class="muted">(possible rubber-stamp approval)</span>` : ""),
          String(p.finalLines), p.hoursToFirstReview === null ? "" : fmtH(p.hoursToFirstReview), p.state,
        ]), [2, 3]) +
      (style === "full" && a.prs.some((p) => p.possibleRubberStamp)
        ? `<p class="muted">A possible rubber-stamp approval flags the PR: its first approval came within ` +
          `${esc(r.rubberStamp.maxHours)}h on a final PR size over ${esc(r.rubberStamp.minLines)} lines. ` +
          `Elapsed time only, not a verdict.</p>`
        : "") + "</details>"
    : "";
  const reviewed = v.prs.length
    ? `<details><summary>Reviews by PR (${v.prs.length})</summary>` +
      table(["PR", "Title", "Author", "Their reviews", "Turnaround", "Clock started at"],
        v.prs.map((p) => [
          prLink(p), esc(p.title), who(p.author, o),
          esc(p.states.map((x) => STATE_LABEL[x]).join(", ")) +
            (p.approval ? ` <span class="muted">(${p.approval === "rubber-stamp" ? "possible rubber stamp" : esc(p.approval)})</span>` : ""),
          p.turnaroundHours === null ? `<span class="muted">first review before range</span>` : fmtH(p.turnaroundHours),
          p.startEvent ?? "–",
        ]), [4]) + "</details>"
    : "";
  return authored + reviewed;
}

/** The `--user` personal report as one self-contained page, in the same style as `renderHtml`. */
export function renderUserHtml(r: UserReport, o: RenderOptions = {}): string {
  const details = prDetails(r, "full", o);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PR report for ${esc(r.login)}, ${esc(r.since)} to ${esc(r.until)}</title>
<style>${CSS}</style>${servedStyle(o)}</head>
<body><main>
${o.served ? `<p><a href="${esc(o.served.overviewHref)}">← Overview</a></p>` : ""}
<header><h1>PR report for ${esc(r.login)}</h1>
<p class="muted">${esc(r.since)} to ${esc(r.until)}, ${esc(r.scope)}${r.includeBots ? ", bots included" : ""}. Generated ${esc(r.generatedAt.slice(0, 16).replace("T", " "))} UTC.${dataAsOfNote(o)}
A <em>review</em> is a review formally submitted by someone other than the PR's author.</p>
<nav><a href="#reviews">Reviews submitted in range</a><a href="#requests">Review requests</a>${o.seasonality !== undefined ? '<a href="#seasonality">Activity seasonality</a>' : ""}<a href="#authored">PRs created in range</a>${details ? '<a href="#pr-details">PR details</a>' : ""}</nav></header>
${o.served?.top ?? ""}
${reviewRecap(r, o)}
${userReviews(r, "full", o)}
${requestSection(r.requests, o, true)}
${seasonalSection(o.seasonality)}
${userAuthored(r, "full")}
${details ? `<section id="pr-details"><h2>PR details</h2>${details}</section>` : ""}
</main>${servedTail(o)}</body></html>
`;
}

// A separate document for sharing. Only the headline totals and highlights
// belong here. Never embed the detailed report or server navigation.
export function renderCardHtml(r: UserReport): string {
  return cardPage(r, {
    subject: r.login, heading: `@${r.login}`, intro: personaLine(r),
    opened: r.authored.opened, merged: r.authored.merged, reviewed: r.reviews.prsReviewed,
    highlights: reviewRecap(r, {}, true),
    footer: `${esc(r.scope)} · Counts PRs opened and reviews submitted in this period. Bots excluded. Times in ${esc(r.recap.rhythm.timeZone)}.`,
  });
}

const TEAM_AWARDS_CSS = `
.boards+h2{margin-top:30px}
.boards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:16px}
.board{background:var(--surface);padding:16px 18px 10px;border-radius:14px;break-inside:avoid}
.board:nth-child(4n+2),.board:nth-child(4n+3){background:#e5f8f1}
#recap .board h3{margin:0;font-size:1.08rem}
.board p{font-size:.85rem;color:var(--muted)}
.board ol{padding:0;margin:12px 0 0;list-style:none}
.board li{display:grid;grid-template-columns:1.5rem 1fr auto;align-items:center;gap:6px;padding:7px 0;font-size:.92rem}
.board li+li{border-top:1px solid #15274e19}
.board .gold{font-weight:750}
.board .rank{text-align:center;font-variant-numeric:tabular-nums}
.board .score{text-align:right;font-variant-numeric:tabular-nums}
.board .score small{display:block;font-weight:400;color:var(--muted)}
`;

function reviewTime(seconds: number) {
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds / 60) % 60, s = seconds % 60;
  return [h && `${h}h`, m && `${m}m`, s && `${s}s`].filter(Boolean).join(" ") || "0s";
}

function teamAwards(r: RepoCard) {
  const boards: string[] = [];
  function board(icon: string, title: string, subtitle: string, scores: RepoCard["reviewers"],
    format: (n: number) => string) {
    if (!scores.length) return;
    const rows = scores.map(({ rank, login, value, sample }) => {
      const medal = ["🥇", "🥈", "🥉"][rank - 1] ?? rank;
      return `<li${rank === 1 ? ' class="gold"' : ""}><span class="rank" aria-label="Rank ${rank}">${medal}</span><span>@${esc(login)}</span>` +
        `<span class="score">${format(value)}${sample ? `<small>${plural(sample, "PR")}</small>` : ""}</span></li>`;
    });
    boards.push(`<div class="board"><h3><span aria-hidden="true">${icon}</span> ${title}</h3>` +
      `<p>${subtitle}</p><ol>${rows.join("")}</ol></div>`);
  }
  const prs = (n: number) => plural(n, "PR");
  board("🏆", "Top reviewers", "Most distinct PRs reviewed", r.reviewers, prs);
  board("🌟", "Leading approvals", "First to approve a PR", r.leading, n => plural(n, "approval"));
  const minimum = r.speedMinimum > 1 ? ` · ${r.speedMinimum}+ PRs` : "";
  board("⚡", "Fastest reviewers", `Median time to start reviewing${minimum}`, r.fastest, reviewTime);
  board("🙌", "First responders", "First to submit a review", r.first, prs);
  board("🤝", "Most authors supported", "Different people whose PRs they reviewed", r.supported, n => plural(n, "author"));
  board("✍️", "Top authors", "Most PRs opened", r.topAuthors, prs);
  if (!boards.length) return "";
  return `<h2>Team awards</h2><div class="boards">${boards.join("")}</div>`;
}

export function renderRepoCardHtml(r: RepoCard, range: { since: string; until: string }, dataAsOf: string | null) {
  const cards: string[] = [];
  if (r.teamwork) cards.push(award("🎉", "Team effort", prLink(r.teamwork),
    `${plural(r.teamwork.reviewers, "reviewer")} pitched in · ${esc(r.teamwork.title)}`));
  if (r.medianHoursToFirstReview !== null) cards.push(award("⏱️", "First review", duration(r.medianHoursToFirstReview),
    "Median wait for a first review on PRs opened this period."));
  if (r.merged) cards.push(award("🚀", "Code shipped",
    `+${r.additions.toLocaleString("en-US")} / −${r.deletions.toLocaleString("en-US")}`,
    `Lines added and removed across ${plural(r.merged, "merged PR")}.`));
  if (r.largest) cards.push(award("📦", "Largest merge", prLink(r.largest),
    `${plural(r.largest.lines, "line")} changed · ${esc(r.largest.title)}`));
  const { busiestMonth, favouriteDay, streak, timeZone } = r.rhythm;
  if (busiestMonth) cards.push(award("📅", "Busiest month", esc(monthName(busiestMonth.month)),
    `${plural(busiestMonth.prs, "PR")} opened or reviewed.`));
  if (favouriteDay) cards.push(award("🗓️", "Busiest day of the week", favouriteDay.day,
    `${pct(favouriteDay.share)} of PR openings and reviews fell on a ${favouriteDay.day}.`));
  if (streak) cards.push(award("🔥", "Longest streak", plural(streak.days, "working day"),
    `PRs opened or reviewed from ${esc(dayName(streak.from))} to ${esc(dayName(streak.to))}.`));
  const highlights = cards.length ? `<h2>Repository highlights</h2><dl class="awards">${cards.join("")}</dl>` : "";
  const awards = teamAwards(r);
  return cardPage(range, {
    subject: r.repo, heading: r.repo, css: TEAM_AWARDS_CSS,
    intro: `<p>${plural(r.authorCount, "author")} · ${plural(r.reviewerCount, "reviewer")}</p>`,
    opened: r.opened, merged: r.merged, reviewed: r.reviewed,
    highlights: awards || highlights ? `<section id="recap">${awards}${highlights}</section>` : "",
    footer: `Merge counts and the first review median cover PRs opened in this period. Review awards include older PRs reviewed during the period. ` +
      `Bots excluded. Times in ${esc(timeZone)}.${dataAsOfNote({ dataAsOf })}`,
  });
}

function cardPage(r: { since: string; until: string }, card: {
  subject: string; heading: string; intro: string; opened: number; merged: number; reviewed: number;
  highlights: string; footer: string; css?: string;
}) {
  const year = r.since.slice(0, 4);
  const title = r.since === `${year}-01-01` && r.until === `${year}-12-31` ? `${year} in review` : "PR highlights";
  const stats = [[card.opened, "PRs opened"], [card.merged, "PRs merged"], [card.reviewed, "PRs reviewed"]];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · ${esc(card.subject)}</title>
<style>
:root{--surface:#f3f5ff;--grid:#dbe0f0;--muted:#525c79}
*{box-sizing:border-box}
body{margin:0;padding:clamp(0px,4vw,42px);background:#e9edf8;color:#17234a;font:16px/1.5 system-ui,sans-serif}
main{max-width:900px;margin:auto;background:white;border-radius:24px;overflow:hidden;box-shadow:0 14px 60px #17234a15}
header{background:radial-gradient(circle at 95% 0%,#4757bb,transparent 56%),#182450;color:white}
header,section,footer{padding:clamp(18px,4vw,40px)}
header small{font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#a7f3da}
h1{font-size:clamp(2rem,6vw,4rem);line-height:1.15;margin:12px 0;overflow-wrap:anywhere;letter-spacing:-.04em}
p,h2{margin:0}h2{margin-bottom:16px}h3{margin:26px 0 8px}
.totals{display:flex;gap:12px;margin:28px 0 0}
.totals div{flex:1;display:flex;flex-direction:column-reverse;justify-content:flex-end}
.totals dt{font-size:.9rem}.totals dd{font-size:clamp(1.8rem,5vw,3rem);line-height:1.2;font-weight:750;margin:0;color:#a7f3da}
${RECAP_CSS}
${card.css ?? ""}
.awards div{flex-basis:220px}.awards div:nth-child(2n){background:#e5f8f1}.muted,footer{color:var(--muted)}
a{color:#3149aa}footer{padding-top:20px;padding-bottom:20px;border-top:1px solid var(--grid);font-size:.85rem;overflow-wrap:anywhere}
@media print{body{padding:0}main{box-shadow:none}header,.totals dd,header small{color:inherit}.awards div{break-inside:avoid}}
</style></head>
<body><main><header><small>${title}</small><h1>${esc(card.heading)}</h1>
<p>${esc(r.since)} to ${esc(r.until)}</p>
${card.intro}
<dl class="totals">${stats.map(([n, label]) => `<div><dt>${label}</dt><dd>${n}</dd></div>`).join("")}</dl></header>
${card.highlights}
<footer>${card.footer}</footer>
</main></body></html>
`;
}
