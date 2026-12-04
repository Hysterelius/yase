import fc from "fast-check";
import { beforeAll, expect, test } from "bun:test";
import {
  BlobFormatError,
  BlobIdMismatchError,
  BlobKind,
  BlobTamperedError,
  blobId,
  chunkFile,
  createVault,
  deflateRaw,
  fileBlobIds,
  openBlob,
  buildHeader,
  parseHeader,
  sealBlob,
  blobKey,
  toHex,
  type VaultKeys,
} from "../src";
import { concat } from "../src/bytes";
import { WEBCRYPTO_MIN, aeadEncrypt, hmacSha512, hmacSha512Async } from "../src/crypto/primitives";
import { fromHex } from "../src/format/header";
import { FAST_KDF, fcParams, hex } from "./helpers";

let keys: VaultKeys;
let other: VaultKeys;
beforeAll(async () => {
  keys = (await createVault("a", { kdf: FAST_KDF })).keys;
  other = (await createVault("a", { kdf: FAST_KDF })).keys;
});

/** A shard blob: the content is deflated, the ID covers the content. */
const sealDoc = async (content: Uint8Array, refs: string[]) =>
  sealBlob(keys, BlobKind.Shard, await deflateRaw(content), refs, undefined, content);

const text = (s: string) => new TextEncoder().encode(s);
const ref = (n: number) => toHex(new Uint8Array(32).fill(n));

test("seal then open round trip, all kinds", async () => {
  const data = text("hello");
  const f = await sealBlob(keys, BlobKind.File, data);
  expect(await openBlob(keys, f.bytes, f.id)).toEqual({ id: f.id, kind: BlobKind.File, refs: [], plaintext: data, content: data });
  const s = await sealDoc(data, [ref(9), ref(2), ref(9)]);
  const o = await openBlob(keys, s.bytes, s.id);
  expect(o.refs).toEqual([ref(2), ref(9)]);
  expect(o.kind).toBe(BlobKind.Shard);
  expect(parseHeader(s.bytes).refs).toEqual([ref(2), ref(9)]);
  // Root refs keep their order.
  const r = await sealBlob(keys, BlobKind.Root, await deflateRaw(data), [ref(9), ref(2)], undefined, data);
  expect((await openBlob(keys, r.bytes, r.id)).refs).toEqual([ref(9), ref(2)]);
  await expect(sealBlob(keys, BlobKind.Root, data, [ref(1), ref(1)])).rejects.toThrow(BlobFormatError);
});

test("file blob layout: 5-byte header, no nonce, 16-byte tag", async () => {
  const f = await sealBlob(keys, BlobKind.File, text("hello"));
  expect(f.bytes.length).toBe(5 + 5 + 16);
  expect([...f.bytes.subarray(0, 5)]).toEqual([0x59, 1, BlobKind.File, 1, 0]);
  const s = await sealDoc(text("hello"), [ref(1)]);
  expect(s.bytes.length - (await openBlob(keys, s.bytes, s.id)).plaintext.length).toBe(5 + 32 + 12 + 16);
});

test("ID: same content same ID; kind, refs and key matter; empty is fine", async () => {
  const a = await blobId(keys.idKey, BlobKind.File, text("x"));
  expect(a).toBe(await blobId(keys.idKey, BlobKind.File, text("x")));
  expect(a).not.toBe(await blobId(keys.idKey, BlobKind.Shard, text("x")));
  expect(a).not.toBe(await blobId(other.idKey, BlobKind.File, text("x")));
  expect(await blobId(keys.idKey, BlobKind.Shard, text("x"), [ref(1)])).not.toBe(await blobId(keys.idKey, BlobKind.Shard, text("x"), [ref(2)]));
  expect(await blobId(keys.idKey, BlobKind.File, new Uint8Array(0))).toMatch(/^[0-9a-f]{64}$/);
  const e = await sealBlob(keys, BlobKind.File, new Uint8Array(0));
  expect((await openBlob(keys, e.bytes, e.id)).plaintext).toHaveLength(0);
});

test("HMAC-SHA-512: the WebCrypto path gives the same bytes as JavaScript", async () => {
  const key = new Uint8Array(32).fill(7);
  for (const n of [0, 1, WEBCRYPTO_MIN - 1, WEBCRYPTO_MIN, WEBCRYPTO_MIN + 1, 3 * WEBCRYPTO_MIN + 5]) {
    const data = new Uint8Array(n).map((_, i) => (i * 13) & 255);
    expect(hex(await hmacSha512Async(key, text("label"), data))).toBe(hex(hmacSha512(key, text("label"), data)));
  }
});

test("file blobs are deterministic; shards and roots get a fresh nonce", async () => {
  const a = await sealBlob(keys, BlobKind.File, text("same"));
  const b = await sealBlob(keys, BlobKind.File, text("same"));
  expect(a.id).toBe(b.id);
  expect(hex(a.bytes)).toBe(hex(b.bytes));
  const c = await sealDoc(text("same"), [ref(1)]);
  const d = await sealDoc(text("same"), [ref(1)]);
  expect(c.id).toBe(d.id);
  expect(hex(c.bytes)).not.toBe(hex(d.bytes));
});

test("file blobs reject refs", async () => {
  await expect(sealBlob(keys, BlobKind.File, text("x"), [ref(1)])).rejects.toThrow(BlobFormatError);
});

test("flipping every byte, one at a time, makes openBlob throw", async () => {
  for (const s of [await sealDoc(text("shard body"), [ref(1), ref(2)]), await sealBlob(keys, BlobKind.File, text("file body"))]) {
    for (let i = 0; i < s.bytes.length; i++) {
      for (const mask of [0x01, 0x80]) {
        const t = s.bytes.slice();
        t[i]! ^= mask;
        await expect(openBlob(keys, t, s.id)).rejects.toThrow();
      }
    }
  }
});

test("property: any single bit flip in any blob is detected", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.uint8Array({ maxLength: 300 }),
      fc.uniqueArray(fc.integer({ min: 0, max: 255 }), { maxLength: 5 }),
      fc.nat(),
      fc.integer({ min: 0, max: 7 }),
      async (body, refNums, pos, bit) => {
        const s = await sealDoc(body, refNums.map(ref));
        const t = s.bytes.slice();
        t[pos % t.length]! ^= 1 << bit;
        await expect(openBlob(keys, t, s.id)).rejects.toThrow();
      },
    ),
    fcParams(200),
  );
});

test("truncated or extended blobs throw", async () => {
  const s = await sealBlob(keys, BlobKind.File, text("0123456789"));
  for (let n = 0; n < s.bytes.length; n++) await expect(openBlob(keys, s.bytes.subarray(0, n), s.id)).rejects.toThrow();
  const longer = new Uint8Array(s.bytes.length + 1);
  longer.set(s.bytes);
  await expect(openBlob(keys, longer, s.id)).rejects.toThrow(BlobTamperedError);
});

test("wrong key throws a tamper error", async () => {
  const s = await sealBlob(keys, BlobKind.File, text("secret"));
  await expect(openBlob(other, s.bytes, s.id)).rejects.toThrow(BlobTamperedError);
});

test("a blob filed under the wrong ID fails to decrypt", async () => {
  const a = await sealBlob(keys, BlobKind.File, text("a"));
  const b = await sealBlob(keys, BlobKind.File, text("b"));
  await expect(openBlob(keys, a.bytes, b.id)).rejects.toThrow(BlobTamperedError);
  await expect(openBlob(keys, a.bytes, "nope")).rejects.toThrow(BlobFormatError);
});

test("swapping two blobs' bodies throws", async () => {
  const a = await sealDoc(text("alpha content"), [ref(1)]);
  const b = await sealDoc(text("bravo content"), [ref(1)]);
  const hl = parseHeader(a.bytes).headerLen;
  const swap = (x: Uint8Array, y: Uint8Array) => {
    const out = x.slice();
    out.set(y.subarray(hl), hl);
    return out;
  };
  await expect(openBlob(keys, swap(a.bytes, b.bytes), a.id)).rejects.toThrow(BlobTamperedError);
  await expect(openBlob(keys, swap(b.bytes, a.bytes), b.id)).rejects.toThrow(BlobTamperedError);
  // Same content, different nonce: swapping the body in gives a valid blob, as it should.
  const c = await sealDoc(text("alpha content"), [ref(1)]);
  expect((await openBlob(keys, swap(a.bytes, c.bytes), a.id)).content).toEqual(text("alpha content"));
});

test("a blob that authenticates but whose content doesn't fit its ID is rejected", async () => {
  // Only possible for someone who holds encKey: valid AEAD under the ID's key, over content that has another ID.
  const wrongId = ref(0xee);
  const header = buildHeader(BlobKind.File, []);
  const bytes = concat(header, await aeadEncrypt(blobKey(keys.encKey, wrongId), new Uint8Array(12), concat(header, fromHex(wrongId)), text("content")));
  await expect(openBlob(keys, bytes, wrongId)).rejects.toThrow(BlobIdMismatchError);
});

test("chunking: exact multiples, remainder, empty, views", async () => {
  const data = new Uint8Array(25).map((_, i) => i);
  expect(chunkFile(data, 10).map((c) => c.length)).toEqual([10, 10, 5]);
  expect(chunkFile(data.subarray(0, 20), 10).map((c) => c.length)).toEqual([10, 10]);
  expect(chunkFile(new Uint8Array(0), 10)).toEqual([]);
  expect(chunkFile(data, 100).map((c) => c.length)).toEqual([25]);
  expect(() => chunkFile(data, 0)).toThrow();
  expect(await fileBlobIds(keys.idKey, new Uint8Array(0), 10)).toEqual([]);
});

test("property: chunks rejoin to the file and IDs match sealed chunks", async () => {
  await fc.assert(
    fc.asyncProperty(fc.uint8Array({ maxLength: 200 }), fc.integer({ min: 1, max: 64 }), async (data, size) => {
      const chunks = chunkFile(data, size);
      expect(chunks.every((c, i) => c.length === size || i === chunks.length - 1)).toBe(true);
      expect(Uint8Array.from(chunks.flatMap((c) => [...c]))).toEqual(data);
      const ids = await fileBlobIds(keys.idKey, data, size);
      expect(ids).toEqual((await Promise.all(chunks.map((c) => sealBlob(keys, BlobKind.File, c)))).map((x) => x.id));
    }),
    fcParams(),
  );
});

test("the tests' synchronous file IDs match fileBlobIds", async () => {
  const { syncFileIds } = await import("./helpers");
  for (const n of [0, 1, 10, 100_000]) {
    const data = new Uint8Array(n).map((_, i) => i & 255);
    expect(syncFileIds(keys.idKey, data, 4096)).toBe((await fileBlobIds(keys.idKey, data, 4096)).join(","));
  }
});
