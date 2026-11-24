import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBaseline } from "../src/baselines";
import { captureEnvironment } from "../src/env";
import { NET_PROFILES } from "../src/proxy";
import { parseResult } from "../src/results";
import { runScenario } from "../src/runner";
import type { Scenario } from "../src/scenarios";

const tmp = mkdtempSync(join(tmpdir(), "yase-runner-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// A stand-in scenario: upload the vault through the proxy to the baseline store.
const key = crypto.getRandomValues(new Uint8Array(32));
const demo: Scenario<{ url: string }> = {
  id: 1,
  title: "demo",
  baselines: ["naive", "tar"],
  async setup(ctx) {
    const server = await ctx.startServer("object-store");
    return { url: server.url };
  },
  async run(ctx, st) {
    const b = createBaseline(ctx.target === "tar" ? "tar" : "naive", { baseUrl: st.url, key });
    const s = await b.upload(ctx.vaultDir);
    return { files: s.filesScanned };
  },
  async teardown() {},
};

describe("runner", () => {
  test("runs a scenario and its baselines and builds a valid result", async () => {
    writeFileSync(join(tmp, "x"), "x");
    const r = await runScenario(demo, { vault: "small", network: NET_PROFILES.lan, runs: 2, seed: 1, env: captureEnvironment(), tmpRoot: tmp });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.metrics.runs).toBe(2);
    expect(r.metrics.bytesUp.median).toBeGreaterThan(1_000_000);
    expect(r.metrics.requests.median).toBeGreaterThan(1);
    expect(r.metrics.serverBytes?.median).toBeGreaterThan(1_000_000);
    expect(r.baselines.naive?.status).toBe("ok");
    expect(r.baselines.tar?.status).toBe("ok");
    expect(typeof r.extras?.files).toBe("number");
    expect(parseResult("r", JSON.stringify(r)).status).toBe("ok");
    // The tar uses one request; the naive baseline uses one per file.
    const tar = r.baselines.tar!;
    const naive = r.baselines.naive!;
    if (tar.status === "ok" && naive.status === "ok") expect(naive.metrics.requests.median).toBeGreaterThan(tar.metrics.requests.median);
  }, 120_000);
});
