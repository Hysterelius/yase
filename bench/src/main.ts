// `bun run bench [--profile small|medium|large] [--net lan|good|bad] [--runs N]
//                [--scenario 1,3,5] [--seed N] [--loss]`
// Comma lists are fine for --profile, --net and --scenario.

import { refreshReadme } from "./readme";
import { captureEnvironment } from "./env";
import { DEFAULT_SEED, PROFILE_NAMES, type ProfileName } from "./generate";
import { DEFAULT_RUNS } from "./metrics";
import { NET_IDS, NET_PROFILES, type NetId } from "./proxy";
import { writeResult, SCENARIO_LIST, type ScenarioId } from "./results";
import { runScenario } from "./runner";
import { findScenario } from "./scenarios";

const USAGE = `usage: bun run bench [--profile small|medium|large] [--net lan|good|bad] [--runs N] [--scenario ids] [--seed N] [--loss]
Comma lists work for --profile, --net and --scenario. Defaults: small, lan, ${DEFAULT_RUNS} runs, every scenario with a runner.`;

export interface CliArgs {
  profiles: ProfileName[];
  nets: NetId[];
  runs: number;
  scenarios: ScenarioId[];
  seed: number;
  loss: boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { profiles: ["small"], nets: ["lan"], runs: DEFAULT_RUNS, scenarios: SCENARIO_LIST.map((s) => s.id), seed: DEFAULT_SEED, loss: false };
  const list = (v: string | undefined, flag: string): string[] => {
    if (!v) throw new Error(`${flag} needs a value`);
    return v.split(",").map((x) => x.trim()).filter(Boolean);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const val = (): string | undefined => argv[++i];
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
  for (const id of args.scenarios) {
    const s = findScenario(id);
    if (!s) {
      console.warn(`scenario ${id}: no runner yet, skipped`);
      continue;
    }
    for (const vault of args.profiles) {
      for (const net of args.nets) {
        console.log(`scenario ${id} ${vault} ${net} x${args.runs}`);
        try {
          const result = await runScenario(s, { vault, network: NET_PROFILES[net], runs: args.runs, seed: args.seed, loss: args.loss, env });
          console.log(`  wrote ${writeResult(result)}`);
        } catch (e) {
          failed++;
          console.error(`  failed: ${e instanceof Error ? e.message : e}`);
        }
      }
    }
  }
  console.log(refreshReadme() ? "README.md updated" : "README.md unchanged");
  if (failed > 0) process.exit(1);
}

if (import.meta.main) await main();
