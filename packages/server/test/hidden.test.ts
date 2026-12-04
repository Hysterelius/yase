import { afterEach, expect, test } from "bun:test";
import { listenConfig } from "../src/cli";
import { STRIKES } from "../src/http";
import { CUID_RE, INVITE_RE, TOKEN_RE, cuid, newInvite, newToken } from "../src/ids";
import { BASE, cleanup, setup, type Env } from "./util";

let env: Env | undefined;
afterEach(() => cleanup(env));

const get = (path: string, ip = "198.51.100.7", headers: Record<string, string> = {}) =>
  env!.server.fetch(new Request(`${BASE}${path}`, { headers }), ip);

test("strangers get an empty 404 everywhere", async () => {
  env = setup();
  for (const path of ["/", "/index.html", "/.env", "/wp-login.php", "/v1/head", "/v1/config", "/v1/"]) {
    const r = await get(path);
    expect(r.status).toBe(404);
    expect(await r.text()).toBe("");
    expect(r.headers.get("content-type")).toBeNull();
  }
});

test("an address out of strikes gets nothing, but valid tokens still work from it", async () => {
  env = setup();
  const { token } = await env.device("laptop", "203.0.113.9");
  const ip = "203.0.113.9";
  for (let i = 0; i < STRIKES.burst; i++) await get(`/probe-${i}`, ip);
  // A wrong token used to get a 401. Now it gets nothing.
  const bad = await get("/v1/head", ip, { authorization: `Bearer ${"0".repeat(64)}` });
  expect(bad.status).toBe(404);
  expect(await bad.text()).toBe("");
  const good = await get("/v1/head", ip, { authorization: `Bearer ${token}` });
  expect(good.status).toBe(200);
  // Other addresses are not affected.
  expect((await get("/v1/head", "198.51.100.1", { authorization: `Bearer ${"0".repeat(64)}` })).status).toBe(401);
});

test("old hex tokens keep working", async () => {
  env = setup();
  const { token, t } = await env.device();
  // Swap the new token for an old-style one in the database.
  const old = "ab".repeat(32);
  const hash = new Bun.CryptoHasher("sha256").update(old).digest("hex");
  env.server.db.run("UPDATE devices SET token_hash=? WHERE token_hash=?", [hash, new Bun.CryptoHasher("sha256").update(token).digest("hex")]);
  expect((await get("/v1/head", "10.0.0.1", { authorization: `Bearer ${old}` })).status).toBe(200);
  await expect(t.getHead()).rejects.toMatchObject({ status: 401 });
});

test("invite codes ignore case and spaces", async () => {
  env = setup();
  const { admin } = await import("../src");
  const { invite } = admin.createInvite(env.server.ctx, env.vault, "phone", null);
  const typed = invite.toUpperCase().replace(/(.{5})/g, "$1 ").trim();
  expect(admin.redeemInvite(env.server.ctx, typed, "ios", "1").token).toMatch(TOKEN_RE);
});

test("ids have the right shape and don't repeat", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i++) {
    const c = cuid();
    expect(c).toMatch(CUID_RE);
    seen.add(c);
    expect(newInvite()).toMatch(INVITE_RE);
    expect(newToken()).toMatch(TOKEN_RE);
  }
  expect(seen.size).toBe(2000);
});

const page = async (headers: Record<string, string> = {}, ip = "198.51.100.20") => {
  const r = await get("/status-internal", ip, headers);
  return { status: r.status, type: r.headers.get("content-type"), html: await r.text() };
};

test("status page: not ready with no vault and no public URL, and leaks nothing", async () => {
  env = setup({ publicUrl: undefined });
  env.server.db.run("DELETE FROM vaults");
  const p = await page();
  expect(p.status).toBe(200);
  expect(p.type).toContain("text/html");
  expect(p.html).toContain("not ready");
  expect(p.html).toContain("noindex");
  // No data folder, IP, vault ID or count.
  expect(p.html).not.toContain(env.dir);
  expect(p.html).not.toContain(env.vault);
  expect(p.html).not.toContain("198.51.100.20");
});

test("status page: ready when everything matches", async () => {
  env = setup({ publicUrl: "https://yase.test" });
  const r = await env.server.fetch(new Request("https://yase.test/status-internal"), "198.51.100.20");
  const html = await r.text();
  expect(html).toContain("yase is ready");
  expect(html).not.toContain(env.vault);
});

test("status page: spots the wrong address, plain HTTP and a missing TRUST_PROXY", async () => {
  env = setup({ publicUrl: "https://other.example" });
  const p = await page({ "cf-connecting-ip": "1.2.3.4" });
  expect(p.html).toContain("not ready");
  expect(p.html).toContain("TRUST_PROXY=cloudflare");
  expect(p.html).not.toContain("other.example");
  expect(p.html).not.toContain("1.2.3.4");
});

test("status page: TRUST_PROXY=cloudflare without Cloudflare in front is flagged", async () => {
  env = setup({ publicUrl: "https://yase.test", trustProxy: "cloudflare" });
  const p = await page();
  expect(p.html).toContain("Reach yase through Cloudflare");
});

test("YASE_HOST set to a URL fails with a clear message", () => {
  expect(() => listenConfig({ YASE_HOST: "https://yase.example.com" })).toThrow(/YASE_PUBLIC_URL/);
  expect(listenConfig({ YASE_HOST: "::1" }).hostname).toBe("::1");
  expect(listenConfig({ YASE_HOST: "[::1]" }).hostname).toBe("[::1]");
});

test("rate limits survive the wall clock stepping back", async () => {
  const { setSystemTime } = await import("bun:test");
  env = setup({ rate: { perSec: 1000, burst: 1000 } });
  const { token } = await env.device();
  try {
    expect((await get("/v1/head", "10.0.0.1", { authorization: `Bearer ${token}` })).status).toBe(200);
    setSystemTime(new Date(Date.now() - 3_600_000));
    expect((await get("/v1/head", "10.0.0.1", { authorization: `Bearer ${token}` })).status).toBe(200);
  } finally {
    setSystemTime();
  }
});

test("/healthz answers only local, unproxied requests, and isn't logged", async () => {
  const lines: string[] = [];
  env = setup({ log: (l) => lines.push(l) });
  const h = (ip: string, headers: Record<string, string> = {}) => env!.server.fetch(new Request(`${BASE}/healthz`, { headers }), ip);
  expect((await h("127.0.0.1")).status).toBe(204);
  expect((await h("::1")).status).toBe(204);
  expect(lines).toEqual([]);
  expect((await h("203.0.113.5")).status).toBe(404);
  expect((await h("127.0.0.1", { "cf-connecting-ip": "203.0.113.5" })).status).toBe(404);
  expect((await h("127.0.0.1", { "x-forwarded-for": "203.0.113.5" })).status).toBe(404);
});
