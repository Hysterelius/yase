// Vault, device, invite, config and rollback operations. Used by the HTTP layer and the CLI.

import { existsSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AuditEvent, DeviceInfo } from "@yase/core";
import { applyCommit } from "./commit";
import { blobPath } from "./blobs";
import { HOUR, HttpError, all, audit, closure, events, get, head, randomHex, run, sha256hex, type Ctx } from "./db";
import { cuid, newInvite, newToken } from "./ids";

export const INVITE_TTL = 10 * 60_000;
export const INVITES_PER_HOUR = 5;

export function createVault(ctx: Ctx, name: string): string {
  if (get(ctx, "SELECT 1 AS x FROM vaults WHERE name=?", name)) throw new HttpError(409, "vault name already used");
  const id = randomHex(16);
  run(ctx, "INSERT INTO vaults (id, name, created_at) VALUES (?,?,?)", id, name, ctx.clock());
  return id;
}

export function listVaults(ctx: Ctx): { id: string; name: string; createdAt: number; devices: number }[] {
  return all<{ id: string; name: string; created_at: number; devices: number }>(
    ctx,
    "SELECT v.id, v.name, v.created_at, (SELECT COUNT(*) FROM devices d WHERE d.vault = v.id AND d.revoked = 0) AS devices FROM vaults v ORDER BY v.created_at, v.name",
  ).map((v) => ({ id: v.id, name: v.name, createdAt: v.created_at, devices: v.devices }));
}

const VAULT_TABLES = ["devices", "invites", "configs", "commits", "blobs", "refs", "heads", "audit", "gc_runs"] as const;

/**
 * Delete a vault at once: its devices and tokens, invites, configs, history, audit log and blobs.
 * `confirm` must be the vault's name. Safe to kill and rerun:
 * 1. Move the blob folder aside (one rename). A killed run leaves the vault in the database, so rerun it.
 * 2. Delete every row in one transaction. Tokens stop working here.
 * 3. Remove the moved folder, and any left by an earlier run killed after step 2.
 */
export function deleteVault(ctx: Ctx, ref: string, confirm: string): { name: string; devices: number; blobs: number } {
  const id = resolveVault(ctx, ref);
  const { name } = get<{ name: string }>(ctx, "SELECT name FROM vaults WHERE id=?", id)!;
  if (confirm !== name) throw new HttpError(400, `to delete, confirm with the vault name: --confirm ${name}`);
  const blobs = join(ctx.dataDir, "blobs");
  const live = join(blobs, id);
  const aside = join(blobs, `.deleted-${id}`);
  if (existsSync(live)) renameSync(live, aside);
  const counts = ctx.db
    .transaction(() => {
      const devices = get<{ n: number }>(ctx, "SELECT COUNT(*) AS n FROM devices WHERE vault=?", id)!.n;
      const blobCount = get<{ n: number }>(ctx, "SELECT COUNT(*) AS n FROM blobs WHERE vault=?", id)!.n;
      run(ctx, "DELETE FROM device_ips WHERE device IN (SELECT id FROM devices WHERE vault=?)", id);
      for (const t of VAULT_TABLES) run(ctx, `DELETE FROM ${t} WHERE vault=?`, id);
      run(ctx, "DELETE FROM vaults WHERE id=?", id);
      return { devices, blobs: blobCount };
    })
    .immediate();
  // An upload racing the delete may have made the folder again. Nothing points at it now.
  rmSync(live, { recursive: true, force: true });
  for (const f of existsSync(blobs) ? readdirSync(blobs) : []) if (f.startsWith(".deleted-")) rmSync(join(blobs, f), { recursive: true, force: true });
  return { name, ...counts };
}

export function renameVault(ctx: Ctx, ref: string, name: string): void {
  const id = resolveVault(ctx, ref);
  if (!name.trim() || name.length > 100) throw new HttpError(400, "bad vault name");
  if (get(ctx, "SELECT 1 AS x FROM vaults WHERE name=? AND id<>?", name.trim(), id)) throw new HttpError(409, "vault name already used");
  run(ctx, "UPDATE vaults SET name=? WHERE id=?", name.trim(), id);
}

/** `by` is the device that asked, or null for the admin CLI. */
export function renameDevice(ctx: Ctx, vault: string, deviceId: string, name: string, by: string | null = null): void {
  if (!name.trim() || name.length > 100) throw new HttpError(400, "bad device name");
  if (!run(ctx, "UPDATE devices SET name=? WHERE vault=? AND id=?", name.trim(), vault, deviceId).changes) throw new HttpError(404, "no such device");
  audit(ctx, vault, "device_renamed", by, `${deviceId} ${name.trim()}`);
}

/** Commits, newest first. */
export function commitLog(ctx: Ctx, vault: string, limit = 20): { commitId: string; createdAt: number; device: string; rootId: string }[] {
  return all<{ commit_id: string; created_at: number; name: string | null; root_id: string }>(
    ctx,
    "SELECT c.commit_id, c.created_at, d.name, c.root_id FROM commits c LEFT JOIN devices d ON d.id = c.device_id WHERE c.vault=? ORDER BY c.seq DESC LIMIT ?",
    vault, limit,
  ).map((c) => ({ commitId: c.commit_id, createdAt: c.created_at, device: c.name ?? "admin", rootId: c.root_id }));
}

/**
 * Check the blob folder against the database, for example after a restore: every recorded blob has a file
 * of the recorded size, and everything each kept commit reaches is recorded. Reads only.
 */
export function verifyVault(ctx: Ctx, vault: string): { blobs: number; missingFiles: string[]; wrongSize: string[]; unreachable: string[] } {
  const rows = all<{ id: string; size: number }>(ctx, "SELECT id, size FROM blobs WHERE vault=?", vault);
  const missingFiles: string[] = [];
  const wrongSize: string[] = [];
  for (const r of rows) {
    try {
      if (statSync(blobPath(ctx, vault, r.id)).size !== r.size) wrongSize.push(r.id);
    } catch {
      missingFiles.push(r.id);
    }
  }
  const roots = all<{ root_id: string }>(ctx, "SELECT DISTINCT root_id FROM commits WHERE vault=?", vault).map((r) => r.root_id);
  const h = head(ctx, vault).rootId;
  if (h && !roots.includes(h)) roots.push(h);
  const unreachable = roots.length ? closure(ctx, vault, roots, true) : [];
  return { blobs: rows.length, missingFiles, wrongSize, unreachable };
}

/** Accepts a vault ID or a vault name. */
export function resolveVault(ctx: Ctx, ref: string): string {
  const v = get<{ id: string }>(ctx, "SELECT id FROM vaults WHERE id=?1 OR name=?1", ref);
  if (!v) throw new HttpError(404, `no such vault: ${ref}`);
  return v.id;
}

/** `deviceId` is the creating device, or null when an admin makes it. */
export function createInvite(ctx: Ctx, vault: string, name: string, deviceId: string | null): { invite: string; expiresAt: number } {
  if (!name.trim() || name.length > 100) throw new HttpError(400, "bad device name");
  if (deviceId) {
    const n = get<{ n: number }>(ctx, "SELECT COUNT(*) AS n FROM audit WHERE vault=? AND device_id=? AND type='invite_created' AND time > ?", vault, deviceId, ctx.clock() - HOUR)!.n;
    if (n >= INVITES_PER_HOUR) throw new HttpError(429, "too many invites, try again later");
  }
  const invite = newInvite();
  const expiresAt = ctx.clock() + INVITE_TTL;
  run(ctx, "INSERT INTO invites (hash, vault, name, expires) VALUES (?,?,?,?)", sha256hex(invite), vault, name.trim(), expiresAt);
  audit(ctx, vault, "invite_created", deviceId, name.trim());
  return { invite, expiresAt };
}

/** Invite codes are typed by hand: ignore case and stray spaces. */
const normInvite = (invite: string) => String(invite).replace(/\s+/g, "").toLowerCase();

export function redeemInvite(ctx: Ctx, invite: string, platform: string, version: string): { token: string; deviceId: string; vaultId: string } {
  return ctx.db
    .transaction(() => {
      const inv = get<{ vault: string; name: string; expires: number; used: number }>(ctx, "SELECT vault, name, expires, used FROM invites WHERE hash=?", sha256hex(normInvite(invite)));
      if (!inv || inv.used || inv.expires < ctx.clock()) throw new HttpError(403, "invite is invalid, used or expired");
      run(ctx, "UPDATE invites SET used=1 WHERE hash=?", sha256hex(normInvite(invite)));
      const token = newToken();
      const deviceId = cuid();
      run(ctx, "INSERT INTO devices (id, vault, token_hash, name, platform, version, first_seen) VALUES (?,?,?,?,?,?,?)", deviceId, inv.vault, sha256hex(token), inv.name, platform.slice(0, 50), version.slice(0, 50), ctx.clock());
      audit(ctx, inv.vault, "invite_redeemed", deviceId, inv.name);
      audit(ctx, inv.vault, "device_added", deviceId, inv.name);
      return { token, deviceId, vaultId: inv.vault };
    })
    .immediate();
}

type DeviceRow = {
  id: string; name: string; platform: string; version: string; first_seen: number; last_seen: number | null;
  last_ip: string | null; last_commit: string | null; base_commit: string | null; revoked: number;
};

/** Never includes token hashes. */
export function listDevices(ctx: Ctx, vault: string): DeviceInfo[] {
  return all<DeviceRow>(ctx, "SELECT id, name, platform, version, first_seen, last_seen, last_ip, last_commit, base_commit, revoked FROM devices WHERE vault=? ORDER BY first_seen, id", vault).map((d) => ({
    deviceId: d.id, name: d.name, platform: d.platform, version: d.version, firstSeen: d.first_seen, lastSeen: d.last_seen,
    lastIp: d.last_ip, lastCommit: d.last_commit, baseCommit: d.base_commit, revoked: !!d.revoked,
  }));
}

export function revokeDevice(ctx: Ctx, vault: string, deviceId: string): void {
  const r = run(ctx, "UPDATE devices SET revoked=1 WHERE vault=? AND id=?", vault, deviceId);
  if (!r.changes) throw new HttpError(404, "no such device");
  audit(ctx, vault, "device_revoked", deviceId, deviceId);
}

export function auditLog(ctx: Ctx, vault: string, limit = 50): AuditEvent[] {
  return events(ctx, vault, limit);
}

/** A new commit with the old root, parent = the current head. History is not rewritten. */
export function rollback(ctx: Ctx, vault: string, commitId: string): string {
  const old = get<{ root_id: string }>(ctx, "SELECT root_id FROM commits WHERE vault=? AND commit_id=?", vault, commitId);
  if (!old) throw new HttpError(404, "no such commit");
  const id = randomHex(16);
  const out = applyCommit(ctx, vault, null, undefined, id, old.root_id, "rollback", `${id} restores ${commitId}`);
  if (out.status !== 200) throw new HttpError(500, `rollback failed: ${JSON.stringify(out)}`);
  return id;
}

export function getConfig(ctx: Ctx, vault: string): { version: number; config: unknown } | null {
  const c = get<{ version: number; config: string }>(ctx, "SELECT version, config FROM configs WHERE vault=? ORDER BY version DESC LIMIT 1", vault);
  return c ? { version: c.version, config: JSON.parse(c.config) } : null;
}

/** Every version is kept. Only checks the shape that routing needs; the server never reads more. */
export function putConfig(ctx: Ctx, vault: string, deviceId: string, expectedVersion: unknown, config: unknown): { ok: true; version: number } | { ok: false; version: number } {
  if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 0) throw new HttpError(400, "bad expectedVersion");
  const c = config as { format?: unknown; vaultId?: unknown } | null;
  if (typeof c !== "object" || c === null || Array.isArray(c) || c.format !== 1 || c.vaultId !== vault) throw new HttpError(400, "config must be an object with format 1 and this vault's id");
  return ctx.db
    .transaction(() => {
      const cur = getConfig(ctx, vault)?.version ?? 0;
      if (cur !== expectedVersion) return { ok: false as const, version: cur };
      run(ctx, "INSERT INTO configs (vault, version, config, created_at) VALUES (?,?,?,?)", vault, cur + 1, JSON.stringify(config), ctx.clock());
      audit(ctx, vault, "config_change", deviceId, `version ${cur + 1}`);
      return { ok: true as const, version: cur + 1 };
    })
    .immediate();
}
