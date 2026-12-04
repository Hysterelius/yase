// HTTP layer: auth, rate limit, routing, logs. Handlers do no storage work themselves.

import { isIP } from "node:net";
import { isBlobId, isCommitId } from "@yase/core/src/format/header";
import * as admin from "./admin";
import { blobPath, hasBlob, missingBlobs, putBlob } from "./blobs";
import { setupChecks, statusPage } from "./checks";
import { applyCommit } from "./commit";
import { TOKEN_RE } from "./ids";
import { HttpError, all, audit, events, get, head, relaxed, run, sha256hex, status, type Ctx } from "./db";

const SEEN_EVERY_MS = 60_000;

/** Sent to devices in /v1/status, so the plugin can spot a version mismatch. Only devices with a token see it. */
const VERSION = ((await Bun.file(new URL("../package.json", import.meta.url)).json()) as { version: string }).version;

const MAX_JSON = 2 * 1024 * 1024;

/** Above this many rate-limit buckets, drop the ones that have refilled. Spoofed or rotating IPs can't grow memory forever. */
const MAX_BUCKETS = 10_000;

/**
 * Bot noise: each failed request without a valid token costs a strike. With none left, such requests get
 * an empty 404 and no log line. Without a well-formed token they don't touch the database either. A strike comes back every 30 s, so a scanner gets one try
 * per 30 s and a person who mistypes an invite a few times is never blocked. Valid tokens are never blocked,
 * so devices behind a shared address (a tunnel without TRUST_PROXY) keep working.
 */
export const STRIKES = { burst: 20, perSec: 1 / 30 };

/** Thrown for anything a stranger shouldn't learn exists. Answered with an empty 404, like a bare web server. */
const HIDDEN = new HttpError(404, "");
const hidden = () => new Response(null, { status: 404 });
const isLoopback = (ip: string | undefined) => !!ip && (ip === "::1" || ip.startsWith("127.") || ip.startsWith("::ffff:127."));

/** Client-sent labels are shown in terminals. Keep printable ASCII only, so they can't carry escape codes. */
export const printable = (s: string) => s.replace(/[^\x20-\x7e]/g, "");

interface Device {
  id: string;
  vault: string;
}

const json = (status: number, body: unknown) => Response.json(body, { status });

async function readBytes(req: Request, limit: number): Promise<Uint8Array> {
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > limit) throw new HttpError(413, "body too large");
  let buf: Uint8Array;
  try {
    buf = new Uint8Array(await req.arrayBuffer());
  } catch (e) {
    // A body with no Content-Length (chunked, HTTP/2, HTTP/3) only hits Bun's limit while it is read.
    if (/maxRequestBodySize/i.test((e as Error).message)) throw new HttpError(413, "body too large");
    throw new HttpError(400, "could not read body");
  }
  if (buf.length > limit) throw new HttpError(413, "body too large");
  return buf;
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const bytes = await readBytes(req, MAX_JSON);
  try {
    const v = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {}
  throw new HttpError(400, "body must be a JSON object");
}

/** Token buckets by key. `take` spends one token and says whether one was there. `peek` only looks. */
function bucketSet(rate: { burst: number; perSec: number }) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  function refill(key: string) {
    // Monotonic: a wall clock that steps back (NTP, or a test setting the time) would drain every bucket.
    const now = performance.now();
    if (buckets.size >= MAX_BUCKETS && !buckets.has(key)) {
      // Drop refilled buckets first: forgetting them changes nothing. If a flood keeps them all fresh,
      // drop the oldest too. Trimming to 90% keeps this scan rare.
      const fullAfterMs = (rate.burst / rate.perSec) * 1000;
      for (const [k, v] of buckets) if (now - v.at >= fullAfterMs) buckets.delete(k);
      for (const k of buckets.keys()) {
        if (buckets.size < MAX_BUCKETS * 0.9) break;
        buckets.delete(k);
      }
    }
    const b = buckets.get(key) ?? { tokens: rate.burst, at: now };
    b.tokens = Math.min(rate.burst, b.tokens + ((now - b.at) / 1000) * rate.perSec);
    b.at = now;
    buckets.set(key, b);
    return b;
  }
  return {
    take(key: string): boolean {
      const b = refill(key);
      if (b.tokens < 1) return false;
      b.tokens -= 1;
      return true;
    },
    peek: (key: string) => buckets.has(key) && refill(key).tokens >= 1,
    has: (key: string) => buckets.has(key),
    get size() {
      return buckets.size;
    },
  };
}

export function createHandler(ctx: Ctx) {
  const rate = bucketSet(ctx.rate);
  const strikes = bucketSet(STRIKES);
  const limited = (key: string) => !rate.take(key);
  /** True when this address has used up its strikes. */
  const struckOut = (ip: string | null) => strikes.has(`${ip}`) && !strikes.peek(`${ip}`);

  function clientIp(req: Request, socketIp: string | undefined): string | null {
    // Proxies append to X-Forwarded-For, so only the last entry comes from the proxy. Earlier ones are whatever the client sent.
    const fromProxy =
      ctx.trustProxy === "cloudflare" ? req.headers.get("cf-connecting-ip")?.trim()
      : ctx.trustProxy ? req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim()
      : undefined;
    if (fromProxy && isIP(fromProxy)) return fromProxy;
    return socketIp ?? null;
  }

  const seen = new Map<string, { key: string; at: number }>();

  function authenticate(req: Request, ip: string | null): { device: Device; tokenHash: string } {
    const m = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "");
    if (!m || !TOKEN_RE.test(m[1]!)) throw new HttpError(401, "missing or bad token");
    const tokenHash = sha256hex(m[1]!);
    const device = get<Device & { revoked: number }>(ctx, "SELECT id, vault, revoked FROM devices WHERE token_hash=?", tokenHash);
    if (!device || device.revoked) throw new HttpError(401, "unknown or revoked token");
    const label = (h: string) => {
      const v = req.headers.get(h);
      return v === null ? null : printable(v).slice(0, 50);
    };
    const platform = label("x-yase-platform");
    const version = label("x-yase-version");
    const now = ctx.clock();
    const key = `${ip}|${platform}|${version}`;
    const prev = seen.get(device.id);
    // Last seen is a hint for the Devices view. Write it at most once a minute per device.
    if (!prev || prev.key !== key || now - prev.at >= SEEN_EVERY_MS) {
      relaxed(ctx, () => run(ctx, "UPDATE devices SET last_seen=?, last_ip=COALESCE(?, last_ip), platform=COALESCE(?, platform), version=COALESCE(?, version) WHERE id=?", now, ip, platform, version, device.id));
      seen.set(device.id, { key, at: now });
    }
    if (ip && run(ctx, "INSERT OR IGNORE INTO device_ips (device, ip) VALUES (?,?)", device.id, ip).changes)
      audit(ctx, device.vault, "new_ip", device.id, ip);
    return { device, tokenHash };
  }

  async function route(req: Request, url: URL, ip: string | null, info: { deviceId: string | null; bytes: number }): Promise<Response> {
    const path = url.pathname;
    const method = req.method;
    if (!path.startsWith("/v1/")) throw HIDDEN;

    if (method === "POST" && path === "/v1/invites/redeem") {
      if (limited(`ip:${ip}`)) throw new HttpError(429, "rate limit");
      const b = await readJson(req);
      if (typeof b.invite !== "string") throw new HttpError(400, "invite required");
      const r = admin.redeemInvite(ctx, b.invite, printable(String(b.platform ?? "")).slice(0, 50), printable(String(b.version ?? "")).slice(0, 50));
      info.deviceId = r.deviceId;
      return json(200, r);
    }

    // No token at all: a stranger. Say nothing about what lives here.
    if (!req.headers.has("authorization")) throw HIDDEN;
    const { device, tokenHash } = authenticate(req, ip);
    info.deviceId = device.id;
    if (limited(tokenHash)) throw new HttpError(429, "rate limit");
    const vault = device.vault;
    const blobMatch = /^\/v1\/blobs\/([^/]+)$/.exec(path);

    if (blobMatch && (method === "PUT" || method === "GET")) {
      const id = blobMatch[1]!;
      if (!isBlobId(id)) throw new HttpError(400, "bad blob id");
      if (method === "PUT") {
        const bytes = await readBytes(req, ctx.maxBlobBytes);
        info.bytes = bytes.length;
        return new Response(null, { status: (await putBlob(ctx, vault, id, bytes)) ? 201 : 200 });
      }
      if (!hasBlob(ctx, vault, id)) throw new HttpError(404, "no such blob");
      const file = Bun.file(blobPath(ctx, vault, id));
      info.bytes = file.size;
      return new Response(file, { headers: { "content-type": "application/octet-stream" } });
    }

    switch (`${method} ${path}`) {
      case "GET /v1/config": {
        const c = admin.getConfig(ctx, vault);
        if (!c) throw new HttpError(404, "config not set");
        return json(200, c);
      }
      case "PUT /v1/config": {
        const b = await readJson(req);
        const r = admin.putConfig(ctx, vault, device.id, b.expectedVersion, b.config);
        return r.ok ? json(200, { version: r.version }) : json(409, { error: "config version is stale", version: r.version });
      }
      case "GET /v1/head":
        return json(200, head(ctx, vault));
      case "POST /v1/blobs/missing": {
        const b = await readJson(req);
        if (!Array.isArray(b.ids) || b.ids.length > 10_000 || !b.ids.every((i) => typeof i === "string" && isBlobId(i))) throw new HttpError(400, "ids must be up to 10000 blob ids");
        return json(200, { missing: missingBlobs(ctx, vault, b.ids as string[]) });
      }
      case "POST /v1/commit": {
        const b = await readJson(req);
        if (typeof b.commitId !== "string" || typeof b.rootId !== "string" || (b.expectedHead !== null && typeof b.expectedHead !== "string"))
          throw new HttpError(400, "expectedHead, commitId and rootId required");
        const r = applyCommit(ctx, vault, device.id, b.expectedHead, b.commitId, b.rootId);
        if (r.status === 200) return json(200, { commitId: r.commitId });
        if (r.status === 409) return json(409, { error: "head moved", head: r.head });
        return json(422, { error: "blobs missing", missing: r.missing });
      }
      case "GET /v1/log": {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 50) || 50, 1), 500);
        const before = url.searchParams.get("before");
        if (before && !isCommitId(before)) throw new HttpError(400, "bad before");
        const rows = all<{ commit_id: string; parent_id: string | null; root_id: string; device_id: string | null; name: string | null; created_at: number }>(
          ctx,
          `SELECT c.commit_id, c.parent_id, c.root_id, c.device_id, d.name, c.created_at FROM commits c LEFT JOIN devices d ON d.id = c.device_id
           WHERE c.vault=?1 AND (?2 IS NULL OR c.seq < (SELECT seq FROM commits WHERE commit_id=?2 AND vault=?1)) ORDER BY c.seq DESC LIMIT ?3`,
          vault, before, limit);
        return json(200, { commits: rows.map((r) => ({ commitId: r.commit_id, parentId: r.parent_id, rootId: r.root_id, deviceId: r.device_id ?? "admin", deviceName: r.name ?? "admin", createdAt: r.created_at })) });
      }
      case "POST /v1/ack": {
        const b = await readJson(req);
        if (typeof b.commitId !== "string" || !get(ctx, "SELECT 1 AS x FROM commits WHERE vault=? AND commit_id=?", vault, b.commitId)) throw new HttpError(404, "no such commit");
        run(ctx, "UPDATE devices SET base_commit=? WHERE id=?", b.commitId, device.id);
        return new Response(null, { status: 204 });
      }
      case "GET /v1/status":
        return json(200, { ...status(ctx, vault), serverVersion: VERSION });
      case "PUT /v1/device": {
        const b = await readJson(req);
        if (typeof b.name !== "string") throw new HttpError(400, "name required");
        admin.renameDevice(ctx, vault, device.id, printable(b.name).slice(0, 100), device.id);
        return new Response(null, { status: 204 });
      }
      case "GET /v1/devices":
        return json(200, { devices: admin.listDevices(ctx, vault), events: events(ctx, vault, 20) });
      case "POST /v1/invites": {
        const b = await readJson(req);
        if (typeof b.name !== "string") throw new HttpError(400, "name required");
        return json(200, admin.createInvite(ctx, vault, b.name, device.id));
      }
    }
    throw new HttpError(404, "not found");
  }

  const handler = async (req: Request, socketIp?: string): Promise<Response> => {
    const t0 = performance.now();
    const url = new URL(req.url);
    // Health check from this machine (the Docker HEALTHCHECK): no log line, no strike, nothing for anyone else.
    // A proxy on this machine also connects from loopback, so a request carrying proxy headers doesn't count.
    if (url.pathname === "/healthz" && isLoopback(socketIp) && !req.headers.has("x-forwarded-for") && !req.headers.has("cf-connecting-ip"))
      return new Response(null, { status: 204 });
    const info = { deviceId: null as string | null, bytes: 0 };
    const ip = clientIp(req, socketIp);
    const out = struckOut(ip);
    if (out && !TOKEN_RE.test(/^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "") && url.pathname !== "/v1/invites/redeem") return hidden();
    let res: Response;
    try {
      if (url.pathname === "/status-internal") {
        if (req.method !== "GET" || out || limited(`ip:${ip}`)) throw HIDDEN;
        res = new Response(statusPage(setupChecks(ctx, req, url)), { headers: { "content-type": "text/html; charset=utf-8" } });
      } else res = await route(req, url, ip, info);
    } catch (e) {
      if (e === HIDDEN) res = hidden();
      else if (e instanceof HttpError) res = json(e.status, { error: e.message, ...e.extra });
      else {
        console.error(e);
        res = json(500, { error: "internal error" });
      }
    }
    // Failed without a valid token: a strike. Once out of strikes, answer like nothing is here, and don't log it.
    if (info.deviceId === null && res.status >= 400 && res.status < 500) {
      if (out) return hidden();
      strikes.take(`${ip}`);
    }
    // Nothing here is safe for a shared cache: every answer depends on the token.
    res.headers.set("cache-control", "no-store");
    ctx.log(JSON.stringify({ time: new Date(ctx.clock()).toISOString(), method: req.method, path: url.pathname, status: res.status, ms: Math.round((performance.now() - t0) * 10) / 10, device: info.deviceId, bytes: info.bytes }));
    return res;
  };
  /** For tests: how many rate-limit buckets are held. */
  return Object.assign(handler, { bucketCount: () => rate.size });
}
