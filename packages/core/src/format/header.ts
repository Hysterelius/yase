// Key-less blob header parsing. Used by the server and by the client. See docs/FORMAT.md.

import { BlobKind, type BlobId } from "../types";

/** First byte of every blob: "Y". */
export const MAGIC = 0x59;
/** Second byte: the format version. */
export const FORMAT_BYTE = 1;
/** Cipher byte 1 = AES-256-GCM under a per-blob key (see docs/FORMAT.md, "Encryption"). */
export const CIPHER_AES_GCM = 1;
/** Shard and root blobs carry a random nonce. File blobs don't need one: see docs/FORMAT.md. */
export const NONCE_LEN = 12;
export const TAG_LEN = 16;
/** Hard upper bound on refs in one blob (a shard of a very large vault). */
export const MAX_REFS = 1_000_000;
/** A root points to at most one blob per shard number. */
export const MAX_ROOT_REFS = 256;

export interface BlobHeader {
  kind: BlobKind;
  cipher: number;
  refs: BlobId[];
  /** Byte length of the header. The AEAD associated data is the header followed by the 32-byte blob ID. */
  headerLen: number;
  /** Byte length of the nonce after the header: 12 for shards and roots, 0 for file data. */
  nonceLen: number;
}

/** Nonce bytes stored after the header for this kind. */
export const nonceLenOf = (kind: BlobKind): number => (kind === BlobKind.File ? 0 : NONCE_LEN);

/** Unsigned LEB128: 7 bits a byte, low bits first, high bit set on every byte but the last. */
export function encodeVarint(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("varint must be a non-negative safe integer");
  const out: number[] = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return new Uint8Array(out);
}

/** Read a minimal unsigned LEB128 of at most `maxBytes` bytes. Returns the value and its length. */
export function decodeVarint(b: Uint8Array, offset: number, maxBytes = 4): { value: number; length: number } {
  let value = 0;
  for (let i = 0; i < maxBytes; i++) {
    const x = b[offset + i];
    if (x === undefined) throw new Error("varint runs past the end");
    value += (x & 0x7f) * 2 ** (7 * i);
    if (!(x & 0x80)) {
      if (i > 0 && x === 0) throw new Error("varint is not minimal");
      return { value, length: i + 1 };
    }
  }
  throw new Error("varint too long");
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

/**
 * Build the header bytes. File blobs have no refs. Shard refs must be sorted and unique.
 * Root refs are in shard-number order and unique.
 */
export function buildHeader(kind: BlobKind, refs: readonly BlobId[]): Uint8Array {
  const n = encodeVarint(refs.length);
  const out = new Uint8Array(4 + n.length + 32 * refs.length);
  out[0] = MAGIC;
  out[1] = FORMAT_BYTE;
  out[2] = kind;
  out[3] = CIPHER_AES_GCM;
  out.set(n, 4);
  refs.forEach((r, i) => out.set(fromHex(r), 4 + n.length + 32 * i));
  return out;
}

/** Parse and validate a blob header. Throws on anything malformed. Needs no key and does not decrypt. */
export function parseHeader(blob: Uint8Array): BlobHeader {
  if (blob.length < 5 + TAG_LEN) throw new Error("blob too short");
  if (blob[0] !== MAGIC) throw new Error("bad magic");
  if (blob[1] !== FORMAT_BYTE) throw new Error("unsupported format version");
  const kind = blob[2]!;
  if (kind !== BlobKind.File && kind !== BlobKind.Shard && kind !== BlobKind.Root) throw new Error("bad kind");
  const cipher = blob[3]!;
  if (cipher !== CIPHER_AES_GCM) throw new Error("bad cipher");
  const { value: n, length } = decodeVarint(blob, 4);
  if (kind === BlobKind.File && n !== 0) throw new Error("file blobs have no refs");
  if (n > (kind === BlobKind.Root ? MAX_ROOT_REFS : MAX_REFS)) throw new Error("too many refs");
  const headerLen = 4 + length + 32 * n;
  const nonceLen = nonceLenOf(kind);
  if (blob.length < headerLen + nonceLen + TAG_LEN) throw new Error("blob too short");
  const refs: BlobId[] = [];
  for (let i = 0; i < n; i++) refs.push(toHex(blob.subarray(4 + length + 32 * i, 4 + length + 32 * (i + 1))));
  if (kind === BlobKind.Shard) {
    for (let i = 1; i < refs.length; i++) if (refs[i - 1]! >= refs[i]!) throw new Error("refs not sorted and unique");
  } else if (new Set(refs).size !== refs.length) throw new Error("refs not unique");
  return { kind, cipher, refs, headerLen, nonceLen };
}
