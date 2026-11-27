import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkReadme } from "../src/check";
import type { Environment } from "../src/env";
import { summarize, type RunSample } from "../src/metrics";
import { END_MARKER, refreshReadme, renderReadme, renderSection, replaceSection, START_MARKER } from "../src/readme";
import { parseResult, SCENARIO_LIST, writeResult, type BenchResult, type OkResult } from "../src/results";

const tmp: string[] = [];
const mk = (): string => {
  const d = mkdtempSync(join(tmpdir(), "yase-readme-"));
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

const README = `# t\n\nbefore\n\n${START_MARKER}\nold text\n${END_MARKER}\n\nafter\n`;

describe("section", () => {
  test("with no results every scenario shows as not run and nothing is invented", () => {
    const s = renderSection([]);
    expect(s).toContain("No results yet");
    for (const sc of SCENARIO_LIST) expect(s).toContain(sc.title);
    expect(s).toContain("not run (no result yet)");
    expect(s).toContain("not measured");
    expect(s).toContain("LiveSync");
    expect(s.split("\n").filter((l) => l.startsWith("|")).join("\n")).not.toMatch(/\d+(\.\d+)? (ms|s|B|KiB|MiB)\b/);
    expect(s).not.toContain("—");
    expect(s).not.toContain("!");
  });

  test("renders a table per network profile with the right columns", () => {
    const s = renderSection([]);
    for (const h of ["### LAN", "### Good mobile", "### Bad mobile"]) expect(s).toContain(h);
    expect(s).toContain("| Scenario | Vault | Median | p95 | Bytes up | Bytes down | Requests | vs naive baseline | vs tar baseline |");
  });

  test("an ok result shows its numbers, computed from the file", () => {
    const base = summarize(Array.from({ length: 10 }, (_, i) => sample(400 + i, 8000)));
    const s = renderSection([ok({ baselines: { naive: { status: "ok", metrics: base }, tar: { status: "not run", reason: "no store" } } })]);
    const row = s.split("\n").find((l) => l.includes("4. One note edited") && l.includes("small"))!;
    expect(row).toContain("104 ms"); // median of 100..109 by nearest rank
    expect(row).toContain("109 ms"); // p95
    expect(row).toContain("1.95 KiB"); // 2000 bytes
    expect(row).toContain("time 0.26x, bytes 0.25x");
    expect(row).toContain("not run (no store)");
    expect(s).toContain("Commit: abcdef1");
    expect(s).toContain("Tested on: 4-core AMD Ryzen, Linux");
  });

  test("a not run result keeps its reason", () => {
    const nr: BenchResult = { status: "not run", name: "09-large-bad", scenario: 9, vault: "large", network: "bad", reason: "too slow to repeat 10 times" };
    const s = renderSection([nr]);
    expect(s).toContain("not run (too slow to repeat 10 times)");
  });

  test("storage and crypto sections come from extras", () => {
    const storage = ok({ name: "11-small-lan", scenario: 11, extras: { edits: 1000, rawVaultBytes: 1048576, liveBytes: 2097152, historyBytes: 3145728, totalBeforeGcBytes: 5242880, totalAfterGcBytes: 4194304 } });
    const crypto = ok({ name: "12-none-lan", scenario: 12, vault: null, extras: { rows: [{ operation: "AES-256-GCM encrypt 1 MiB", median: 1.5, p95: 2, unit: "ms" }], webview: "not measured" } });
    const s = renderSection([storage, crypto]);
    expect(s).toContain("| small | 1000 | 1.00 MiB | 2.00 MiB | 3.00 MiB | 5.00 MiB | 4.00 MiB |");
    expect(s).toContain("| AES-256-GCM encrypt 1 MiB | 1.5 | 2 | ms |");
    expect(s).toContain("WebView: not measured.");
  });

  test("charts come as light and dark pictures, with the numbers in a collapsed block", () => {
    const s = renderSection([ok({ vault: "medium", name: "04-medium-lan" })]);
    expect(s).toContain('<source media="(prefers-color-scheme: dark)" srcset="docs/bench/speed-targets-dark.webp">');
    expect(s).toContain('<img src="docs/bench/speed-targets-light.webp" alt="');
    expect(s).toContain("<details>\n<summary>All numbers</summary>\n\n#### LAN");
    expect(s.indexOf("</details>")).toBeGreaterThan(s.indexOf("| Scenario | Vault"));
    expect(s).toContain("### Server storage growth\n\nNot run (no result yet).");
    expect(s).toContain("Tested on: 4-core AMD Ryzen, Linux");
  });

  test("the loss line is honest", () => {
    expect(renderSection([ok()])).toContain("Packet loss was not applied");
    expect(renderSection([ok({ lossApplied: true })])).toContain("applied with `tc netem` in 1 of 1");
  });
});

describe("markers", () => {
  test("replaces only the marked part and is idempotent", () => {
    const once = renderReadme(README, []);
    expect(once.startsWith("# t\n\nbefore\n\n" + START_MARKER)).toBe(true);
    expect(once.endsWith(END_MARKER + "\n\nafter\n")).toBe(true);
    expect(once).not.toContain("old text");
    expect(renderReadme(once, [])).toBe(once);
  });

  test("a missing marker is an error", () => {
    expect(() => replaceSection("no markers", "x")).toThrow(/BENCH/);
    expect(() => replaceSection(`${END_MARKER}\n${START_MARKER}`, "x")).toThrow();
  });
});

describe("results files and check", () => {
  test("round trip through disk and validation", () => {
    const dir = mk();
    const r = ok();
    const path = writeResult(r, dir);
    expect(parseResult("x", readFileSync(path, "utf8"))).toEqual(r);
    expect(() => parseResult("x", "{}")).toThrow();
    expect(() => parseResult("x", JSON.stringify({ ...r, scenario: 99 }))).toThrow(/scenario/);
    expect(() => parseResult("x", JSON.stringify({ ...r, metrics: {} }))).toThrow(/metrics/);
    expect(() => parseResult("x", JSON.stringify({ status: "not run", name: "n", scenario: 1 }))).toThrow(/reason/);
  });

  test("check passes on a fresh README and fails when it is stale", () => {
    const dir = mk();
    const resultsDir = join(dir, "results");
    const readme = join(dir, "README.md");
    writeFileSync(readme, README);
    expect(checkReadme(readme, resultsDir)).not.toBeNull(); // old text
    expect(refreshReadme({ readmePath: readme, resultsDir })).toBe(true);
    expect(checkReadme(readme, resultsDir)).toBeNull();
    expect(refreshReadme({ readmePath: readme, resultsDir })).toBe(false);

    writeResult(ok(), resultsDir); // a new result makes the README stale
    expect(checkReadme(readme, resultsDir)).toMatch(/out of date/);
    refreshReadme({ readmePath: readme, resultsDir });
    expect(checkReadme(readme, resultsDir)).toBeNull();

    writeFileSync(readme, readFileSync(readme, "utf8").replace(/\d+ ms/, "1 ms")); // a hand edit
    expect(checkReadme(readme, resultsDir)).toMatch(/out of date/);
  });

  test("a README without markers fails the check", () => {
    const dir = mk();
    const readme = join(dir, "README.md");
    writeFileSync(readme, "nothing here");
    expect(checkReadme(readme, join(dir, "results"))).toMatch(/BENCH/);
  });
});
