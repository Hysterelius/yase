import { setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobKind, buildHeader, toHex, type Transport } from "@yase/core";
import { HttpTransport, admin, createServer, type Options, type Server } from "../src";

// Every blob is fsynced. On slow disks, under a full parallel test run, 5 s is too tight.
setDefaultTimeout(30_000);

export const T0 = 1_700_000_000_000;
export const DAY = 86_400_000;
export const BASE = "http://yase.test";

export function rand(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}
export const randomId = () => toHex(rand(32));

/** A fake blob: real header, random nonce + "ciphertext". */
export function fakeBlob(kind: BlobKind, refs: string[] = [], bodyLen = 64, id = randomId()) {
  const sorted = [...new Set(refs)].sort();
  const header = buildHeader(kind, id, sorted);
  const bytes = new Uint8Array(header.length + 24 + 16 + bodyLen);
  bytes.set(header, 0);
  bytes.set(rand(bytes.length - header.length), header.length);
  return { id, bytes };
}

export interface Env {
  dir: string;
  clock: { t: number };
  server: Server;
  vault: string;
  /** Add a device; returns its transport and ids. */
  device(name?: string, ip?: string): Promise<{ t: HttpTransport; token: string; deviceId: string }>;
  close(): void;
  reopen(): Env;
}

export function setup(opts: Partial<Options> = {}, dir = mkdtempSync(join(tmpdir(), "yase-")), clock = { t: T0 }): Env {
  const server = createServer({ dataDir: dir, clock: () => clock.t, log: false, rate: { perSec: 1e6, burst: 1e6 }, ...opts });
  const existing = server.db.query("SELECT id FROM vaults LIMIT 1").get() as { id: string } | null;
  const vault = existing?.id ?? admin.createVault(server.ctx, "test");
  const env: Env = {
    dir,
    clock,
    server,
    vault,
    async device(name = "dev", ip = "10.0.0.1") {
      const { invite } = admin.createInvite(server.ctx, vault, name, null);
      const fetcher = (u: string, i?: RequestInit) => server.fetch(new Request(u, i), ip);
      const r = await (await import("../src")).redeemInvite(BASE, invite, "linux", "1.0", fetcher);
      return { t: new HttpTransport(BASE, r.token, { platform: "linux", version: "1.0", fetch: fetcher }), token: r.token, deviceId: r.deviceId };
    },
    close() {
      server.stop();
    },
    reopen() {
      server.stop();
      return setup(opts, dir, clock);
    },
  };
  return env;
}

export function cleanup(env: Env | undefined) {
  if (!env) return;
  try {
    env.close();
  } catch {}
  rmSync(env.dir, { recursive: true, force: true });
}

/** Upload a file blob, returns its id. */
export async function putFile(t: Transport, bodyLen = 64): Promise<string> {
  const b = fakeBlob(BlobKind.File, [], bodyLen);
  await t.putBlob(b.id, b.bytes);
  return b.id;
}

/** Upload shard(s) and a root over the given file ids. Returns root, shards. */
export async function putTree(t: Transport, files: string[], perShard = 3): Promise<{ root: string; shards: string[] }> {
  const shards: string[] = [];
  for (let i = 0; i < Math.max(files.length, 1); i += perShard) {
    const s = fakeBlob(BlobKind.Shard, files.slice(i, i + perShard));
    await t.putBlob(s.id, s.bytes);
    shards.push(s.id);
  }
  const r = fakeBlob(BlobKind.Root, shards);
  await t.putBlob(r.id, r.bytes);
  return { root: r.id, shards };
}

export const commitId = () => toHex(rand(16));

/** Commit a root on top of the current head. */
export async function commitOn(t: Transport, root: string, id = commitId()) {
  const h = await t.getHead();
  const r = await t.commit(h.commitId, id, root);
  if (!r.ok) throw new Error(`commit failed: ${JSON.stringify(r)}`);
  return id;
}

export const count = (env: Env, sql: string, ...p: (string | number)[]) =>
  (env.server.db.query(sql).get(...p) as { n: number }).n;
