// Manifest: shards and root. See docs/FORMAT.md, kinds 2 and 3.

import { fromUtf8, utf8, type RandomBytes } from "../bytes";
import { openBlob, sealBlob, sortUnique } from "../crypto/blob";
import type { VaultKeys } from "../crypto/keys";
import { hmacSha256 } from "../crypto/primitives";
import { ManifestError } from "../errors";
import { canonicalJson } from "../format/canonical";
import { deflateRaw } from "../format/deflate";
import { isBlobId, isCommitId } from "../format/header";
import { isSafePath } from "../paths/paths";
import { BlobKind, type BlobId, type CommitId, type FileEntry, type Manifest, type RootDoc, type ShardDoc, type VaultPath } from "../types";

const SHARD_LABEL = utf8("yase v1 shard");

export type ShardNumber = number;

/** HMAC-SHA256(shardKey, "yase v1 shard" || path)[0]. Path must already be NFC. */
export function shardOf(shardKey: Uint8Array, path: VaultPath): ShardNumber {
  return hmacSha256(shardKey, SHARD_LABEL, utf8(path))[0]!;
}

export interface RootMeta {
  parent: CommitId | null;
  device: string;
  time: number;
}

export interface EncodedManifest {
  rootId: BlobId;
  root: RootDoc;
  /** Shard and root blobs, by ID. File data blobs are not included. */
  blobs: Map<BlobId, Uint8Array>;
}

/** Group a manifest by shard number. Empty shards are absent. */
export function groupByShard(shardKey: Uint8Array, manifest: Manifest): Map<ShardNumber, Map<VaultPath, FileEntry>> {
  const out = new Map<ShardNumber, Map<VaultPath, FileEntry>>();
  for (const [path, entry] of manifest) {
    const n = shardOf(shardKey, path);
    let g = out.get(n);
    if (!g) out.set(n, (g = new Map()));
    g.set(path, entry);
  }
  return out;
}

function shardDoc(files: Map<VaultPath, FileEntry>): ShardDoc {
  // Null prototype so a file named "__proto__" is an ordinary key.
  const doc: ShardDoc = { v: 1, files: Object.create(null) as Record<VaultPath, FileEntry> };
  for (const [p, e] of files) doc.files[p] = { b: [...e.b], s: e.s, m: e.m };
  return doc;
}

/** Encode one shard's files into a shard blob. */
export async function encodeShard(
  keys: VaultKeys,
  files: Map<VaultPath, FileEntry>,
  random?: RandomBytes,
): Promise<{ id: BlobId; bytes: Uint8Array }> {
  const json = utf8(canonicalJson(shardDoc(files)));
  const refs = sortUnique([...files.values()].flatMap((e) => e.b));
  return sealBlob(keys, BlobKind.Shard, await deflateRaw(json), refs, random, json);
}

export async function encodeRoot(
  keys: VaultKeys,
  meta: RootMeta,
  shards: Map<ShardNumber, BlobId>,
  random?: RandomBytes,
): Promise<{ id: BlobId; root: RootDoc; bytes: Uint8Array }> {
  const root: RootDoc = { v: 1, parent: meta.parent, device: meta.device, time: meta.time, shards: {} };
  for (const n of [...shards.keys()].sort((a, b) => a - b)) root.shards[String(n)] = shards.get(n)!;
  const json = utf8(canonicalJson(root));
  const sealed = await sealBlob(keys, BlobKind.Root, await deflateRaw(json), sortUnique(Object.values(root.shards)), random, json);
  return { ...sealed, root };
}

/** Build every shard blob and the root blob for a manifest. */
export async function encodeManifest(keys: VaultKeys, manifest: Manifest, meta: RootMeta, random?: RandomBytes): Promise<EncodedManifest> {
  const blobs = new Map<BlobId, Uint8Array>();
  const shardIds = new Map<ShardNumber, BlobId>();
  for (const [n, files] of groupByShard(keys.shardKey, manifest)) {
    const s = await encodeShard(keys, files, random);
    blobs.set(s.id, s.bytes);
    shardIds.set(n, s.id);
  }
  const r = await encodeRoot(keys, meta, shardIds, random);
  blobs.set(r.id, r.bytes);
  return { rootId: r.id, root: r.root, blobs };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function openDoc(keys: VaultKeys, bytes: Uint8Array, kind: BlobKind, expectedId?: BlobId): Promise<unknown> {
  const blob = await openBlob(keys, bytes, expectedId);
  if (blob.kind !== kind) throw new ManifestError(`expected blob kind ${kind}, got ${blob.kind}`);
  let json: unknown;
  try {
    json = JSON.parse(fromUtf8(blob.content));
  } catch (e) {
    throw new ManifestError(`document is not valid: ${(e as Error).message}`);
  }
  return json;
}

/** Decode and validate a root blob. */
export async function decodeRoot(keys: VaultKeys, bytes: Uint8Array, expectedId?: BlobId): Promise<RootDoc> {
  const j = await openDoc(keys, bytes, BlobKind.Root, expectedId);
  if (!isObj(j) || j.v !== 1) throw new ManifestError("bad root document");
  if (!(j.parent === null || (typeof j.parent === "string" && isCommitId(j.parent)))) throw new ManifestError("bad parent");
  if (typeof j.device !== "string" || typeof j.time !== "number" || !isObj(j.shards)) throw new ManifestError("bad root document");
  const shards: Record<string, BlobId> = {};
  for (const [k, v] of Object.entries(j.shards)) {
    if (!/^(0|[1-9]\d{0,2})$/.test(k) || Number(k) > 255) throw new ManifestError("bad shard number");
    if (typeof v !== "string" || !isBlobId(v)) throw new ManifestError("bad shard ID");
    shards[k] = v;
  }
  return { v: 1, parent: j.parent, device: j.device, time: j.time, shards };
}

/** Decode and validate a shard blob. If `shardNo` is given, each path must belong to it. */
export async function decodeShard(keys: VaultKeys, bytes: Uint8Array, expectedId?: BlobId, shardNo?: ShardNumber): Promise<ShardDoc> {
  const j = await openDoc(keys, bytes, BlobKind.Shard, expectedId);
  if (!isObj(j) || j.v !== 1 || !isObj(j.files)) throw new ManifestError("bad shard document");
  const files = Object.create(null) as Record<VaultPath, FileEntry>;
  for (const [path, e] of Object.entries(j.files)) {
    if (!isSafePath(path)) throw new ManifestError("unsafe path in shard");
    if (shardNo !== undefined && shardOf(keys.shardKey, path) !== shardNo) throw new ManifestError("path is in the wrong shard");
    if (!isObj(e) || !Array.isArray(e.b) || !e.b.every((x) => typeof x === "string" && isBlobId(x))) throw new ManifestError("bad file entry");
    const nat = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
    if (!nat(e.s) || !nat(e.m)) throw new ManifestError("bad file entry");
    files[path] = { b: e.b as string[], s: e.s as number, m: e.m as number };
  }
  return { v: 1, files };
}

/** Shard numbers whose blob differs between two roots (either may be null for "empty"). Sorted. */
export function changedShards(a: RootDoc | null, b: RootDoc | null): ShardNumber[] {
  const out: ShardNumber[] = [];
  for (let n = 0; n < 256; n++) {
    if ((a?.shards[String(n)] ?? null) !== (b?.shards[String(n)] ?? null)) out.push(n);
  }
  return out;
}

export type GetBlob = (id: BlobId) => Promise<Uint8Array>;

export async function loadRoot(keys: VaultKeys, rootId: BlobId, getBlob: GetBlob): Promise<RootDoc> {
  return decodeRoot(keys, await getBlob(rootId), rootId);
}

export interface LoadedManifest {
  root: RootDoc;
  manifest: Manifest;
}

export interface LoadOptions {
  /** Fetch only these shards. Entries from other shards are not in the result. */
  shards?: Iterable<ShardNumber>;
  /** A manifest already loaded for another root. Shards with the same ID are copied from it, not fetched. */
  reuse?: LoadedManifest;
  /** Parallel fetches. Default 8. */
  concurrency?: number;
}

/** Fetch the root and the wanted shards (all by default). Nothing else is fetched. */
export async function loadManifest(keys: VaultKeys, rootId: BlobId, getBlob: GetBlob, opts: LoadOptions = {}): Promise<LoadedManifest> {
  const root = await loadRoot(keys, rootId, getBlob);
  const want = opts.shards ? new Set(opts.shards) : null;
  const manifest: Manifest = new Map();
  let reuseByShard: Map<ShardNumber, Map<VaultPath, FileEntry>> | null = null;
  const todo: [ShardNumber, BlobId][] = [];
  for (const [k, id] of Object.entries(root.shards)) {
    const n = Number(k);
    if (want && !want.has(n)) continue;
    if (opts.reuse && opts.reuse.root.shards[k] === id) {
      reuseByShard ??= groupByShard(keys.shardKey, opts.reuse.manifest);
      for (const [p, e] of reuseByShard.get(n) ?? []) manifest.set(p, e);
    } else todo.push([n, id]);
  }
  const limit = Math.max(1, opts.concurrency ?? 8);
  let next = 0;
  const fetched = new Map<ShardNumber, ShardDoc>();
  await Promise.all(
    Array.from({ length: Math.min(limit, todo.length) }, async () => {
      while (next < todo.length) {
        const [n, id] = todo[next++]!;
        fetched.set(n, await decodeShard(keys, await getBlob(id), id, n));
      }
    }),
  );
  for (const n of [...fetched.keys()].sort((a, b) => a - b)) {
    for (const [p, e] of Object.entries(fetched.get(n)!.files)) manifest.set(p, e);
  }
  return { root, manifest };
}
