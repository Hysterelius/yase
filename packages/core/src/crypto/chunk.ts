import { BlobKind, type BlobId } from "../types";
import { blobId } from "./blob";

/** Split into pieces of exactly `chunkSize` bytes (last may be shorter). Views, no copies. Empty file gives []. */
export function chunkFile(data: Uint8Array, chunkSize: number): Uint8Array[] {
  if (!Number.isInteger(chunkSize) || chunkSize < 1) throw new RangeError("chunkSize must be a positive integer");
  const out: Uint8Array[] = [];
  for (let o = 0; o < data.length; o += chunkSize) out.push(data.subarray(o, Math.min(data.length, o + chunkSize)));
  return out;
}

/** Data blob IDs for a file, without encrypting. This is what a scan stores. */
export async function fileBlobIds(idKey: Uint8Array, data: Uint8Array, chunkSize: number): Promise<BlobId[]> {
  const out: BlobId[] = [];
  for (const c of chunkFile(data, chunkSize)) out.push(await blobId(idKey, BlobKind.File, c));
  return out;
}
