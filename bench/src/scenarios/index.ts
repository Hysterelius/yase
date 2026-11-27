// Scenario runners plug in here. To add one:
//
// 1. Make `scenarios/<name>.ts` that exports a `Scenario`.
// 2. Import it below and add it to `registry`.
// 3. Run `bun run bench --scenario <id> --profile small --net lan --runs 3`.
//
// The runner owns the loop: for each run it calls `setup` (not timed), `run`
// (timed) and `teardown` (not timed). It adds wall time, CPU, peak RSS and the
// bytes and requests seen by the proxy. `run` only returns scenario specific
// extras (for example `{ correct: true }`).

import type { BaselineKind } from "../baselines/types";
import type { ProfileName } from "../generate";
import type { NetProfile, Proxy } from "../proxy";
import type { JsonValue, ScenarioId } from "../results";
import type { YaseServer } from "../yase";
import { cryptoBench } from "./crypto";
import { coldStartScenario, merge, recovery } from "./devices";
import { storage } from "./storage";
import { bigImage, hundredNotes, initialDownload, initialUpload, noop, oneNote, renames } from "./sync";

/** A server (yase or a baseline object store) with the throttling proxy in front of it. */
export interface ServerHandle {
  /** What clients connect to: the proxy URL. */
  url: string;
  /** The server without the proxy, for untimed setup. Its traffic is not throttled or counted. */
  directUrl: string;
  proxy: Proxy;
  /** The server's data dir, measured as "server bytes on disk". */
  dataDir: string;
  stop(): Promise<void>;
  /** Set for the yase server: admin access for invites, GC and the clock. */
  yase?: YaseServer;
}

export interface ScenarioContext {
  /** Whose code runs: yase, or one of the baselines. A scenario branches on this. */
  target: "yase" | BaselineKind;
  vault: ProfileName;
  network: NetProfile;
  seed: number;
  /** 0-based run number. */
  run: number;
  /** The generated vault. Read only and shared between runs. Copy it before changing it. */
  vaultDir: string;
  /** A fresh empty scratch folder for this run. The runner deletes it after teardown. */
  workDir: string;
  /**
   * Start a server behind the proxy. The runner stops it after teardown and counts its
   * traffic. "yase" starts the real server. "object-store" is the
   * baselines' store. `seed` starts it from a copy of a snapshot's data dir.
   */
  startServer(kind: "yase" | "object-store", opts?: { seed?: string }): Promise<ServerHandle>;
}

export type Extras = Record<string, JsonValue>;

export interface Scenario<S = unknown> {
  id: ScenarioId;
  title: string;
  /** True when the scenario needs no generated vault (the crypto microbenchmarks). */
  vaultless?: boolean;
  /** Baselines that can run this scenario. Leave out when none apply. */
  baselines?: readonly BaselineKind[];
  /** Not timed. Build the starting state: start servers, copy the vault, do earlier syncs. */
  setup(ctx: ScenarioContext): Promise<S>;
  /** Timed. Do the one thing being measured. Network traffic here is counted. */
  run(ctx: ScenarioContext, state: S): Promise<Extras | void>;
  /** Not timed. Runs even when `run` throws. The runner also stops servers and deletes `workDir`. */
  teardown(ctx: ScenarioContext, state: S): Promise<void>;
}

/** All runnable scenarios. */
export const registry: Scenario<any>[] = [
  initialUpload, initialDownload, noop, oneNote, hundredNotes, bigImage, renames,
  merge, coldStartScenario, recovery, storage, cryptoBench,
];

export function findScenario(id: ScenarioId): Scenario<any> | undefined {
  return registry.find((s) => s.id === id);
}
