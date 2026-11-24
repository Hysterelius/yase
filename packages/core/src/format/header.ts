// Key-less blob header parsing. Used by the server and by the client. See docs/FORMAT.md.

import { BlobKind, type BlobId } from "../types";

export const MAGIC = new Uint8Array([0x59, 0x41, 0x53, 0x31]); // "YAS1"
/** Cipher byte 1 = AES-256-GCM with a random 12-byte nonce. */
export const CIPHER_AES_GCM = 1;
export const NONCE_LEN = 12;
export const TAG_LEN = 16;
/** Hard upper bound on refs in one blob (a shard of a very large vault). */
export const MAX_REFS = 1_000_000;

export interface BlobHeader {
  kind: BlobKind;
  cipher: number;
  id: BlobId;
  refs: BlobId[];
  /** Byte length of the header (the AEAD associated data). */
  headerLen: number;
}

const HEX = "0123456789abcdef";

export function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += HEX[b >> 4]! + HEX[b & 15]!;
  return s;
}

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) throw new Error("bad hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function isBlobId(s: string): boolean {
  return /^[0-9a-f]{64}$/.test(s);
}

export function isCommitId(s: string): boolean {
  return /^[0-9a-f]{32}$/.test(s);
}

/** Build the header bytes. `refs` must already be sorted and unique. */
export function buildHeader(kind: BlobKind, id: BlobId, refs: readonly BlobId[]): Uint8Array {
  const out = new Uint8Array(44 + 32 * refs.length);
  out.set(MAGIC, 0);
  out[4] = kind;
  out[5] = CIPHER_AES_GCM;
  out.set(fromHex(id), 8);
  new DataView(out.buffer).setUint32(40, refs.length, false);
  refs.forEach((r, i) => out.set(fromHex(r), 44 + 32 * i));
  return out;
}

/** Parse and validate a blob header. Throws on anything malformed. Does not decrypt. */
export function parseHeader(blob: Uint8Array): BlobHeader {
  if (blob.length < 44 + NONCE_LEN + TAG_LEN) throw new Error("blob too short");
  for (let i = 0; i < 4; i++) if (blob[i] !== MAGIC[i]) throw new Error("bad magic");
  const kind = blob[4]!;
  if (kind !== BlobKind.File && kind !== BlobKind.Shard && kind !== BlobKind.Root) throw new Error("bad kind");
  const cipher = blob[5]!;
  if (cipher !== CIPHER_AES_GCM) throw new Error("bad cipher");
  if (blob[6] !== 0 || blob[7] !== 0) throw new Error("bad reserved bytes");
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const n = view.getUint32(40, false);
  if (n > MAX_REFS) throw new Error("too many refs");
  if (kind === BlobKind.File && n !== 0) throw new Error("file blobs have no refs");
  const headerLen = 44 + 32 * n;
  if (blob.length < headerLen + NONCE_LEN + TAG_LEN) throw new Error("blob too short");
  const id = toHex(blob.subarray(8, 40));
  const refs: BlobId[] = [];
  for (let i = 0; i < n; i++) refs.push(toHex(blob.subarray(44 + 32 * i, 76 + 32 * i)));
  for (let i = 1; i < refs.length; i++) if (refs[i - 1]! >= refs[i]!) throw new Error("refs not sorted and unique");
  return { kind, cipher, id, refs, headerLen };
}
