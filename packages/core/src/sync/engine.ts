// The sync engine. Implements docs/SYNC.md step by step. Every step is safe to stop and run again.

import { systemRandom, type RandomBytes } from "../bytes";
import { openBlob, sealBlob } from "../crypto/blob";
import { chunkFile, fileBlobIds } from "../crypto/chunk";
import { BlobFormatError } from "../errors";
import { toHex } from "../format/header";
import { encodeRoot, encodeShard, groupByShard, loadManifest } from "../manifest";
import { BlobKind, TransportError, type BlobId, type CommitId, type FileEntry, type Head, type Manifest, type RootDoc, type Transport, type VaultPath } from "../types";
import { applyWrites, expireTrash, type ApplyResult } from "./apply";
import { BlobLostError, FileChangedError, MassChangeError, SyncRetryError } from "./errors";
import { makePlan, type Plan, type PlanEnv } from "./plan";
import { scanLocal, type LocalScan } from "./scan";
import { dictToManifest, manifestToDict, parseBase, parsePending, parseScanCache } from "./state";
import type { BaseState, PendingState, PlannedWrite, SyncContext, SyncOptions, SyncPhase, SyncResult, SyncStatus } from "./types";
import { defaultSleep, pmap, sameIds, withRetry } from "./util";

const MAX_RETRY_422 = 3;

interface Run {
  res: SyncResult;
  net: Transport;
  opts: SyncOptions;
  /** Downloaded chunks kept for this attempt (merges). */
  chunks: Map<BlobId, Uint8Array>;
  /** Chunks of merged files that are not on the server yet. */
  inline: Map<BlobId, Uint8Array>;
  trashFiles: string[];
}

type DataSource = { kind: "inline"; data: Uint8Array } | { kind: "file"; raw: string; ids: BlobId[]; index: number };

const emptyResult = (): SyncResult => ({
  commitId: null, baseCommitId: null,
  uploaded: { files: 0, blobs: 0, bytes: 0 }, downloaded: { files: 0, blobs: 0, bytes: 0 },
  conflicts: [], warnings: [], changedSettings: false, written: 0, deleted: 0, requests: 0, hashed: 0,
});

function manifestsEqual(a: Manifest, b: Manifest): boolean {
  if (a.size !== b.size) return false;
  for (const [p, e] of a) {
    const o = b.get(p);
    if (!o || !sameIds(e.b, o.b)) return false;
  }
  return true;
}

const sameEntryMaps = (a: Map<VaultPath, FileEntry>, b: Map<VaultPath, FileEntry>) => {
  if (a.size !== b.size) return false;
  for (const [p, e] of a) {
    const o = b.get(p);
    if (!o || o.s !== e.s || o.m !== e.m || !sameIds(o.b, e.b)) return false;
  }
  return true;
};

export class SyncEngine {
  private running = false;

  constructor(private readonly ctx: SyncContext) {}

  async sync(opts: SyncOptions = {}): Promise<SyncResult> {
    if (this.running) throw new Error("A sync is already running");
    this.running = true;
    try {
      return await this.run(opts);
    } finally {
      this.running = false;
    }
  }

  /** What a sync would find, without changing anything but the scan cache. */
  async status(opts: { full?: boolean } = {}): Promise<SyncStatus> {
    const { ctx } = this;
    const head = await ctx.transport.getHead();
    const base = parseBase(await ctx.state.read("base"));
    const pending = parsePending(await ctx.state.read("pending")) !== null;
    const scan = await scanLocal(ctx, parseScanCache(await ctx.state.read("scan-cache")), !!opts.full);
    if (scan.cacheChanged) await ctx.state.write("scan-cache", scan.cache);
    const notLocal = new Set(base?.notLocal ?? []);
    const B = base ? dictToManifest(base.files) : new Map();
    const local = { added: [] as VaultPath[], changed: [] as VaultPath[], deleted: [] as VaultPath[] };
    for (const [p, l] of scan.files) {
      const b = notLocal.has(p) ? undefined : B.get(p);
      if (!b) local.added.push(p);
      else if (!sameIds(b.b, l.b)) local.changed.push(p);
    }
    for (const p of B.keys()) if (!notLocal.has(p) && !scan.files.has(p) && !scan.oversize.has(p)) local.deleted.push(p);
    return {
      baseCommitId: base?.commitId ?? null, headCommitId: head.commitId, behind: head.commitId !== (base?.commitId ?? null),
      pending, local, notLocal: [...notLocal].sort(),
    };
  }

  private phase(p: SyncPhase): void {
    this.ctx.onEvent?.({ type: "phase", phase: p });
  }

  private warn(run: Run, message: string): void {
    if (run.res.warnings.includes(message)) return;
    run.res.warnings.push(message);
    this.ctx.onEvent?.({ type: "warning", message });
  }

  private makeNet(res: SyncResult): Transport {
    const t = this.ctx.transport;
    const sleep = this.ctx.sleep ?? defaultSleep;
    const w = <T>(f: () => Promise<T>) => withRetry(() => (res.requests++, f()), sleep);
    return {
      getConfig: () => w(() => t.getConfig()),
      putConfig: (v, c) => w(() => t.putConfig(v, c)),
      getHead: () => w(() => t.getHead()),
      missingBlobs: (ids) => w(() => t.missingBlobs(ids)),
      putBlob: (id, d) => w(() => t.putBlob(id, d)),
      getBlob: (id) => w(() => t.getBlob(id)),
      commit: (e, c, r) => w(() => t.commit(e, c, r)),
      log: (o) => w(() => t.log(o)),
      ack: (c) => w(() => t.ack(c)),
      status: () => w(() => t.status()),
      devices: () => w(() => t.devices()),
      createInvite: (n) => w(() => t.createInvite(n)),
    };
  }

  private async run(opts: SyncOptions): Promise<SyncResult> {
    const res = emptyResult();
    const run: Run = { res, net: this.makeNet(res), opts, chunks: new Map(), inline: new Map(), trashFiles: [] };
    const max = this.ctx.maxAttempts ?? 5;
    this.phase("recover");
    await this.recover(run);
    let head: Head | null = null;
    let done = false;
    for (let attempt = 1; attempt <= max && !done; attempt++) {
      try {
        const retry = await this.attempt(run, head);
        if (retry) head = retry;
        else done = true;
      } catch (e) {
        if (!(e instanceof FileChangedError)) throw e;
        head = null; // a file changed under us: scan again
      }
      run.chunks.clear();
      run.inline.clear();
    }
    if (!done) throw new SyncRetryError(`Gave up after ${max} tries because the server or local files kept changing. Run sync again.`);
    this.phase("finish");
    if (run.trashFiles.length) await expireTrash(this.ctx, run.trashFiles);
    await this.ack(run);
    return res;
  }

  // ---------- Step 1: recover ----------

  private async recover(run: Run): Promise<void> {
    const pending = parsePending(await this.ctx.state.read("pending"));
    if (!pending) return;
    if (pending.kind === "commit" && !(await this.commitExists(run, pending))) {
      await this.ctx.state.delete("pending");
      return;
    }
    const rawMap = new Map<string, string>();
    for (const raw of await this.ctx.fs.list()) rawMap.set(raw.normalize("NFC"), raw);
    await this.finishPending(run, pending, (p) => rawMap.get(p) ?? p);
  }

  private async commitExists(run: Run, pending: PendingState): Promise<boolean> {
    const id = pending.commitId!;
    const head = await run.net.getHead();
    if (head.commitId === id) return true;
    let before: CommitId | undefined;
    for (;;) {
      const page = await run.net.log(before ? { before, limit: 100 } : { limit: 100 });
      for (const c of page) {
        if (c.commitId === id) return true;
        if (c.commitId === pending.parent) return false; // reached the parent: ours would be above it
      }
      if (page.length < 100) return false;
      before = page[page.length - 1]!.commitId;
    }
  }

  // ---------- Steps 2 to 9 ----------

  /** Returns the head to retry with after a lost compare-and-swap, or null when done. */
  private async attempt(run: Run, known: Head | null): Promise<Head | null> {
    const { ctx, } = this;
    const { net, res, opts } = run;
    this.phase("head");
    const head = known ?? (await net.getHead());
    const base = parseBase(await ctx.state.read("base"));

    this.phase("scan");
    const cache = parseScanCache(await ctx.state.read("scan-cache"));
    const scan = await scanLocal(ctx, cache, !!opts.full);
    if (scan.cacheChanged) await ctx.state.write("scan-cache", scan.cache);
    res.hashed += scan.hashed;
    run.trashFiles = scan.trash;
    for (const w of scan.warnings) this.warn(run, w);

    this.phase("load");
    const B: Manifest = base ? dictToManifest(base.files) : new Map();
    let R: Manifest;
    let remoteShards: Record<string, BlobId>;
    if (base && head.commitId === base.commitId) {
      R = B;
      remoteShards = base.shards;
    } else if (head.rootId === null) {
      R = new Map();
      remoteShards = {};
    } else {
      const reuse = base ? { root: { v: 1, parent: null, device: "", time: 0, shards: base.shards } as RootDoc, manifest: B } : undefined;
      const lm = await loadManifest(ctx.keys, head.rootId, (id) => net.getBlob(id), { ...(reuse ? { reuse } : {}), concurrency: ctx.concurrency ?? 4 });
      R = lm.manifest;
      remoteShards = lm.root.shards;
    }

    this.phase("merge");
    const env: PlanEnv = {
      ctx,
      getFile: (e) => this.getFile(run, e, true),
      readLocal: async (path, l) => {
        const data = await ctx.fs.read(l.raw);
        if (!sameIds(await fileBlobIds(ctx.keys.idKey, data, ctx.config.chunkSize), l.b)) throw new FileChangedError(`${path} changed during the sync`);
        return data;
      },
      inline: run.inline,
    };
    const takeServer = !base && opts.first === "server" && head.commitId !== null;
    const plan = await makePlan(env, { B, baseNotLocal: new Set(base?.notLocal ?? []), R, L: scan.files, oversize: scan.oversize, takeServer });
    for (const w of plan.warnings) this.warn(run, w);

    this.guard(plan, scan, takeServer, opts);
    const rawOf = (p: VaultPath) => scan.files.get(p)?.raw ?? p;

    if (manifestsEqual(plan.next, R)) {
      // Nothing to commit. Adopt the head as the new base.
      const newBase = this.makeBase(head.commitId, head.rootId, remoteShards, plan);
      if (plan.writes.length === 0) {
        if (!base || base.commitId !== newBase.commitId || !sameIds(base.notLocal, newBase.notLocal) || !manifestsEqual(B, plan.next)) {
          await ctx.state.write("base", newBase);
        }
        res.baseCommitId = newBase.commitId;
        return null;
      }
      const pending: PendingState = { v: 1, kind: "pull", commitId: head.commitId, parent: null, newBase, writes: plan.writes, conflicts: plan.conflicts };
      await ctx.state.write("pending", pending);
      await this.finishPending(run, pending, rawOf);
      return null;
    }

    // Step 7: upload.
    this.phase("upload");
    const random: RandomBytes = ctx.random ?? systemRandom;
    const remoteGroups = groupByShard(ctx.keys.shardKey, R);
    const shardIds = new Map<number, BlobId>();
    const docs = new Map<BlobId, Uint8Array>();
    for (const [n, files] of groupByShard(ctx.keys.shardKey, plan.next)) {
      const rg = remoteGroups.get(n);
      const rid = remoteShards[String(n)];
      if (rg && rid && sameEntryMaps(rg, files)) shardIds.set(n, rid);
      else {
        const s = await encodeShard(ctx.keys, files, random);
        shardIds.set(n, s.id);
        docs.set(s.id, s.bytes);
      }
    }
    const root = await encodeRoot(ctx.keys, { parent: head.commitId, device: ctx.device, time: ctx.clock() }, shardIds, random);
    docs.set(root.id, root.bytes);

    const sources = new Map<BlobId, DataSource>();
    let changedFiles = 0;
    for (const [p, e] of plan.next) {
      const r = R.get(p);
      if (r && sameIds(r.b, e.b)) continue;
      const l = scan.files.get(p);
      let counted = false;
      e.b.forEach((id, index) => {
        if (sources.has(id)) return;
        const inl = run.inline.get(id);
        if (inl) sources.set(id, { kind: "inline", data: inl });
        else if (l && sameIds(l.b, e.b)) sources.set(id, { kind: "file", raw: l.raw, ids: l.b, index });
        else return;
        if (!counted) (counted = true), changedFiles++;
      });
    }
    const missing = new Set(await net.missingBlobs([...sources.keys(), ...docs.keys()]));
    await this.uploadBlobs(run, sources, docs, root.id, missing);
    res.uploaded.files += changedFiles;

    // Steps 8 and 9: pending, then compare-and-swap.
    const commitId = toHex(random(16));
    const newBase = this.makeBase(commitId, root.id, root.root.shards, plan);
    const pending: PendingState = { v: 1, kind: "commit", commitId, parent: head.commitId, newBase, writes: plan.writes, conflicts: plan.conflicts };
    await ctx.state.write("pending", pending);
    this.phase("commit");
    for (let tries = 0; ; tries++) {
      const r = await net.commit(head.commitId, commitId, root.id);
      if (r.ok) break;
      if (r.reason === "conflict") {
        await ctx.state.delete("pending");
        return r.head;
      }
      if (tries >= MAX_RETRY_422) throw new BlobLostError(`The server still lacks ${r.missing.length} blobs after re-uploading`);
      await this.uploadBlobs(run, sources, docs, root.id, new Set(r.missing));
    }
    res.commitId = commitId;
    await this.finishPending(run, pending, rawOf);
    return null;
  }

  private makeBase(commitId: CommitId | null, rootId: BlobId | null, shards: Record<string, BlobId>, plan: Plan): BaseState {
    return { v: 1, commitId, rootId, shards: { ...shards }, files: manifestToDict(plan.next), notLocal: [...new Set(plan.notLocal)].sort() };
  }

  /** Step 6. Stop when local deletes and overwrites would be many: over 50, or 5 or more and over 10% of local files. */
  private guard(plan: Plan, scan: LocalScan, takeServer: boolean, opts: SyncOptions): void {
    if (opts.allowMassChange || takeServer) return;
    let deletes = 0;
    let overwrites = 0;
    for (const w of plan.writes) {
      if (w.expect === null) continue;
      if (w.entry === null) deletes++;
      else overwrites++;
    }
    const n = deletes + overwrites;
    const total = scan.files.size;
    if (n > 50 || (n >= 5 && n > 0.1 * total)) throw new MassChangeError(deletes, overwrites, total);
  }

  private async uploadBlobs(run: Run, sources: Map<BlobId, DataSource>, docs: Map<BlobId, Uint8Array>, rootId: BlobId, missing: ReadonlySet<BlobId>): Promise<void> {
    const { ctx, } = this;
    const { net, res } = run;
    const random = ctx.random ?? systemRandom;
    const todo = [...missing];
    const byFile = new Map<string, { ids: BlobId[]; wanted: Map<number, BlobId> }>();
    let total = 0;
    const put = async (id: BlobId, bytes: Uint8Array) => {
      await net.putBlob(id, bytes);
      res.uploaded.blobs++;
      res.uploaded.bytes += bytes.length;
      ctx.onEvent?.({ type: "progress", phase: "upload", done: res.uploaded.blobs, total, bytes: res.uploaded.bytes });
    };
    const inline: [BlobId, Uint8Array][] = [];
    for (const id of todo) {
      const s = sources.get(id);
      if (s?.kind === "inline") inline.push([id, s.data]);
      else if (s?.kind === "file") {
        let f = byFile.get(s.raw);
        if (!f) byFile.set(s.raw, (f = { ids: s.ids, wanted: new Map() }));
        f.wanted.set(s.index, id);
      } else if (!docs.has(id)) throw new BlobLostError(`The server lost blob ${id}, and this device has no copy.`);
    }
    total = inline.length + [...byFile.values()].reduce((n, f) => n + f.wanted.size, 0) + todo.filter((id) => docs.has(id)).length;
    await pmap(inline, ctx.concurrency ?? 4, async ([id, data]) => {
      const sealed = await sealBlob(ctx.keys, BlobKind.File, data, [], random);
      if (sealed.id !== id) throw new BlobFormatError("merged chunk ID mismatch");
      await put(id, sealed.bytes);
    });
    await pmap([...byFile], ctx.concurrency ?? 4, async ([raw, f]) => {
      const data = await ctx.fs.read(raw);
      const chunks = chunkFile(data, ctx.config.chunkSize);
      // The whole file must still be what we scanned, or the manifest would point at the wrong blobs.
      if (!sameIds(await fileBlobIds(ctx.keys.idKey, data, ctx.config.chunkSize), f.ids)) throw new FileChangedError(`${raw} changed during the sync`);
      for (const [index, id] of f.wanted) {
        const sealed = await sealBlob(ctx.keys, BlobKind.File, chunks[index]!, [], random);
        if (sealed.id !== id) throw new FileChangedError(`${raw} changed during the sync`);
        await put(id, sealed.bytes);
      }
    });
    // Shards, then the root (the root references the shards).
    const docIds = todo.filter((id) => docs.has(id));
    await pmap(docIds.filter((id) => id !== rootId), ctx.concurrency ?? 4, (id) => put(id, docs.get(id)!));
    if (docIds.includes(rootId)) await put(rootId, docs.get(rootId)!);
  }

  // ---------- Steps 10 and 11 ----------

  private async finishPending(run: Run, pending: PendingState, rawOf: (p: VaultPath) => string): Promise<void> {
    const { ctx } = this;
    this.phase("apply");
    let ar: ApplyResult = { failed: [], written: 0, deleted: 0, conflicts: [], changed: [], warnings: [] };
    if (pending.writes.length) {
      await this.invalidateCache(pending.writes);
      ar = await applyWrites(
        ctx, pending.writes, rawOf, (e) => this.getFile(run, e, false),
        (done, total, bytes) => ctx.onEvent?.({ type: "progress", phase: "apply", done, total, bytes }),
      );
    }
    const { res } = run;
    res.written += ar.written;
    res.deleted += ar.deleted;
    res.downloaded.files += ar.written;
    for (const c of [...pending.conflicts, ...ar.conflicts]) if (!res.conflicts.includes(c)) res.conflicts.push(c);
    for (const w of ar.warnings) this.warn(run, w);
    if (ar.changed.some((p) => p.startsWith(".obsidian/"))) res.changedSettings = true;
    const base: BaseState = { ...pending.newBase, notLocal: [...new Set([...pending.newBase.notLocal, ...ar.failed])].sort() };
    await ctx.state.write("base", base);
    await ctx.state.delete("pending");
    res.baseCommitId = base.commitId;
  }

  private async invalidateCache(writes: readonly PlannedWrite[]): Promise<void> {
    const cache = parseScanCache(await this.ctx.state.read("scan-cache"));
    let changed = false;
    for (const w of writes) if (w.path in cache.files) (delete cache.files[w.path], (changed = true));
    if (changed) await this.ctx.state.write("scan-cache", cache);
  }

  private async ack(run: Run): Promise<void> {
    const id = run.res.baseCommitId ?? parseBase(await this.ctx.state.read("base"))?.commitId ?? null;
    if (!id) return;
    const done = (await this.ctx.state.read("ack")) as { commitId?: string } | null;
    if (done?.commitId === id) return;
    try {
      await run.net.ack(id);
    } catch (e) {
      // The sync itself is complete. The server learns our base on the next run.
      if (!(e instanceof TransportError)) throw e;
      this.warn(run, `Could not tell the server which commit this device has (${e.message}). It will try again next time.`);
      return;
    }
    await this.ctx.state.write("ack", { v: 1, commitId: id });
  }

  /** Download and decrypt a file's chunks. `keep` caches them for this run (merges). */
  private async getFile(run: Run, entry: FileEntry, keep: boolean): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for (const id of entry.b) {
      let c = run.inline.get(id) ?? run.chunks.get(id);
      if (!c) {
        const bytes = await run.net.getBlob(id);
        const o = await openBlob(this.ctx.keys, bytes, id);
        if (o.kind !== BlobKind.File) throw new BlobFormatError("expected a file blob");
        c = o.plaintext;
        run.res.downloaded.blobs++;
        run.res.downloaded.bytes += bytes.length;
        if (keep) run.chunks.set(id, c);
      }
      parts.push(c);
    }
    if (parts.length === 1) return parts[0]!;
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) (out.set(p, o), (o += p.length));
    return out;
  }
}
