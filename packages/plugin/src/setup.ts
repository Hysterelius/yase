// Setting up a device from an invite: redeem it, then create or unlock the vault.
// No `obsidian` import. The UI questions come in as callbacks.

import { initVault, loadConfig, unlockWithPassphrase, EmptyPassphraseError, WrongPassphraseError, type Transport, type UnlockedVault } from "@yase/core";
import { HttpTransport, redeemInvite } from "../../server/src/client";
import type { Fetch } from "./http";
import type { KeyStore } from "./secrets";

export const PROTOCOL_ACTION = "yase-setup";

/** The link in the QR code. Same as the server CLI prints. */
export function setupLink(server: string, invite: string): string {
  return `obsidian://${PROTOCOL_ACTION}?server=${encodeURIComponent(server)}&invite=${encodeURIComponent(invite)}`;
}

export function parseSetupParams(p: Record<string, string | undefined>): { server: string; invite: string } | null {
  const server = (p.server ?? "").trim().replace(/\/+$/, "");
  // Invites are 25 letters and digits. Case and spaces don't matter, since people type them.
  const invite = (p.invite ?? "").replace(/\s+/g, "");
  if (!server || !/^[0-9a-z]{25}$/i.test(invite)) return null;
  try {
    const u = new URL(server);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  } catch {
    return null;
  }
  return { server, invite: invite.toLowerCase() };
}

export interface ClientInfo {
  platform: string;
  version: string;
  fetch: Fetch;
}

export function makeTransport(server: string, token: string, c: ClientInfo): HttpTransport {
  return new HttpTransport(server, token, { platform: c.platform, version: c.version, fetch: c.fetch });
}

export interface SetupUi {
  /** A new vault: ask for a new passphrase (and its repeat). null cancels. */
  newPassphrase(): Promise<string | null>;
  /** An existing vault: ask for its passphrase. null cancels. */
  passphrase(problem: string | null): Promise<string | null>;
}

/** Redeem the invite. The token is returned, so the caller saves it before asking anything else. */
export async function redeem(server: string, invite: string, c: ClientInfo): Promise<{ token: string; deviceId: string; vaultId: string }> {
  return redeemInvite(server, invite, c.platform, c.version, c.fetch);
}

/** Create the vault if this is the first device, else unlock it. Returns null if the user cancels. */
export async function openOrCreate(
  t: Transport, vaultId: string, keys: KeyStore, ui: SetupUi,
): Promise<{ vault: UnlockedVault; created: boolean; recoveryKey?: string; keySaved: boolean } | null> {
  const existing = await loadConfig(t);
  if (!existing) {
    const p = await ui.newPassphrase();
    if (p === null) return null;
    const r = await initVault(t, { vaultId, passphrase: p });
    const keySaved = keys.set(r.config.vaultId, r.keys.masterKey);
    const vault: UnlockedVault = { config: r.config, version: r.version, keys: r.keys };
    if (r.created) return { vault, created: true, recoveryKey: r.recoveryKey!, keySaved };
    return { vault, created: false, keySaved };
  }
  let problem: string | null = null;
  for (;;) {
    const p = await ui.passphrase(problem);
    if (p === null) return null;
    try {
      const k = await unlockWithPassphrase(existing.config, p);
      return { vault: { ...existing, keys: k }, created: false, keySaved: keys.set(existing.config.vaultId, k.masterKey) };
    } catch (e) {
      if (e instanceof EmptyPassphraseError) problem = "Enter the passphrase.";
      else if (e instanceof WrongPassphraseError) problem = "Wrong passphrase. Try again.";
      else throw e;
    }
  }
}

/** The name the inviting device gave this one. */
export async function deviceNameOf(t: Transport, deviceId: string, fallback: string): Promise<string> {
  try {
    const { devices } = await t.devices();
    return devices.find((d) => d.deviceId === deviceId)?.name ?? fallback;
  } catch {
    return fallback;
  }
}

export async function hasHistory(t: Transport): Promise<boolean> {
  return (await t.getHead()).commitId !== null;
}
