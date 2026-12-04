import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobKind, TransportError, type VaultConfig } from "@yase/core";
import { HttpTransport, admin, redeemInvite } from "../src";
import { setupLink, safeText, publicUrlWarnings } from "../src/cli";
import { terminalQr } from "../src/qr";
import { openCtx } from "../src/db";
import { createHandler } from "../src/http";
import { BASE, T0, cleanup, count, fakeBlob, commitId, commitOn, putFile, putTree, setup, type Env } from "./util";

let env: Env;
afterEach(() => cleanup(env));
const f = () => (u: string, i?: RequestInit) => env.server.fetch(new Request(u, i), "9.9.9.9");
const cfg = (vault: string) => ({ format: 1, vaultId: vault }) as unknown as VaultConfig;

test("invites are one time and expire after 10 minutes; redeem gives a working token", async () => {
  env = setup();
  const { invite } = admin.createInvite(env.server.ctx, env.vault, "phone", null);
  const r = await redeemInvite(BASE, invite, "ios", "2.0", f());
  expect(r.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(invite).toMatch(/^[0-9a-z]{25}$/);
  expect(r.deviceId).toMatch(/^[a-z][0-9a-z]{23}$/);
  expect(r.vaultId).toBe(env.vault);
  await expect(redeemInvite(BASE, invite, "ios", "2.0", f())).rejects.toMatchObject({ status: 403 });
  const t = new HttpTransport(BASE, r.token, { platform: "ios", version: "2.0", fetch: f() });
  expect(await t.getHead()).toEqual({ commitId: null, rootId: null });

  const second = admin.createInvite(env.server.ctx, env.vault, "late", null);
  env.clock.t += 10 * 60_000 + 1;
  await expect(redeemInvite(BASE, second.invite, "x", "1", f())).rejects.toBeInstanceOf(TransportError);
  await expect(redeemInvite(BASE, "nonsense", "x", "1", f())).rejects.toMatchObject({ status: 403 });
  // only the hash is stored
  const rows = env.server.db.query("SELECT hash FROM invites").all() as { hash: string }[];
  expect(rows.some((x) => x.hash === invite)).toBe(false);
  const dev = env.server.db.query("SELECT token_hash FROM devices").all() as { token_hash: string }[];
  expect(dev.some((x) => x.token_hash === r.token)).toBe(false);
});

test("a device creates invites for its own vault, 5 per hour", async () => {
  env = setup();
  const { t } = await env.device("a");
  for (let i = 0; i < 5; i++) {
    const inv = await t.createInvite(`n${i}`);
    expect(inv.expiresAt).toBe(T0 + 10 * 60_000);
  }
  await expect(t.createInvite("six")).rejects.toMatchObject({ status: 429 });
  env.clock.t += 3_600_001;
  const inv = await t.createInvite("again");
  const redeemed = await redeemInvite(BASE, inv.invite, "p", "v", f());
  expect(redeemed.vaultId).toBe(env.vault);
});

test("revoked token gets 401; devices show platform, version, last ip; no token hashes", async () => {
  env = setup();
  const a = await env.device("a", "1.1.1.1");
  const b = await env.device("b", "2.2.2.2");
  env.clock.t += 5000;
  await a.t.getHead();
  const { devices, events } = await a.t.devices();
  const da = devices.find((d) => d.name === "a")!;
  expect(da).toMatchObject({ platform: "linux", version: "1.0", lastIp: "1.1.1.1", lastSeen: env.clock.t, revoked: false });
  expect(JSON.stringify(devices)).not.toContain("token");
  expect(events.length).toBeLessThanOrEqual(20);
  admin.revokeDevice(env.server.ctx, env.vault, b.deviceId);
  await expect(b.t.getHead()).rejects.toMatchObject({ status: 401 });
  await a.t.getHead(); // others unaffected
  expect((await a.t.devices()).devices.find((d) => d.name === "b")!.revoked).toBe(true);
});

test("audit records the main events", async () => {
  env = setup();
  const a = await env.device("a");
  await commitOn(a.t, (await putTree(a.t, [await putFile(a.t)])).root);
  await a.t.putConfig(0, cfg(env.vault));
  const types = admin.auditLog(env.server.ctx, env.vault, 100).map((e) => e.type);
  for (const want of ["invite_created", "invite_redeemed", "device_added", "new_ip", "commit", "config_change"]) expect(types).toContain(want);
  const id = admin.rollback(env.server.ctx, env.vault, (await a.t.log())[0]!.commitId);
  admin.revokeDevice(env.server.ctx, env.vault, a.deviceId);
  const after = admin.auditLog(env.server.ctx, env.vault, 100).map((e) => e.type);
  expect(after).toContain("rollback");
  expect(after).toContain("device_revoked");
  expect(id).toMatch(/^[0-9a-f]{32}$/);
});

test("new IP is audited once per address; X-Forwarded-For only with trustProxy", async () => {
  env = setup();
  const a = await env.device("a", "1.1.1.1");
  const hit = (ip: string, xff?: string) =>
    env.server.fetch(new Request(`${BASE}/v1/head`, { headers: { authorization: `Bearer ${a.token}`, ...(xff ? { "x-forwarded-for": xff } : {}) } }), ip);
  await hit("1.1.1.1");
  await hit("3.3.3.3", "7.7.7.7, 8.8.8.8");
  await hit("3.3.3.3");
  expect(admin.auditLog(env.server.ctx, env.vault, 100).filter((e) => e.type === "new_ip").map((e) => e.detail).sort()).toEqual(["1.1.1.1", "3.3.3.3"]);
  expect(admin.listDevices(env.server.ctx, env.vault)[0]!.lastIp).toBe("3.3.3.3");
  cleanup(env);
  env = setup({ trustProxy: true });
  const b = await env.device("b", "1.1.1.1");
  const xhit = (xff: string) =>
    env.server.fetch(new Request(`${BASE}/v1/head`, { headers: { authorization: `Bearer ${b.token}`, "x-forwarded-for": xff } }), "3.3.3.3");
  // The client wrote 7.7.7.7; the proxy appended 8.8.8.8. Only the proxy's entry counts.
  await xhit("7.7.7.7, 8.8.8.8");
  expect(admin.listDevices(env.server.ctx, env.vault)[0]!.lastIp).toBe("8.8.8.8");
  await xhit("2001:db8::1");
  expect(admin.listDevices(env.server.ctx, env.vault)[0]!.lastIp).toBe("2001:db8::1");
  // Not an IP: fall back to the socket address.
  for (const junk of ["evil\u001b[2J", "7.7.7.7, not-an-ip", "", " , "]) {
    await xhit(junk);
    expect(admin.listDevices(env.server.ctx, env.vault)[0]!.lastIp).toBe("3.3.3.3");
    await xhit("8.8.8.8");
  }
  cleanup(env);
  env = setup({ trustProxy: "cloudflare" });
  const c = await env.device("c", "1.1.1.1");
  const cf = (headers: Record<string, string>) =>
    env.server.fetch(new Request(`${BASE}/v1/head`, { headers: { authorization: `Bearer ${c.token}`, ...headers } }), "3.3.3.3");
  await cf({ "cf-connecting-ip": "9.9.9.9", "x-forwarded-for": "7.7.7.7" });
  expect(admin.listDevices(env.server.ctx, env.vault)[0]!.lastIp).toBe("9.9.9.9");
  await cf({ "x-forwarded-for": "7.7.7.7" });
  expect(admin.listDevices(env.server.ctx, env.vault)[0]!.lastIp).toBe("3.3.3.3");
  await cf({ "cf-connecting-ip": "9.9.9.9" });
  await cf({ "cf-connecting-ip": "999.1.1.1" });
  expect(admin.listDevices(env.server.ctx, env.vault)[0]!.lastIp).toBe("3.3.3.3");
});

test("client labels lose control characters; every answer says no-store", async () => {
  env = setup();
  const a = await env.device("a", "1.1.1.1");
  const res = await env.server.fetch(new Request(`${BASE}/v1/head`, { headers: { authorization: `Bearer ${a.token}`, "x-yase-platform": "lin\u001b[31mux\u0007", "x-yase-version": "1.0\u009b2J" } }), "1.1.1.1");
  expect(res.status).toBe(200);
  const d = admin.listDevices(env.server.ctx, env.vault)[0]!;
  expect(d.platform).toBe("lin[31mux");
  expect(d.version).toBe("1.02J");
  const blob = fakeBlob(BlobKind.File);
  for (const r of [
    res,
    await env.server.fetch(new Request(`${BASE}/v1/head`), "1.1.1.1"),
    await env.server.fetch(new Request(`${BASE}/nope`), "1.1.1.1"),
    await env.server.fetch(new Request(`${BASE}/v1/blobs/${blob.id}`, { method: "PUT", body: blob.bytes, headers: { authorization: `Bearer ${a.token}` } }), "1.1.1.1"),
    await env.server.fetch(new Request(`${BASE}/v1/blobs/${blob.id}`, { headers: { authorization: `Bearer ${a.token}` } }), "1.1.1.1"),
  ]) expect(r.headers.get("cache-control")).toBe("no-store");
});

test("rate-limit buckets stay bounded under a flood of new IPs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yase-buckets-"));
  // Default rates: a bucket takes 4 s to refill, so during the flood none are idle.
  const ctx = openCtx({ dataDir: dir, clock: () => T0, log: false, rate: { perSec: 50, burst: 200 } });
  try {
    const handler = createHandler(ctx);
    const redeem = (ip: string) => handler(new Request(`${BASE}/v1/invites/redeem`, { method: "POST", body: "{}" }), ip);
    let max = 0;
    for (let i = 0; i < 25_000; i++) {
      await redeem(`10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`);
      max = Math.max(max, handler.bucketCount());
    }
    expect(max).toBeLessThanOrEqual(10_000);
    // A hot IP is still limited after the trims.
    let limited = 0;
    // Refused either by the rate limit (429) or, once out of strikes, by an empty 404.
    for (let i = 0; i < 300; i++) if ((await redeem("192.0.2.1")).status !== 400) limited++;
    expect(limited).toBeGreaterThan(50);
  } finally {
    ctx.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("safeText strips terminal escapes and bidi overrides, keeps other text", () => {
  expect(safeText("Bérnard’s phone 📱")).toBe("Bérnard’s phone 📱");
  expect(safeText("a\u001b[2Jb\u009bc\r\nd\u202eevil\u2066x")).toBe("a?[2Jb?c??d?evil?x");
});

test("publicUrlWarnings flags missing, plain http and odd addresses", () => {
  expect(publicUrlWarnings("https://yase.example.com")).toEqual([]);
  expect(publicUrlWarnings("http://localhost:8787")).toEqual([]);
  expect(publicUrlWarnings("http://box.tail1234.ts.net")).toEqual([]);
  expect(publicUrlWarnings(undefined)[0]).toMatch(/not set/);
  expect(publicUrlWarnings("http://yase.example.com")[0]).toMatch(/clear/);
  expect(publicUrlWarnings("yase.example.com")[0]).toMatch(/not a URL/);
  expect(publicUrlWarnings("ftp://yase.example.com")[0]).toMatch(/http or https/);
});

test("vault delete needs the name, removes everything, and is safe to rerun", async () => {
  env = setup();
  const { t } = await env.device("phone");
  await putFile(t);
  const { existsSync, mkdirSync } = await import("node:fs");
  const blobDir = join(env.dir, "blobs", env.vault);
  expect(existsSync(blobDir)).toBe(true);
  const keep = admin.createVault(env.server.ctx, "keep");
  expect(admin.listVaults(env.server.ctx).map((v) => v.name).sort()).toEqual(["keep", "test"]);
  expect(() => admin.deleteVault(env.server.ctx, "test", "nope")).toThrow(/--confirm test/);
  // A run killed after moving the blobs aside leaves the vault in the database. Rerunning finishes it.
  mkdirSync(join(env.dir, "blobs", `.deleted-${env.vault}`), { recursive: true });
  const r = admin.deleteVault(env.server.ctx, env.vault, "test");
  expect(r).toMatchObject({ name: "test", devices: 1, blobs: 1 });
  expect(existsSync(blobDir)).toBe(false);
  expect(existsSync(join(env.dir, "blobs", `.deleted-${env.vault}`))).toBe(false);
  for (const tbl of ["devices", "commits", "blobs", "audit", "invites", "configs", "heads", "refs", "gc_runs"])
    expect(count(env, `SELECT COUNT(*) AS n FROM ${tbl} WHERE vault='${env.vault}'`)).toBe(0);
  expect(count(env, "SELECT COUNT(*) AS n FROM device_ips")).toBe(0);
  await expect(t.getHead()).rejects.toMatchObject({ status: 401 });
  expect(admin.listVaults(env.server.ctx).map((v) => v.id)).toEqual([keep]);
  expect(() => admin.deleteVault(env.server.ctx, "test", "test")).toThrow(/no such vault/);
});

test("a device can rename itself, and status carries the server version", async () => {
  env = setup();
  const { t, deviceId } = await env.device("phone");
  await t.renameDevice("Pixel 9");
  const { devices, events } = await t.devices();
  expect(devices.find((d) => d.deviceId === deviceId)?.name).toBe("Pixel 9");
  expect(events.some((e) => e.type === "device_renamed" && e.deviceId === deviceId)).toBe(true);
  await expect(t.renameDevice("   ")).rejects.toMatchObject({ status: 400 });
  const pkg = (await Bun.file(join(import.meta.dir, "../package.json")).json()) as { version: string };
  expect((await t.status()).serverVersion).toBe(pkg.version);
});
