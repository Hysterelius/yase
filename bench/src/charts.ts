// Turns bench/results/*.json into Typst chart sources, then renders them with the Typst CLI
// (PNG) and ffmpeg (WebP). The source text depends on the results and nothing else, so
// `bun run bench:check` can compare it without Typst installed. Typst and ffmpeg are only
// needed to draw the images. The shared look lives in bench/charts/lib.typ.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "./env";
import { fmtBytes, fmtMs } from "./format";
import type { MetricsSummary } from "./metrics";
import { NET_IDS, NET_PROFILES, type NetId } from "./proxy";
import { loadResults, type BaselineId, type BenchResult, type JsonValue, type NotRunResult, type OkResult, type ScenarioId } from "./results";

export const CHARTS_DIR = join(REPO_ROOT, "bench", "charts");
export const IMAGES_DIR = join(REPO_ROOT, "docs", "bench");
/** The README embeds the images with this path. */
export const IMAGES_URL = "docs/bench";
export const LIB_FILE = "lib.typ";
/** The speed target for a small sync, in ms. */
export const TARGET_MS = 5000;
const PPI = 144;

type SeriesKey = "yase" | "naive" | "tar" | "ref";

interface Bar {
  k: SeriesKey;
  v: number | null;
  text: string;
  na: string;
}
interface Group {
  label: string;
  bars: Bar[];
}
interface Panel {
  title: string;
  sub: string;
  scale: "linear" | "log";
  domain: [number, number];
  ticks: [number, string][];
  target: [number, string] | null;
  axis: string;
  groups: Group[];
  empty: string | null;
}
interface Stat {
  label: string;
  value: string;
  note: string | null;
}

export interface ChartSpec {
  name: string;
  /** README heading. */
  heading: string;
  title: string;
  sub: string;
  alt: string;
  legend: [SeriesKey, string][];
  panels: Panel[];
  stats: Stat[];
}

export const CHART_NAMES = ["speed-targets", "time-vs-baselines", "data-moved", "server-storage", "crypto-speed"] as const;
export const CHART_HEADINGS: Record<(typeof CHART_NAMES)[number], string> = {
  "speed-targets": "Speed targets",
  "time-vs-baselines": "Time against baselines",
  "data-moved": "Data moved",
  "server-storage": "Server storage growth",
  "crypto-speed": "Crypto speed",
};

const SHORT: Record<ScenarioId, string> = {
  1: "Initial upload",
  2: "Fresh device download",
  3: "No-op sync",
  4: "One note edited",
  5: "100 notes edited",
  6: "One 5 MB image added",
  7: "Rename 500 files",
  8: "Same note on two devices",
  9: "Cold start, 5,000 notes",
  10: "Interrupted sync recovery",
  11: "Server storage",
  12: "Crypto",
};

const LEGEND: [SeriesKey, string][] = [
  ["yase", "yase"],
  ["naive", "Naive baseline"],
  ["tar", "Tar baseline"],
];

// ---------- Typst values ----------

type TypVal = string | number | boolean | null | TypVal[] | { [k: string]: TypVal };

function typStr(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

/** Writes a JS value as a Typst literal, one item per line. Keys are always quoted. */
export function typValue(v: TypVal, indent = 0): string {
  const pad = "  ".repeat(indent + 1);
  const end = "  ".repeat(indent);
  if (v === null) return "none";
  if (typeof v === "string") return typStr(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("chart values must be finite numbers");
    return Number.isInteger(v) ? `${v}.0` : String(v);
  }
  if (typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    if (v.length === 0) return "()";
    if (v.every((x) => x === null || typeof x !== "object")) return `(${v.map((x) => typValue(x, indent)).join(", ")},)`;
    return `(\n${v.map((x) => `${pad}${typValue(x, indent + 1)},`).join("\n")}\n${end})`;
  }
  const entries = Object.entries(v);
  if (entries.length === 0) return "(:)";
  return `(\n${entries.map(([k, x]) => `${pad}${typStr(k)}: ${typValue(x, indent + 1)},`).join("\n")}\n${end})`;
}

// ---------- Axis helpers ----------

const NICE = [1, 2, 5];

/** A step of 1, 2 or 5 times a power of ten that gives at most `maxTicks` intervals up to `max`. */
function niceStep(max: number, maxTicks: number): number {
  const raw = max / maxTicks;
  const mag = 10 ** Math.floor(Math.log10(raw));
  for (const m of NICE) if (m * mag >= raw) return m * mag;
  return 10 * mag;
}

function linearAxis(max: number, maxTicks: number, label: (v: number) => string, floor = 0): { domain: [number, number]; ticks: [number, string][] } {
  const step = niceStep(Math.max(max, floor, 1e-9), maxTicks);
  const top = Math.ceil(Math.max(max, floor) / step - 1e-9) * step;
  const ticks: [number, string][] = [];
  for (let v = 0; v <= top + step / 1000; v += step) ticks.push([v, label(Math.round(v * 1e9) / 1e9)]);
  return { domain: [0, top], ticks };
}

function tickMs(v: number): string {
  if (v === 0) return "0";
  return v < 1000 ? `${v} ms` : `${v / 1000} s`;
}

const KIB = 1024;
function tickBytes(v: number): string {
  if (v === 0) return "0";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  let x = v;
  while (x >= KIB && i < units.length - 1) {
    x /= KIB;
    i++;
  }
  return `${Math.round(x * 100) / 100} ${units[i]}`;
}

/** Bytes unit for a nice linear axis. */
function byteUnit(max: number): number {
  let u = 1;
  while (max / u >= KIB * 0.95 && u < KIB ** 4) u *= KIB;
  return u;
}

function logAxis(values: number[], ticksFor: (lo: number, hi: number) => number[], label: (v: number) => string): { domain: [number, number]; ticks: [number, string][] } {
  const pos = values.filter((v) => v > 0);
  const lo = Math.min(...pos);
  const hi = Math.max(...pos);
  const all = ticksFor(lo / 1000, hi * 1000);
  let a = all.filter((t) => t <= lo).pop() ?? all[0]!;
  let b = all.find((t) => t >= hi) ?? all[all.length - 1]!;
  if (a === b) b = all[all.indexOf(a) + 1] ?? a * 10;
  if (a > lo) a = lo;
  const ticks = all.filter((t) => t >= a && t <= b).map((t): [number, string] => [t, label(t)]);
  return { domain: [a, b], ticks };
}

const decades = (lo: number, hi: number): number[] => {
  const out: number[] = [];
  for (let v = 10 ** Math.floor(Math.log10(Math.max(lo, 1e-3))); v <= hi; v *= 10) out.push(v);
  return out;
};

/** 1, 10 and 100 of each binary unit: 1 KiB, 10 KiB, 100 KiB, 1 MiB. */
const byteDecades = (lo: number, hi: number): number[] => {
  const out: number[] = [];
  for (let unit = 1; unit <= hi; unit *= KIB) for (const m of [1, 10, 100]) if (m * unit >= Math.max(lo, 1) && m * unit <= hi * 1000) out.push(m * unit);
  return out;
};

// ---------- Result lookup ----------

const isOk = (r: BenchResult | undefined): r is OkResult => r?.status === "ok";

function find(results: BenchResult[], scenario: ScenarioId, vault: string | null, net: NetId): BenchResult | undefined {
  return results.find((r) => r.scenario === scenario && r.vault === vault && (r.network === net || (r.status === "not run" && r.network === null)));
}

const wall = (m: MetricsSummary): number => m.wallMs.median;
const moved = (m: MetricsSummary): number => m.bytesUp.median + m.bytesDown.median;

/** One scenario's bars: yase first, then the baselines that exist. Nothing is drawn as zero for a missing cell. */
function groupFor(label: string, r: BenchResult | undefined, pick: (m: MetricsSummary) => number, fmt: (n: number) => string): Group {
  if (!isOk(r)) return { label, bars: [{ k: "yase", v: null, text: "", na: "not run" }] };
  const bars: Bar[] = [{ k: "yase", v: pick(r.metrics), text: fmt(pick(r.metrics)), na: "" }];
  const ids: BaselineId[] = ["naive", "tar"];
  const have = ids.filter((id) => r.baselines[id]?.status === "ok");
  if (have.length === 0) {
    bars.push({ k: "naive", v: null, text: "", na: "baselines not run" });
    return { label, bars };
  }
  for (const id of ids) {
    const b = r.baselines[id];
    if (b?.status === "ok") bars.push({ k: id, v: pick(b.metrics), text: fmt(pick(b.metrics)), na: "" });
    else bars.push({ k: id, v: null, text: "", na: "not run" });
  }
  return { label, bars };
}

const allValues = (groups: Group[]): number[] => groups.flatMap((g) => g.bars.map((b) => b.v).filter((v): v is number => v !== null));

function reasonFor(results: BenchResult[], scenarios: ScenarioId[], vault: string | null, net: NetId): string {
  const nr = results.find((r): r is NotRunResult => r.status === "not run" && scenarios.includes(r.scenario) && r.vault === vault && (r.network === net || r.network === null));
  return `Not run (${nr ? nr.reason : "no result yet"}).`;
}

// ---------- Charts ----------

const SPEED_SCENARIOS: ScenarioId[] = [3, 4, 5, 9];

function speedTargets(results: BenchResult[]): ChartSpec | null {
  const perNet = NET_IDS.map((net) => ({ net, groups: SPEED_SCENARIOS.map((s) => groupFor(SHORT[s], find(results, s, "medium", net), wall, fmtMs)) }));
  const values = perNet.flatMap((p) => allValues(p.groups));
  if (values.length === 0) return null;
  const axis = linearAxis(Math.max(...values), 6, tickMs, TARGET_MS);
  const panels: Panel[] = perNet.map(({ net, groups }) => {
    const any = allValues(groups).length > 0;
    return {
      title: NET_PROFILES[net].label,
      sub: NET_PROFILES[net].mbit === null ? "No limit" : `${NET_PROFILES[net].mbit} Mbit/s, ${NET_PROFILES[net].rttMs} ms round trip`,
      scale: "linear",
      domain: axis.domain,
      ticks: axis.ticks,
      target: [TARGET_MS, "5 s target"],
      axis: "Median wall time, linear scale",
      groups: any ? groups : [],
      empty: any ? null : reasonFor(results, SPEED_SCENARIOS, "medium", net),
    };
  });
  return {
    name: "speed-targets",
    heading: CHART_HEADINGS["speed-targets"],
    title: "Small syncs on the medium vault",
    sub: "Median wall time per sync on 5,000 notes. Shorter is better.",
    alt: "Grouped horizontal bars of median sync time on the medium vault for a no-op sync, one note edited, 100 notes edited and a cold start, in one panel per network profile, with the 5 second target marked. yase is compared with the naive and tar baselines where they were run, and cells that were not run say so.",
    legend: LEGEND,
    panels,
    stats: [],
  };
}

const COMPARE_SCENARIOS: ScenarioId[] = [1, 2, 3, 4, 5, 6, 7, 8, 10];

function compare(results: BenchResult[], name: "time-vs-baselines" | "data-moved"): ChartSpec | null {
  const time = name === "time-vs-baselines";
  const groups = COMPARE_SCENARIOS.map((s) => groupFor(`${s}. ${SHORT[s]}`, find(results, s, "small", "lan"), time ? wall : moved, time ? fmtMs : fmtBytes));
  const values = allValues(groups);
  if (values.length === 0) return null;
  const axis = time ? logAxis(values, decades, tickMs) : logAxis(values, byteDecades, tickBytes);
  const noun = time ? "Median wall time" : "Bytes up plus bytes down, median";
  return {
    name,
    heading: CHART_HEADINGS[name],
    title: time ? "Time against baselines" : "Data moved against baselines",
    sub: `Small vault on LAN. ${noun}. Shorter is better.`,
    alt: time
      ? "Grouped horizontal bars of median sync time on the small vault over LAN, for each scenario, comparing yase with the naive and tar baselines on a log scale."
      : "Grouped horizontal bars of the bytes moved on the small vault over LAN, for each scenario, comparing yase with the naive and tar baselines on a log scale.",
    legend: LEGEND,
    panels: [
      {
        title: "Small vault, LAN",
        sub: "",
        scale: "log",
        domain: axis.domain,
        ticks: axis.ticks,
        target: null,
        axis: `${noun}. Log scale: each gridline is ten times the one before, and bars start at ${(time ? tickMs : tickBytes)(axis.domain[0])}.`,
        groups,
        empty: null,
      },
    ],
    stats: [],
  };
}

const num = (v: JsonValue | undefined): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function storage(results: BenchResult[]): ChartSpec | null {
  const ok = results.filter((r): r is OkResult => r.scenario === 11 && r.status === "ok").sort((a, b) => (a.name < b.name ? -1 : 1));
  const rows: [string, string, SeriesKey][] = [
    ["rawVaultBytes", "Raw vault, for scale", "ref"],
    ["liveBytes", "Live data", "yase"],
    ["historyBytes", "History", "yase"],
    ["totalBeforeGcBytes", "Total before GC", "yase"],
    ["totalAfterGcBytes", "Total after GC", "yase"],
  ];
  const sets = ok.map((r) => ({ r, vals: rows.map(([key, label, k]) => ({ label, k, v: num(r.extras?.[key]) })) }));
  const values = sets.flatMap((s) => s.vals.map((x) => x.v).filter((v): v is number => v !== null));
  if (values.length === 0) return null;
  const unit = byteUnit(Math.max(...values));
  const unitName = tickBytes(unit).replace(/^1 /, "");
  const axis = linearAxis(Math.max(...values) / unit, 5, (v) => (v === 0 ? "0" : `${v} ${unitName}`));
  const scaled: [number, number] = [axis.domain[0] * unit, axis.domain[1] * unit];
  const edits = sets.map((s) => num(s.r.extras?.edits)).find((e) => e !== null) ?? null;
  const panels: Panel[] = sets.map(({ r, vals }) => ({
    title: r.vault ? `${r.vault[0]!.toUpperCase()}${r.vault.slice(1)} vault` : "No vault",
    sub: "",
    scale: "linear",
    domain: scaled,
    ticks: axis.ticks.map(([v, l]): [number, string] => [v * unit, l]),
    target: null,
    axis: "Size on the server, linear scale",
    groups: vals.map((x) => ({ label: x.label, bars: [{ k: x.k, v: x.v, text: x.v === null ? "" : fmtBytes(x.v), na: "not run" }] })),
    empty: null,
  }));
  return {
    name: "server-storage",
    heading: CHART_HEADINGS["server-storage"],
    title: edits === null ? "Server storage after many edits" : `Server storage after ${edits.toLocaleString("en-US")} edits`,
    sub: "Bytes stored on the server before and after garbage collection. Shorter is better.",
    alt: "Horizontal bars of server storage after the edit run: the size of the raw vault for scale, then live data, history, and the total before and after garbage collection.",
    legend: [],
    panels,
    stats: [],
  };
}

function crypto(results: BenchResult[]): ChartSpec | null {
  const ok = results.filter((r): r is OkResult => r.scenario === 12 && r.status === "ok");
  const bars: Group[] = [];
  const stats: Stat[] = [];
  for (const r of ok) {
    const rows = r.extras?.rows;
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const op = String(row.operation);
      const median = num(row.median);
      const unit = String(row.unit);
      if (median === null) continue;
      if (unit.startsWith("MiB/s")) bars.push({ label: op.replace(/ \(.*$/, ""), bars: [{ k: "yase", v: median, text: `${median} MiB/s`, na: "" }] });
      else stats.push({ label: op, value: `${median} ${unit}`, note: null });
    }
  }
  if (bars.length === 0 && stats.length === 0) return null;
  const axis = linearAxis(Math.max(1, ...allValues(bars)), 5, (v) => String(v));
  return {
    name: "crypto-speed",
    heading: CHART_HEADINGS["crypto-speed"],
    title: "Crypto speed",
    sub: "Median throughput in MiB/s. Longer is better.",
    alt: "Horizontal bars of median crypto throughput in MiB per second for sealing and opening file blobs and computing blob IDs, with the passphrase unlock time shown as a separate figure.",
    legend: [],
    panels: bars.length === 0 ? [] : [{ title: "Throughput", sub: "", scale: "linear", domain: axis.domain, ticks: axis.ticks, target: null, axis: "MiB per second, linear scale", groups: bars, empty: null }],
    stats,
  };
}

/** Every chart that has data. A chart with no result at all is left out and the README says so. */
export function buildCharts(results: BenchResult[]): ChartSpec[] {
  return [speedTargets(results), compare(results, "time-vs-baselines"), compare(results, "data-moved"), storage(results), crypto(results)].filter((c): c is ChartSpec => c !== null);
}

/** The Typst source for one chart. Same spec, same text. */
export function chartTypst(c: ChartSpec): string {
  const lines = [
    "// Generated by `bun run bench:charts` from bench/results. Do not edit.",
    `#import "${LIB_FILE}": *`,
    "#show: chart-page",
    "",
    `#let panels = ${typValue(c.panels as unknown as TypVal)}`,
    `#let stats = ${typValue(c.stats as unknown as TypVal)}`,
    "",
    `#head(${typStr(c.title)}, ${typStr(c.sub)})`,
  ];
  if (c.legend.length >= 2) lines.push(`#legend(${typValue(c.legend as unknown as TypVal)})`);
  lines.push("#for p in panels { panel(p) }", "#for s in stats { stat(s.label, s.value, s.note) }", "");
  return lines.join("\n");
}

// ---------- Files ----------

export interface ChartOptions {
  resultsDir?: string;
  chartsDir?: string;
  imagesDir?: string;
  /** Set to false to write the .typ files only. */
  render?: boolean;
}

/** What `bench/charts/*.typ` should hold, by file name. */
export function expectedSources(results: BenchResult[]): Map<string, string> {
  return new Map(buildCharts(results).map((c) => [`${c.name}.typ`, chartTypst(c)]));
}

const generatedFiles = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".typ") && f !== LIB_FILE) : []);

/** Returns an error message, or null when the generated .typ files match the results. */
export function checkCharts(opts: ChartOptions = {}): string | null {
  const dir = opts.chartsDir ?? CHARTS_DIR;
  const want = expectedSources(loadResults(opts.resultsDir));
  const stale: string[] = [];
  for (const [file, text] of want) if (!existsSync(join(dir, file)) || readFileSync(join(dir, file), "utf8") !== text) stale.push(file);
  for (const file of generatedFiles(dir)) if (!want.has(file)) stale.push(file);
  return stale.length === 0 ? null : `Chart sources are out of date (${stale.join(", ")}). Run \`bun run bench:charts\` and commit the result.`;
}

function have(cmd: "typst" | "ffmpeg"): boolean {
  return spawnSync(cmd, [cmd === "ffmpeg" ? "-version" : "--version"], { stdio: "ignore" }).status === 0;
}

export interface ChartReport {
  sources: string[];
  images: string[];
  /** Why the images were not drawn, when they were not. */
  note: string | null;
}

/** Writes the .typ files, removes stale ones, and draws every chart to WebP. */
export function writeCharts(opts: ChartOptions = {}): ChartReport {
  const dir = opts.chartsDir ?? CHARTS_DIR;
  const out = opts.imagesDir ?? IMAGES_DIR;
  const want = expectedSources(loadResults(opts.resultsDir));
  mkdirSync(dir, { recursive: true });
  mkdirSync(out, { recursive: true });
  if (dir !== CHARTS_DIR) copyFileSync(join(CHARTS_DIR, LIB_FILE), join(dir, LIB_FILE));
  const report: ChartReport = { sources: [], images: [], note: null };
  for (const [file, text] of want) {
    const path = join(dir, file);
    if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
      writeFileSync(path, text);
    }
    report.sources.push(file);
  }
  for (const file of generatedFiles(dir)) if (!want.has(file)) unlinkSync(join(dir, file));
  const names = new Set([...want.keys()].map((f) => f.replace(/\.typ$/, "")));
  for (const f of existsSync(out) ? readdirSync(out) : []) {
    const m = /^(.*)-(light|dark)\.webp$/.exec(f);
    if (m && !names.has(m[1]!)) unlinkSync(join(out, f));
  }
  if (opts.render === false) return report;
  if (!have("typst") || !have("ffmpeg")) {
    report.note = "typst or ffmpeg is not on PATH, so the images were not drawn";
    return report;
  }
  const tmp = mkdtempSync(join(tmpdir(), "yase-charts-"));
  try {
    for (const name of names) {
      for (const theme of ["light", "dark"]) {
        const webp = join(out, `${name}-${theme}.webp`);
        const png = join(tmp, `${name}-${theme}.png`);
        const t = spawnSync("typst", ["compile", "--input", `theme=${theme}`, "--ppi", String(PPI), join(dir, `${name}.typ`), png], { encoding: "utf8" });
        if (t.status !== 0) throw new Error(`typst failed on ${name}.typ: ${t.stderr}`);
        const f = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-i", png, "-c:v", "libwebp", "-lossless", "1", webp], { encoding: "utf8" });
        if (f.status !== 0) throw new Error(`ffmpeg failed on ${name}: ${f.stderr}`);
        report.images.push(`${name}-${theme}.webp`);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return report;
}

if (import.meta.main) {
  const r = writeCharts();
  console.log(`${r.sources.length} chart sources, ${r.images.length} images drawn${r.note ? ` (${r.note})` : ""}`);
  const { refreshReadme } = await import("./readme");
  console.log(refreshReadme() ? "README.md updated" : "README.md unchanged");
}
