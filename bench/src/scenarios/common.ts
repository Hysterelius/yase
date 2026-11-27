// Shared setup for the sync scenarios: a synced yase device, or a baseline that
// has done its first upload.

import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createBaseline, type Baseline } from "../baselines";
import { Rng } from "../rng";
import { FsStore } from "../vaultstore";
import { baselineSnapshot, yaseSnapshot } from "../snapshot";
import { addDevice, attachDevice, linkCopy, type Device, type VaultSecret } from "../yase";
import type { ScenarioContext, ServerHandle } from "./index";

export type Prepared =
  | { kind: "yase"; server: ServerHandle; a: Device; b?: Device; secret: VaultSecret; dir: string }
  | { kind: "baseline"; b: Baseline; dir: string };

const enc = new TextEncoder();
const dec = new TextDecoder();

/** One key per process is enough: the baselines only need some key. */
const BASELINE_KEY = crypto.getRandomValues(new Uint8Array(32));

/**
 * Copy the vault into the work dir and set up the target. With `sync`, start from the state
 * after the first upload (device A synced, and with `devices: 2` device B merged too). That
 * state comes from a snapshot built once per process, so runs stay quick.
 */
export async function prepare(ctx: ScenarioContext, opts: { sync: boolean; devices?: 1 | 2 }): Promise<Prepared> {
  const dir = join(ctx.workDir, "a");
  if (ctx.target === "yase") {
    if (!opts.sync) {
      linkCopy(ctx.vaultDir, dir);
      const server = await ctx.startServer("yase");
      const { device, secret } = await addDevice(server.yase!, server.url, dir, "bench-a");
      return { kind: "yase", server, a: device, secret, dir };
    }
    const snap = await yaseSnapshot(ctx.vaultDir, opts.devices ?? 1);
    const server = await ctx.startServer("yase", { seed: snap.server });
    const devs = snap.devices.map((d, i) => {
      const folder = join(ctx.workDir, i === 0 ? "a" : "b");
      linkCopy(d.folder, folder);
      return attachDevice(server.yase!, server.url, folder, d.name, d.token, snap.secret);
    });
    return { kind: "yase", server, a: devs[0]!, ...(devs[1] ? { b: devs[1] } : {}), secret: snap.secret, dir };
  }
  linkCopy(ctx.vaultDir, dir);
  const stateFile = join(ctx.workDir, "naive-state.json");
  let store: ServerHandle;
  if (opts.sync) {
    const snap = await baselineSnapshot(ctx.vaultDir, ctx.target, BASELINE_KEY);
    store = await ctx.startServer("object-store", { seed: snap.store });
    if (existsSync(snap.stateFile)) copyFileSync(snap.stateFile, stateFile);
  } else store = await ctx.startServer("object-store");
  return { kind: "baseline", b: createBaseline(ctx.target, { baseUrl: store.url, key: BASELINE_KEY, stateFile }), dir };
}

/** Markdown notes outside `.obsidian`, sorted. */
export function notes(dir: string): string[] {
  return new FsStore(dir).list().filter((p) => p.endsWith(".md") && !p.startsWith(".obsidian/") && !p.startsWith(".yase/"));
}

/** Pick `n` notes spread evenly over the sorted list. */
export function spread(list: readonly string[], n: number): string[] {
  if (n >= list.length) return [...list];
  const step = list.length / n;
  return Array.from({ length: n }, (_, i) => list[Math.floor(i * step)]!);
}

export function appendLine(dir: string, path: string, line: string): void {
  const s = new FsStore(dir);
  s.write(path, enc.encode(dec.decode(s.read(path)).replace(/\n*$/, "\n") + line + "\n"));
}

export function readText(dir: string, path: string): string {
  return dec.decode(new FsStore(dir).read(path));
}

export function writeText(dir: string, path: string, text: string): void {
  new FsStore(dir).write(path, enc.encode(text));
}

export const rngFor = (ctx: ScenarioContext, name: string): Rng => Rng.for(ctx.seed, name, ctx.run);
