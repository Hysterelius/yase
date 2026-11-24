// Blob store. Blobs are per vault: <dataDir>/blobs/<vault>/<first 2 hex>/<id>. A blob never changes.

import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isBlobId, parseHeader } from "@yase/core";
import { HttpError, all, get, run, randomHex, type Ctx } from "./db";

export function blobPath(ctx: Ctx, vault: string, id: string): string {
  return join(ctx.dataDir, "blobs", vault, id.slice(0, 2), id);
}

export function hasBlob(ctx: Ctx, vault: string, id: string): boolean {
  return !!get(ctx, "SELECT 1 AS x FROM blobs WHERE vault=? AND id=?", vault, id);
}

/** Store a blob. Returns true if created, false if it was already there. */
export function putBlob(ctx: Ctx, vault: string, id: string, bytes: Uint8Array): boolean {
  if (!isBlobId(id)) throw new HttpError(400, "bad blob id");
  if (bytes.length > ctx.maxBlobBytes) throw new HttpError(413, "blob too large");
  let header;
  try {
    header = parseHeader(bytes);
  } catch (e) {
    throw new HttpError(400, `bad blob: ${(e as Error).message}`);
  }
  if (header.id !== id) throw new HttpError(400, "blob id does not match header");
  if (hasBlob(ctx, vault, id)) return false;

  const path = blobPath(ctx, vault, id);
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = join(path, "..", `.tmp-${randomHex(8)}`);
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // From here to the insert there is no await, so no other PUT can interleave. The first
  // writer wins and an existing blob is never replaced.
  if (hasBlob(ctx, vault, id)) {
    unlinkSync(tmp);
    return false;
  }
  renameSync(tmp, path);
  ctx.db.transaction(() => {
    run(ctx, "INSERT INTO blobs (vault, id, size, kind, created_at) VALUES (?,?,?,?,?)", vault, id, bytes.length, header.kind, ctx.clock());
    for (const r of header.refs) run(ctx, "INSERT OR IGNORE INTO refs (vault, parent, child) VALUES (?,?,?)", vault, id, r);
  })();
  return true;
}

export function missingBlobs(ctx: Ctx, vault: string, ids: string[]): string[] {
  const have = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const q = chunk.map(() => "?").join(",");
    for (const r of all<{ id: string }>(ctx, `SELECT id FROM blobs WHERE vault=? AND id IN (${q})`, vault, ...chunk)) have.add(r.id);
  }
  return [...new Set(ids)].filter((id) => !have.has(id));
}

export function removeBlobFile(ctx: Ctx, vault: string, id: string): void {
  rmSync(blobPath(ctx, vault, id), { force: true });
}
