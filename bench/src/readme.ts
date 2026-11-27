// Builds the README performance section from bench/results/*.json and swaps it
// in between the BENCH markers. Nothing here knows a number by itself.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, type Environment } from "./env";
import { CHART_HEADINGS, CHART_NAMES, IMAGES_URL, buildCharts, type ChartSpec } from "./charts";
import { fmtBytes, fmtMs } from "./format";
import { PROFILE_NAMES, type ProfileName } from "./generate";
import type { MetricsSummary } from "./metrics";
import { NET_IDS, NET_PROFILES, type NetId } from "./proxy";
import { loadResults, scenarioTitle, SCENARIO_LIST, type BaselineId, type BenchResult, type JsonValue, type NotRunResult, type OkResult, type ScenarioId } from "./results";

export const START_MARKER = "<!-- BENCH:START -->";
export const END_MARKER = "<!-- BENCH:END -->";
export const README_PATH = join(REPO_ROOT, "README.md");

// ---------- Formatting ----------

export { fmtBytes, fmtMs };

const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

function table(head: string[], rows: string[][]): string {
  const line = (r: string[]): string => `| ${r.map(cell).join(" | ")} |`;
  return [line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n");
}

function fmtExtra(v: JsonValue): string {
  return typeof v === "string" ? v : JSON.stringify(v);
}

// ---------- Pieces ----------

function vsBaseline(r: OkResult, id: BaselineId): string {
  const b = r.baselines[id];
  if (!b) return "not run";
  if (b.status === "not run") return `not run (${b.reason})`;
  const ratio = (a: number, base: number): string => (base === 0 ? "n/a" : `${(a / base).toFixed(2)}x`);
  const bytes = (m: MetricsSummary): number => m.bytesUp.median + m.bytesDown.median;
  return `time ${ratio(r.metrics.wallMs.median, b.metrics.wallMs.median)}, bytes ${ratio(bytes(r.metrics), bytes(b.metrics))}`;
}

function envBlock(results: BenchResult[]): string {
  const ok = results.filter((r): r is OkResult => r.status === "ok");
  if (ok.length === 0) return "No results yet. Run `bun run bench` to write them.";
  const newest = [...ok].sort((a, b) => (a.env.date < b.env.date ? 1 : a.env.date > b.env.date ? -1 : a.name < b.name ? -1 : 1))[0]!;
  const e: Environment = newest.env;
  const same = (a: Environment): boolean => a.cpu === e.cpu && a.cores === e.cores && a.os === e.os && a.bun === e.bun;
  const runs = ok.map((r) => r.runs);
  const lines = [
    `- Tested on: ${e.cores}-core ${e.cpu}, ${e.os}`,
    `- Bun: ${e.bun}`,
    `- Commit: ${e.commit.slice(0, 7)}${e.dirty ? " (dirty)" : ""}`,
    `- Runs per result: ${Math.min(...runs) === Math.max(...runs) ? Math.min(...runs) : `${Math.min(...runs)} to ${Math.max(...runs)}`}`,
  ];
  let text = lines.join("\n");
  if (!ok.every((r) => same(r.env))) text += "\n\nSome results came from a different machine or Bun version. Each file in `bench/results/` has its own environment.";
  return text;
}

function netText(n: NetId): string {
  const p = NET_PROFILES[n];
  return p.mbit === null ? `${p.label} has no limit.` : `${p.label} is ${p.mbit} Mbit/s each way with ${p.rttMs} ms round trip.`;
}

function lossLine(results: BenchResult[]): string {
  const ok = results.filter((r): r is OkResult => r.status === "ok");
  const applied = ok.filter((r) => r.lossApplied).length;
  if (applied === 0) return "Packet loss was not applied. A proxy in user space can't drop packets, and `tc netem` was not used.";
  return `Packet loss (1%) was applied with \`tc netem\` in ${applied} of ${ok.length} results. Each result file says whether it was.`;
}

const vaultOrder = (v: ProfileName | null): number => (v === null ? -1 : PROFILE_NAMES.indexOf(v));

function netTable(results: BenchResult[], net: NetId): string {
  const head = ["Scenario", "Vault", "Median", "p95", "Bytes up", "Bytes down", "Requests", "vs naive baseline", "vs tar baseline"];
  const rows: string[][] = [];
  const details: string[] = [];
  for (const s of SCENARIO_LIST.filter((x) => x.id <= 10)) {
    const label = `${s.id}. ${s.title}`;
    const mine = results.filter((r) => r.scenario === s.id && (r.network === net || (r.status === "not run" && r.network === null)));
    mine.sort((a, b) => vaultOrder(a.vault) - vaultOrder(b.vault) || (a.name < b.name ? -1 : 1));
    if (mine.length === 0) {
      rows.push([label, "-", "not run (no result yet)", "-", "-", "-", "-", "-", "-"]);
      continue;
    }
    for (const r of mine) {
      if (r.status === "not run") {
        rows.push([label, r.vault ?? "-", `not run (${r.reason})`, "-", "-", "-", "-", "-", "-"]);
        continue;
      }
      const m = r.metrics;
      rows.push([label, r.vault ?? "-", fmtMs(m.wallMs.median), fmtMs(m.wallMs.p95), fmtBytes(m.bytesUp.median), fmtBytes(m.bytesDown.median), String(Math.round(m.requests.median)), vsBaseline(r, "naive"), vsBaseline(r, "tar")]);
      if (r.extras && Object.keys(r.extras).length > 0) details.push(`- Scenario ${s.id}, ${r.vault ?? "no vault"}: ${Object.entries(r.extras).map(([k, v]) => `${k} ${fmtExtra(v)}`).join(", ")}`);
    }
  }
  let out = `#### ${NET_PROFILES[net].label}\n\n${table(head, rows)}`;
  if (details.length) out += `\n\nDetails:\n\n${details.join("\n")}`;
  return out;
}

function notRunLine(results: BenchResult[], id: ScenarioId): string {
  const nr = results.find((r): r is NotRunResult => r.scenario === id && r.status === "not run");
  return `Not run (${nr ? nr.reason : "no result yet"}).`;
}

const num = (v: JsonValue | undefined): string => (typeof v === "number" ? fmtBytes(v) : "-");

function storageSection(results: BenchResult[]): string {
  const head = `#### ${scenarioTitle(11)}\n\nScenario 11. Sizes after applying the edits, before and after garbage collection. The raw vault is the size of the files themselves.\n\n`;
  const ok = results.filter((r): r is OkResult => r.scenario === 11 && r.status === "ok");
  if (ok.length === 0) return head + notRunLine(results, 11);
  ok.sort((a, b) => vaultOrder(a.vault) - vaultOrder(b.vault));
  const rows = ok.map((r) => {
    const x = r.extras ?? {};
    return [r.vault ?? "-", typeof x.edits === "number" ? String(x.edits) : "-", num(x.rawVaultBytes), num(x.liveBytes), num(x.historyBytes), num(x.totalBeforeGcBytes), num(x.totalAfterGcBytes)];
  });
  return head + table(["Vault", "Edits", "Raw vault", "Live", "History", "Total before GC", "Total after GC"], rows);
}

function cryptoSection(results: BenchResult[]): string {
  const head = `#### ${scenarioTitle(12)}\n\nScenario 12.\n\n`;
  const ok = results.filter((r): r is OkResult => r.scenario === 12 && r.status === "ok");
  let webview = "not measured";
  if (ok.length === 0) return head + notRunLine(results, 12) + `\n\nWebView: ${webview}.`;
  const rows: string[][] = [];
  for (const r of ok) {
    const x = r.extras ?? {};
    if (typeof x.webview === "string") webview = x.webview;
    if (Array.isArray(x.rows)) {
      for (const row of x.rows) {
        if (row && typeof row === "object" && !Array.isArray(row)) rows.push([String(row.operation), String(row.median), String(row.p95), String(row.unit)]);
      }
    }
  }
  return head + table(["Operation", "Median", "p95", "Unit"], rows) + `\n\nWebView: ${webview}.`;
}

// ---------- Charts ----------

const attr = (s: string): string => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function picture(c: ChartSpec): string {
  return [
    "<picture>",
    `  <source media="(prefers-color-scheme: dark)" srcset="${IMAGES_URL}/${c.name}-dark.webp">`,
    `  <img src="${IMAGES_URL}/${c.name}-light.webp" alt="${attr(c.alt)}" width="800">`,
    "</picture>",
  ].join("\n");
}

function chartSections(results: BenchResult[]): string[] {
  const built = new Map(buildCharts(results).map((c) => [c.name, c]));
  return CHART_NAMES.map((name) => {
    const c = built.get(name);
    return `### ${CHART_HEADINGS[name]}\n\n${c ? picture(c) : "Not run (no result yet)."}`;
  });
}

// ---------- Section ----------

export function renderSection(results: BenchResult[]): string {
  const parts: string[] = [
    "These numbers come from `bun run bench`. The script writes them from `bench/results/*.json`. Nobody types them in. `bun run bench:check` fails when this section is out of date.",
    `### Environment\n\n${envBlock(results)}`,
    [
      "### How to read the results",
      "",
      "- The charts show medians. The tables under \"All numbers\" have every number, including p95.",
      "- Charts on a log scale say so under the axis. A cell that was not run says \"not run\" and never draws as a bar.",
      "- Median and p95 use the nearest-rank method over the runs.",
      "- Bytes and requests are counted at the throttling proxy. They cover request and response bodies, not headers.",
      "- \"vs naive\" and \"vs tar\" divide the yase result by the baseline result. Below 1x means yase used less. The naive baseline uploads each changed file as its own encrypted object. The tar baseline uploads the whole vault as one encrypted tar.",
      `- Network profiles: ${NET_IDS.map((n) => netText(n)).join(" ")}`,
      `- ${lossLine(results)}`,
      "- Mobile cold start is approximate here. Real numbers need a real device.",
    ].join("\n"),
    ...chartSections(results),
    `<details>\n<summary>All numbers</summary>\n\n${[...NET_IDS.map((n) => netTable(results, n)), storageSection(results), cryptoSection(results)].join("\n\n")}\n\n</details>`,
    "### Third-party tools\n\nSelf-hosted LiveSync, Remotely Save and other sync tools: not measured.",
  ];
  return parts.join("\n\n");
}

/** Replace what sits between the markers. Throws when a marker is missing. */
export function replaceSection(readme: string, section: string): string {
  const a = readme.indexOf(START_MARKER);
  const b = readme.indexOf(END_MARKER);
  if (a === -1 || b === -1 || b < a) throw new Error(`README needs ${START_MARKER} and ${END_MARKER}, in that order`);
  return `${readme.slice(0, a + START_MARKER.length)}\n${section}\n${readme.slice(b)}`;
}

export function renderReadme(readme: string, results: BenchResult[]): string {
  return replaceSection(readme, renderSection(results));
}

/** Rebuild README.md from the results folder. Returns true when the file changed. */
export function refreshReadme(opts: { readmePath?: string; resultsDir?: string } = {}): boolean {
  const path = opts.readmePath ?? README_PATH;
  const before = readFileSync(path, "utf8");
  const after = renderReadme(before, loadResults(opts.resultsDir));
  if (after === before) return false;
  writeFileSync(path, after);
  return true;
}
