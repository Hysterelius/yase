// The master key in Obsidian secret storage (1.11.4 and later), as `yase-<vaultid>`.
// When secret storage is missing or fails, the key stays in memory and the passphrase is asked each launch.

import { EmptyPassphraseError, checkValue, deriveKeys, fromHex, toHex, unlockWithPassphrase, WrongPassphraseError, loadConfig, VaultNotInitialisedError, type Transport, type UnlockedVault } from "@yase/core";

export interface SecretStoreLike {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
}

export const secretId = (vaultId: string) => `yase-${vaultId.toLowerCase()}`;

export class KeyStore {
  /** Keys for this session only, when secret storage is not there. */
  private memory = new Map<string, string>();
  constructor(private store: SecretStoreLike | null) {}

  get persistent(): boolean {
    return this.store !== null;
  }

  get(vaultId: string): Uint8Array | null {
    const id = secretId(vaultId);
    let hex: string | null | undefined = this.memory.get(id);
    if (!hex && this.store) {
      try {
        hex = this.store.getSecret(id);
      } catch {
        hex = null;
      }
    }
    if (!hex || !/^[0-9a-f]{64}$/.test(hex)) return null;
    return fromHex(hex);
  }

  /** Returns true if the key was saved to secret storage, false if it is kept in memory only. */
  set(vaultId: string, masterKey: Uint8Array): boolean {
    const id = secretId(vaultId);
    const hex = toHex(masterKey);
    this.memory.set(id, hex);
    if (!this.store) return false;
    try {
      this.store.setSecret(id, hex);
      return this.store.getSecret(id) === hex;
    } catch {
      return false;
    }
  }

  clear(vaultId: string): void {
    const id = secretId(vaultId);
    this.memory.delete(id);
    try {
      this.store?.setSecret(id, "");
    } catch {
      // Nothing more to do.
    }
  }
}

/** Ask for the passphrase. `problem` says why it is asked again. null means the user gave up. */
export type AskPassphrase = (problem: string | null) => Promise<string | null>;

/**
 * Unlock the vault: the stored master key if it still matches, else the passphrase.
 * Returns null if the user cancels. Throws VaultNotInitialisedError if the vault has no config yet.
 */
export async function unlock(t: Transport, keys: KeyStore, ask: AskPassphrase): Promise<UnlockedVault | null> {
  const c = await loadConfig(t);
  if (!c) throw new VaultNotInitialisedError();
  const vaultId = c.config.vaultId;
  const stored = keys.get(vaultId);
  if (stored) {
    const k = deriveKeys(stored, vaultId);
    if (checkValue(k.checkKey) === c.config.check) return { ...c, keys: k };
    keys.clear(vaultId);
  }
  let problem: string | null = null;
  for (;;) {
    const p = await ask(problem);
    if (p === null) return null;
    try {
      const k = await unlockWithPassphrase(c.config, p);
      keys.set(vaultId, k.masterKey);
      return { ...c, keys: k };
    } catch (e) {
      if (e instanceof EmptyPassphraseError) problem = "Enter the passphrase.";
      else if (e instanceof WrongPassphraseError) problem = "Wrong passphrase. Try again.";
      else throw e;
    }
  }
}
