import { afterEach, expect, test } from "bun:test";
import { TransportError, type VaultConfig } from "@yase/core";
import { HttpTransport, admin, redeemInvite } from "../src";
import { terminalQr, setupLink } from "../src/cli";
import { BASE, T0, cleanup, commitId, commitOn, putFile, putTree, setup, type Env } from "./util";

let env: Env;
afterEach(() => cleanup(env));
const f = () => (u: string, i?: RequestInit) => env.server.fetch(new Request(u, i), "9.9.9.9");
const cfg = (vault: string) => ({ format: 1, vaultId: vault }) as unknown as VaultConfig;

test("invites are one time and expire after 10 minutes; redeem gives a working token", async () => {
  env = setup();
  const { invite } = admin.createInvite(env.server.ctx, env.vault, "phone", null);
  const r = await redeemInvite(BASE, invite, "ios", "2.0", f());
  expect(r.token).toMatch(/^[0-9a-f]{64}$/);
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
  await env.server.fetch(new Request(`${BASE}/v1/head`, { headers: { authorization: `Bearer ${b.token}`, "x-forwarded-for": "7.7.7.7, 8.8.8.8" } }), "3.3.3.3");
  expect(admin.listDevices(env.server.ctx, env.vault)[0]!.lastIp).toBe("7.7.7.7");
});

test("config: version CAS, validation, every version kept", async () => {
  env = setup();
  const { t } = await env.device();
  expect(await t.getConfig()).toBeNull();
  expect(await t.putConfig(0, cfg(env.vault))).toEqual({ ok: true, version: 1 });
  expect(await t.putConfig(0, cfg(env.vault))).toEqual({ ok: false });
  const c2 = { ...cfg(env.vault), chunkSize: 5 } as VaultConfig;
  expect(await t.putConfig(1, c2)).toEqual({ ok: true, version: 2 });
  expect(await t.getConfig()).toEqual({ version: 2, config: c2 });
  await expect(t.putConfig(2, { format: 1, vaultId: "other" } as unknown as VaultConfig)).rejects.toMatchObject({ status: 400 });
  await expect(t.putConfig(2, { format: 2, vaultId: env.vault } as unknown as VaultConfig)).rejects.toMatchObject({ status: 400 });
  expect((env.server.db.query("SELECT COUNT(*) AS n FROM configs").get() as { n: number }).n).toBe(2);
});

test("rate limit gives 429", async () => {
  env = setup({ rate: { perSec: 0, burst: 3 } });
  const a = await env.device();
  const codes: number[] = [];
  for (let i = 0; i < 6; i++) codes.push((await env.server.fetch(new Request(`${BASE}/v1/head`, { headers: { authorization: `Bearer ${a.token}` } }))).status);
  expect(codes.slice(0, 3)).toEqual([200, 200, 200]);
  expect(codes.slice(3)).toEqual([429, 429, 429]);
});

test("logs one JSON line per request without tokens or bodies", async () => {
  const lines: string[] = [];
  env = setup({ log: (l) => lines.push(l) });
  const a = await env.device();
  lines.length = 0;
  await a.t.getHead();
  await a.t.putBlob("a".repeat(64), new Uint8Array(3)).catch(() => {});
  expect(lines.length).toBe(2);
  const first = JSON.parse(lines[0]!);
  expect(first).toMatchObject({ method: "GET", path: "/v1/head", status: 200, device: a.deviceId });
  expect(lines.join("")).not.toContain(a.token);
});

test("HttpTransport covers every endpoint", async () => {
  env = setup();
  const { t } = await env.device();
  const file = await putFile(t);
  const tree = await putTree(t, [file]);
  const id = commitId();
  expect(await t.commit(null, id, tree.root)).toEqual({ ok: true, commitId: id });
  await t.ack(id);
  const st = await t.status();
  expect(st).toMatchObject({ commitCount: 1, blobCount: 3, orphanBytes: 0, historyBytes: 0 });
  expect(st.liveBytes).toBe(st.totalBytes);
  expect(st.lastCommitAt).toBe(T0);
  expect(st.lastGc).toBeNull();
  expect((await t.log())[0]).toMatchObject({ commitId: id, deviceName: "dev" });
  expect(await t.getBlob(file)).toBeInstanceOf(Uint8Array);
  expect((await t.devices()).devices.length).toBe(1);
});

test("setup link and QR code", () => {
  expect(setupLink("https://a.b/x", "abc")).toBe("obsidian://yase-setup?server=https%3A%2F%2Fa.b%2Fx&invite=abc");
  const qr = terminalQr("hello");
  expect(qr).toContain("\x1b[47m");
  expect(qr.split("\n").length).toBeGreaterThan(8);
});
