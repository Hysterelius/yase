// A fixed vault with fixed randomness. If any of these change, the wire format changed:
// bump the format version and add a note to docs/FORMAT.md instead of editing the numbers.
// Regenerated on 2026-12-04 from the code when format 1 moved to SHA-512, per-blob keys and the
// compact header, before anyone used it.
import { expect, test } from "bun:test";
import {
  BlobKind,
  canonicalJson,
  createVault,
  decodeShard,
  encodeManifest,
  inflateRaw,
  openBlob,
  sealBlob,
  shardOf,
  unlockWithPassphrase,
  unlockWithRecoveryKey,
  type VaultConfig,
} from "../src";
import { FAST_KDF, hex, seqRandom } from "./helpers";

const PASSPHRASE = "correct horse battery staple";

const GOLDEN_CONFIG: VaultConfig = {
  format: 1,
  vaultId: "0524436281a0bfdefd1c3b5a7998b7d6",
  cipher: "aes-256-gcm",
  chunkSize: 16,
  kdf: { alg: "argon2id", m: 8, t: 1, p: 1, salt: "d5f4133251708faecdec0b2a496887a6" },
  wrappedByPassphrase:
    "a5c4e30221405f7e9dbcdbfaa4418b05c1d4c5070428fe58c61ad41310b38c8a35714326aa3e3ddeb05064b1c55685327185c8348382d8baf2d0d3f0",
  wrappedByRecoveryKey:
    "1938577695b4d3f211304f6edfb3116ebf27360815bcdce74752c509eac6670cab94c4f916a34fdc43de47ec589e6d65634f17f28765cac9ddc4c229",
  check: "a3ac63ff4ccacceb83a70378bfa13ad7",
};

test("golden vault: config, recovery key and derived keys", async () => {
  const v = await createVault(PASSPHRASE, { kdf: FAST_KDF, chunkSize: 16, random: seqRandom(5) });
  expect(v.config).toEqual(GOLDEN_CONFIG);
  expect(v.recoveryKey).toBe("YXSA-GISB-MB7Z-5PO4-7MND-SWDX-S225-J4YS-GFIG-7DVN-ZTVQ-UKKI-M6DA");
  expect(hex(v.keys.masterKey)).toBe("f51433527190afceed0c2b4a6988a7c6e504234261809fbeddfc1b3a597897b6");
  expect(hex(v.keys.encKey)).toBe("5188bb8be91b8ce36a140a11ba8a07183d4271bdaf9561ff1264387b82fdd9a9");
  expect(hex(v.keys.idKey)).toBe("0f6a7f926e2f4c8827533800a322347b7af54fb94af04f9eb39da575bb093395");
  expect(hex(v.keys.shardKey)).toBe("b58a777b33363390ebd2a9a306134f5c438d7e46e479fca9878c05a15aa024da");
});

test("golden vault: unlocks from the stored config", async () => {
  const a = await unlockWithPassphrase(GOLDEN_CONFIG, PASSPHRASE);
  const b = await unlockWithRecoveryKey(GOLDEN_CONFIG, "yxsa gisb mb7z 5po4 7mnd swdx s225 j4ys gfig 7dvn ztvq ukki m6da");
  expect(hex(a.masterKey)).toBe("f51433527190afceed0c2b4a6988a7c6e504234261809fbeddfc1b3a597897b6");
  expect(b).toEqual(a);
});

test("golden vault: exact blob bytes", async () => {
  const r = seqRandom(5);
  const v = await createVault(PASSPHRASE, { kdf: FAST_KDF, chunkSize: 16, random: r });
  const f = await sealBlob(v.keys, BlobKind.File, new TextEncoder().encode("hello yase"), [], r);
  expect(f.id).toBe("9eb6100cd7a50f9a3a9c6f2cf17fcc2fe7ad31654d77904da5a227c7e1ccb467");
  // Header "Y", version 1, kind 1, cipher 1, no refs; then 10 bytes of ciphertext and the 16-byte tag.
  expect(hex(f.bytes)).toBe("5901010100c7fe8f23973ac623737f6aa6d12ecc6effb93cfb1133b90f2741");
  expect(new TextDecoder().decode((await openBlob(v.keys, f.bytes, f.id)).plaintext)).toBe("hello yase");
});

test("golden vault: manifest documents", async () => {
  const r = seqRandom(5);
  const v = await createVault(PASSPHRASE, { kdf: FAST_KDF, chunkSize: 16, random: r });
  const f = await sealBlob(v.keys, BlobKind.File, new TextEncoder().encode("hello yase"), [], r);
  const manifest = new Map([
    ["a.md", { b: [f.id], s: 10, m: 1764000000000 }],
    ["é/b.txt", { b: [], s: 0, m: 1 }],
  ]);
  expect(shardOf(v.keys.shardKey, "a.md")).toBe(110);
  expect(shardOf(v.keys.shardKey, "é/b.txt")).toBe(98);
  const enc = await encodeManifest(v.keys, manifest, { parent: null, device: "ipad", time: 1764000000000 }, r);
  expect(canonicalJson(enc.root)).toBe(
    '{"device":"ipad","parent":null,"shards":{"110":"72217f18e69626c2a640e866653cb56cf937622935671440f861fa6f16fc665d","98":"3fcf19c7f9e6b5a3d1ee4ef0a54b45062c8d97cedcd459a5a276bbbaa330de9c"},"time":1764000000000,"v":1}',
  );
  const shardId = "72217f18e69626c2a640e866653cb56cf937622935671440f861fa6f16fc665d";
  const shard = await decodeShard(v.keys, enc.blobs.get(shardId)!, shardId);
  expect(canonicalJson(shard)).toBe(`{"files":{"a.md":{"b":["${f.id}"],"m":1764000000000,"s":10}},"v":1}`);
  // Stored form: data blobs as indexes into the header refs, no hex IDs.
  const stored = await openBlob(v.keys, enc.blobs.get(shardId)!, shardId);
  expect(new TextDecoder().decode(stored.content)).toBe('{"files":{"a.md":{"b":[0],"m":1764000000000,"s":10}},"v":1}');
  expect(stored.refs).toEqual([f.id]);
  expect(enc.rootId).toBe("7304bdf3c532d964054334b69ab9636d2583deda7e3ecaa9c42e22a5913dfec3");
  const opened = await openBlob(v.keys, enc.blobs.get(enc.rootId)!, enc.rootId);
  expect(opened.kind).toBe(BlobKind.Root);
  // Root refs are in shard-number order, and "s" lists the shard numbers in the same order.
  expect(new TextDecoder().decode(opened.content)).toBe('{"device":"ipad","parent":null,"s":[98,110],"time":1764000000000,"v":1}');
  expect(opened.refs).toEqual([enc.root.shards["98"]!, enc.root.shards["110"]!]);
  expect(new TextDecoder().decode(await inflateRaw(opened.plaintext))).toBe(new TextDecoder().decode(opened.content));
});
