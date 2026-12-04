// Blob store. Blobs are per vault: <dataDir>/blobs/<vault>/<first 2 hex>/<id>. A blob never changes.

import { mkdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { isBlobId, parseHeader } from "@yase/core/src/format/header";
import { HttpError, all, get, relaxed, run, randomHex, type Ctx } from "./db";

export function blobPath(ctx: Ctx, vault: string, id: string): string {
  return join(ctx.dataDir, "blobs", vault, id.slice(0, 2), id);
}

export function hasBlob(ctx: Ctx, vault: string, id: string): boolean {
  return !!get(ctx, "SELECT 1 AS x FROM blobs WHERE vault=? AND id=?", vault, id);
}

/**
 * Store a blob. Returns true if created, false if it was already there.
 *
 * The file is written and fsynced off the event loop, so uploads in parallel overlap their
 * fsyncs. The row is inserted with `synchronous = NORMAL`: in WAL mode it becomes durable
 * with the next FULL transaction, and every commit is one. Losing a row in a crash before
 * that only makes the blob "missing" again, and the client uploads it again.
 */
export async function putBlob(ctx: Ctx, vault: string, id: string, bytes: Uint8Array): Promise<boolean> {
  if (!isBlobId(id)) throw new HttpError(400, "bad blob id");
  if (bytes.length > ctx.maxBlobBytes) throw new HttpError(413, "blob too large");
  let header;
  try {
    header = parseHeader(bytes);
  } catch (e) {
    throw new HttpError(400, `bad blob: ${(e as Error).message}`);
  }
  // The ID isn't in the blob. The URL is the ID, and clients bind it into the AEAD data, so a blob filed
  // under the wrong ID fails to decrypt. The server can't check that without keys.
  if (hasBlob(ctx, vault, id)) return false;

  const path = blobPath(ctx, vault, id);
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = join(path, "..", `.tmp-${randomHex(8)}`);
  const fh = await open(tmp, "w");
  try {
    await fh.writeFile(bytes);
    await fh.sync();
  } finally {
    await fh.close();
  }
  // From here to the insert there is no await, so no other PUT can interleave. The first
  // writer wins and an existing blob is never replaced.
  if (hasBlob(ctx, vault, id)) {
    unlinkSync(tmp);
    return false;
  }
  renameSync(tmp, path);
  relaxed(ctx, () => {
    run(ctx, "INSERT INTO blobs (vault, id, size, kind, created_at) VALUES (?,?,?,?,?)", vault, id, bytes.length, header.kind, ctx.clock());
    for (const r of header.refs) run(ctx, "INSERT OR IGNORE INTO refs (vault, parent, child) VALUES (?,?,?)", vault, id, r);
  });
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
