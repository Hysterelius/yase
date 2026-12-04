// Vault set-up, unlock, restore, fsck and log. Shared by the CLI and the plugin.

import { systemRandom, type RandomBytes } from "../bytes";
import {
  changePassphrase, createVault, newRecoveryKey, parseVaultConfig, unlockWithPassphrase, unlockWithRecoveryKey, type VaultKeys,
} from "../crypto/keys";
import { openBlob, sortUnique } from "../crypto/blob";
import { BlobFormatError, BlobIdMismatchError, BlobTamperedError, ManifestError, YaseError } from "../errors";
import { fromHex, isBlobId, isCommitId, parseHeader } from "../format/header";
import { decodeRoot, decodeShard, loadManifest } from "../manifest";
import { BlobKind, TransportError, type BlobId, type CommitInfo, type Fs, type Transport, type VaultConfig, type VaultPath } from "../types";
import { UnknownCommitError, VaultNotInitialisedError } from "./errors";
import { pmap, sameIds } from "./util";
import { fileBlobIds } from "../crypto/chunk";
import { isSkipped, normalizePath } from "../paths";

export interface UnlockedVault {
  config: VaultConfig;
  /** Config version on the server. Needed to change the config. */
  version: number;
  keys: VaultKeys;
}

export type Secret = { passphrase: string } | { recoveryKey: string };

export async function loadConfig(t: Transport): Promise<{ version: number; config: VaultConfig } | null> {
  const c = await t.getConfig();
  return c ? { version: c.version, config: parseVaultConfig(c.config) } : null;
}

/** Unlock an existing vault with the passphrase or the recovery key. */
export async function unlockVault(t: Transport, secret: Secret): Promise<UnlockedVault> {
  const c = await loadConfig(t);
  if (!c) throw new VaultNotInitialisedError();
  const keys = "passphrase" in secret ? await unlockWithPassphrase(c.config, secret.passphrase) : await unlockWithRecoveryKey(c.config, secret.recoveryKey);
  return { ...c, keys };
}

export interface InitOptions {
  /** The vault ID the server gave this device. The config must carry it. */
  vaultId: string;
  passphrase: string;
  kdf?: { m: number; t: number; p: number };
  chunkSize?: number;
  random?: RandomBytes;
}

export interface InitResult extends UnlockedVault {
  created: boolean;
  /** Only when `created`. Shown once, never stored. */
  recoveryKey?: string;
}

/**
 * Create the vault config on the server (first write, expected version 0), or unlock the
 * existing one. If two devices race to create it, the loser unlocks the winner's config.
 */
export async function initVault(t: Transport, o: InitOptions): Promise<InitResult> {
  const existing = await loadConfig(t);
  if (existing) return { ...existing, keys: await unlockWithPassphrase(existing.config, o.passphrase), created: false };
  // createVault draws the vault ID first (16 bytes). Hand it the server's ID in that slot.
  const real = o.random ?? systemRandom;
  let first = true;
  const random: RandomBytes = (n) => {
    if (first) {
      first = false;
      return fromHex(o.vaultId);
    }
    return real(n);
  };
  const made = await createVault(o.passphrase, { random, ...(o.kdf ? { kdf: o.kdf } : {}), ...(o.chunkSize ? { chunkSize: o.chunkSize } : {}) });
  const put = await t.putConfig(0, made.config);
  if (!put.ok) {
    const c = await loadConfig(t);
    if (!c) throw new VaultNotInitialisedError();
    return { ...c, keys: await unlockWithPassphrase(c.config, o.passphrase), created: false };
  }
  return { config: made.config, version: put.version, keys: made.keys, created: true, recoveryKey: made.recoveryKey };
}

async function rewriteConfig(t: Transport, change: (c: VaultConfig) => Promise<VaultConfig>): Promise<UnlockedVault["version"]> {
  for (let i = 0; i < 5; i++) {
    const c = await loadConfig(t);
    if (!c) throw new VaultNotInitialisedError();
    const r = await t.putConfig(c.version, await change(c.config));
    if (r.ok) return r.version;
  }
  throw new YaseError("The vault config kept changing. Try again.");
}

/** Rewrap the master key under a new passphrase. Needs only the master key this device holds. No blob changes. */
export function changeVaultPassphrase(t: Transport, keys: VaultKeys, newPassphrase: string, random?: RandomBytes): Promise<number> {
  return rewriteConfig(t, (c) => changePassphrase(c, keys, newPassphrase, random ? { random } : {}));
}

/** Make a new recovery key. The old one stops working. */
export async function renewRecoveryKey(t: Transport, keys: VaultKeys, random?: RandomBytes): Promise<string> {
  let key = "";
  await rewriteConfig(t, async (c) => {
    const r = await newRecoveryKey(c, keys, random ? { random } : {});
    key = r.recoveryKey;
    return r.config;
  });
  return key;
}

// ---------- Log ----------

/** Commits, newest first. */
export function logCommits(t: Transport, opts: { before?: string; limit?: number } = {}): Promise<CommitInfo[]> {
  return t.log(opts);
}

/** Every commit, newest first. */
export async function allCommits(t: Transport): Promise<CommitInfo[]> {
  const out: CommitInfo[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await t.log({ limit: 200, ...(before ? { before } : {}) });
    out.push(...page);
    if (page.length < 200) return out;
    before = page[page.length - 1]!.commitId;
  }
}

/** A commit ID (32 hex), a root ID (64 hex), or "head". Returns the root ID. */
export async function resolveRoot(t: Transport, ref: string): Promise<{ rootId: BlobId; commitId: string | null }> {
  if (isBlobId(ref)) return { rootId: ref, commitId: null };
  const head = await t.getHead();
  if (ref === "head" || ref === "latest") {
    if (!head.rootId) throw new UnknownCommitError("The vault is empty");
    return { rootId: head.rootId, commitId: head.commitId };
  }
  if (!isCommitId(ref)) throw new UnknownCommitError(`"${ref}" is not a commit ID`);
  if (head.commitId === ref && head.rootId) return { rootId: head.rootId, commitId: ref };
  const c = (await allCommits(t)).find((x) => x.commitId === ref);
  if (!c) throw new UnknownCommitError(`No commit ${ref} on the server`);
  return { rootId: c.rootId, commitId: ref };
}

// ---------- Restore ----------

export interface RestoreResult {
  rootId: BlobId;
  files: number;
  bytes: number;
}

/** Write every file of a commit into `fs` (normally an empty folder). Every blob is authenticated and its ID checked. */
export async function restoreCommit(t: Transport, keys: VaultKeys, ref: string, fs: Fs, opts: { concurrency?: number } = {}): Promise<RestoreResult> {
  const { rootId } = await resolveRoot(t, ref);
  const { manifest } = await loadManifest(keys, rootId, (id) => t.getBlob(id), { concurrency: opts.concurrency ?? 4 });
  let bytes = 0;
  const entries = [...manifest];
  await pmap(entries, opts.concurrency ?? 4, async ([path, e]) => {
    const parts: Uint8Array[] = [];
    for (const id of e.b) {
      const o = await openBlob(keys, await t.getBlob(id), id);
      if (o.kind !== BlobKind.File) throw new BlobFormatError("expected a file blob");
      parts.push(o.plaintext);
    }
    const data = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let off = 0;
    for (const p of parts) (data.set(p, off), (off += p.length));
    bytes += data.length;
    await fs.write(path, data);
  });
  return { rootId, files: entries.length, bytes };
}

// ---------- Fsck ----------

export interface FsckProblem {
  id: BlobId;
  commit: string;
  path?: VaultPath;
  detail: string;
}

export interface FsckReport {
  ok: boolean;
  commits: number;
  /** Distinct blobs fetched and verified. */
  blobs: number;
  bytes: number;
  missing: FsckProblem[];
  corrupt: FsckProblem[];
}

/**
 * Walk every commit in the log, fetch every reachable blob, authenticate and decrypt it, and
 * check its ID. `shallow` only asks the server whether file data blobs exist.
 */
export async function fsck(t: Transport, keys: VaultKeys, opts: { shallow?: boolean; concurrency?: number; onProgress?: (done: number, total: number) => void } = {}): Promise<FsckReport> {
  const commits = await allCommits(t);
  const report: FsckReport = { ok: true, commits: commits.length, blobs: 0, bytes: 0, missing: [], corrupt: [] };
  const verdict = new Map<BlobId, "ok" | "missing" | "corrupt">();
  const check = async (id: BlobId, commit: string, kind: BlobKind, path?: VaultPath): Promise<Uint8Array | null> => {
    let bytes: Uint8Array;
    try {
      bytes = await t.getBlob(id);
    } catch (e) {
      if (e instanceof TransportError && e.status === 404) {
        if (verdict.get(id) !== "missing") report.missing.push({ id, commit, ...(path ? { path } : {}), detail: "not on the server" });
        verdict.set(id, "missing");
        return null;
      }
      throw e;
    }
    try {
      const o = await openBlob(keys, bytes, id);
      if (o.kind !== kind) throw new BlobFormatError(`expected kind ${kind}, found ${o.kind}`);
      verdict.set(id, "ok");
      report.blobs++;
      report.bytes += bytes.length;
      return bytes;
    } catch (e) {
      if (!(e instanceof BlobFormatError || e instanceof BlobTamperedError || e instanceof BlobIdMismatchError || e instanceof ManifestError)) throw e;
      verdict.set(id, "corrupt");
      report.corrupt.push({ id, commit, ...(path ? { path } : {}), detail: e.message });
      return null;
    }
  };
  const seenRoots = new Set<BlobId>();
  let done = 0;
  for (const c of commits) {
    opts.onProgress?.(done++, commits.length);
    if (seenRoots.has(c.rootId)) continue;
    seenRoots.add(c.rootId);
    const rootBytes = await check(c.rootId, c.commitId, BlobKind.Root);
    if (!rootBytes) continue;
    const root = await decodeRoot(keys, rootBytes, c.rootId);
    for (const [n, sid] of Object.entries(root.shards)) {
      let sbytes: Uint8Array | null = null;
      if (verdict.has(sid)) continue;
      sbytes = await check(sid, c.commitId, BlobKind.Shard);
      if (!sbytes) continue;
      const shard = await decodeShard(keys, sbytes, sid, Number(n));
      const ids = sortUnique(Object.values(shard.files).flatMap((e) => e.b));
      const refs = parseHeader(sbytes).refs;
      if (ids.join() !== refs.join()) {
        report.corrupt.push({ id: sid, commit: c.commitId, detail: "the shard's reference list does not match its files" });
      }
      const where = new Map<BlobId, VaultPath>();
      for (const [p, e] of Object.entries(shard.files)) for (const id of e.b) if (!where.has(id)) where.set(id, p);
      const todo = ids.filter((id) => !verdict.has(id));
      if (opts.shallow) {
        const miss = new Set(await t.missingBlobs(todo));
        for (const id of todo) {
          if (miss.has(id)) report.missing.push({ id, commit: c.commitId, path: where.get(id)!, detail: "not on the server" });
          verdict.set(id, miss.has(id) ? "missing" : "ok");
        }
      } else {
        await pmap(todo, opts.concurrency ?? 4, async (id) => void (await check(id, c.commitId, BlobKind.File, where.get(id))));
      }
    }
  }
  opts.onProgress?.(commits.length, commits.length);
  report.ok = report.missing.length === 0 && report.corrupt.length === 0;
  return report;
}


export interface FirstSyncPreview {
  /** Files on the server, after the skip list. */
  server: number;
  /** Files here, after the skip list. */
  here: number;
  /** On both sides with the same content. Nothing to do. */
  same: number;
  /** Only here: uploaded by a merge, moved to trash by "use the server copy". */
  onlyHere: number;
  /** Only on the server: downloaded either way. */
  onlyServer: number;
  /** On both sides with different content. */
  differ: number;
  /** Up to 20 of the files that differ, to show the person. */
  differPaths: VaultPath[];
}

/**
 * Before a first sync on a device that already has files: how many match, differ or exist on one side
 * only. Downloads the manifest but no file contents. Local files are hashed with the vault's ID key and
 * compared with the server's blob IDs, so "same" means byte-for-byte equal. Reads only.
 */
export async function previewFirstSync(t: Transport, keys: VaultKeys, config: VaultConfig, fs: Fs, opts: { concurrency?: number } = {}): Promise<FirstSyncPreview> {
  const head = await t.getHead();
  const remote = head.rootId ? (await loadManifest(keys, head.rootId, (id) => t.getBlob(id), { concurrency: opts.concurrency ?? 4 })).manifest : new Map();
  const local = (await fs.list()).map((p) => normalizePath(p)).filter((p) => !isSkipped(p));
  const localSet = new Set(local);
  let same = 0;
  let differ = 0;
  const differPaths: VaultPath[] = [];
  const both = local.filter((p) => remote.has(p));
  await pmap(both, opts.concurrency ?? 4, async (p) => {
    const r = remote.get(p)!;
    const st = await fs.stat(p);
    // Different sizes can't be the same file, so skip hashing those.
    const equal = st !== null && st.size === r.s && sameIds(await fileBlobIds(keys.idKey, await fs.read(p), config.chunkSize), r.b);
    if (equal) same++;
    else {
      differ++;
      if (differPaths.length < 20) differPaths.push(p);
    }
  });
  let onlyServer = 0;
  for (const p of remote.keys()) if (!isSkipped(p) && !localSet.has(p)) onlyServer++;
  differPaths.sort();
  return { server: [...remote.keys()].filter((p) => !isSkipped(p)).length, here: local.length, same, onlyHere: local.length - both.length, onlyServer, differ, differPaths };
}
