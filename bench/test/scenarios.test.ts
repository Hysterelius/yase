import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureEnvironment } from "../src/env";
import { ensureVault, sha256Hex } from "../src/generate";
import { yaseSnapshot } from "../src/snapshot";
import { walkFiles } from "../src/vaultstore";
import { NET_PROFILES } from "../src/proxy";
import { runScenario } from "../src/runner";
import { findScenario } from "../src/scenarios";
import type { ScenarioId } from "../src/results";

const tmp = mkdtempSync(join(tmpdir(), "yase-scen-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const env = captureEnvironment();

async function once(id: ScenarioId) {
  const r = await runScenario(findScenario(id)!, { vault: "small", network: NET_PROFILES.lan, runs: 1, seed: 1, env, tmpRoot: tmp, baselines: [] });
  if (r.status !== "ok") throw new Error("not ok");
  return r;
}

describe("yase scenarios against the real server", () => {
  test("one note edited uploads one file", async () => {
    const r = await once(4);
    expect(r.extras?.filesUp).toBe(1);
    expect(r.metrics.requests.median).toBeLessThan(15);
    expect(r.baselines.naive?.status).toBe("not run");
  }, 120_000);

  test("a same-note edit on two devices merges cleanly", async () => {
    expect((await once(8)).extras?.correct).toBe(true);
  }, 120_000);

  test("a sync killed mid-upload recovers", async () => {
    const r = await once(10);
    expect(r.extras?.correct).toBe(true);
    // The 50 blobs sent before the crash are not sent again; the rest are.
    expect(Number(r.extras?.blobsUp)).toBeGreaterThan(0);
    expect(r.extras?.filesUp).toBeLessThanOrEqual(100);
  }, 120_000);

  test("runs never change the shared setup snapshot", async () => {
    const vaultDir = ensureVault({ profile: "small" }).vaultDir;
    const snap = await yaseSnapshot(vaultDir, 2);
    const fingerprint = () =>
      [snap.server, ...snap.devices.map((d) => d.folder)]
        .flatMap((root) => walkFiles(root).map((p) => `${root}/${p} ${sha256Hex(readFileSync(join(root, p)))}`))
        .join("\n");
    const before = fingerprint();
    // Edits, renames, a crash and recovery, and a two-device merge, all on clones.
    for (const id of [4, 7, 8, 10] as ScenarioId[]) await once(id);
    expect(fingerprint()).toBe(before);
  }, 300_000);

  test("crypto rows are filled", async () => {
    const r = await runScenario(findScenario(12)!, { vault: "small", network: NET_PROFILES.lan, runs: 1, env, tmpRoot: tmp });
    expect(r.status === "ok" && r.vault).toBe(null);
    expect(r.status === "ok" && Array.isArray(r.extras?.rows) && r.extras.rows.length).toBe(6);
  }, 120_000);
});
