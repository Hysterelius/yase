// Random multi-device simulation. One run: three devices, random edits and syncs, crashes, then settle and check.

import { runGcAll } from "@yase/server";
import { CrashError, Fault, MemState } from "./mem";
import { verifyWorld } from "./verify";
import { caseKey } from "@yase/core";
import { World, type Dev } from "./world";

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa"];
const DIRS = ["", "Notes/", "Daily/", "Projects/x/"];
const NAMES = ["alpha", "Alpha", "beta", "Gamma", "delta", "café", "café 2", "todo"];

export interface SimOptions {
  steps?: number;
  devices?: number;
  /** Make the last device case-insensitive. Paths that differ only by case are then held back there on purpose. */
  caseInsensitive?: boolean;
  log?: (s: string) => void;
}

class Sim {
  r: () => number;
  constructor(seed: number) {
    this.r = mulberry32(seed);
  }
  int(n: number) {
    return Math.floor(this.r() * n);
  }
  pick<T>(xs: readonly T[]): T {
    return xs[this.int(xs.length)]!;
  }
  line() {
    return Array.from({ length: 3 + this.int(5) }, () => this.pick(WORDS)).join(" ");
  }
  note(): string {
    const n = 3 + this.int(8);
    const fm = this.r() < 0.3 ? `---\ntags: [${this.pick(WORDS)}]\nstatus: ${this.pick(WORDS)}\n---\n` : "";
    return fm + Array.from({ length: n }, () => this.line()).join("\n") + "\n";
  }
  bin(): Uint8Array {
    const n = this.int(3000);
    return Uint8Array.from({ length: n }, () => this.int(256));
  }
}

const nfd = (s: string) => s.normalize("NFD");

export async function runSim(seed: number, opts: SimOptions = {}): Promise<{ steps: number; conflicts: number; commits: number }> {
  const s = new Sim(seed);
  const count = opts.devices ?? 3;
  const w = await World.create({ devices: Array.from({ length: count }, (_, i) => ({ caseInsensitive: !!opts.caseInsensitive && i === count - 1 })), chunkSize: 512 });
  let steps = 0;
  try {
    const devs = w.devices;
    const existingNfc = (d: Dev, p: string) => d.fs.names().some((x) => x.normalize("NFC") === p.normalize("NFC"));
    const files = (d: Dev) => d.fs.names().filter((p) => !p.startsWith(".trash/") && !p.includes("workspace") && !p.endsWith(".DS_Store"));
    const newPath = (d: Dev, ext: string) => {
      for (let i = 0; i < 20; i++) {
        let p = s.pick(DIRS) + s.pick(NAMES) + ext;
        if (s.r() < 0.5) p = nfd(p);
        if (!existingNfc(d, p) && !(d.fs.caseInsensitive && d.fs.names().some((x) => caseKey(x) === caseKey(p)))) return p;
      }
      return null;
    };
    const sync = async (d: Dev, crashy: boolean) => {
      const f = crashy ? new Fault(s.int(70), s.r() < 0.5) : undefined;
      try {
        await w.sync(d, s.r() < 0.1 ? { full: true } : {}, f);
      } catch (e) {
        if (!(e instanceof CrashError)) throw e;
      }
    };
    const total = opts.steps ?? 40 + s.int(40);
    for (; steps < total; steps++) {
      const d = s.pick(devs);
      const roll = s.r();
      const existing = files(d);
      const mdFiles = existing.filter((p) => p.endsWith(".md"));
      w.advance(s.int(120) * 1000);
      if (roll < 0.14) {
        const p = newPath(d, ".md");
        if (p) d.fs.put(p, s.note());
      } else if (roll < 0.34 && mdFiles.length) {
        const p = s.pick(mdFiles);
        const ls = d.fs.text(p).split("\n");
        const i = s.int(Math.max(1, ls.length - 1));
        const k = s.r();
        if (k < 0.5) ls[i] = s.line();
        else if (k < 0.8) ls.splice(i, 0, s.line());
        else if (ls.length > 2) ls.splice(i, 1);
        d.fs.put(p, ls.join("\n"));
      } else if (roll < 0.4) {
        const p = ".obsidian/" + s.pick(["app.json", "appearance.json", "hotkeys.json"]);
        const cur = d.fs.has(p) ? (JSON.parse(d.fs.text(p)) as Record<string, unknown>) : {};
        cur[s.pick(["theme", "fontSize", "vim", "spell", "width"])] = s.int(5);
        if (s.r() < 0.2) delete cur[s.pick(["theme", "fontSize"])];
        d.fs.put(p, JSON.stringify(cur, null, 2));
      } else if (roll < 0.46) {
        const p = existing.find((x) => x.endsWith(".png") && s.r() < 0.5) ?? newPath(d, ".png");
        if (p) d.fs.put(p, s.bin());
      } else if (roll < 0.54 && existing.length) {
        const p = s.pick(existing);
        const q = newPath(d, p.endsWith(".md") ? ".md" : p.slice(p.lastIndexOf(".")));
        if (q && q !== p) d.fs.mv(p, q);
      } else if (roll < 0.58 && mdFiles.length && !d.fs.caseInsensitive) {
        // Case-only rename.
        const p = s.pick(mdFiles);
        const slash = p.lastIndexOf("/") + 1;
        const name = p.slice(slash);
        const q = p.slice(0, slash) + (name[0] === name[0]!.toUpperCase() ? name[0]!.toLowerCase() : name[0]!.toUpperCase()) + name.slice(1);
        if (q !== p && !existingNfc(d, q)) d.fs.mv(p, q);
      } else if (roll < 0.66 && existing.length) {
        d.fs.del(s.pick(existing));
      } else if (roll < 0.68) {
        d.fs.put(s.pick([".DS_Store", ".obsidian/workspace.json", "x.tmp"]), s.note());
      } else if (roll < 0.70) {
        // The server runs its garbage collection two days later. Live data, and every device's base, must survive.
        w.advance(2 * 86_400_000);
        runGcAll(w.server.ctx);
      } else if (roll < 0.715) {
        // A device loses its sync state (a reinstalled plugin) but keeps its files.
        d.state = new MemState();
        await sync(d, false);
      } else if (roll < 0.74 && devs.length > 1) {
        const o = s.pick(devs.filter((x) => x !== d));
        await Promise.all([sync(d, s.r() < 0.3), sync(o, s.r() < 0.3)]);
      } else {
        await sync(d, s.r() < 0.3);
      }
    }
    await w.settle(10);
    await verifyWorld(w, {
      allowMissing: (d, p) => d.fs.caseInsensitive && d.fs.names().some((x) => x.normalize("NFC") !== p && caseKey(x.normalize("NFC")) === caseKey(p)),
    });
    const names = w.devices[0]!.fs.names();
    const commits = (await w.devices[0]!.transport.log({ limit: 500 })).length;
    return { steps, conflicts: names.filter((p) => p.includes("(conflict")).length, commits };
  } catch (e) {
    (e as Error).message = `simulation failed: seed=${seed} after ${steps} steps\n${(e as Error).message}`;
    throw e;
  } finally {
    w.close();
  }
}
