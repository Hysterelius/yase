// Parse and build the state documents. A damaged document stops the engine: it never guesses.

import { isBlobId, isCommitId } from "../format/header";
import type { BlobId, FileEntry, Manifest, VaultPath } from "../types";
import { StateError } from "./errors";
import type { BaseState, PendingState, PlannedWrite, ScanCacheState } from "./types";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nat = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const ids = (x: unknown): x is BlobId[] => Array.isArray(x) && x.every((i) => typeof i === "string" && isBlobId(i));
const commitOrNull = (x: unknown) => x === null || (typeof x === "string" && isCommitId(x));

function entry(x: unknown, what: string): FileEntry {
  if (!isObj(x) || !ids(x.b) || !nat(x.s) || !nat(x.m)) throw new StateError(`${what}: bad file entry`);
  return { b: x.b, s: x.s as number, m: x.m as number };
}

/** A null-prototype object, so a file called "__proto__" is an ordinary key. */
export function dict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export function parseBase(x: unknown): BaseState | null {
  if (x === null || x === undefined) return null;
  if (!isObj(x) || x.v !== 1 || !commitOrNull(x.commitId) || !(x.rootId === null || (typeof x.rootId === "string" && isBlobId(x.rootId))))
    throw new StateError("base.json is damaged");
  if (!isObj(x.shards) || !isObj(x.files) || !Array.isArray(x.notLocal) || !x.notLocal.every((p) => typeof p === "string"))
    throw new StateError("base.json is damaged");
  const shards = dict<BlobId>();
  for (const [k, v] of Object.entries(x.shards)) {
    if (typeof v !== "string" || !isBlobId(v)) throw new StateError("base.json: bad shard");
    shards[k] = v;
  }
  const files = dict<FileEntry>();
  for (const [p, e] of Object.entries(x.files)) files[p] = entry(e, "base.json");
  return { v: 1, commitId: x.commitId as string | null, rootId: x.rootId as string | null, shards, files, notLocal: x.notLocal as string[] };
}

export function parseScanCache(x: unknown): ScanCacheState {
  const out: ScanCacheState = { v: 1, files: dict() };
  if (!isObj(x) || x.v !== 1 || !isObj(x.files)) return out; // only a hint: a bad cache means "rehash everything"
  for (const [p, e] of Object.entries(x.files)) {
    if (isObj(e) && nat(e.s) && nat(e.m) && ids(e.b)) out.files[p] = { s: e.s as number, m: e.m as number, b: e.b };
  }
  return out;
}

export function parsePending(x: unknown): PendingState | null {
  if (x === null || x === undefined) return null;
  if (!isObj(x) || x.v !== 1 || (x.kind !== "commit" && x.kind !== "pull") || !commitOrNull(x.commitId) || !commitOrNull(x.parent) || !Array.isArray(x.writes))
    throw new StateError("pending.json is damaged");
  const newBase = parseBase(x.newBase);
  if (!newBase) throw new StateError("pending.json is damaged");
  const writes: PlannedWrite[] = x.writes.map((w: unknown) => {
    if (!isObj(w) || typeof w.path !== "string" || !(w.expect === null || ids(w.expect))) throw new StateError("pending.json: bad write");
    return { path: w.path, entry: w.entry === null ? null : entry(w.entry, "pending.json"), expect: w.expect as BlobId[] | null };
  });
  const conflicts = Array.isArray(x.conflicts) ? x.conflicts.filter((c): c is string => typeof c === "string") : [];
  return { v: 1, kind: x.kind, commitId: x.commitId as string | null, parent: x.parent as string | null, newBase, writes, conflicts };
}

export function manifestToDict(m: Manifest): Record<VaultPath, FileEntry> {
  const out = dict<FileEntry>();
  for (const p of [...m.keys()].sort()) out[p] = m.get(p)!;
  return out;
}

export function dictToManifest(d: Record<VaultPath, FileEntry>): Manifest {
  return new Map(Object.entries(d));
}
