import { expect, test } from "bun:test";
import { BlobKind, buildHeader, parseHeader, NONCE_LEN, TAG_LEN } from "../src";

const id = "ab".repeat(32);
const refs = ["01".repeat(32), "02".repeat(32)];

function withBody(h: Uint8Array) {
  const out = new Uint8Array(h.length + NONCE_LEN + TAG_LEN);
  out.set(h);
  return out;
}

test("header round trip", () => {
  const h = parseHeader(withBody(buildHeader(BlobKind.Shard, id, refs)));
  expect(h).toEqual({ kind: BlobKind.Shard, cipher: 1, id, refs, headerLen: 44 + 64 });
});

test("rejects unsorted refs, bad magic, refs on file blobs, short blobs", () => {
  expect(() => parseHeader(withBody(buildHeader(BlobKind.Shard, id, [refs[1]!, refs[0]!])))).toThrow();
  const bad = withBody(buildHeader(BlobKind.Root, id, refs));
  bad[0] = 0;
  expect(() => parseHeader(bad)).toThrow();
  expect(() => parseHeader(withBody(buildHeader(BlobKind.File, id, refs)))).toThrow();
  expect(() => parseHeader(new Uint8Array(10))).toThrow();
});
