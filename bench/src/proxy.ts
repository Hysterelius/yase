// Throttling HTTP proxy. Clients talk to the proxy; the proxy forwards to the
// upstream server.
//
// Model:
// - Bandwidth: one pacer per direction, shared by all requests, like one link.
//   A pacer is a token bucket with no burst: it hands out `rate` bytes per
//   second on a virtual clock, so concurrent transfers split the link and the
//   total time matches size / rate.
// - Latency: one RTT per request/response pair. Half is added before the
//   request goes upstream and half before the response comes back.
// - Counts cover request and response bodies, not headers.
// - Packet loss can't be done in user space. `tryApplyNetemLoss` uses `tc netem`
//   when it is installed and allowed, and says so when it is not.

import { spawnSync } from "node:child_process";

export type NetId = "lan" | "good" | "bad";

export interface NetProfile {
  id: NetId;
  label: string;
  /** Link speed in megabits per second, each way. `null` means no limit. */
  mbit: number | null;
  /** Round trip time in milliseconds. */
  rttMs: number;
  /** Packet loss in percent, applied only through tc netem. */
  lossPct: number;
}

export const NET_PROFILES: Record<NetId, NetProfile> = {
  lan: { id: "lan", label: "LAN", mbit: null, rttMs: 0, lossPct: 0 },
  good: { id: "good", label: "Good mobile", mbit: 20, rttMs: 60, lossPct: 1 },
  bad: { id: "bad", label: "Bad mobile", mbit: 3, rttMs: 200, lossPct: 1 },
};
export const NET_IDS: readonly NetId[] = ["lan", "good", "bad"];

export class Pacer {
  private next = 0;
  /** @param bytesPerSec `null` for no limit. */
  constructor(private readonly bytesPerSec: number | null) {}

  /** Resolves when `n` more bytes may pass. */
  async take(n: number): Promise<void> {
    if (this.bytesPerSec === null || n <= 0) return;
    const now = performance.now();
    const start = Math.max(now, this.next);
    this.next = start + (n / this.bytesPerSec) * 1000;
    const wait = this.next - now;
    if (wait > 0.5) await Bun.sleep(wait);
  }
}

export interface NetStats {
  requests: number;
  bytesUp: number;
  bytesDown: number;
}

export interface Proxy {
  /** Base URL clients should use. */
  url: string;
  readonly profile: NetProfile;
  /** True only when tc netem really added the loss. */
  readonly lossApplied: boolean;
  /** Why loss was not applied, when it was not. */
  readonly lossNote: string;
  stats(): NetStats;
  resetStats(): void;
  stop(): Promise<void>;
}

export interface ProxyOptions {
  upstream: string;
  profile: NetProfile;
  /** Try to add packet loss with tc netem. Default false. */
  loss?: boolean;
  port?: number;
}

const CHUNK = 16 * 1024;
const HOP_HEADERS = ["host", "connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length"];

export async function startProxy(opts: ProxyOptions): Promise<Proxy> {
  const { profile } = opts;
  const rate = profile.mbit === null ? null : (profile.mbit * 1_000_000) / 8;
  const upPacer = new Pacer(rate);
  const downPacer = new Pacer(rate);
  const stats: NetStats = { requests: 0, bytesUp: 0, bytesDown: 0 };
  const half = profile.rttMs / 2;
  const upstream = opts.upstream.replace(/\/+$/, "");

  const loss = opts.loss && profile.lossPct > 0 ? tryApplyNetemLoss(profile.lossPct) : { applied: false, note: opts.loss ? "profile has no loss" : "not requested", cleanup: () => {} };

  const server = Bun.serve({
    port: opts.port ?? 0,
    hostname: "127.0.0.1",
    maxRequestBodySize: 4 * 1024 ** 3,
    idleTimeout: 120,
    async fetch(req) {
      stats.requests++;
      const url = new URL(req.url);

      let body: ReadableStream<Uint8Array> | null = null;
      if (req.body && req.method !== "GET" && req.method !== "HEAD") {
        const reader = req.body.getReader();
        body = new ReadableStream<Uint8Array>({
          async pull(ctrl) {
            const { done, value } = await reader.read();
            if (done) return ctrl.close();
            // Pace in slices so a big read does not release at once.
            for (let o = 0; o < value.length; o += CHUNK) {
              const part = value.subarray(o, Math.min(o + CHUNK, value.length));
              await upPacer.take(part.length);
              stats.bytesUp += part.length;
              ctrl.enqueue(part);
            }
          },
          cancel: (r) => reader.cancel(r),
        });
      }

      if (half > 0) await Bun.sleep(half);

      const headers = new Headers(req.headers);
      for (const h of HOP_HEADERS) headers.delete(h);
      let up: Response;
      try {
        up = await fetch(upstream + url.pathname + url.search, {
          method: req.method,
          headers,
          body,
          redirect: "manual",
          // @ts-expect-error Bun accepts a stream body; the DOM types want `duplex`.
          duplex: "half",
        });
      } catch (e) {
        return new Response(`proxy: upstream failed: ${String(e)}`, { status: 502 });
      }

      if (half > 0) await Bun.sleep(half);

      const rh = new Headers(up.headers);
      for (const h of HOP_HEADERS) rh.delete(h);
      if (!up.body) return new Response(null, { status: up.status, statusText: up.statusText, headers: rh });
      const reader = up.body.getReader();
      const out = new ReadableStream<Uint8Array>({
        async pull(ctrl) {
          const { done, value } = await reader.read();
          if (done) return ctrl.close();
          for (let o = 0; o < value.length; o += CHUNK) {
            const part = value.subarray(o, Math.min(o + CHUNK, value.length));
            await downPacer.take(part.length);
            stats.bytesDown += part.length;
            ctrl.enqueue(part);
          }
        },
        cancel: (r) => reader.cancel(r),
      });
      return new Response(out, { status: up.status, statusText: up.statusText, headers: rh });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    profile,
    lossApplied: loss.applied,
    lossNote: loss.note,
    stats: () => ({ ...stats }),
    resetStats: () => {
      stats.requests = 0;
      stats.bytesUp = 0;
      stats.bytesDown = 0;
    },
    async stop() {
      loss.cleanup();
      await server.stop(true);
    },
  };
}

// ---------- Packet loss through tc netem ----------

export interface NetemResult {
  applied: boolean;
  note: string;
  cleanup(): void;
}

function run(cmd: string[]): { ok: boolean; out: string } {
  try {
    const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8", timeout: 5000 });
    return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
  } catch (e) {
    return { ok: false, out: String(e) };
  }
}

/** Whether `tc` could be used at all. Changes nothing. */
export function netemSupport(): { available: boolean; note: string } {
  if (process.platform !== "linux") return { available: false, note: "not Linux" };
  if (!run(["which", "tc"]).ok) return { available: false, note: "tc is not installed" };
  return { available: true, note: "tc is installed; permission is checked when loss is applied" };
}

/**
 * Add loss on the loopback device with `tc qdisc add dev lo root netem loss N%`.
 * This hits every localhost connection, so the proxy's upstream hop sees it too.
 * Needs Linux, `tc`, and rights to change qdiscs. Tries `sudo -n` (never asks for
 * a password). If anything fails, nothing changes and `applied` is false.
 */
export function tryApplyNetemLoss(pct: number): NetemResult {
  const none = (note: string): NetemResult => ({ applied: false, note, cleanup() {} });
  if (process.platform !== "linux") return none("not Linux");
  if (!run(["which", "tc"]).ok) return none("tc is not installed");
  const existing = run(["tc", "qdisc", "show", "dev", "lo"]);
  if (existing.ok && existing.out.includes("netem")) return none("lo already has a netem qdisc");
  const add = ["qdisc", "add", "dev", "lo", "root", "netem", "loss", `${pct}%`];
  let prefix: string[] = [];
  let r = run(["tc", ...add]);
  if (!r.ok && run(["sudo", "-n", "true"]).ok) {
    prefix = ["sudo", "-n"];
    r = run([...prefix, "tc", ...add]);
  }
  if (!r.ok) return none(`tc refused: ${r.out.split("\n")[0] ?? "no permission"}`);
  let done = false;
  const cleanup = (): void => {
    if (done) return;
    done = true;
    run([...prefix, "tc", "qdisc", "del", "dev", "lo", "root"]);
  };
  process.once("exit", cleanup);
  return { applied: true, note: `${pct}% loss on lo through tc netem`, cleanup };
}
