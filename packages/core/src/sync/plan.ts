// Steps 5 and 6: decide per path with base B, local L and remote R. See docs/SYNC.md.

import { compareCodePoints } from "../bytes";
import { chunkFile, fileBlobIds } from "../crypto/chunk";
import { classify, mergeFile } from "../merge";
import { caseKey, conflictName, findFileFolderCollisions, isSkipped, windowsNameProblem } from "../paths";
import type { BlobId, FileEntry, Manifest, VaultPath } from "../types";
import type { LocalFile } from "./scan";
import type { PlannedWrite, SyncContext } from "./types";
import { sameIds } from "./util";

export interface PlanEnv {
  ctx: SyncContext;
  /** Content of a file on the server. */
  getFile(entry: FileEntry): Promise<Uint8Array>;
  /** Read a local file and check it still has the scanned blob IDs. */
  readLocal(path: VaultPath, l: LocalFile): Promise<Uint8Array>;
  /** Chunks of merged files that are not on the server yet, by blob ID. */
  inline: Map<BlobId, Uint8Array>;
}

export interface PlanInput {
  /** Base manifest, including paths this device does not hold. */
  B: Manifest;
  baseNotLocal: ReadonlySet<VaultPath>;
  R: Manifest;
  L: ReadonlyMap<VaultPath, LocalFile>;
  oversize: ReadonlySet<VaultPath>;
  /** First sync, "server" mode: take the remote copy of everything. */
  takeServer: boolean;
}

export interface Plan {
  next: Manifest;
  writes: PlannedWrite[];
  conflicts: VaultPath[];
  notLocal: VaultPath[];
  warnings: string[];
}

const same = (a: FileEntry | undefined, b: FileEntry | undefined) => (a === undefined || b === undefined ? a === b : sameIds(a.b, b.b));

/** Paths this device cannot or must not hold. Their remote entry is kept as it is. */
export function blockedPaths(ctx: SyncContext, R: Manifest, L: ReadonlyMap<VaultPath, LocalFile>, oversize: ReadonlySet<VaultPath>): Map<VaultPath, string> {
  const blocked = new Map<VaultPath, string>();
  for (const p of oversize) blocked.set(p, "too large");
  for (const p of R.keys()) {
    if (isSkipped(p) || ctx.skip?.(p)) blocked.set(p, "skipped");
    else if (ctx.fs.windowsNames) {
      const w = windowsNameProblem(p);
      if (w) blocked.set(p, `"${w.segment}" is not a valid name on Windows (${w.problem})`);
    }
  }
  const all = new Set<VaultPath>([...R.keys(), ...L.keys()]);
  if (ctx.fs.caseInsensitive) {
    const groups = new Map<string, VaultPath[]>();
    for (const p of all) {
      const k = caseKey(p);
      let g = groups.get(k);
      if (!g) groups.set(k, (g = []));
      g.push(p);
    }
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      g.sort(compareCodePoints);
      const winner = g.find((p) => L.has(p)) ?? g[0]!;
      for (const p of g) if (p !== winner && !blocked.has(p)) blocked.set(p, `another file differs only by letter case ("${winner}")`);
    }
  }
  for (const { file, folder } of findFileFolderCollisions(all)) {
    if (!ctx.fs.caseInsensitive && file !== folder) continue;
    if (L.has(file)) {
      for (const p of R.keys()) if (!L.has(p) && p.startsWith(folder + "/") && !blocked.has(p)) blocked.set(p, `"${file}" is a file here but a folder elsewhere`);
    } else if (!blocked.has(file)) blocked.set(file, `"${file}" is a file here but a folder elsewhere`);
  }
  return blocked;
}

export async function makePlan(env: PlanEnv, input: PlanInput): Promise<Plan> {
  const { ctx } = env;
  const { R, L } = input;
  // A path this device did not hold is read as "not in the base", so it is simply added when it can be.
  const B: Manifest = new Map([...input.B].filter(([p]) => !input.baseNotLocal.has(p)));
  const blocked = blockedPaths(ctx, R, L, input.oversize);
  const next: Manifest = new Map();
  const writes: PlannedWrite[] = [];
  const conflicts: VaultPath[] = [];
  const warnings: string[] = [];
  const notLocal: VaultPath[] = [];
  const used = new Set<string>();
  for (const m of [input.B, R, L]) for (const p of m.keys()) used.add(caseKey(p));
  const entryOf = (l: LocalFile): FileEntry => ({ b: l.b, s: l.s, m: l.m });
  const paths = [...new Set([...input.B.keys(), ...R.keys(), ...L.keys()])].sort(compareCodePoints);

  // Blocked paths: keep the remote entry, never touch local, never read the absence as a delete.
  for (const [p, why] of blocked) {
    const r = R.get(p);
    if (r) {
      next.set(p, r);
      notLocal.push(p);
      if (why !== "skipped" && why !== "too large") warnings.push(`Not written here: "${p}": ${why}. It stays on the server.`);
    }
  }

  if (input.takeServer) {
    for (const p of paths) {
      if (blocked.has(p)) continue;
      const l = L.get(p);
      const r = R.get(p);
      if (r) next.set(p, r);
      if (!same(l && entryOf(l), r)) writes.push({ path: p, entry: r ?? null, expect: l?.b ?? null });
    }
    return { next, writes, conflicts, notLocal, warnings };
  }

  // Renames: a local delete of P and a local add of Q with the same content, while the remote edited P.
  // Apply the remote edit at Q instead of bringing P back. Only when every match is unique.
  const renamedAway = new Set<VaultPath>();
  const renamedTo = new Map<VaultPath, VaultPath>();
  {
    const key = (ids: readonly string[]) => ids.join(",");
    const adds = new Map<string, VaultPath[]>();
    const dels = new Map<string, VaultPath[]>();
    for (const p of paths) {
      if (blocked.has(p)) continue;
      const b = B.get(p);
      const l = L.get(p);
      const r = R.get(p);
      if (l && !b && !r && l.b.length > 0) adds.set(key(l.b), [...(adds.get(key(l.b)) ?? []), p]);
      if (b && !l && r && !same(r, b) && b.b.length > 0) dels.set(key(b.b), [...(dels.get(key(b.b)) ?? []), p]);
    }
    for (const [k, ds] of dels) {
      const as = adds.get(k);
      if (ds.length === 1 && as?.length === 1) {
        renamedAway.add(ds[0]!);
        renamedTo.set(as[0]!, ds[0]!);
      }
    }
  }

  for (const p of paths) {
    if (blocked.has(p) || renamedAway.has(p)) continue;
    const b = B.get(p);
    const l = L.get(p);
    const r = R.get(p);
    const le = l && entryOf(l);
    const from = renamedTo.get(p);
    if (from !== undefined) {
      const re = R.get(from)!;
      next.set(p, re);
      writes.push({ path: p, entry: re, expect: l!.b });
      continue;
    }
    if (same(le, r)) {
      if (r) next.set(p, r);
    } else if (same(le, b)) {
      if (r) next.set(p, r);
      writes.push({ path: p, entry: r ?? null, expect: l?.b ?? null });
    } else if (same(r, b)) {
      if (le) next.set(p, le);
    } else if (!le) {
      // Deleted here, edited there: the edit wins.
      next.set(p, r!);
      writes.push({ path: p, entry: r!, expect: null });
    } else if (!r) {
      // Edited here, deleted there: the edit wins.
      next.set(p, le);
    } else {
      await mergeBoth(env, p, b, l!, r, next, writes, conflicts, used);
    }
  }
  return { next, writes, conflicts, notLocal, warnings };
}

async function mergeBoth(
  env: PlanEnv, p: VaultPath, b: FileEntry | undefined, l: LocalFile, r: FileEntry,
  next: Manifest, writes: PlannedWrite[], conflicts: VaultPath[], used: Set<string>,
): Promise<void> {
  const { ctx } = env;
  const local = await env.readLocal(p, l);
  let merged = local;
  let clean = false;
  // Binary files differ for sure here (equal bytes would have equal IDs), so there is nothing to fetch.
  if (classify(p, local) !== "binary") {
    const baseBytes = b ? await env.getFile(b) : null;
    const fm = mergeFile(p, baseBytes, local, await env.getFile(r));
    merged = fm.merged;
    clean = fm.clean;
  }
  const ids = await fileBlobIds(ctx.keys.idKey, merged, ctx.config.chunkSize);
  let entry: FileEntry;
  if (sameIds(ids, l.b)) entry = { b: l.b, s: l.s, m: l.m };
  else if (sameIds(ids, r.b)) entry = r;
  else {
    entry = { b: ids, s: merged.length, m: ctx.clock() };
    const chunks = chunkFile(merged, ctx.config.chunkSize);
    ids.forEach((id, i) => env.inline.set(id, chunks[i]!));
  }
  next.set(p, entry);
  if (!sameIds(entry.b, l.b)) writes.push({ path: p, entry, expect: l.b });
  if (!clean) {
    const c = conflictName(p, { date: new Date(ctx.clock()), device: ctx.device, taken: (x) => used.has(caseKey(x)) });
    used.add(caseKey(c));
    next.set(c, r);
    writes.push({ path: c, entry: r, expect: null });
    conflicts.push(c);
  }
}

