// Runs one scenario for one vault profile and network profile, and builds the
// result. The scenario code stays free of timing and counting.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startObjectStore } from "./baselines";
import type { BaselineKind } from "./baselines/types";
import type { Environment } from "./env";
import { ensureVault, type ProfileName } from "./generate";
import { DEFAULT_RUNS, repeat, type MetricsSummary } from "./metrics";
import { startProxy, type NetProfile } from "./proxy";
import { resultName, type BaselineResult, type BenchResult, type OkResult } from "./results";
import type { Extras, Scenario, ScenarioContext, ServerHandle } from "./scenarios";

export interface RunOptions {
  vault: ProfileName;
  network: NetProfile;
  runs?: number;
  seed?: number;
  /** Try packet loss through tc netem. */
  loss?: boolean;
  env: Environment;
  /** Scratch root. Default bench/.tmp. */
  tmpRoot?: string;
}

const TMP = join(import.meta.dir, "..", ".tmp");

interface Measured {
  summary: MetricsSummary;
  extras: Extras | undefined;
  lossApplied: boolean;
  lossNote: string;
}

async function measureTarget(s: Scenario<any>, target: ScenarioContext["target"], o: RunOptions, vaultDir: string): Promise<Measured> {
  const servers: ServerHandle[] = [];
  let current: { ctx: ScenarioContext; state: unknown } | undefined;
  let lossApplied = false;
  let lossNote = "not requested";
  const tmpRoot = o.tmpRoot ?? TMP;
  mkdirSync(tmpRoot, { recursive: true });

  const r = await repeat<{ ctx: ScenarioContext; state: unknown }, Extras | void>({
    runs: o.runs ?? DEFAULT_RUNS,
    net: () => servers.reduce((a, h) => ({ requests: a.requests + h.proxy.stats().requests, bytesUp: a.bytesUp + h.proxy.stats().bytesUp, bytesDown: a.bytesDown + h.proxy.stats().bytesDown }), { requests: 0, bytesUp: 0, bytesDown: 0 }),
    serverDir: () => servers[0]?.dataDir,
    async setup(run) {
      const workDir = mkdtempSync(join(tmpRoot, `${s.id}-${target}-`));
      const ctx: ScenarioContext = {
        target,
        vault: o.vault,
        network: o.network,
        seed: o.seed ?? 1,
        run,
        vaultDir,
        workDir,
        async startServer(kind) {
          const dataDir = join(workDir, `server-${servers.length}`);
          let upstreamUrl: string;
          let stopUpstream: () => Promise<void>;
          if (kind === "object-store") {
            const store = await startObjectStore(dataDir);
            upstreamUrl = store.url;
            stopUpstream = store.stop;
          } else {
            throw new Error("the yase server is not wired into the bench yet");
          }
          const proxy = await startProxy({ upstream: upstreamUrl, profile: o.network, ...(o.loss ? { loss: true } : {}) });
          lossApplied = proxy.lossApplied;
          lossNote = proxy.lossNote;
          const handle: ServerHandle = { url: proxy.url, proxy, dataDir, stop: async () => (await proxy.stop(), await stopUpstream()) };
          servers.push(handle);
          return handle;
        },
      };
      const state = await s.setup(ctx);
      current = { ctx, state };
      return current;
    },
    run: (st) => s.run(st.ctx, st.state),
    async teardown(st) {
      try {
        await s.teardown(st.ctx, st.state);
      } finally {
        for (const h of servers.splice(0)) await h.stop();
        rmSync(st.ctx.workDir, { recursive: true, force: true });
      }
    },
  });
  void current;
  const last = r.extras[r.extras.length - 1];
  return { summary: r.summary, extras: last ?? undefined, lossApplied, lossNote };
}

export async function runScenario(s: Scenario<any>, o: RunOptions): Promise<BenchResult> {
  const name = resultName(s.id, o.vault, o.network.id);
  const { vaultDir } = ensureVault({ profile: o.vault, ...(o.seed !== undefined ? { seed: o.seed } : {}) });
  const main = await measureTarget(s, "yase", o, vaultDir);
  const baselines: Partial<Record<BaselineKind, BaselineResult>> = {};
  for (const kind of s.baselines ?? []) {
    try {
      baselines[kind] = { status: "ok", metrics: (await measureTarget(s, kind, o, vaultDir)).summary };
    } catch (e) {
      baselines[kind] = { status: "not run", reason: `failed: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  const result: OkResult = {
    status: "ok",
    name,
    scenario: s.id,
    vault: o.vault,
    network: o.network.id,
    runs: main.summary.runs,
    env: o.env,
    lossApplied: main.lossApplied,
    lossNote: main.lossNote,
    metrics: main.summary,
    baselines,
    ...(main.extras ? { extras: main.extras } : {}),
  };
  return result;
}
