// Storage context, schema, shared queries. The server never sees keys, only opaque IDs.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AuditEvent, ServerStatus } from "@yase/core";

export const DAY = 86_400_000;

/**
 * Run a write that may be lost in a power cut without harm (`synchronous = NORMAL`). In WAL
 * mode it becomes durable with the next FULL transaction. Commits, config, devices and
 * invites stay FULL.
 */
export function relaxed<T>(ctx: { db: Database }, fn: () => T): T {
  ctx.db.run("PRAGMA synchronous = NORMAL");
  try {
    return ctx.db.transaction(fn)();
  } finally {
    ctx.db.run("PRAGMA synchronous = FULL");
  }
}
export const HOUR = 3_600_000;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface Retention {
  /** Keep every commit younger than this many days. */
  fullDays: number;
  /** Then keep the newest commit per UTC day until this many days. Older: newest per month. */
  dailyDays: number;
  /** Blobs younger than this are never deleted, and neither is what they reference. */
  graceMs: number;
  /** Pause GC if it would delete more than this fraction of live bytes. */
  maxDeleteFraction: number;
}

export interface Options {
  dataDir: string;
  clock?: () => number;
  /** Largest accepted blob body in bytes. */
  maxBlobBytes?: number;
  /** Read the client IP from a proxy header. `true` reads X-Forwarded-For, "cloudflare" reads CF-Connecting-IP. */
  trustProxy?: TrustProxy;
  rate?: { perSec: number; burst: number };
  retention?: Partial<Retention>;
  /** Receives one JSON line per request. Default: stdout. `false` silences it. */
  log?: ((line: string) => void) | false;
  /** The address devices use (YASE_PUBLIC_URL). Only the status page reads it. */
  publicUrl?: string | undefined;
}

export interface Ctx {
  db: Database;
  dataDir: string;
  clock: () => number;
  maxBlobBytes: number;
  trustProxy: TrustProxy;
  rate: { perSec: number; burst: number };
  retention: Retention;
  log: (line: string) => void;
  publicUrl: string | undefined;
}

export type TrustProxy = boolean | "cloudflare";

const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && !isNaN(Number(v)) ? Number(v) : d);

/** Settings from the environment. Explicit options win. */
export function optionsFromEnv(env: Record<string, string | undefined>): Partial<Options> {
  return {
    publicUrl: env.YASE_PUBLIC_URL || undefined,
    trustProxy: env.TRUST_PROXY?.toLowerCase() === "cloudflare" ? "cloudflare" : !!env.TRUST_PROXY,
    maxBlobBytes: num(env.YASE_MAX_BLOB_BYTES, 16 * 1024 * 1024),
    rate: { perSec: num(env.YASE_RATE_PER_SEC, 50), burst: num(env.YASE_RATE_BURST, 200) },
    retention: {
      fullDays: num(env.YASE_RETAIN_FULL_DAYS, 14),
      dailyDays: num(env.YASE_RETAIN_DAILY_DAYS, 90),
      maxDeleteFraction: num(env.YASE_GC_MAX_DELETE_FRACTION, 0.25),
    },
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS vaults (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, vault TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT '', version TEXT NOT NULL DEFAULT '', first_seen INTEGER NOT NULL,
  last_seen INTEGER, last_ip TEXT, last_commit TEXT, base_commit TEXT, revoked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS device_ips (device TEXT NOT NULL, ip TEXT NOT NULL, PRIMARY KEY (device, ip));
CREATE TABLE IF NOT EXISTS invites (
  hash TEXT PRIMARY KEY, vault TEXT NOT NULL, name TEXT NOT NULL, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS configs (
  vault TEXT NOT NULL, version INTEGER NOT NULL, config TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (vault, version));
CREATE TABLE IF NOT EXISTS commits (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, commit_id TEXT NOT NULL UNIQUE, vault TEXT NOT NULL, parent_id TEXT,
  root_id TEXT NOT NULL, device_id TEXT, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS commits_vault ON commits (vault, seq);
CREATE TABLE IF NOT EXISTS blobs (
  vault TEXT NOT NULL, id TEXT NOT NULL, size INTEGER NOT NULL, kind INTEGER NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (vault, id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS refs (
  vault TEXT NOT NULL, parent TEXT NOT NULL, child TEXT NOT NULL, PRIMARY KEY (vault, parent, child)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS heads (vault TEXT PRIMARY KEY, commit_id TEXT NOT NULL, root_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, vault TEXT NOT NULL, time INTEGER NOT NULL, type TEXT NOT NULL,
  device_id TEXT, detail TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS audit_vault ON audit (vault, id);
CREATE TABLE IF NOT EXISTS gc_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, vault TEXT NOT NULL, at INTEGER NOT NULL, freed_bytes INTEGER NOT NULL,
  paused INTEGER NOT NULL, reason TEXT, report TEXT);
`;

export function openCtx(opts: Options): Ctx {
  const env = optionsFromEnv(process.env);
  mkdirSync(join(opts.dataDir, "blobs"), { recursive: true });
  const db = new Database(join(opts.dataDir, "yase.db"), { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = FULL");
  // The admin CLI is a second process. Wait for its lock instead of failing.
  db.run("PRAGMA busy_timeout = 15000");
  db.exec(SCHEMA);
  return {
    db,
    dataDir: opts.dataDir,
    clock: opts.clock ?? Date.now,
    maxBlobBytes: opts.maxBlobBytes ?? env.maxBlobBytes!,
    trustProxy: opts.trustProxy ?? env.trustProxy!,
    rate: opts.rate ?? env.rate!,
    retention: { graceMs: 24 * HOUR, ...env.retention!, ...opts.retention } as Retention,
    publicUrl: "publicUrl" in opts ? opts.publicUrl : env.publicUrl,
    log: opts.log === false ? () => {} : (opts.log ?? ((l) => console.log(l))),
  };
}

export const all = <T>(ctx: Ctx, sql: string, ...p: (string | number | null)[]): T[] =>
  ctx.db.query(sql).all(...p) as T[];
export const get = <T>(ctx: Ctx, sql: string, ...p: (string | number | null)[]): T | null =>
  (ctx.db.query(sql).get(...p) as T | null) ?? null;
export const run = (ctx: Ctx, sql: string, ...p: (string | number | null)[]) => ctx.db.query(sql).run(...p);

export { randomHex } from "./ids";

export function sha256hex(s: string): string {
  return new Bun.CryptoHasher("sha256").update(s).digest("hex");
}

export function audit(ctx: Ctx, vault: string, type: string, deviceId: string | null, detail: string): void {
  run(ctx, "INSERT INTO audit (vault, time, type, device_id, detail) VALUES (?,?,?,?,?)", vault, ctx.clock(), type, deviceId, detail);
}

export function events(ctx: Ctx, vault: string, limit: number): AuditEvent[] {
  return all<{ time: number; type: string; device_id: string | null; detail: string }>(
    ctx,
    "SELECT time, type, device_id, detail FROM audit WHERE vault=? ORDER BY id DESC LIMIT ?",
    vault,
    limit,
  ).map((r) => ({ time: r.time, type: r.type, deviceId: r.device_id, detail: r.detail }));
}

export function head(ctx: Ctx, vault: string): { commitId: string | null; rootId: string | null } {
  const h = get<{ commit_id: string; root_id: string }>(ctx, "SELECT commit_id, root_id FROM heads WHERE vault=?", vault);
  return { commitId: h?.commit_id ?? null, rootId: h?.root_id ?? null };
}

/**
 * Every blob ID reachable from the seeds through the refs table (seeds included, whether or
 * not they exist). With `missingOnly`, only IDs that have no blob row, capped at `limit`.
 */
export function closure(ctx: Ctx, vault: string, seeds: string[], missingOnly = false, limit = 1_000_000_000): string[] {
  ctx.db.run("CREATE TEMP TABLE IF NOT EXISTS seed (id TEXT PRIMARY KEY) WITHOUT ROWID");
  ctx.db.run("DELETE FROM seed");
  const ins = ctx.db.prepare("INSERT OR IGNORE INTO seed VALUES (?)");
  for (const s of seeds) ins.run(s);
  const cte = `WITH RECURSIVE r(id) AS (
    SELECT id FROM seed UNION SELECT refs.child FROM r CROSS JOIN refs ON refs.vault = ?1 AND refs.parent = r.id)`;
  const rows = missingOnly
    ? all<{ id: string }>(ctx, `${cte} SELECT r.id FROM r LEFT JOIN blobs b ON b.vault = ?1 AND b.id = r.id WHERE b.id IS NULL LIMIT ?2`, vault, limit)
    : all<{ id: string }>(ctx, `${cte} SELECT id FROM r`, vault);
  return rows.map((r) => r.id);
}

export function blobSizes(ctx: Ctx, vault: string): Map<string, { size: number; createdAt: number }> {
  const m = new Map<string, { size: number; createdAt: number }>();
  for (const r of all<{ id: string; size: number; created_at: number }>(ctx, "SELECT id, size, created_at FROM blobs WHERE vault=?", vault))
    m.set(r.id, { size: r.size, createdAt: r.created_at });
  return m;
}

export function status(ctx: Ctx, vault: string): ServerStatus {
  const sizes = blobSizes(ctx, vault);
  const bytes = (ids: Iterable<string>) => {
    let t = 0;
    for (const id of ids) t += sizes.get(id)?.size ?? 0;
    return t;
  };
  const h = head(ctx, vault);
  const live = new Set(h.rootId ? closure(ctx, vault, [h.rootId]) : []);
  const others = all<{ root_id: string }>(ctx, "SELECT root_id FROM commits WHERE vault=? AND commit_id IS NOT ?", vault, h.commitId).map((r) => r.root_id);
  const history = new Set(closure(ctx, vault, others).filter((id) => !live.has(id)));
  const total = bytes(sizes.keys());
  const liveBytes = bytes(live);
  const historyBytes = bytes(history);
  const last = get<{ at: number }>(ctx, "SELECT created_at AS at FROM commits WHERE vault=? ORDER BY seq DESC LIMIT 1", vault);
  const gc = get<{ at: number; freed_bytes: number; paused: number; reason: string | null }>(
    ctx, "SELECT at, freed_bytes, paused, reason FROM gc_runs WHERE vault=? ORDER BY id DESC LIMIT 1", vault);
  return {
    liveBytes,
    historyBytes,
    orphanBytes: total - liveBytes - historyBytes,
    totalBytes: total,
    blobCount: sizes.size,
    commitCount: get<{ n: number }>(ctx, "SELECT COUNT(*) AS n FROM commits WHERE vault=?", vault)!.n,
    lastCommitAt: last?.at ?? null,
    lastGc: gc ? { at: gc.at, freedBytes: gc.freed_bytes, paused: !!gc.paused, reason: gc.reason } : null,
  };
}
