import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "../src";
import { listenConfig } from "../src/cli";
import { optionsFromEnv } from "../src/db";

let dir: string;
let pem: { cert: string; key: string };

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "yase-tls-"));
  const r = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
    "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=localhost"]);
  if (r.exitCode !== 0) throw new Error(`openssl failed: ${r.stderr.toString()}`);
  pem = { cert: readFileSync(join(dir, "cert.pem"), "utf8"), key: readFileSync(join(dir, "key.pem"), "utf8") };
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("listenConfig: plain HTTP by default, TLS with HTTP/3 when both files are set", () => {
  expect(listenConfig({})).toEqual({ port: 8787, hostname: "0.0.0.0" });
  expect(listenConfig({ PORT: "9000", YASE_HOST: "127.0.0.1" }, "9100")).toEqual({ port: 9100, hostname: "127.0.0.1" });
  const env = { YASE_TLS_CERT: join(dir, "cert.pem"), YASE_TLS_KEY: join(dir, "key.pem") };
  expect(listenConfig(env).tls).toEqual({ ...pem, http3: true });
  expect(listenConfig({ ...env, YASE_HTTP3: "0" }).tls?.http3).toBe(false);
  // Behind a proxy, HTTP/3 is off unless asked for: devices can't reach yase's UDP port.
  expect(listenConfig({ ...env, TRUST_PROXY: "cloudflare" }).tls?.http3).toBe(false);
  expect(listenConfig({ ...env, TRUST_PROXY: "cloudflare", YASE_HTTP3: "1" }).tls?.http3).toBe(true);
  for (const bad of ["abc", "-1", "65536", "80.5", "", " 80"]) expect(() => listenConfig({ PORT: bad })).toThrow(/bad port/);
  expect(() => listenConfig({}, "x")).toThrow(/bad port/);
  expect(() => listenConfig({ YASE_TLS_CERT: join(dir, "missing.pem"), YASE_TLS_KEY: env.YASE_TLS_KEY })).toThrow(/ENOENT|no such file/);
  expect(() => listenConfig({ YASE_TLS_CERT: env.YASE_TLS_CERT })).toThrow(/both/);
  expect(() => listenConfig({ YASE_TLS_KEY: env.YASE_TLS_KEY })).toThrow(/both/);
});

test("TRUST_PROXY=cloudflare picks the Cloudflare header", () => {
  expect(optionsFromEnv({}).trustProxy).toBe(false);
  expect(optionsFromEnv({ TRUST_PROXY: "1" }).trustProxy).toBe(true);
  expect(optionsFromEnv({ TRUST_PROXY: "Cloudflare" }).trustProxy).toBe("cloudflare");
});

async function withServer(http3: boolean, f: (base: string) => Promise<void>, opts: { maxBlobBytes?: number } = {}) {
  const data = mkdtempSync(join(tmpdir(), "yase-tls-data-"));
  let server: Server | undefined;
  try {
    server = createServer({ dataDir: data, log: false, ...opts });
    const s = server.listen(0, "127.0.0.1", { ...pem, http3 });
    await f(`https://127.0.0.1:${s.port}`);
  } finally {
    server?.stop();
    rmSync(data, { recursive: true, force: true });
  }
}
const tls = { rejectUnauthorized: false };
const headers = { authorization: `Bearer ${"0".repeat(64)}` };

test("TLS server answers over HTTP/1.1, HTTP/2 and HTTP/3 and advertises HTTP/3", async () => {
  await withServer(true, async (base) => {
    const h1 = await fetch(`${base}/v1/head`, { tls, headers, protocol: "http1.1" });
    expect(h1.status).toBe(401);
    expect(h1.headers.get("alt-svc")).toContain("h3=");
    expect(h1.headers.get("cache-control")).toBe("no-store");
    for (const protocol of ["http2", "http3"] as const) expect((await fetch(`${base}/v1/head`, { tls, headers, protocol })).status).toBe(401);
  });
});

test("with HTTP/3 off there is no Alt-Svc and HTTP/2 still works", async () => {
  await withServer(false, async (base) => {
    const h1 = await fetch(`${base}/v1/head`, { tls, protocol: "http1.1" });
    expect(h1.headers.get("alt-svc")).toBeNull();
    expect((await fetch(`${base}/v1/head`, { tls, headers, protocol: "http2" })).status).toBe(401);
  });
});

test("the upload limit holds on every protocol, with or without a length", async () => {
  await withServer(true, async (base) => {
    const id = "ab".repeat(32);
    const big = new Uint8Array(64 * 1024);
    for (const protocol of ["http1.1", "http2", "http3"] as const) {
      const r = await fetch(`${base}/v1/blobs/${id}`, { method: "PUT", body: big, tls, protocol, headers: { authorization: `Bearer ${"0".repeat(64)}` } });
      expect([401, 413]).toContain(r.status);
      // A stream has no Content-Length, so Bun's own body limit must catch it.
      const stream = new ReadableStream({ pull: (c) => { c.enqueue(new Uint8Array(16 * 1024)); }, });
      const s = await fetch(`${base}/v1/invites/redeem`, { method: "POST", body: stream, tls, protocol });
      expect(s.status).toBe(413);
    }
  }, { maxBlobBytes: 1024 });
});

test("a key that doesn't match the certificate fails at start", () => {
  const data = mkdtempSync(join(tmpdir(), "yase-tls-data-"));
  const other = Bun.spawnSync(["openssl", "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"]).stdout.toString();
  const server = createServer({ dataDir: data, log: false });
  try {
    expect(() => server.listen(0, "127.0.0.1", { cert: pem.cert, key: other, http3: true })).toThrow(/MISMATCH/);
    expect(() => server.listen(0, "127.0.0.1", { cert: "nope", key: "nope", http3: true })).toThrow();
  } finally {
    server.stop();
    rmSync(data, { recursive: true, force: true });
  }
});
