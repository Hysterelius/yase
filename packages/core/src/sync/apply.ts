// Step 10: apply planned local writes, and the local trash.

import { bytesEqual, compareCodePoints } from "../bytes";
import { fileBlobIds } from "../crypto/chunk";
import { conflictName, splitPath } from "../paths";
import type { FileEntry, VaultPath } from "../types";
import { FsError } from "./errors";
import type { PlannedWrite, SyncContext } from "./types";
import { dateStamp, pmap, sameIds } from "./util";

export const TRASH_ROOT = ".trash/yase";
export const TRASH_DAYS = 30;
const DAY = 86_400_000;

export interface ApplyResult {
  /** Paths that could not be written (bad name for this file system). They go to `notLocal`. */
  failed: VaultPath[];
  written: number;
  deleted: number;
  conflicts: VaultPath[];
  /** Paths actually changed on disk. */
  changed: VaultPath[];
  warnings: string[];
}

/** Copy `data` into the local trash. The same content at the same trash path is stored once; other content gets a numbered name. */
export async function trashCopy(ctx: SyncContext, path: VaultPath, data: Uint8Array): Promise<void> {
  const base = `${TRASH_ROOT}/${dateStamp(new Date(ctx.clock()))}/${path}`;
  const { dir, stem, ext } = splitPath(base);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${dir}${stem} (${n})${ext}`;
    const st = await ctx.fs.stat(candidate);
    if (!st) {
      await ctx.fs.write(candidate, data);
      return;
    }
    if (st.size === data.length && bytesEqual(await ctx.fs.read(candidate), data)) return;
  }
}

/** Remove trash folders older than 30 days, by the date in the folder name. */
export async function expireTrash(ctx: SyncContext, trashFiles: readonly string[]): Promise<number> {
  const cutoff = dateStamp(new Date(ctx.clock() - TRASH_DAYS * DAY));
  let removed = 0;
  for (const f of trashFiles) {
    const m = /^\.trash\/yase\/(\d{4}-\d{2}-\d{2})\//.exec(f);
    if (m && m[1]! < cutoff) {
      await ctx.fs.remove(f);
      removed++;
    }
  }
  return removed;
}

async function freeConflictName(ctx: SyncContext, path: VaultPath): Promise<VaultPath> {
  const tried = new Set<string>();
  for (;;) {
    const c = conflictName(path, { date: new Date(ctx.clock()), device: ctx.device, taken: (x) => tried.has(x) });
    if (!(await ctx.fs.stat(c))) return c;
    tried.add(c);
  }
}

/**
 * Apply each write if the file still has the content it had at scan time, or already has the
 * target content (a rerun after a crash). If the file changed meanwhile, the incoming version
 * becomes a conflict copy. A delete of a file that changed is skipped: the edit stays and is
 * uploaded next time.
 */
export async function applyWrites(
  ctx: SyncContext,
  writes: readonly PlannedWrite[],
  rawOf: (path: VaultPath) => string,
  getFile: (entry: FileEntry) => Promise<Uint8Array>,
  progress: (done: number, total: number, bytes: number) => void,
): Promise<ApplyResult> {
  const out: ApplyResult = { failed: [], written: 0, deleted: 0, conflicts: [], changed: [], warnings: [] };
  const ordered = [...writes].sort((a, b) => compareCodePoints(a.path, b.path));
  let done = 0;
  let bytes = 0;
  // Writes touch different paths, so they can run side by side.
  await pmap(ordered, ctx.concurrency ?? 4, async (w) => {
    progress(done, ordered.length, bytes);
    await applyOne(w);
    done++;
  });
  progress(done, ordered.length, bytes);
  return out;

  async function applyOne(w: PlannedWrite): Promise<void> {
    const raw = rawOf(w.path);
    const st = await ctx.fs.stat(raw);
    let cur: Uint8Array | null = null;
    let curIds: string[] | null = null;
    if (st) {
      cur = await ctx.fs.read(raw);
      curIds = await fileBlobIds(ctx.keys.idKey, cur, ctx.config.chunkSize);
    }
    const target = w.entry;
    if (target ? sameIds(curIds, target.b) : curIds === null) return; // already done
    let dest = raw;
    if (!sameIds(curIds, w.expect)) {
      if (!target) {
        out.warnings.push(`Kept "${w.path}": it changed while syncing, so it was not deleted.`);
        return;
      }
      dest = await freeConflictName(ctx, w.path);
      out.conflicts.push(dest);
      out.warnings.push(`"${w.path}" changed while syncing. The incoming version is saved as "${dest}".`);
      cur = null;
    }
    try {
      if (target) {
        const data = await getFile(target);
        bytes += data.length;
        if (cur) await trashCopy(ctx, w.path, cur);
        await ctx.fs.write(dest, data);
        out.written++;
      } else {
        await trashCopy(ctx, w.path, cur!);
        await ctx.fs.remove(raw);
        out.deleted++;
      }
      out.changed.push(dest === raw ? w.path : dest);
    } catch (e) {
      if (!(e instanceof FsError)) throw e;
      out.failed.push(w.path);
      out.warnings.push(`Could not write "${w.path}": ${e.message}. It stays on the server.`);
    }
  }
}
