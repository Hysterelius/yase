// A fixed vault with fixed randomness. If any of these change, the wire format changed:
// bump the format version and add a note to docs/FORMAT.md instead of editing the numbers.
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
  check: "c8d68b0f3149747ff875fc5fb8eb0721",
};

test("golden vault: config, recovery key and derived keys", async () => {
  const v = await createVault(PASSPHRASE, { kdf: FAST_KDF, chunkSize: 16, random: seqRandom(5) });
  expect(v.config).toEqual(GOLDEN_CONFIG);
  expect(v.recoveryKey).toBe("YXSA-GISB-MB7Z-5PO4-7MND-SWDX-S225-J4YS-GFIG-7DVN-ZTVQ-UKKI-M6DA");
  expect(hex(v.keys.masterKey)).toBe("f51433527190afceed0c2b4a6988a7c6e504234261809fbeddfc1b3a597897b6");
  expect(hex(v.keys.encKey)).toBe("618b1ea2ad541237b8837224269d8a48f4e4732d6bb2ee06f172bf1e74d2a320");
  expect(hex(v.keys.idKey)).toBe("9410e7f2a9f9d2b781fbfe8d0a665dd1a8dd886b677379d027729e14a2754855");
  expect(hex(v.keys.shardKey)).toBe("1d7db9a517202fbd870183d9650186a8ff3dad889e5f1d2c8d27c5d42f447206");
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
  expect(f.id).toBe("c693731cf06bb7e67a2dff022d39a7826a6f33058188700f1bfc22da76e41f8e");
  expect(hex(f.bytes)).toBe(
    "5941533101010000c693731cf06bb7e67a2dff022d39a7826a6f33058188700f1bfc22da76e41f8e000000008daccbea0928476685a4c3e22e2a676a65c6012d8ad6588a69b39487b0f73db0f65100d8a28e",
  );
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
  expect(shardOf(v.keys.shardKey, "a.md")).toBe(129);
  expect(shardOf(v.keys.shardKey, "é/b.txt")).toBe(222);
  const enc = await encodeManifest(v.keys, manifest, { parent: null, device: "ipad", time: 1764000000000 }, r);
  expect(canonicalJson(enc.root)).toBe(
    '{"device":"ipad","parent":null,"shards":{"129":"28297c9192088b810eb144819919579b516ab3eee241d74008bbd9d98a933497","222":"0a9d2ec0578c468e52e4eedc41281b2e5ad0541008270f2120e8ff99e7c5c5c5"},"time":1764000000000,"v":1}',
  );
  const shard = await decodeShard(v.keys, enc.blobs.get("28297c9192088b810eb144819919579b516ab3eee241d74008bbd9d98a933497")!);
  expect(canonicalJson(shard)).toBe(`{"files":{"a.md":{"b":["${f.id}"],"m":1764000000000,"s":10}},"v":1}`);
  expect(enc.rootId).toBe("82199864dcc60e9090fce24e6c122cedb8a2f32a36581d5d008493f4f76303da");
  const opened = await openBlob(v.keys, enc.blobs.get(enc.rootId)!);
  expect(opened.kind).toBe(BlobKind.Root);
  expect(new TextDecoder().decode(opened.content)).toBe(canonicalJson(enc.root));
  expect(canonicalJson(JSON.parse(new TextDecoder().decode(await inflateRaw(opened.plaintext))))).toBe(canonicalJson(enc.root));
});
