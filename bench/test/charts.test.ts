import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCharts, checkCharts, chartTypst, expectedSources, typValue, writeCharts, CHARTS_DIR, LIB_FILE } from "../src/charts";
import type { Environment } from "../src/env";
import { summarize, type RunSample } from "../src/metrics";
import { writeResult, type BenchResult, type OkResult } from "../src/results";

const tmp: string[] = [];
const mk = (): string => {
  const d = mkdtempSync(join(tmpdir(), "yase-charts-"));
  tmp.push(d);
  return d;
};
afterAll(() => tmp.forEach((d) => rmSync(d, { recursive: true, force: true })));

const env: Environment = { cpu: "AMD Ryzen", cores: 4, os: "Linux", bun: "1.4.6", commit: "abcdef1234567890", dirty: false, date: "2026-11-24T10:00:00.000Z" };
const sample = (wallMs: number, up: number): RunSample => ({ wallMs, cpuMs: wallMs / 2, peakRssBytes: 1e8, bytesUp: up, bytesDown: 0, requests: 3, serverBytes: null });
const ok = (over: Partial<OkResult> = {}): OkResult => ({
  status: "ok",
  name: "04-small-lan",
  scenario: 4,
  vault: "small",
  network: "lan",
  runs: 10,
  env,
  lossApplied: false,
  lossNote: "not requested",
  metrics: summarize(Array.from({ length: 10 }, (_, i) => sample(100 + i, 2000))),
  baselines: {},
  ...over,
});
const base = summarize(Array.from({ length: 10 }, (_, i) => sample(400 + i, 8000)));

const medium = ok({ name: "04-medium-lan", vault: "medium", baselines: { naive: { status: "ok", metrics: base }, tar: { status: "not run", reason: "slow" } } });
const small = ok();
const storage = ok({ name: "11-small-lan", scenario: 11, baselines: {}, extras: { edits: 1000, rawVaultBytes: 1e6, liveBytes: 2e6, historyBytes: 3e6, totalBeforeGcBytes: 5e6, totalAfterGcBytes: 4e6 } });
const crypto = ok({
  name: "12-none-lan",
  scenario: 12,
  vault: null,
  extras: { webview: "not measured", rows: [{ operation: "Seal file blob, 1 MiB (ID)", median: 900, p95: 800, unit: "MiB/s (p95 is the slow end)" }, { operation: "Unlock with passphrase", median: 400, p95: 420, unit: "ms" }] },
});

describe("chart sources", () => {
  test("empty results give no charts", () => {
    expect(buildCharts([])).toEqual([]);
    expect(expectedSources([]).size).toBe(0);
    const nr: BenchResult = { status: "not run", name: "04-medium-lan", scenario: 4, vault: "medium", network: "lan", reason: "too slow" };
    expect(buildCharts([nr])).toEqual([]);
  });

  test("the same results give the same text", () => {
    const rs = [medium, small, storage, crypto];
    const a = [...expectedSources(rs)];
    const b = [...expectedSources([...rs].reverse())];
    expect(a).toEqual(b);
    expect(a.map(([f]) => f).sort()).toEqual(["crypto-speed.typ", "data-moved.typ", "server-storage.typ", "speed-targets.typ", "time-vs-baselines.typ"]);
  });

  test("missing cells say not run and are never zero bars", () => {
    const typ = chartTypst(buildCharts([medium])[0]!);
    expect(typ).toContain('"not run"'); // tar was not run, and so was every other scenario
    expect(typ).toContain("Not run (no result yet)."); // good and bad mobile
    const naiveOnly = typ.match(/"k": "naive",\n\s+"v": [^,]+,/g) ?? [];
    expect(naiveOnly.length).toBeGreaterThan(0);
    expect(typ).not.toMatch(/"v": 0\.0,/);
    expect(typ).not.toContain("NaN");
  });

  test("a group with no baselines says so", () => {
    const typ = chartTypst(buildCharts([small]).find((c) => c.name === "time-vs-baselines")!);
    expect(typ).toContain("baselines not run");
  });

  test("storage and crypto charts read the extras, with the unlock time as a figure", () => {
    const cs = buildCharts([storage, crypto]);
    const st = chartTypst(cs.find((c) => c.name === "server-storage")!);
    expect(st).toContain("after 1,000 edits");
    expect(st).toContain("Total after GC");
    const cr = chartTypst(cs.find((c) => c.name === "crypto-speed")!);
    expect(cr).toContain("900 MiB/s");
    expect(cr).toContain('"value": "400 ms"');
  });

  test("text never has a dash that is not a hyphen, or an exclamation mark", () => {
    for (const [, t] of expectedSources([medium, small, storage, crypto])) {
      expect(t).not.toContain("—");
      expect(t).not.toContain("!");
    }
    for (const c of buildCharts([medium, small, storage, crypto])) expect(c.alt).not.toMatch(/[—!]/);
  });

  test("typValue quotes and escapes", () => {
    expect(typValue({ a: ['x"y', null, 1, 1.5], b: [] })).toContain('"x\\"y"');
    expect(typValue(null)).toBe("none");
    expect(() => typValue(Number.NaN)).toThrow();
  });
});

describe("check", () => {
  test("detects stale and extra .typ files", () => {
    const dir = mk();
    const results = join(dir, "results");
    const charts = join(dir, "charts");
    writeResult(small, results);
    expect(checkCharts({ resultsDir: results, chartsDir: charts })).toMatch(/out of date/);
    writeCharts({ resultsDir: results, chartsDir: charts, imagesDir: join(dir, "img"), render: false });
    expect(checkCharts({ resultsDir: results, chartsDir: charts })).toBeNull();

    writeResult(ok({ name: "03-small-lan", scenario: 3 }), results);
    expect(checkCharts({ resultsDir: results, chartsDir: charts })).toMatch(/time-vs-baselines/);
    writeCharts({ resultsDir: results, chartsDir: charts, imagesDir: join(dir, "img"), render: false });
    expect(checkCharts({ resultsDir: results, chartsDir: charts })).toBeNull();

    writeFileSync(join(charts, "data-moved.typ"), "hand edit");
    expect(checkCharts({ resultsDir: results, chartsDir: charts })).toMatch(/data-moved/);
    writeCharts({ resultsDir: results, chartsDir: charts, imagesDir: join(dir, "img"), render: false });
    writeFileSync(join(charts, "old.typ"), "left over");
    expect(checkCharts({ resultsDir: results, chartsDir: charts })).toMatch(/old\.typ/);
    writeCharts({ resultsDir: results, chartsDir: charts, imagesDir: join(dir, "img"), render: false });
    expect(existsSync(join(charts, "old.typ"))).toBe(false);
  });

  test("the shared template is committed", () => {
    expect(readdirSync(CHARTS_DIR)).toContain(LIB_FILE);
  });
});

const have = (cmd: string, arg: string): boolean => spawnSync(cmd, [arg], { stdio: "ignore" }).status === 0;
describe.skipIf(!have("typst", "--version") || !have("ffmpeg", "-version"))("rendering", () => {
  test("a chart compiles to light and dark WebP", { timeout: 120000 }, () => {
    const dir = mk();
    const results = join(dir, "results");
    writeResult(medium, results);
    writeResult(small, results);
    const r = writeCharts({ resultsDir: results, chartsDir: join(dir, "charts"), imagesDir: join(dir, "img") });
    expect(r.note).toBeNull();
    for (const f of ["speed-targets-light.webp", "speed-targets-dark.webp"]) expect(existsSync(join(dir, "img", f))).toBe(true);
  });
});
