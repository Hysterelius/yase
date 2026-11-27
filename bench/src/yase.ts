// The real yase server and devices for the bench. Setup helpers only; the
// scenarios decide what is timed.

import { linkSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CLI_CONCURRENCY, FileStateStore, NodeFs, STATE_DIR } from "@yase/cli";
import { SyncEngine, deriveKeys, initVault, loadConfig, type SyncContext, type Transport, type VaultConfig, type VaultKeys } from "@yase/core";
import { HttpTransport, admin, createServer, redeemInvite, type Server } from "@yase/server";

export interface YaseServer {
  /** Direct URL, without the proxy. */
  url: string;
  server: Server;
  vault: string;
  /** Added to Date.now() for the server clock. Scenario 11 moves it forward to age history. */
  clockOffset: { ms: number };
  stop(): Promise<void>;
}

export async function startYaseServer(dataDir: string): Promise<YaseServer> {
  const clockOffset = { ms: 0 };
  const server = createServer({ dataDir, log: false, clock: () => Date.now() + clockOffset.ms, rate: { perSec: 1e9, burst: 1e9 } });
  const http = server.listen(0, "127.0.0.1");
  const vault = admin.createVault(server.ctx, "bench");
  return { url: `http://127.0.0.1:${http.port}`, server, vault, clockOffset, stop: async () => server.stop() };
}

/** Shared by every device of one vault after the first unlock, so only one Argon2id run per setup. */
export interface VaultSecret {
  config: VaultConfig;
  masterKey: Uint8Array;
}

export interface Device {
  name: string;
  folder: string;
  transport: Transport;
  /** Straight to the server, for setup. */
  direct: Transport;
  keys: VaultKeys;
  config: VaultConfig;
  /** Through the proxy. Use it for the timed part. */
  engine: SyncEngine;
  /** Straight to the server. Use it for untimed setup, so slow profiles stay quick to set up. */
  setup: SyncEngine;
  /** A fresh engine over the same folder and state, like an app that just started. */
  restart(extra?: Partial<SyncContext>): SyncEngine;
}

export const isStatePath = (p: string): boolean => p === STATE_DIR || p.startsWith(STATE_DIR + "/");

/** Bench passphrase. The KDF cost is the real default. */
const PASSPHRASE = "bench passphrase";

/**
 * Add a device to the vault. `url` is the proxy URL. The first device creates the vault
 * config; pass its `secret` to later devices so they skip Argon2id.
 */
export async function addDevice(y: YaseServer, url: string, folder: string, name: string, secret?: VaultSecret): Promise<{ device: Device; secret: VaultSecret }> {
  const { invite } = admin.createInvite(y.server.ctx, y.vault, name, null);
  const r = await redeemInvite(url, invite, "bench", "0.1.0");
  const transport = new HttpTransport(url, r.token, { platform: "bench", version: "0.1.0" });
  const direct = new HttpTransport(y.url, r.token, { platform: "bench", version: "0.1.0" });
  let keys: VaultKeys;
  let config: VaultConfig;
  if (secret) {
    config = secret.config;
    keys = deriveKeys(secret.masterKey, config.vaultId);
  } else {
    const init = await initVault(direct, { vaultId: r.vaultId, passphrase: PASSPHRASE });
    keys = init.keys;
    config = init.config;
  }
  mkdirSync(folder, { recursive: true });
  const make = (extra: Partial<SyncContext> = {}): SyncEngine =>
    new SyncEngine({
      fs: new NodeFs(folder),
      transport,
      state: new FileStateStore(join(folder, STATE_DIR)),
      keys,
      config,
      device: name,
      clock: Date.now,
      skip: isStatePath,
      // Same as the CLI.
      concurrency: CLI_CONCURRENCY,
      ...extra,
    });
  const device: Device = { name, folder, transport, direct, keys, config, engine: make(), setup: make({ transport: direct }), restart: make };
  return { device, secret: { config, masterKey: keys.masterKey } };
}

/** Cold start as the plugin does it: master key from secret storage, config from the server. */
export async function coldStart(d: Device, masterKey: Uint8Array): Promise<SyncEngine> {
  const c = await loadConfig(d.transport);
  if (!c) throw new Error("vault has no config");
  const keys = deriveKeys(masterKey, c.config.vaultId);
  return d.restart({ keys, config: c.config });
}

/**
 * Copy a folder with hard links. Fast for big vaults. Safe only when every later write
 * replaces the file (temp file then rename), which NodeFs and FsStore do.
 */
export function linkCopy(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, e.name);
    const d = join(dest, e.name);
    if (e.isDirectory()) linkCopy(s, d);
    else if (e.isFile()) linkSync(s, d);
  }
}
