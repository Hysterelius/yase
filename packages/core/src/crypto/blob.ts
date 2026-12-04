// Blob ID, seal and open. See docs/FORMAT.md, "Blobs".

import { concat, systemRandom, utf8, type RandomBytes } from "../bytes";
import { BlobFormatError, BlobIdMismatchError, BlobTamperedError, ManifestError } from "../errors";
import { inflateRaw } from "../format/deflate";
import { buildHeader, encodeVarint, fromHex, isBlobId, nonceLenOf, parseHeader, toHex } from "../format/header";
import { BlobKind, type BlobId } from "../types";
import type { VaultKeys } from "./keys";
import { aeadDecrypt, aeadEncrypt, hkdfSha512, hmacSha512Async } from "./primitives";

/** Cap on inflated JSON. A shard of a huge vault is still far below this. */
const MAX_DOC_BYTES = 512 * 1024 * 1024;

const BLOB_LABEL = utf8("yase v1 blob");
const KEY_LABEL = utf8("yase v1 blob key");
const ZERO_NONCE = new Uint8Array(12);

function refBytes(refs: readonly BlobId[]): Uint8Array {
  const out = new Uint8Array(32 * refs.length);
  refs.forEach((r, i) => out.set(fromHex(r), 32 * i));
  return out;
}

/**
 * First 32 bytes of HMAC-SHA-512(idKey, "yase v1 blob" || kind || varint(refs count) || refs || content), as hex.
 * The refs are covered so two blobs that point to different blobs never share an ID.
 */
export async function blobId(idKey: Uint8Array, kind: BlobKind, content: Uint8Array, refs: readonly BlobId[] = []): Promise<BlobId> {
  const mac = await hmacSha512Async(idKey, BLOB_LABEL, new Uint8Array([kind]), encodeVarint(refs.length), refBytes(refs), content);
  return toHex(mac.subarray(0, 32));
}

/** HKDF-SHA-512(encKey, no salt, "yase v1 blob key" || id). One key per blob ID. */
export function blobKey(encKey: Uint8Array, id: BlobId): Uint8Array {
  return hkdfSha512(encKey, new Uint8Array(0), concat(KEY_LABEL, fromHex(id)));
}

export function sortUnique(ids: Iterable<BlobId>): BlobId[] {
  return [...new Set(ids)].sort();
}

export interface SealedBlob {
  id: BlobId;
  bytes: Uint8Array;
}

/**
 * Encrypt `plaintext` into blob bytes.
 *
 * Refs: file blobs have none. Shard refs are sorted and de-duplicated here. Root refs keep the
 * caller's order (shard-number order) and must be unique.
 *
 * The ID is computed over `idContent`, which defaults to `plaintext`. For shards and roots the
 * plaintext is deflated JSON and `idContent` is the JSON, so the ID does not depend on the compressor.
 * That is also why shards and roots get a random nonce: the same ID may encrypt different deflate output.
 * File data is encrypted exactly as the ID covers it, so one ID means one plaintext, and a zero nonce is safe.
 */
export async function sealBlob(
  keys: Pick<VaultKeys, "encKey" | "idKey">,
  kind: BlobKind,
  plaintext: Uint8Array,
  refs: readonly BlobId[] = [],
  random: RandomBytes = systemRandom,
  idContent: Uint8Array = plaintext,
): Promise<SealedBlob> {
  if (kind === BlobKind.File && refs.length > 0) throw new BlobFormatError("file blobs have no refs");
  if (kind === BlobKind.File && idContent !== plaintext) throw new BlobFormatError("file blob IDs cover the plaintext");
  let ordered: BlobId[];
  if (kind === BlobKind.Root) {
    ordered = [...refs];
    if (new Set(ordered).size !== ordered.length) throw new BlobFormatError("root refs must be unique");
  } else ordered = sortUnique(refs);
  const id = await blobId(keys.idKey, kind, idContent, ordered);
  const header = buildHeader(kind, ordered);
  const nonce = nonceLenOf(kind) ? random(nonceLenOf(kind)) : new Uint8Array(0);
  const sealed = await aeadEncrypt(blobKey(keys.encKey, id), nonce.length ? nonce : ZERO_NONCE, concat(header, fromHex(id)), plaintext);
  return { id, bytes: concat(header, nonce, sealed) };
}

export interface OpenedBlob {
  id: BlobId;
  kind: BlobKind;
  refs: BlobId[];
  /** What was encrypted. For shards and roots, deflated JSON. */
  plaintext: Uint8Array;
  /** What the ID covers, after the refs. File data: same as `plaintext`. Shards and roots: the inflated JSON. */
  content: Uint8Array;
}

/**
 * Parse, authenticate, decrypt, inflate (kinds 2 and 3) and re-check the ID. The ID isn't stored in the
 * blob, so the caller passes the one it asked for. A blob filed under the wrong ID fails to decrypt.
 * Throws BlobFormatError, BlobIdMismatchError, BlobTamperedError or ManifestError.
 */
export async function openBlob(keys: Pick<VaultKeys, "encKey" | "idKey">, bytes: Uint8Array, id: BlobId): Promise<OpenedBlob> {
  if (!isBlobId(id)) throw new BlobFormatError("bad blob ID");
  let h;
  try {
    h = parseHeader(bytes);
  } catch (e) {
    throw new BlobFormatError((e as Error).message);
  }
  const header = bytes.subarray(0, h.headerLen);
  const nonce = h.nonceLen ? bytes.subarray(h.headerLen, h.headerLen + h.nonceLen) : ZERO_NONCE;
  let plaintext: Uint8Array;
  try {
    plaintext = await aeadDecrypt(blobKey(keys.encKey, id), nonce, concat(header, fromHex(id)), bytes.subarray(h.headerLen + h.nonceLen));
  } catch {
    throw new BlobTamperedError();
  }
  let content = plaintext;
  if (h.kind !== BlobKind.File) {
    try {
      content = await inflateRaw(plaintext, MAX_DOC_BYTES);
    } catch (e) {
      throw new ManifestError(`document is not valid deflate: ${(e as Error).message}`);
    }
  }
  if ((await blobId(keys.idKey, h.kind, content, h.refs)) !== id) throw new BlobIdMismatchError("blob content does not match its ID");
  return { id, kind: h.kind, refs: h.refs, plaintext, content };
}
