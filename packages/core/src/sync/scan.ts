// Step 3: list local files, hash the ones that changed since the last scan.

import { fileBlobIds } from "../crypto/chunk";
import { compareCodePoints } from "../bytes";
import { isSafePath, isSkipped, normalizePath } from "../paths";
import type { FileEntry, VaultPath } from "../types";
import { dict } from "./state";
import type { ScanCacheState, SyncContext } from "./types";
import { pmap } from "./util";

export interface LocalFile extends FileEntry {
  /** The name on disk (may differ from the NFC path). */
  raw: string;
}

export interface LocalScan {
  files: Map<VaultPath, LocalFile>;
  /** Local files above the size limit. They stay where they are and are not synced. */
  oversize: Set<VaultPath>;
  /** Paths under `.trash/yase/`. */
  trash: string[];
  warnings: string[];
  hashed: number;
  cache: ScanCacheState;
  cacheChanged: boolean;
}

export const GIB = 1024 * 1024 * 1024;

export async function scanLocal(ctx: SyncContext, cache: ScanCacheState, full: boolean): Promise<LocalScan> {
  const out: LocalScan = { files: new Map(), oversize: new Set(), trash: [], warnings: [], hashed: 0, cache: { v: 1, files: dict() }, cacheChanged: false };
  const maxBytes = ctx.maxFileBytes ?? GIB;
  const listed = await ctx.fs.list();
  const sorted = [...listed].sort(compareCodePoints);
  const todo: { path: VaultPath; raw: string; size: number; mtime: number }[] = [];
  const seen = new Set<VaultPath>();
  for (const raw of sorted) {
    const path = normalizePath(raw);
    if (path.startsWith(".trash/yase/")) out.trash.push(raw);
    if (isSkipped(path) || ctx.skip?.(path)) continue;
    if (!isSafePath(path)) {
      out.warnings.push(`Skipped "${raw}": the name cannot be synced.`);
      continue;
    }
    if (seen.has(path)) {
      out.warnings.push(`Skipped "${raw}": another file has the same name in Unicode normal form.`);
      continue;
    }
    seen.add(path);
    const st = await ctx.fs.stat(raw);
    if (!st) continue; // vanished since the listing
    if (st.size > maxBytes) {
      out.oversize.add(path);
      out.warnings.push(`Skipped "${path}": larger than ${Math.round(maxBytes / GIB)} GiB (not deleted on the server).`);
      continue;
    }
    const c = full ? undefined : cache.files[path];
    if (c && c.s === st.size && c.m === st.mtime) {
      out.files.set(path, { b: c.b, s: st.size, m: st.mtime, raw });
      out.cache.files[path] = c;
    } else todo.push({ path, raw, size: st.size, mtime: st.mtime });
  }
  await pmap(todo, ctx.concurrency ?? 4, async (t) => {
    const data = await ctx.fs.read(t.raw);
    const b = await fileBlobIds(ctx.keys.idKey, data, ctx.config.chunkSize);
    // The size and mtime are from before the read. An edit during the read shows up as a change next time.
    out.files.set(t.path, { b, s: data.length, m: t.mtime, raw: t.raw });
    if (data.length === t.size) out.cache.files[t.path] = { s: t.size, m: t.mtime, b };
  });
  out.hashed = todo.length;
  out.cacheChanged = todo.length > 0 || Object.keys(cache.files).length !== Object.keys(out.cache.files).length;
  return out;
}
