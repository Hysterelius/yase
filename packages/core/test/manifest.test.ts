import fc from "fast-check";
import { beforeAll, expect, test } from "bun:test";
import {
  BlobKind,
  ManifestError,
  BlobTamperedError,
  BlobIdMismatchError,
  encodeRoot,
  encodeShard,
  canonicalJson,
  changedShards,
  compareCodePoints,
  createVault,
  decodeRoot,
  decodeShard,
  deflateRaw,
  encodeManifest,
  fileBlobIds,
  inflateRaw,
  loadManifest,
  isSafePath,
  normalizePath,
  openBlob,
  parseHeader,
  sealBlob,
  shardOf,
  toHex,
  type FileEntry,
  type Manifest,
  type VaultKeys,
} from "../src";
import { FAST_KDF, fcParams } from "./helpers";

let keys: VaultKeys;
beforeAll(async () => {
  keys = (await createVault("m", { kdf: FAST_KDF, chunkSize: 4 })).keys;
});

const meta = { parent: null, device: "test", time: 1764000000000 };
const id = (n: number) => toHex(new Uint8Array(32).fill(n));

function entryFor(data: Uint8Array, m = 5): FileEntry {
  return { b: fileBlobIds(keys.idKey, data, 4), s: data.length, m };
}

function store(blobs: Map<string, Uint8Array>) {
  const fetched: string[] = [];
  return { fetched, get: async (i: string) => (fetched.push(i), blobs.get(i) ?? Promise.reject(new Error("missing " + i))) };
}

const pathArb = fc.oneof(
  fc.string({ minLength: 1, maxLength: 12 }).map((s) => normalizePath(s.replaceAll("/", "_"))),
  fc.constantFrom(".obsidian/app.json", ".gitignore", "Daily/2026-11-24.md", "é/ü.md", "日本語/ノート.md", "a/😀.txt", "__proto__", "constructor"),
);
const manifestArb = fc
  .uniqueArray(fc.tuple(pathArb, fc.uint8Array({ maxLength: 20 }), fc.nat(1e12)), { selector: (t) => t[0], maxLength: 40 })
    .map((rows): Manifest => new Map(rows.filter(([p]) => isSafePath(p)).map(([p, d, m]) => [p, entryFor(d, m)])));

test("canonical JSON sorts keys by code point, not UTF-16 unit", () => {
  expect(canonicalJson({ b: 1, a: [2, { z: 1, y: null }], "\u{1F600}": 1, "￿": 2 })).toBe('{"a":[2,{"y":null,"z":1}],"b":1,"￿":2,"\u{1F600}":1}');
  expect(compareCodePoints("\u{1F600}", "￿")).toBe(1);
  expect("\u{1F600}" < "￿").toBe(true); // the default sort would get this wrong
});

test("deflate round trip, and the output is raw deflate (no zlib header)", async () => {
  const data = new TextEncoder().encode("abc".repeat(1000));
  const z = await deflateRaw(data);
  expect(z.length).toBeLessThan(100);
  expect(await inflateRaw(z)).toEqual(data);
  expect(await inflateRaw(await deflateRaw(new Uint8Array(0)))).toEqual(new Uint8Array(0));
  await expect(inflateRaw(z, 100)).rejects.toThrow();
  await expect(inflateRaw(new Uint8Array([1, 2, 3, 4, 5]))).rejects.toThrow();
});

test("shard number is HMAC(shardKey, label||path)[0] and spreads paths out", () => {
  const n = shardOf(keys.shardKey, "a.md");
  expect(n).toBeGreaterThanOrEqual(0);
  expect(n).toBeLessThan(256);
  expect(n).toBe(shardOf(keys.shardKey, "a.md"));
  const seen = new Set<number>();
  for (let i = 0; i < 2000; i++) seen.add(shardOf(keys.shardKey, `note ${i}.md`));
  expect(seen.size).toBeGreaterThan(200);
});

test("round trip with property test: unicode, dotfiles, empty and chunked files", async () => {
  await fc.assert(
    fc.asyncProperty(manifestArb, async (manifest) => {
      const enc = await encodeManifest(keys, manifest, meta);
      const s = store(enc.blobs);
      const loaded = await loadManifest(keys, enc.rootId, s.get);
      expect(loaded.manifest).toEqual(manifest);
      expect(loaded.root).toEqual(enc.root);
      expect(loaded.root.parent).toBeNull();
      // Reading all shards touches the root and exactly the shards listed.
      expect(new Set(s.fetched)).toEqual(new Set([enc.rootId, ...Object.values(enc.root.shards)]));
      // Each blob in the result is the right kind, with sorted unique refs.
      for (const [bid, bytes] of enc.blobs) {
        const h = parseHeader(bytes);
        expect(h.id).toBe(bid);
        expect(h.refs).toEqual([...new Set(h.refs)].sort());
        if (h.kind === BlobKind.Root) expect(h.refs).toEqual([...new Set(Object.values(enc.root.shards))].sort());
      }
    }),
    fcParams(60),
  );
});

test("shard refs are exactly the data blobs it uses; root refs are the shards", async () => {
  const shared = entryFor(new TextEncoder().encode("shared!!"));
  const m: Manifest = new Map([
    ["a.md", shared],
    ["b.md", shared],
    ["c.md", entryFor(new TextEncoder().encode("different content"))],
    ["empty.md", entryFor(new Uint8Array(0))],
  ]);
  const enc = await encodeManifest(keys, m, meta);
  const data = new Set([...m.values()].flatMap((e) => e.b));
  const fromShards = new Set<string>();
  for (const sid of Object.values(enc.root.shards)) for (const r of parseHeader(enc.blobs.get(sid)!).refs) fromShards.add(r);
  expect(fromShards).toEqual(data);
  expect(m.get("empty.md")!.b).toEqual([]);
  expect(parseHeader(enc.blobs.get(enc.rootId)!).refs).toEqual([...new Set(Object.values(enc.root.shards))].sort());
  // Empty manifest: a root with no shards and no refs.
  const none = await encodeManifest(keys, new Map(), meta);
  expect(none.blobs.size).toBe(1);
  expect(none.root.shards).toEqual({});
  expect((await loadManifest(keys, none.rootId, async (i) => none.blobs.get(i)!)).manifest.size).toBe(0);
});

test("determinism: the same manifest gives the same shard IDs, in any insertion order", async () => {
  await fc.assert(
    fc.asyncProperty(manifestArb, fc.nat(), async (manifest, seed) => {
      const entries = [...manifest];
      const rot = entries.length ? seed % entries.length : 0;
      const shuffled: Manifest = new Map([...entries.slice(rot), ...entries.slice(0, rot)].reverse());
      const a = await encodeManifest(keys, manifest, meta);
      const b = await encodeManifest(keys, shuffled, meta);
      expect(b.root.shards).toEqual(a.root.shards);
      expect(b.rootId).toBe(a.rootId);
    }),
    fcParams(60),
  );
  const a = await encodeManifest(keys, new Map([["x", entryFor(new Uint8Array(1))]]), meta);
  const b = await encodeManifest(keys, new Map([["x", entryFor(new Uint8Array(1))]]), { ...meta, time: meta.time + 1 });
  expect(b.root.shards).toEqual(a.root.shards);
  expect(b.rootId).not.toBe(a.rootId); // the root carries time, so roots are never shared
});

test("a one-file edit changes one shard (plus the root) and loads only that shard", async () => {
  const m: Manifest = new Map();
  for (let i = 0; i < 300; i++) m.set(`notes/${i}.md`, entryFor(new TextEncoder().encode(`note ${i}`)));
  const base = await encodeManifest(keys, m, meta);
  const edited = new Map(m);
  edited.set("notes/42.md", entryFor(new TextEncoder().encode("note 42, edited")));
  const next = await encodeManifest(keys, edited, { ...meta, parent: "ab".repeat(16), time: meta.time + 5 });

  const diff = changedShards(base.root, next.root);
  expect(diff).toEqual([shardOf(keys.shardKey, "notes/42.md")]);
  expect(changedShards(base.root, base.root)).toEqual([]);

  // Load next while reusing base: only the root and the one changed shard are fetched.
  const s = store(next.blobs);
  const reuse = { root: base.root, manifest: m };
  const loaded = await loadManifest(keys, next.rootId, s.get, { reuse });
  expect(loaded.manifest).toEqual(edited);
  expect(s.fetched.sort()).toEqual([next.rootId, next.root.shards[String(diff[0])]!].sort());

  // Asking for specific shards fetches only those.
  const s2 = store(next.blobs);
  const some = await loadManifest(keys, next.rootId, s2.get, { shards: diff });
  expect([...some.manifest.keys()].every((p) => shardOf(keys.shardKey, p) === diff[0])).toBe(true);
  expect(some.manifest.get("notes/42.md")).toEqual(edited.get("notes/42.md")!);
  expect(s2.fetched).toHaveLength(2);

  // Against nothing, every shard counts as changed.
  expect(changedShards(null, next.root)).toEqual(Object.keys(next.root.shards).map(Number).sort((a, b) => a - b));
  expect(changedShards(null, null)).toEqual([]);
});

test("loadManifest rejects a swapped blob and tampered bytes", async () => {
  const m: Manifest = new Map([["a.md", entryFor(new Uint8Array(3))]]);
  const enc = await encodeManifest(keys, m, meta);
  const other = await encodeManifest(keys, new Map([["b.md", entryFor(new Uint8Array(9))]]), meta);
  const shardId = Object.values(enc.root.shards)[0]!;
  const otherShard = Object.values(other.root.shards)[0]!;
  const lying = async (i: string) => (i === shardId ? other.blobs.get(otherShard)! : enc.blobs.get(i)!);
  await expect(loadManifest(keys, enc.rootId, lying)).rejects.toThrow();
  const flipped = enc.blobs.get(shardId)!.slice();
  flipped[flipped.length - 1]! ^= 1;
  await expect(loadManifest(keys, enc.rootId, async (i) => (i === shardId ? flipped : enc.blobs.get(i)!))).rejects.toBeInstanceOf(BlobTamperedError);
  await expect(decodeRoot(keys, enc.blobs.get(shardId)!)).rejects.toBeInstanceOf(ManifestError);
  await expect(decodeShard(keys, enc.blobs.get(enc.rootId)!)).rejects.toBeInstanceOf(ManifestError);
});

test("decode rejects malformed documents even when they are validly sealed", async () => {
  const seal = async (kind: BlobKind, doc: unknown) => {
    const json = new TextEncoder().encode(JSON.stringify(doc));
    return (await sealBlob(keys, kind, await deflateRaw(json), [], undefined, json)).bytes;
  };
  const good = { b: [id(1)], s: 1, m: 1 };
  await expect(decodeShard(keys, await seal(BlobKind.Shard, { v: 1, files: { "../x": good } }))).rejects.toBeInstanceOf(ManifestError);
  await expect(decodeShard(keys, await seal(BlobKind.Shard, { v: 1, files: { "/x": good } }))).rejects.toBeInstanceOf(ManifestError);
  await expect(decodeShard(keys, await seal(BlobKind.Shard, { v: 1, files: { x: { ...good, b: ["zz"] } } }))).rejects.toBeInstanceOf(ManifestError);
  await expect(decodeShard(keys, await seal(BlobKind.Shard, { v: 1, files: { x: { ...good, s: -1 } } }))).rejects.toBeInstanceOf(ManifestError);
  await expect(decodeShard(keys, await seal(BlobKind.Shard, { v: 2, files: {} }))).rejects.toBeInstanceOf(ManifestError);
  await expect(decodeShard(keys, await seal(BlobKind.Shard, { v: 1, files: { x: good } }), undefined, (shardOf(keys.shardKey, "x") + 1) % 256)).rejects.toBeInstanceOf(ManifestError);
  await expect(decodeRoot(keys, await seal(BlobKind.Root, { v: 1, parent: null, device: "d", time: 1, shards: { "256": id(1) } }))).rejects.toBeInstanceOf(ManifestError);
  await expect(decodeRoot(keys, await seal(BlobKind.Root, { v: 1, parent: "nope", device: "d", time: 1, shards: {} }))).rejects.toBeInstanceOf(ManifestError);
  await expect(decodeRoot(keys, (await sealBlob(keys, BlobKind.Root, new Uint8Array([1, 2, 3]))).bytes)).rejects.toBeInstanceOf(ManifestError);
});

test("a file called __proto__ survives the round trip", async () => {
  const m: Manifest = new Map([["__proto__", entryFor(new Uint8Array(2))]]);
  const enc = await encodeManifest(keys, m, meta);
  const loaded = await loadManifest(keys, enc.rootId, async (i) => enc.blobs.get(i)!);
  expect(loaded.manifest.get("__proto__")).toEqual(m.get("__proto__")!);
  expect((await openBlob(keys, enc.blobs.get(enc.rootId)!)).kind).toBe(BlobKind.Root);
});

/** A valid raw deflate stream made of stored (uncompressed) blocks, built by hand. */
function storedDeflate(data: Uint8Array): Uint8Array {
  const parts: number[] = [];
  const max = 65535;
  for (let o = 0; o === 0 || o < data.length; o += max) {
    const n = Math.min(max, data.length - o);
    const last = o + n >= data.length ? 1 : 0;
    parts.push(last, n & 255, n >> 8, ~n & 255, (~n >> 8) & 255, ...data.subarray(o, o + n));
  }
  return Uint8Array.from(parts);
}

test("different deflate outputs of the same JSON give the same blob ID, and both decode", async () => {
  const files = new Map([["a.md", entryFor(new TextEncoder().encode("hello there"))]]);
  const viaStream = await encodeShard(keys, files);
  const json = new TextEncoder().encode(canonicalJson({ v: 1, files: { "a.md": files.get("a.md") } }));
  const stored = storedDeflate(json);
  expect(await deflateRaw(json)).not.toEqual(stored);
  const viaStored = await sealBlob(keys, BlobKind.Shard, stored, sortedRefs(files), undefined, json);
  expect(viaStored.id).toBe(viaStream.id);
  expect(viaStored.bytes).not.toEqual(viaStream.bytes);
  const a = await decodeShard(keys, viaStream.bytes, viaStream.id);
  const b = await decodeShard(keys, viaStored.bytes, viaStream.id);
  expect(b).toEqual(a);
  expect(b.files["a.md"]).toEqual(files.get("a.md")!);
  // The same holds for roots.
  const root = await encodeRoot(keys, meta, new Map([[3, viaStream.id]]));
  const rjson = new TextEncoder().encode(canonicalJson(root.root));
  const rStored = await sealBlob(keys, BlobKind.Root, storedDeflate(rjson), [viaStream.id], undefined, rjson);
  expect(rStored.id).toBe(root.id);
  expect(await decodeRoot(keys, rStored.bytes, root.id)).toEqual(root.root);
  // A JSON change under the same ID is caught: ID is over the JSON, not the compressed bytes.
  const other = new TextEncoder().encode(canonicalJson({ v: 1, files: {} }));
  const wrong = await sealBlob(keys, BlobKind.Shard, storedDeflate(other), [], undefined, json);
  await expect(decodeShard(keys, wrong.bytes)).rejects.toBeInstanceOf(BlobIdMismatchError);
});

function sortedRefs(files: Map<string, FileEntry>): string[] {
  return [...new Set([...files.values()].flatMap((e) => e.b))].sort();
}
