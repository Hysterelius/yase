// Scenarios 8 to 10: two devices, cold start, and recovery after a crash.

import { join } from "node:path";
import type { Transport } from "@yase/core";
import { addDevice, coldStart, linkCopy, type Device } from "../yase";
import { appendLine, notes, prepare, readText, spread, writeText, type Prepared } from "./common";
import type { Scenario, ScenarioContext } from "./index";

/** A second device that starts from the same files and merges on its first sync. */
async function secondDevice(ctx: ScenarioContext, p: Extract<Prepared, { kind: "yase" }>): Promise<Device> {
  const dir = join(ctx.workDir, "b");
  linkCopy(ctx.vaultDir, dir);
  const { device } = await addDevice(p.server.yase!, p.server.url, dir, "bench-b", p.secret);
  await device.setup.sync({ first: "merge" });
  return device;
}

function yaseOnly(p: Prepared): Extract<Prepared, { kind: "yase" }> {
  if (p.kind !== "yase") throw new Error("this scenario has no baseline");
  return p;
}

type MergeState = { b: Device; path: string; expected: string };

export const merge: Scenario<MergeState> = {
  id: 8,
  title: "Same note edited on two devices (merge time and correctness)",
  async setup(ctx) {
    const p = yaseOnly(await prepare(ctx, { sync: true }));
    const b = await secondDevice(ctx, p);
    const path = notes(p.dir).find((n) => readText(p.dir, n).split("\n").length >= 12)!;
    const original = readText(p.dir, path);
    // Device A adds a line at the end and syncs.
    appendLine(p.dir, path, `Added on A in run ${ctx.run}.`);
    await p.a.setup.sync();
    // Device B changes a line in the middle, without having pulled A's change.
    const lines = original.split("\n");
    const mid = Math.floor(lines.length / 2);
    lines[mid] = `Changed on B in run ${ctx.run}.`;
    writeText(b.folder, path, lines.join("\n"));
    const expected = readText(p.dir, path).split("\n");
    expected[mid] = lines[mid]!;
    return { b, path, expected: expected.join("\n") };
  },
  async run(_ctx, st) {
    const r = await st.b.engine.sync();
    const correct = r.conflicts.length === 0 && readText(st.b.folder, st.path) === st.expected;
    if (!correct) throw new Error(`merge result is wrong for ${st.path}`);
    return { correct, conflictCopies: r.conflicts.length };
  },
  async teardown() {},
};

type ColdState = { b: Device; masterKey: Uint8Array };

export const coldStartScenario: Scenario<ColdState> = {
  id: 9,
  title: "Cold start, mobile profile, 5,000 notes, one remote change",
  async setup(ctx) {
    const p = yaseOnly(await prepare(ctx, { sync: true }));
    const b = await secondDevice(ctx, p);
    const list = notes(p.dir);
    appendLine(p.dir, list[Math.floor(list.length / 3)]!, `Remote change in run ${ctx.run}.`);
    await p.a.setup.sync();
    return { b, masterKey: p.secret.masterKey };
  },
  async run(_ctx, st) {
    // New engine, state read from disk, config fetched, as when the app opens.
    const engine = await coldStart(st.b, st.masterKey);
    const r = await engine.sync();
    if (r.downloaded.files !== 1) throw new Error(`expected one file down, got ${r.downloaded.files}`);
    return { filesDown: r.downloaded.files, hashed: r.hashed };
  },
  async teardown() {},
};

class Crash extends Error {}

type RecoverState = { a: Device };

export const recovery: Scenario<RecoverState> = {
  id: 10,
  title: "Interrupted sync recovery",
  async setup(ctx) {
    const p = yaseOnly(await prepare(ctx, { sync: true }));
    for (const n of spread(notes(p.dir), 100)) appendLine(p.dir, n, `Edited in run ${ctx.run}.`);
    // Kill the sync halfway through the uploads.
    let puts = 0;
    const t = p.a.direct;
    const crashing: Transport = new Proxy(t, {
      get(target, key, recv) {
        if (key === "putBlob") {
          return async (id: string, data: Uint8Array) => {
            if (++puts > 50) throw new Crash("simulated crash");
            return target.putBlob(id, data);
          };
        }
        const v = Reflect.get(target, key, recv);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    try {
      await p.a.restart({ transport: crashing }).sync();
      throw new Error("the sync was meant to crash");
    } catch (e) {
      if (!(e instanceof Crash)) throw e;
    }
    return { a: p.a };
  },
  async run(_ctx, st) {
    const engine = st.a.restart();
    const r = await engine.sync();
    const s = await engine.status();
    const correct = !s.behind && !s.pending && s.local.added.length + s.local.changed.length + s.local.deleted.length === 0;
    if (!correct) throw new Error("the vault did not converge after the crash");
    return { correct, filesUp: r.uploaded.files, blobsUp: r.uploaded.blobs };
  },
  async teardown() {},
};
