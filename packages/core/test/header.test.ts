import { expect, test } from "bun:test";
import { BlobKind, buildHeader, decodeVarint, encodeVarint, parseHeader, NONCE_LEN, TAG_LEN } from "../src";

const refs = ["01".repeat(32), "02".repeat(32)];

function withBody(h: Uint8Array) {
  const out = new Uint8Array(h.length + NONCE_LEN + TAG_LEN);
  out.set(h);
  return out;
}

test("header round trip", () => {
  const h = parseHeader(withBody(buildHeader(BlobKind.Shard, refs)));
  expect(h).toEqual({ kind: BlobKind.Shard, cipher: 1, refs, headerLen: 5 + 64, nonceLen: NONCE_LEN });
  const f = parseHeader(new Uint8Array([...buildHeader(BlobKind.File, []), ...new Uint8Array(TAG_LEN)]));
  expect(f).toEqual({ kind: BlobKind.File, cipher: 1, refs: [], headerLen: 5, nonceLen: 0 });
  // Root refs keep their order.
  expect(parseHeader(withBody(buildHeader(BlobKind.Root, [refs[1]!, refs[0]!]))).refs).toEqual([refs[1]!, refs[0]!]);
});

test("rejects unsorted shard refs, repeated root refs, bad magic or version, refs on file blobs, short blobs", () => {
  expect(() => parseHeader(withBody(buildHeader(BlobKind.Shard, [refs[1]!, refs[0]!])))).toThrow();
  expect(() => parseHeader(withBody(buildHeader(BlobKind.Root, [refs[0]!, refs[0]!])))).toThrow();
  const bad = withBody(buildHeader(BlobKind.Root, refs));
  bad[0] = 0;
  expect(() => parseHeader(bad)).toThrow();
  const v2 = withBody(buildHeader(BlobKind.Root, refs));
  v2[1] = 2;
  expect(() => parseHeader(v2)).toThrow(/version/);
  expect(() => parseHeader(withBody(buildHeader(BlobKind.File, refs)))).toThrow();
  expect(() => parseHeader(new Uint8Array(10))).toThrow();
  // A root may point to at most 256 shards.
  const many = Array.from({ length: 257 }, (_, i) => i.toString(16).padStart(64, "0"));
  expect(() => parseHeader(withBody(buildHeader(BlobKind.Root, many)))).toThrow(/too many/);
});

test("varint: round trip, minimal only, bounded", () => {
  for (const n of [0, 1, 127, 128, 255, 16383, 16384, 1_000_000, 2 ** 28 - 1]) {
    const b = encodeVarint(n);
    expect(decodeVarint(b, 0)).toEqual({ value: n, length: b.length });
  }
  expect([...encodeVarint(300)]).toEqual([0xac, 0x02]);
  expect(() => decodeVarint(new Uint8Array([0x80, 0x00]), 0)).toThrow(/minimal/);
  expect(() => decodeVarint(new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x01]), 0)).toThrow(/long/);
  expect(() => decodeVarint(new Uint8Array([0x80]), 0)).toThrow(/past the end/);
});
