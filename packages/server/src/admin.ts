// Vault, device, invite, config and rollback operations. Used by the HTTP layer and the CLI.

import type { AuditEvent, DeviceInfo } from "@yase/core";
import { applyCommit } from "./commit";
import { HOUR, HttpError, all, audit, events, get, randomHex, run, sha256hex, type Ctx } from "./db";
import { cuid, newInvite, newToken } from "./ids";

export const INVITE_TTL = 10 * 60_000;
export const INVITES_PER_HOUR = 5;

export function createVault(ctx: Ctx, name: string): string {
  if (get(ctx, "SELECT 1 AS x FROM vaults WHERE name=?", name)) throw new HttpError(409, "vault name already used");
  const id = randomHex(16);
  run(ctx, "INSERT INTO vaults (id, name, created_at) VALUES (?,?,?)", id, name, ctx.clock());
  return id;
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
