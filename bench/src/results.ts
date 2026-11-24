// Result files: one JSON file per run-set in bench/results/. The README table
// is built only from these files.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Environment } from "./env";
import { PROFILE_NAMES, type ProfileName } from "./generate";
import type { MetricsSummary, Stat } from "./metrics";
import { NET_IDS, type NetId } from "./proxy";

export const RESULTS_DIR = join(import.meta.dir, "..", "results");

export type ScenarioId = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12;

export const SCENARIO_LIST: readonly { id: ScenarioId; title: string }[] = [
  { id: 1, title: "Initial upload" },
  { id: 2, title: "Initial download, fresh device" },
  { id: 3, title: "No-op sync" },
  { id: 4, title: "One note edited" },
  { id: 5, title: "100 notes edited" },
  { id: 6, title: "One 5 MB image added" },
  { id: 7, title: "Rename 500 files" },
  { id: 8, title: "Same note edited on two devices (merge time and correctness)" },
  { id: 9, title: "Cold start, mobile profile, 5,000 notes, one remote change" },
  { id: 10, title: "Interrupted sync recovery" },
  { id: 11, title: "Server storage growth over 1,000 edits" },
  { id: 12, title: "Crypto microbenchmarks" },
];

export const scenarioTitle = (id: ScenarioId): string => SCENARIO_LIST.find((s) => s.id === id)!.title;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

export type BaselineId = "naive" | "tar";

export type BaselineResult = { status: "ok"; metrics: MetricsSummary } | { status: "not run"; reason: string };

export interface OkResult {
  status: "ok";
  name: string;
  scenario: ScenarioId;
  vault: ProfileName | null;
  network: NetId;
  runs: number;
  env: Environment;
  /** True only when tc netem added packet loss for this run-set. */
  lossApplied: boolean;
  lossNote: string;
  metrics: MetricsSummary;
  baselines: Partial<Record<BaselineId, BaselineResult>>;
  /** Scenario specific numbers. Scenario 11 and 12 use `StorageExtras` and `CryptoExtras`. */
  extras?: Record<string, JsonValue>;
}

export interface NotRunResult {
  status: "not run";
  name: string;
  scenario: ScenarioId;
  vault: ProfileName | null;
  network: NetId | null;
  reason: string;
}

export type BenchResult = OkResult | NotRunResult;

/** Scenario 11 extras. All sizes in bytes. */
export interface StorageExtras {
  edits: number;
  rawVaultBytes: number;
  liveBytes: number;
  historyBytes: number;
  totalBeforeGcBytes: number;
  totalAfterGcBytes: number;
  [k: string]: JsonValue;
}

/** Scenario 12 extras: one row per operation, plus the WebView note. */
export interface CryptoExtras {
  rows: { operation: string; median: number; p95: number; unit: string }[];
  webview: string;
  [k: string]: JsonValue;
}

export function resultName(scenario: ScenarioId, vault: ProfileName | null, network: NetId | null): string {
  return `${String(scenario).padStart(2, "0")}-${vault ?? "none"}-${network ?? "any"}`;
}

// ---------- Validation ----------

function fail(file: string, msg: string): never {
  throw new Error(`bad result file ${file}: ${msg}`);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkStat(file: string, where: string, v: unknown): Stat {
  if (!isObj(v) || typeof v.median !== "number" || typeof v.p95 !== "number") fail(file, `${where} must be { median, p95 }`);
  return v as unknown as Stat;
}

function checkMetrics(file: string, where: string, v: unknown): MetricsSummary {
  if (!isObj(v) || typeof v.runs !== "number") fail(file, `${where} must hold metrics`);
  for (const k of ["wallMs", "cpuMs", "peakRssBytes", "bytesUp", "bytesDown", "requests"]) checkStat(file, `${where}.${k}`, v[k]);
  if (v.serverBytes !== null) checkStat(file, `${where}.serverBytes`, v.serverBytes);
  return v as unknown as MetricsSummary;
}

export function parseResult(file: string, text: string): BenchResult {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return fail(file, "not JSON");
  }
  if (!isObj(v)) return fail(file, "not an object");
  const scenario = v.scenario;
  if (typeof scenario !== "number" || !SCENARIO_LIST.some((s) => s.id === scenario)) fail(file, "unknown scenario");
  if (typeof v.name !== "string") fail(file, "name missing");
  const vault = v.vault ?? null;
  if (vault !== null && !PROFILE_NAMES.includes(vault as ProfileName)) fail(file, "unknown vault profile");
  const network = v.network ?? null;
  if (network !== null && !NET_IDS.includes(network as NetId)) fail(file, "unknown network profile");
  if (v.status === "not run") {
    if (typeof v.reason !== "string" || v.reason === "") fail(file, "a not run result needs a reason");
    return { status: "not run", name: v.name, scenario: scenario as ScenarioId, vault: vault as ProfileName | null, network: network as NetId | null, reason: v.reason };
  }
  if (v.status !== "ok") return fail(file, "status must be ok or not run");
  if (network === null) fail(file, "an ok result needs a network profile");
  if (typeof v.runs !== "number") fail(file, "runs missing");
  if (!isObj(v.env)) fail(file, "env missing");
  for (const k of ["cpu", "os", "bun", "commit", "date"]) if (typeof v.env[k] !== "string") fail(file, `env.${k} missing`);
  for (const k of ["cores", "ramBytes"]) if (typeof v.env[k] !== "number") fail(file, `env.${k} missing`);
  if (typeof v.env.dirty !== "boolean") fail(file, "env.dirty missing");
  if (typeof v.lossApplied !== "boolean") fail(file, "lossApplied missing");
  checkMetrics(file, "metrics", v.metrics);
  const baselines = v.baselines ?? {};
  if (!isObj(baselines)) return fail(file, "baselines must be an object");
  for (const [k, b] of Object.entries(baselines)) {
    if (k !== "naive" && k !== "tar") fail(file, `unknown baseline ${k}`);
    if (!isObj(b)) return fail(file, `baseline ${k} must be an object`);
    if (b.status === "ok") checkMetrics(file, `baselines.${k}`, b.metrics);
    else if (b.status !== "not run" || typeof b.reason !== "string") fail(file, `baseline ${k} needs status ok or not run with a reason`);
  }
  return { ...(v as unknown as OkResult), vault: vault as ProfileName | null, baselines: baselines as OkResult["baselines"], lossNote: typeof v.lossNote === "string" ? v.lossNote : "" };
}

export function loadResults(dir: string = RESULTS_DIR): BenchResult[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  names.sort();
  return names.map((f) => parseResult(f, readFileSync(join(dir, f), "utf8")));
}

export function writeResult(result: BenchResult, dir: string = RESULTS_DIR): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${result.name}.json`);
  writeFileSync(path, JSON.stringify(result, null, 2) + "\n");
  return path;
}
