import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BlobKind, buildHeader, toHex } from "@yase/core";
import { BASE, cleanup, fakeBlob, rand, randomId, setup, type Env } from "./util";

let env: Env;
afterEach(() => cleanup(env));

async function put(token: string, id: string, bytes: Uint8Array) {
  return env.server.fetch(new Request(`${BASE}/v1/blobs/${id}`, { method: "PUT", body: bytes as BodyInit, headers: { authorization: `Bearer ${token}` } }));
}

test("upload validation", async () => {
  env = setup({ maxBlobBytes: 10_000 });
  const { token } = await env.device();
  const ok = fakeBlob(BlobKind.File);
  expect((await put(token, ok.id, ok.bytes)).status).toBe(201);
  // The ID isn't in the blob, so the server can't tell a blob filed under another ID. Clients can:
  // the ID is in the AEAD data, so such a blob fails to decrypt.
  expect((await put(token, randomId(), ok.bytes)).status).toBe(201);
  // bad magic
  const badMagic = fakeBlob(BlobKind.File);
  badMagic.bytes[0] = 0;
  expect((await put(token, badMagic.id, badMagic.bytes)).status).toBe(400);
  // bad version, bad kind, bad cipher, non-minimal ref count
  for (const [off, val] of [[1, 2], [2, 9], [3, 7], [4, 0x80]] as const) {
    const b = fakeBlob(BlobKind.File);
    b.bytes[off] = val;
    expect((await put(token, b.id, b.bytes)).status).toBe(400);
  }
  // too short, empty
  expect((await put(token, randomId(), rand(10))).status).toBe(400);
  // too big
  const big = fakeBlob(BlobKind.File, [], 20_000);
  expect((await put(token, big.id, big.bytes)).status).toBe(413);
  // file blob with refs
  const id = randomId();
  const header = buildHeader(BlobKind.File, [randomId()]);
  const withRefs = new Uint8Array(header.length + 64);
  withRefs.set(header);
  expect((await put(token, id, withRefs)).status).toBe(400);
  // bad id in URL
  expect((await put(token, "xyz", ok.bytes)).status).toBe(400);
  // unsorted refs
  const [a, b] = [randomId(), randomId()].sort() as [string, string];
  const bad = fakeBlob(BlobKind.Shard, [a]);
  const hdr = buildHeader(BlobKind.Shard, [b, a]);
  const unsorted = new Uint8Array(hdr.length + 64);
  unsorted.set(hdr);
  expect((await put(token, bad.id, unsorted)).status).toBe(400);
  // nothing rejected was stored (the two accepted above are)
  expect((env.server.db.query("SELECT COUNT(*) AS n FROM blobs").get() as { n: number }).n).toBe(2);
});

test("PUT is idempotent and never rewrites a stored blob", async () => {
  env = setup();
  const { token, t } = await env.device();
  const b = fakeBlob(BlobKind.Shard, [randomId()]);
  expect((await put(token, b.id, b.bytes)).status).toBe(201);
  // same id, different nonce and ciphertext: 200 and the first bytes stay
  const other = new Uint8Array(b.bytes);
  other.set(rand(40), other.length - 40);
  expect((await put(token, b.id, other)).status).toBe(200);
  expect(await t.getBlob(b.id)).toEqual(b.bytes);
  expect(await t.missingBlobs([b.id])).toEqual([]);
  // no temp files left behind
  const dir = join(env.dir, "blobs", env.vault, b.id.slice(0, 2));
  expect(readdirSync(dir)).toEqual([b.id]);
  expect(new Uint8Array(readFileSync(join(dir, b.id)))).toEqual(b.bytes);
});

test("concurrent identical PUTs store one blob", async () => {
  env = setup();
  const { token } = await env.device();
  const b = fakeBlob(BlobKind.File);
  const codes = (await Promise.all(Array.from({ length: 10 }, () => put(token, b.id, b.bytes)))).map((r) => r.status).sort();
  expect(codes.filter((c) => c === 201).length).toBe(1);
  expect(codes.filter((c) => c === 200).length).toBe(9);
});

test("missing, get 404, limits and auth", async () => {
  env = setup();
  const { t, token } = await env.device();
  const b = fakeBlob(BlobKind.File);
  await t.putBlob(b.id, b.bytes);
  const c = randomId();
  expect(await t.missingBlobs([b.id, c, c])).toEqual([c]);
  expect(await t.missingBlobs([])).toEqual([]);
  await expect(t.getBlob(c)).rejects.toMatchObject({ status: 404 });
  const tooMany = Array.from({ length: 10_001 }, () => "a".repeat(64));
  const res = await env.server.fetch(new Request(`${BASE}/v1/blobs/missing`, { method: "POST", body: JSON.stringify({ ids: tooMany }), headers: { authorization: `Bearer ${token}` } }));
  expect(res.status).toBe(400);
  const noAuth = await env.server.fetch(new Request(`${BASE}/v1/head`));
  // No token at all: an empty 404, so a scanner can't tell yase is here.
  expect(noAuth.status).toBe(404);
  expect(await noAuth.text()).toBe("");
  expect((await env.server.fetch(new Request(`${BASE}/v1/head`, { headers: { authorization: "Bearer nope" } }))).status).toBe(401);
});

test("blobs are namespaced per vault", async () => {
  env = setup();
  const a = await env.device();
  const { admin, HttpTransport } = await import("../src");
  const v2 = admin.createVault(env.server.ctx, "other");
  const inv = admin.createInvite(env.server.ctx, v2, "x", null).invite;
  const r = admin.redeemInvite(env.server.ctx, inv, "p", "v");
  const other = new HttpTransport(BASE, r.token, { platform: "p", version: "v", fetch: (u, i) => env.server.fetch(new Request(u, i)) });
  const b = fakeBlob(BlobKind.File);
  await a.t.putBlob(b.id, b.bytes);
  expect(await other.missingBlobs([b.id])).toEqual([b.id]);
  await expect(other.getBlob(b.id)).rejects.toMatchObject({ status: 404 });
  await other.putBlob(b.id, b.bytes); // separate row and file
  expect(existsSync(join(env.dir, "blobs", env.vault, b.id.slice(0, 2), b.id))).toBe(true);
  expect(existsSync(join(env.dir, "blobs", v2, b.id.slice(0, 2), b.id))).toBe(true);
  expect(toHex(await other.getBlob(b.id)).length).toBeGreaterThan(0);
});
