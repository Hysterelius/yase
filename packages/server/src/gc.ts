// Key-less garbage collection. Works on commits, refs and sizes only.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeBlobFile } from "./blobs";
import { DAY, all, audit, blobSizes, closure, head, randomHex, run, type Ctx, type Retention } from "./db";

export interface GcReport {
  version: 1;
  vault: string;
  at: number;
  dryRun: boolean;
  paused: boolean;
  reason: string | null;
  applied: boolean;
  retention: Retention;
  liveBytes: number;
  bytes: number;
  commitsToDrop: string[];
  blobsToDelete: { id: string; size: number }[];
}

/**
 * Which commits to keep by age. `commits` is newest first.
 * Younger than fullDays: all. Then the newest per UTC day until dailyDays. Then the newest
 * per UTC month. Buckets only count commits in their own tier, so a commit is never dropped
 * because a younger one shares its day.
 */
export function retainedByAge(commits: { commitId: string; createdAt: number }[], now: number, r: Pick<Retention, "fullDays" | "dailyDays">): Set<string> {
  const keep = new Set<string>();
  const seen = new Set<string>();
  for (const c of commits) {
    const age = (now - c.createdAt) / DAY;
    let bucket: string | null = null;
    if (age >= r.dailyDays) {
      const d = new Date(c.createdAt);
      bucket = `m${d.getUTCFullYear() * 12 + d.getUTCMonth()}`;
    } else if (age >= r.fullDays) bucket = `d${Math.floor(c.createdAt / DAY)}`;
    if (bucket === null || !seen.has(bucket)) keep.add(c.commitId);
    if (bucket !== null) seen.add(bucket);
  }
  return keep;
}

function plan(ctx: Ctx, vault: string) {
  const now = ctx.clock();
  const commits = all<{ commit_id: string; root_id: string; created_at: number }>(
    ctx, "SELECT commit_id, root_id, created_at FROM commits WHERE vault=? ORDER BY seq DESC", vault);
  const keep = retainedByAge(commits.map((c) => ({ commitId: c.commit_id, createdAt: c.created_at })), now, ctx.retention);
  const h = head(ctx, vault);
  if (h.commitId) keep.add(h.commitId);
  for (const d of all<{ base_commit: string | null }>(ctx, "SELECT base_commit FROM devices WHERE vault=? AND revoked=0 AND base_commit IS NOT NULL", vault))
    keep.add(d.base_commit!);

  const sizes = blobSizes(ctx, vault);
  const young = [...sizes].filter(([, b]) => now - b.createdAt < ctx.retention.graceMs).map(([id]) => id);
  const survivorRoots = commits.filter((c) => keep.has(c.commit_id)).map((c) => c.root_id);
  const reachable = new Set(closure(ctx, vault, [...survivorRoots, ...young]));
  const live = h.rootId ? closure(ctx, vault, [h.rootId]) : [];

  let liveBytes = 0;
  for (const id of live) liveBytes += sizes.get(id)?.size ?? 0;
  const blobsToDelete = [...sizes].filter(([id]) => !reachable.has(id)).map(([id, b]) => ({ id, size: b.size }));
  return {
    commitsToDrop: commits.filter((c) => !keep.has(c.commit_id)).map((c) => c.commit_id),
    blobsToDelete,
    liveBytes,
    bytes: blobsToDelete.reduce((t, b) => t + b.size, 0),
  };
}

function apply(ctx: Ctx, vault: string, commitsToDrop: string[], blobs: { id: string }[]): void {
  ctx.db.transaction(() => {
    for (const c of commitsToDrop) run(ctx, "DELETE FROM commits WHERE vault=? AND commit_id=?", vault, c);
    for (const b of blobs) {
      run(ctx, "DELETE FROM blobs WHERE vault=? AND id=?", vault, b.id);
      run(ctx, "DELETE FROM refs WHERE vault=? AND parent=?", vault, b.id);
    }
  })();
}

/**
 * One GC run for one vault. Always writes a report first. `reportPath` applies a paused
 * report after re-checking it against the current state.
 */
export function runGc(ctx: Ctx, vault: string, opts: { dryRun?: boolean; reportPath?: string } = {}): GcReport {
  // Plan and delete rows under one write lock. The admin CLI is a separate process, so
  // without it a commit could land between plan and apply and reference a blob we delete.
  const { report, deleted } = ctx.db.transaction(() => planAndApply(ctx, vault, opts)).immediate();
  // Rows went first. A crash before this loop leaves unreferenced files, never rows without files.
  for (const b of deleted) removeBlobFile(ctx, vault, b.id);
  return report;
}

function planAndApply(ctx: Ctx, vault: string, opts: { dryRun?: boolean; reportPath?: string }): { report: GcReport; deleted: { id: string }[] } {
  const at = ctx.clock();
  let p = plan(ctx, vault);
  let reason: string | null = null;
  let paused = false;
  if (opts.reportPath) {
    const old = JSON.parse(readFileSync(opts.reportPath, "utf8")) as GcReport;
    if (old.vault !== vault) throw new Error("report is for another vault");
    const del = new Set(p.blobsToDelete.map((b) => b.id));
    const drop = new Set(p.commitsToDrop);
    const blobsToDelete = old.blobsToDelete.filter((b) => del.has(b.id));
    p = { ...p, blobsToDelete, commitsToDrop: old.commitsToDrop.filter((c) => drop.has(c)), bytes: blobsToDelete.reduce((t, b) => t + b.size, 0) };
  } else if (p.bytes > p.liveBytes * ctx.retention.maxDeleteFraction) {
    paused = true;
    reason = `would delete ${p.bytes} bytes, more than ${ctx.retention.maxDeleteFraction * 100}% of ${p.liveBytes} live bytes`;
  }
  const dryRun = !!opts.dryRun;
  const report: GcReport = { version: 1, vault, at, dryRun, paused, reason, applied: false, retention: ctx.retention, liveBytes: p.liveBytes, bytes: p.bytes, commitsToDrop: p.commitsToDrop, blobsToDelete: p.blobsToDelete };
  const dir = join(ctx.dataDir, "gc-reports");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${new Date(at).toISOString().replace(/[:.]/g, "-")}-${vault.slice(0, 8)}-${randomHex(2)}.json`);
  if (!opts.reportPath) writeFileSync(file, JSON.stringify(report, null, 2));
  if (dryRun) return { report, deleted: [] };

  if (paused) {
    run(ctx, "INSERT INTO gc_runs (vault, at, freed_bytes, paused, reason, report) VALUES (?,?,0,1,?,?)", vault, at, reason, file);
    audit(ctx, vault, "gc_paused", null, `${reason}; report ${file}`);
    return { report, deleted: [] };
  }
  apply(ctx, vault, p.commitsToDrop, p.blobsToDelete);
  report.applied = true;
  run(ctx, "INSERT INTO gc_runs (vault, at, freed_bytes, paused, reason, report) VALUES (?,?,?,0,NULL,?)", vault, at, p.bytes, opts.reportPath ?? file);
  audit(ctx, vault, "gc_run", null, `dropped ${p.commitsToDrop.length} commits, deleted ${p.blobsToDelete.length} blobs, ${p.bytes} bytes`);
  run(ctx, "DELETE FROM audit WHERE time < ?", at - 365 * DAY);
  return { report, deleted: p.blobsToDelete };
}

export function runGcAll(ctx: Ctx, opts: { dryRun?: boolean } = {}): GcReport[] {
  return all<{ id: string }>(ctx, "SELECT id FROM vaults").map((v) => runGc(ctx, v.id, opts));
}

/** Run GC for every vault each day at `hour` o'clock server local time. Returns a stopper. */
export function scheduleGc(ctx: Ctx, hour: number, onError: (e: unknown) => void = console.error): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const next = () => {
    const d = new Date(ctx.clock());
    d.setHours(hour, 0, 0, 0);
    if (d.getTime() <= ctx.clock()) d.setDate(d.getDate() + 1);
    timer = setTimeout(() => {
      try {
        runGcAll(ctx);
      } catch (e) {
        onError(e);
      }
      next();
    }, d.getTime() - ctx.clock());
  };
  next();
  return () => clearTimeout(timer);
}

