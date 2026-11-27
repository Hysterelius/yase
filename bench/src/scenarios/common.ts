// Shared setup for the sync scenarios: a synced yase device, or a baseline that
// has done its first upload.

import { join } from "node:path";
import { createBaseline, type Baseline } from "../baselines";
import { Rng } from "../rng";
import { FsStore } from "../vaultstore";
import { addDevice, linkCopy, type Device, type VaultSecret } from "../yase";
import type { ScenarioContext, ServerHandle } from "./index";

export type Prepared =
  | { kind: "yase"; server: ServerHandle; a: Device; secret: VaultSecret; dir: string }
  | { kind: "baseline"; b: Baseline; dir: string };

const enc = new TextEncoder();
const dec = new TextDecoder();

/** One key per process is enough: the baselines only need some key. */
const BASELINE_KEY = crypto.getRandomValues(new Uint8Array(32));

/** Copy the vault into the work dir and set up the target. `sync` also does the first upload. */
export async function prepare(ctx: ScenarioContext, opts: { sync: boolean; copy?: boolean }): Promise<Prepared> {
  const dir = join(ctx.workDir, "a");
  if (opts.copy !== false) linkCopy(ctx.vaultDir, dir);
  if (ctx.target === "yase") {
    const server = await ctx.startServer("yase");
    const { device, secret } = await addDevice(server.yase!, server.url, dir, "bench-a");
    if (opts.sync) await device.setup.sync();
    return { kind: "yase", server, a: device, secret, dir };
  }
  const store = await ctx.startServer("object-store");
  const stateFile = join(ctx.workDir, "naive-state.json");
  // The first upload goes straight to the store. The timed baseline reads its state after.
  if (opts.sync) await createBaseline(ctx.target, { baseUrl: store.directUrl, key: BASELINE_KEY, stateFile }).upload(dir);
  const b = createBaseline(ctx.target, { baseUrl: store.url, key: BASELINE_KEY, stateFile });
  return { kind: "baseline", b, dir };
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
