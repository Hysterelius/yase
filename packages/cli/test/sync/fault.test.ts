// Crash at every Fs, StateStore and Transport call, restart, and check that the vault converges with no data loss.

import { afterEach, expect, test } from "bun:test";
import type { SyncResult } from "@yase/core";
import { CrashError, Fault } from "./mem";
import { verifyWorld } from "./verify";
import { World, type Dev, type DevOpts } from "./world";

type SyncFn = (d: Dev, faulty?: boolean) => Promise<SyncResult>;
interface Scenario {
  name: string;
  devices?: DevOpts[];
  chunkSize?: number;
  /** Set up state with `s(d)` (never faulty) and do the crashable work with `s(d, true)`. */
  run: (w: World, s: SyncFn) => Promise<void>;
  /** No conflict copy may appear, crash or not. */
  noConflicts?: boolean;
  /** Extra checks on the settled world. `crashed` is true when the scenario stopped early. */
  check?: (w: World, crashed: boolean) => void | Promise<void>;
}

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 255);
const lines = (n: number, tag = "line") => Array.from({ length: n }, (_, i) => `${tag} ${i + 1}`).join("\n") + "\n";

async function execute(sc: Scenario, crashAt: number | null, after: boolean): Promise<{ fault: Fault; w: World; crashed: boolean }> {
  const w = await World.create({ ...(sc.devices ? { devices: sc.devices } : {}), ...(sc.chunkSize ? { chunkSize: sc.chunkSize } : {}) });
  worlds.push(w);
  const fault = new Fault(crashAt, after);
  const s: SyncFn = async (d, faulty = false) => {
    w.advance();
    return w.sync(d, {}, faulty ? fault : undefined);
  };
  let crashed = false;
  try {
    await sc.run(w, s);
  } catch (e) {
    if (!(e instanceof CrashError)) throw e;
    crashed = true;
  }
  return { fault, w, crashed };
}

async function crashEverywhere(sc: Scenario): Promise<number> {
  const counting = await execute(sc, null, false);
  expect(counting.crashed).toBe(false);
  const again = await execute(sc, null, false);
  // Parallel uploads and downloads may interleave differently from run to run, but the calls must be the same.
  expect(again.fault.boundaries.map((b) => b.name).sort()).toEqual(counting.fault.boundaries.map((b) => b.name).sort());
  const boundaries = counting.fault.boundaries;
  expect(boundaries.length).toBeGreaterThan(5);
  await counting.w.settle();
  await verifyWorld(counting.w);
  await sc.check?.(counting.w, false);
  if (sc.noConflicts) expect(counting.w.devices[0]!.fs.names().filter((p) => p.includes("(conflict"))).toEqual([]);
  let points = 0;
  for (let k = 0; k < boundaries.length; k++) {
    for (const after of boundaries[k]!.mutating ? [false, true] : [false]) {
      points++;
      const { w, crashed } = await execute(sc, k, after);
      const where = `${sc.name}: crash ${after ? "after" : "before"} call ${k} (${boundaries[k]!.name})`;
      expect(crashed, where).toBe(true);
      try {
        // Restart: a new engine over the same files, state and server. Run until it works.
        for (const d of w.devices) {
          w.advance();
          await w.sync(d);
        }
        await w.settle();
        await verifyWorld(w);
        await sc.check?.(w, true);
        if (sc.noConflicts) for (const d of w.devices) expect(d.fs.names().filter((p) => p.includes("(conflict"))).toEqual([]);
      } catch (e) {
        (e as Error).message = `${where}\n${(e as Error).message}`;
        throw e;
      }
    }
  }
  console.log(`fault injection ${sc.name}: ${boundaries.length} calls, ${points} crash points`);
  return points;
}

const scenarios: Scenario[] = [
  {
    name: "first upload",
    run: async (w, s) => {
      const [a] = w.devices as [Dev];
      a.fs.put("Home.md", lines(5));
      a.fs.put("Daily/2026-11-24.md", "# today\n");
      a.fs.put("img/pic.png", bytes(3000, 1));
      a.fs.put(".obsidian/app.json", '{"theme":"dark"}');
      a.fs.put("empty.md", "");
      await s(a, true);
    },
    noConflicts: true,
    check: async (w) => expect([...(await w.head()).keys()].sort()).toEqual([".obsidian/app.json", "Daily/2026-11-24.md", "Home.md", "empty.md", "img/pic.png"]),
  },
  {
    name: "edit and pull",
    noConflicts: true,
    run: async (w, s) => {
      const [a, b] = w.devices as [Dev, Dev];
      a.fs.put("one.md", lines(4));
      a.fs.put("two.md", "two\n");
      a.fs.put("three.md", "three\n");
      await s(a);
      await s(b);
      a.fs.put("one.md", lines(4) + "more\n");
      a.fs.put("new.md", "new\n");
      a.fs.del("three.md");
      await s(a);
      await s(b, true);
      await s(b, true);
    },
    check: (w) => {
      const b = w.devices[1]!;
      expect(b.fs.text("one.md")).toBe(lines(4) + "more\n");
      expect(b.fs.text("new.md")).toBe("new\n");
      expect(b.fs.has("three.md")).toBe(false);
      expect(b.fs.names(".trash/yase/").some((p) => p.endsWith("/three.md"))).toBe(true);
    },
  },
  {
    name: "both edit, clean merge",
    noConflicts: true,
    run: async (w, s) => {
      const [a, b] = w.devices as [Dev, Dev];
      a.fs.put("note.md", lines(8));
      await s(a);
      await s(b);
      a.fs.put("note.md", lines(8).replace("line 1\n", "line 1 changed on a\n"));
      b.fs.put("note.md", lines(8).replace("line 8\n", "line 8 changed on b\n"));
      await s(a);
      await s(b, true);
      await s(a);
    },
    check: (w) => {
      const want = lines(8).replace("line 1\n", "line 1 changed on a\n").replace("line 8\n", "line 8 changed on b\n");
      for (const d of w.devices) expect(d.fs.text("note.md")).toBe(want);
    },
  },
  {
    name: "conflict",
    run: async (w, s) => {
      const [a, b] = w.devices as [Dev, Dev];
      a.fs.put("note.md", lines(4));
      a.fs.put("pic.bin", bytes(100, 3));
      await s(a);
      await s(b);
      a.fs.put("note.md", lines(4).replace("line 2", "from a"));
      b.fs.put("note.md", lines(4).replace("line 2", "from b"));
      a.fs.put("pic.bin", bytes(100, 4));
      b.fs.put("pic.bin", bytes(100, 5));
      await s(a);
      await s(b, true);
      await s(a, true);
    },
    check: (w) => {
      const names = w.devices[0]!.fs.names().filter((p) => p.includes("(conflict"));
      expect(names.length).toBeGreaterThanOrEqual(2);
      for (const d of w.devices) expect(d.fs.names().filter((p) => p.includes("(conflict")).sort()).toEqual(names);
    },
  },
  {
    name: "delete versus edit",
    noConflicts: true,
    run: async (w, s) => {
      const [a, b] = w.devices as [Dev, Dev];
      a.fs.put("keep.md", "x\n");
      a.fs.put("gone.md", lines(3));
      await s(a);
      await s(b);
      a.fs.del("gone.md");
      b.fs.put("gone.md", lines(3) + "edited\n");
      b.fs.del("keep.md");
      a.fs.put("keep.md", "x\nedited on a\n");
      await s(a);
      await s(b, true);
    },
    check: (w) => {
      for (const d of w.devices) {
        expect(d.fs.text("gone.md")).toContain("edited");
        expect(d.fs.text("keep.md")).toContain("edited on a");
      }
    },
  },
  {
    name: "rename while remote edits",
    noConflicts: true,
    run: async (w, s) => {
      const [a, b] = w.devices as [Dev, Dev];
      a.fs.put("old/name.md", lines(6));
      await s(a);
      await s(b);
      b.fs.mv("old/name.md", "new/name.md");
      a.fs.put("old/name.md", lines(6) + "edit from a\n");
      await s(a);
      await s(b, true);
      await s(a, true);
    },
    check: (w) => {
      for (const d of w.devices) {
        expect(d.fs.has("old/name.md")).toBe(false);
        expect(d.fs.text("new/name.md")).toContain("edit from a");
      }
    },
  },
  {
    name: "many small files",
    run: async (w, s) => {
      const [a, b] = w.devices as [Dev, Dev];
      for (let i = 0; i < 12; i++) a.fs.put(`notes/n${i}.md`, `note ${i}\n${lines(i % 4 + 1)}`);
      await s(a, true);
      await s(b, true);
    },
    noConflicts: true,
    check: (w) => expect(w.devices[1]!.fs.names("notes/")).toHaveLength(12),
  },
  {
    name: "chunked large file",
    chunkSize: 1024,
    run: async (w, s) => {
      const [a, b] = w.devices as [Dev, Dev];
      a.fs.put("big.bin", bytes(5000, 1));
      await s(a, true);
      await s(b, true);
      const edited = bytes(5000, 1);
      edited[2500] = 99;
      a.fs.put("big.bin", edited);
      await s(a, true);
      await s(b, true);
    },
    noConflicts: true,
    check: (w, crashed) => {
      if (!crashed) expect(w.devices[1]!.fs.files.get("big.bin")!.data[2500]).toBe(99);
    },
  },
  {
    name: "first sync merge on an existing vault",
    run: async (w, s) => {
      const [a, b] = w.devices as [Dev, Dev];
      a.fs.put("same.md", "same\n");
      a.fs.put("differs.md", "from a\n");
      a.fs.put("only-a.md", "a\n");
      await s(a);
      b.fs.put("same.md", "same\n");
      b.fs.put("differs.md", "from b\n");
      b.fs.put("only-b.md", "b\n");
      await s(b, true);
    },
  },
];

for (const sc of scenarios) {
  test(`crash at every call: ${sc.name}`, async () => {
    const n = await crashEverywhere(sc);
    expect(n).toBeGreaterThan(10);
  }, 300_000);
}

test("crash while the other device is also syncing: victim is the one with the pending commit", async () => {
  // A crashes right after its commit landed. B then syncs and pulls A's change before A restarts.
  const w = await World.create();
  worlds.push(w);
  const [a, b] = w.devices as [Dev, Dev];
  a.fs.put("x.md", "x\n");
  const fault = new Fault(null);
  // Find the commit call.
  await w.sync(a, {}, fault);
  const commitIdx = fault.boundaries.findIndex((x) => x.name === "t.commit");
  w.close();
  worlds.pop();
  const w2 = await World.create();
  worlds.push(w2);
  const [a2, b2] = w2.devices as [Dev, Dev];
  a2.fs.put("x.md", "x\n");
  const f2 = new Fault(commitIdx, true);
  await expect(w2.sync(a2, {}, f2)).rejects.toBeInstanceOf(CrashError);
  expect(a2.state.docs.has("pending")).toBe(true);
  await w2.sync(b2);
  b2.fs.put("x.md", "x\nb edit\n");
  await w2.sync(b2);
  await w2.sync(a2); // recovers the pending commit, then pulls B's edit
  expect(a2.fs.text("x.md")).toBe("x\nb edit\n");
  await w2.settle();
  await verifyWorld(w2);
});
