// `bun run bench [--profile small|medium|large] [--net lan|good|bad] [--runs N]
//                [--scenario 1,3,5] [--seed N] [--loss]`
// Comma lists are fine for --profile, --net and --scenario. With none of
// --profile, --net, --runs or --scenario it runs the stated matrix in matrix.ts.

import { writeCharts } from "./charts";
import { refreshReadme } from "./readme";
import { captureEnvironment } from "./env";
import { DEFAULT_SEED, PROFILE_NAMES, type ProfileName } from "./generate";
import { DEFAULT_RUNS } from "./metrics";
import { NET_IDS, NET_PROFILES, type NetId } from "./proxy";
import { MATRIX, type Cell } from "./matrix";
import { resultName, writeResult, SCENARIO_LIST, type ScenarioId } from "./results";
import { runScenario } from "./runner";
import { findScenario } from "./scenarios";

const USAGE = `usage: bun run bench [--profile small|medium|large] [--net lan|good|bad] [--runs N] [--scenario ids] [--seed N] [--loss]
Comma lists work for --profile, --net and --scenario. With none of those four flags it runs the matrix in bench/src/matrix.ts.
Otherwise the defaults are: small, lan, ${DEFAULT_RUNS} runs, every scenario.`;

export interface CliArgs {
  profiles: ProfileName[];
  nets: NetId[];
  runs: number;
  scenarios: ScenarioId[];
  seed: number;
  loss: boolean;
  /** No selection flag was given: run the matrix. */
  matrix: boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { profiles: ["small"], nets: ["lan"], runs: DEFAULT_RUNS, scenarios: SCENARIO_LIST.map((s) => s.id), seed: DEFAULT_SEED, loss: false, matrix: true };
  const list = (v: string | undefined, flag: string): string[] => {
    if (!v) throw new Error(`${flag} needs a value`);
    return v.split(",").map((x) => x.trim()).filter(Boolean);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const val = (): string | undefined => argv[++i];
    if (["--profile", "--net", "--runs", "--scenario"].includes(a)) args.matrix = false;
    if (a === "--profile") {
      const v = list(val(), a);
      for (const p of v) if (!PROFILE_NAMES.includes(p as ProfileName)) throw new Error(`unknown profile ${p}`);
      args.profiles = v as ProfileName[];
    } else if (a === "--net") {
      const v = list(val(), a);
      for (const n of v) if (!NET_IDS.includes(n as NetId)) throw new Error(`unknown network profile ${n}`);
      args.nets = v as NetId[];
    } else if (a === "--runs") {
      const n = Number(val());
      if (!Number.isInteger(n) || n < 1) throw new Error("--runs needs a whole number of 1 or more");
      args.runs = n;
    } else if (a === "--scenario") {
      args.scenarios = list(val(), a).map((x) => {
        const n = Number(x);
        if (!SCENARIO_LIST.some((s) => s.id === n)) throw new Error(`unknown scenario ${x}`);
        return n as ScenarioId;
      });
    } else if (a === "--seed") {
      const n = Number(val());
      if (!Number.isInteger(n) || n < 0) throw new Error("--seed needs a whole number");
      args.seed = n;
    } else if (a === "--loss") args.loss = true;
    else if (a === "--help" || a === "-h") throw new Error(USAGE);
    else throw new Error(`unknown option ${a}\n${USAGE}`);
  }
  return args;
}

async function main(): Promise<void> {
  let args: CliArgs;
  try {
    args = parseArgs(Bun.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(2);
  }
  const env = captureEnvironment();
  let failed = 0;
  const cells: Cell[] = args.matrix
    ? [...MATRIX]
    : args.scenarios.flatMap((scenario) => args.profiles.flatMap((vault) => args.nets.map((net) => ({ scenario, vault, net, runs: args.runs }) as Cell)));
  const done = new Set<string>();
  for (const c of cells) {
    const s = findScenario(c.scenario);
    if (!s) {
      console.warn(`scenario ${c.scenario}: no runner, skipped`);
      continue;
    }
    const vault = s.vaultless ? null : c.vault;
    const name = resultName(c.scenario, vault, c.net);
    if (done.has(name)) continue;
    done.add(name);
    if ("notRun" in c) {
      console.log(`scenario ${c.scenario} ${vault ?? "-"} ${c.net ?? "-"}: not run`);
      writeResult({ status: "not run", name, scenario: c.scenario, vault, network: c.net, reason: c.notRun });
      continue;
    }
    if (c.scenario === 9 && vault !== "medium") {
      console.warn(`scenario 9 needs the medium vault (5,000 notes), skipped ${vault}`);
      continue;
    }
    console.log(`scenario ${c.scenario} ${vault ?? "-"} ${c.net} x${c.runs}`);
    try {
      const result = await runScenario(s, {
        vault: vault ?? "small", network: NET_PROFILES[c.net], runs: c.runs, seed: args.seed, loss: args.loss, env,
        ...(c.baselines ? { baselines: c.baselines } : {}), ...(c.skipReason ? { skipReason: c.skipReason } : {}),
      });
      console.log(`  wrote ${writeResult(result)}`);
    } catch (e) {
      failed++;
      console.error(`  failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  const charts = writeCharts();
  console.log(`charts: ${charts.sources.length} sources, ${charts.images.length} images drawn${charts.note ? ` (${charts.note})` : ""}`);
  console.log(refreshReadme() ? "README.md updated" : "README.md unchanged");
  if (failed > 0) process.exit(1);
}

if (import.meta.main) await main();
