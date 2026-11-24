// Blob ID, seal and open. See docs/FORMAT.md, "Blobs".

import { concat, systemRandom, utf8, type RandomBytes } from "../bytes";
import { BlobFormatError, BlobIdMismatchError, BlobTamperedError, ManifestError } from "../errors";
import { inflateRaw } from "../format/deflate";
import { NONCE_LEN, buildHeader, parseHeader, toHex } from "../format/header";
import { BlobKind, type BlobId } from "../types";
import type { VaultKeys } from "./keys";
import { aeadDecrypt, aeadEncrypt, hmacSha256 } from "./primitives";

/** Cap on inflated JSON. A shard of a huge vault is still far below this. */
const MAX_DOC_BYTES = 512 * 1024 * 1024;

const BLOB_LABEL = utf8("yase v1 blob");

/** HMAC-SHA256(idKey, "yase v1 blob" || kind || plaintext), as hex. */
export function blobId(idKey: Uint8Array, kind: BlobKind, plaintext: Uint8Array): BlobId {
  return toHex(hmacSha256(idKey, BLOB_LABEL, new Uint8Array([kind]), plaintext));
}

export function sortUnique(ids: Iterable<BlobId>): BlobId[] {
  return [...new Set(ids)].sort();
}

export interface SealedBlob {
  id: BlobId;
  bytes: Uint8Array;
}

/**
 * Encrypt `plaintext` into blob bytes. `refs` are sorted and de-duplicated here.
 * File blobs cannot have refs.
 *
 * The ID is computed over `idContent`, which defaults to `plaintext`. For shards and roots
 * the plaintext is deflated JSON and `idContent` is the JSON, so the ID does not depend on
 * the compressor.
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
  const sorted = sortUnique(refs);
  const id = blobId(keys.idKey, kind, idContent);
  const header = buildHeader(kind, id, sorted);
  const nonce = random(NONCE_LEN);
  return { id, bytes: concat(header, nonce, await aeadEncrypt(keys.encKey, nonce, header, plaintext)) };
}

export interface OpenedBlob {
  id: BlobId;
  kind: BlobKind;
  refs: BlobId[];
  /** What was encrypted. For shards and roots, deflated JSON. */
  plaintext: Uint8Array;
  /** What the ID covers. File data: same as `plaintext`. Shards and roots: the inflated JSON. */
  content: Uint8Array;
}

/**
 * Parse, authenticate, decrypt, inflate (kinds 2 and 3) and re-check the ID.
 * Throws BlobFormatError, BlobIdMismatchError, BlobTamperedError or ManifestError.
 */
export async function openBlob(keys: Pick<VaultKeys, "encKey" | "idKey">, bytes: Uint8Array, expectedId?: BlobId): Promise<OpenedBlob> {
  let h;
  try {
    h = parseHeader(bytes);
  } catch (e) {
    throw new BlobFormatError((e as Error).message);
  }
  if (expectedId !== undefined && h.id !== expectedId) throw new BlobIdMismatchError("blob ID does not match the one asked for");
  const header = bytes.subarray(0, h.headerLen);
  const nonce = bytes.subarray(h.headerLen, h.headerLen + NONCE_LEN);
  let plaintext: Uint8Array;
  try {
    plaintext = await aeadDecrypt(keys.encKey, nonce, header, bytes.subarray(h.headerLen + NONCE_LEN));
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
  if (blobId(keys.idKey, h.kind, content) !== h.id) throw new BlobIdMismatchError("blob content does not match its ID");
  return { id: h.id, kind: h.kind, refs: h.refs, plaintext, content };
}
