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
  toHex,
  type VaultKeys,
} from "../src";
import { concat } from "../src/bytes";
import { aeadEncrypt } from "../src/crypto/primitives";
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
  const o = await openBlob(keys, s.bytes);
  expect(o.refs).toEqual([ref(2), ref(9)]);
  expect(o.kind).toBe(BlobKind.Shard);
  expect(parseHeader(s.bytes).id).toBe(s.id);
});

test("ID: same content same ID, kind and key matter, empty is fine", async () => {
  const a = blobId(keys.idKey, BlobKind.File, text("x"));
  expect(a).toBe(blobId(keys.idKey, BlobKind.File, text("x")));
  expect(a).not.toBe(blobId(keys.idKey, BlobKind.Shard, text("x")));
  expect(a).not.toBe(blobId(other.idKey, BlobKind.File, text("x")));
  expect(blobId(keys.idKey, BlobKind.File, new Uint8Array(0))).toMatch(/^[0-9a-f]{64}$/);
  const e = await sealBlob(keys, BlobKind.File, new Uint8Array(0));
  expect(await (await openBlob(keys, e.bytes)).plaintext).toHaveLength(0);
});

test("nonce is fresh each time: same content, different bytes, same ID", async () => {
  const a = await sealBlob(keys, BlobKind.File, text("same"));
  const b = await sealBlob(keys, BlobKind.File, text("same"));
  expect(a.id).toBe(b.id);
  expect(hex(a.bytes)).not.toBe(hex(b.bytes));
});

test("file blobs reject refs", async () => {
  await expect(sealBlob(keys, BlobKind.File, text("x"), [ref(1)])).rejects.toThrow(BlobFormatError);
});

test("flipping every byte, one at a time, makes openBlob throw", async () => {
  const s = await sealDoc(text("shard body"), [ref(1), ref(2)]);
  for (let i = 0; i < s.bytes.length; i++) {
    for (const mask of [0x01, 0x80]) {
      const t = s.bytes.slice();
      t[i]! ^= mask;
      await expect(openBlob(keys, t)).rejects.toThrow();
      await expect(openBlob(keys, t, s.id)).rejects.toThrow();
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
        await expect(openBlob(keys, t)).rejects.toThrow();
      },
    ),
    fcParams(200),
  );
});

test("truncated or extended blobs throw", async () => {
  const s = await sealBlob(keys, BlobKind.File, text("0123456789"));
  for (let n = 0; n < s.bytes.length; n++) await expect(openBlob(keys, s.bytes.subarray(0, n))).rejects.toThrow();
  const longer = new Uint8Array(s.bytes.length + 1);
  longer.set(s.bytes);
  await expect(openBlob(keys, longer)).rejects.toThrow(BlobTamperedError);
});

test("wrong key throws a tamper error", async () => {
  const s = await sealBlob(keys, BlobKind.File, text("secret"));
  await expect(openBlob(other, s.bytes)).rejects.toThrow(BlobTamperedError);
});

test("wrong ID in the URL throws a mismatch error", async () => {
  const a = await sealBlob(keys, BlobKind.File, text("a"));
  const b = await sealBlob(keys, BlobKind.File, text("b"));
  await expect(openBlob(keys, a.bytes, b.id)).rejects.toThrow(BlobIdMismatchError);
});

test("swapping two blobs' bodies throws", async () => {
  const a = await sealBlob(keys, BlobKind.File, text("alpha content"));
  const b = await sealBlob(keys, BlobKind.File, text("bravo content"));
  const hl = 44;
  const swap = (x: Uint8Array, y: Uint8Array) => {
    const out = x.slice();
    out.set(y.subarray(hl), hl);
    return out;
  };
  await expect(openBlob(keys, swap(a.bytes, b.bytes))).rejects.toThrow(BlobTamperedError);
  await expect(openBlob(keys, swap(b.bytes, a.bytes))).rejects.toThrow(BlobTamperedError);
  // Same plaintext, different nonce: swapping the body in gives a valid blob, as it should.
  const c = await sealBlob(keys, BlobKind.File, text("alpha content"));
  expect((await openBlob(keys, swap(a.bytes, c.bytes))).plaintext).toEqual(text("alpha content"));
});

test("a blob that authenticates but carries the wrong ID is rejected", async () => {
  // Only possible for someone who holds encKey: valid AEAD over a header whose ID does not fit the plaintext.
  const wrongId = ref(0xee);
  const header = buildHeader(BlobKind.File, wrongId, []);
  const nonce = new Uint8Array(12).fill(1);
  const bytes = concat(header, nonce, await aeadEncrypt(keys.encKey, nonce, header, text("content")));
  await expect(openBlob(keys, bytes)).rejects.toThrow(BlobIdMismatchError);
  await expect(openBlob(keys, bytes, wrongId)).rejects.toThrow(BlobIdMismatchError);
});

test("chunking: exact multiples, remainder, empty, views", async () => {
  const data = new Uint8Array(25).map((_, i) => i);
  expect(chunkFile(data, 10).map((c) => c.length)).toEqual([10, 10, 5]);
  expect(chunkFile(data.subarray(0, 20), 10).map((c) => c.length)).toEqual([10, 10]);
  expect(chunkFile(new Uint8Array(0), 10)).toEqual([]);
  expect(chunkFile(data, 100).map((c) => c.length)).toEqual([25]);
  expect(() => chunkFile(data, 0)).toThrow();
  expect(fileBlobIds(keys.idKey, new Uint8Array(0), 10)).toEqual([]);
});

test("property: chunks rejoin to the file and IDs match sealed chunks", async () => {
  await fc.assert(
    fc.asyncProperty(fc.uint8Array({ maxLength: 200 }), fc.integer({ min: 1, max: 64 }), async (data, size) => {
      const chunks = chunkFile(data, size);
      expect(chunks.every((c, i) => c.length === size || i === chunks.length - 1)).toBe(true);
      expect(Uint8Array.from(chunks.flatMap((c) => [...c]))).toEqual(data);
      const ids = fileBlobIds(keys.idKey, data, size);
      expect(ids).toEqual((await Promise.all(chunks.map((c) => sealBlob(keys, BlobKind.File, c)))).map((x) => x.id));
    }),
    fcParams(),
  );
});
