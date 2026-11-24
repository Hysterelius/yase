import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startProxy, netemSupport, type NetProfile, type Proxy } from "../src/proxy";

// 8 Mbit/s is exactly 1,000,000 bytes per second.
const slow: NetProfile = { id: "good", label: "test", mbit: 8, rttMs: 100, lossPct: 0 };
const BYTES = 500_000;

let upstream: ReturnType<typeof Bun.serve>;
let proxy: Proxy;
let direct: string;

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/echo-size") return Response.json({ n: (await req.arrayBuffer()).byteLength });
      if (url.pathname === "/blob") return new Response(new Uint8Array(Number(url.searchParams.get("n"))));
      return new Response("ok");
    },
  });
  direct = `http://127.0.0.1:${upstream.port}`;
  proxy = await startProxy({ upstream: direct, profile: slow });
});
afterAll(async () => {
  await proxy.stop();
  await upstream.stop(true);
});

const within = (actual: number, expected: number, tol = 0.1): void => {
  expect(actual).toBeGreaterThan(expected * (1 - tol));
  expect(actual).toBeLessThan(expected * (1 + tol));
};

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const t = performance.now();
  const value = await fn();
  return { ms: performance.now() - t, value };
}

describe("throttling proxy", () => {
  test("upload pacing: 500 kB at 1 MB/s plus one RTT", async () => {
    proxy.resetStats();
    const { ms, value } = await timed(async () => (await fetch(`${proxy.url}/echo-size`, { method: "PUT", body: new Uint8Array(BYTES) })).json());
    expect(value).toEqual({ n: BYTES });
    within(ms, 500 + 100);
    expect(proxy.stats()).toEqual({ requests: 1, bytesUp: BYTES, bytesDown: expect.any(Number) as unknown as number });
  });

  test("download pacing: 500 kB at 1 MB/s plus one RTT", async () => {
    proxy.resetStats();
    const { ms, value } = await timed(async () => (await fetch(`${proxy.url}/blob?n=${BYTES}`)).arrayBuffer());
    expect(value.byteLength).toBe(BYTES);
    within(ms, 500 + 100);
    expect(proxy.stats().bytesDown).toBe(BYTES);
  });

  test("the link is shared: two uploads at once take as long as one of double size", async () => {
    const { ms } = await timed(() => Promise.all([0, 1].map(() => fetch(`${proxy.url}/echo-size`, { method: "PUT", body: new Uint8Array(BYTES / 2) }).then((r) => r.json()))));
    within(ms, 500 + 100);
  });

  test("directions are separate: an upload and a download overlap", async () => {
    const { ms } = await timed(() => Promise.all([fetch(`${proxy.url}/echo-size`, { method: "PUT", body: new Uint8Array(BYTES) }).then((r) => r.json()), fetch(`${proxy.url}/blob?n=${BYTES}`).then((r) => r.arrayBuffer())]));
    within(ms, 500 + 100);
  });

  test("latency: one RTT per request", async () => {
    const fast = await startProxy({ upstream: direct, profile: { ...slow, mbit: null, rttMs: 80 } });
    try {
      await fetch(`${fast.url}/x`); // warm the connection
      const { ms } = await timed(async () => {
        for (let i = 0; i < 5; i++) await (await fetch(`${fast.url}/x`)).text();
      });
      within(ms, 400);
      expect(fast.stats().requests).toBe(6);
    } finally {
      await fast.stop();
    }
  });

  test("a LAN profile adds almost nothing", async () => {
    const lan = await startProxy({ upstream: direct, profile: { id: "lan", label: "LAN", mbit: null, rttMs: 0, lossPct: 0 } });
    try {
      const { ms, value } = await timed(async () => (await fetch(`${lan.url}/blob?n=5000000`)).arrayBuffer());
      expect(value.byteLength).toBe(5_000_000);
      expect(ms).toBeLessThan(500);
    } finally {
      await lan.stop();
    }
  });

  test("loss is reported as not applied unless tc netem really worked", async () => {
    expect(proxy.lossApplied).toBe(false);
    // Only detect here. Applying loss would change the whole machine's loopback.
    const n = netemSupport();
    expect(typeof n.available).toBe("boolean");
    expect(n.note.length).toBeGreaterThan(0);
  });
});
