// `bun run bench:check`: fails when the README table does not match the committed results.

import { readFileSync } from "node:fs";
import { checkCharts } from "./charts";
import { README_PATH, renderReadme } from "./readme";
import { loadResults, RESULTS_DIR } from "./results";

/** Returns an error message, or null when the README is current. */
export function checkReadme(readmePath: string = README_PATH, resultsDir: string = RESULTS_DIR): string | null {
  const current = readFileSync(readmePath, "utf8");
  let expected: string;
  try {
    expected = renderReadme(current, loadResults(resultsDir));
  } catch (e) {
    return String(e instanceof Error ? e.message : e);
  }
  return expected === current ? null : "The benchmark section of README.md is out of date. Run `bun run bench` and commit the result.";
}

if (import.meta.main) {
  const err = checkReadme() ?? checkCharts();
  if (err) {
    console.error(err);
    process.exit(1);
  }
  console.log("README benchmark section and chart sources are current");
}
