// Invariants checked after a scenario or a simulation run.

import { expect } from "bun:test";
import { fsck } from "@yase/core";
import type { Dev, World } from "./world";

/** Every file the device holds, trash and conflict copies included, as content keys. */
export function localKeys(w: World, d: Dev): Set<string> {
  const out = new Set<string>();
  for (const f of d.fs.files.values()) out.add(w.key(f.data));
  return out;
}

export interface VerifyOptions {
  /** Paths a device may lack on purpose (blocked names). */
  allowMissing?: (d: Dev, path: string) => boolean;
  /** The test itself overwrote a file the engine had scanned, so that version may be gone. */
  skipLost?: boolean;
}

export async function verifyWorld(w: World, opts: VerifyOptions = {}): Promise<void> {
  const t = w.devices[0]!.transport;
  const report = await fsck(t, w.keys);
  expect(report.missing).toEqual([]);
  expect(report.corrupt).toEqual([]);

  const head = await w.head();
  const headMap = new Map([...head].map(([p, e]) => [p, e.b.join(",")]));
  for (const d of w.devices) {
    expect(d.state.docs.has("pending")).toBe(false);
    const vis = w.visible(d);
    for (const [p, k] of headMap) {
      if (opts.allowMissing?.(d, p) && !vis.has(p)) continue;
      expect([d.name, p, vis.get(p)]).toEqual([d.name, p, k]);
    }
    for (const p of vis.keys()) expect([d.name, p, headMap.has(p)]).toEqual([d.name, p, true]);
  }

  if (opts.skipLost) return;
  // No lost edit: every version a device held when a sync started is in the vault, in a
  // conflict copy or local trash on some device, or in server history.
  const have = await w.historyKeys();
  for (const d of w.devices) for (const k of localKeys(w, d)) have.add(k);
  const lost = [...w.versions].filter((k) => k !== "" && !have.has(k));
  expect(lost).toEqual([]);
}
