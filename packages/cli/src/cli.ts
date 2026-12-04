#!/usr/bin/env bun
// yase command line: sync a folder, and check, restore and administer the vault.

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import {
  MassChangeError, SyncEngine, TransportError, UnknownCommitError, VaultNotInitialisedError, WrongPassphraseError, YaseError,
  allCommits, changeVaultPassphrase, checkValue, deriveKeys, fromHex, fsck, initVault, loadConfig, renewRecoveryKey, restoreCommit,
  toHex, unlockVault, type Fs, type SyncEvent, type Transport, type UnlockedVault, type VaultKeys,
} from "@yase/core";
import { HttpTransport, redeemInvite } from "@yase/server";
import { setupLink } from "@yase/server/src/term";
import { terminalQr } from "@yase/server/src/qr";
import { FileStateStore, NodeFs, STATE_DIR, atomicWrite } from "./nodefs";

const VERSION = "0.1.0";
/** Parallel transfers and writes. Local fsyncs overlap, so more than the core default pays off on a desktop. */
export const CLI_CONCURRENCY = 8;

export interface Io {
  out(s: string): void;
  err(s: string): void;
  /** Read a secret without echo. */
  secret(prompt: string): Promise<string>;
  clock?: () => number;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

const USAGE = `usage: yase <command> [options]

  init --server URL --invite CODE <folder> [--name NAME] [--passphrase-file F] [--remember]
  sync <folder> [--full] [--first merge|server] [--allow-mass-change] [--passphrase-file F]
  status <folder>
  log <folder> [--limit N]
  fsck <folder> [--shallow]
  restore <folder> --commit ID --out DIR
  restore --server URL --token TOKEN --commit ID --out DIR [--recovery-key]
  passwd <folder>
  recovery-key <folder>
  devices <folder>
  invite <folder> --name NAME

The passphrase is never taken from the command line. It is read from a prompt or from
--passphrase-file. With --remember (init, sync) the master key is kept in <folder>/.yase/master.key
(mode 600) so later commands do not ask. Anyone who can read that file can read the vault.`;

class UsageError extends Error {}

interface Args {
  pos: string[];
  flags: Map<string, string>;
}

const BOOLEAN = new Set(["full", "allow-mass-change", "remember", "shallow", "json", "recovery-key", "help"]);

function parseArgs(argv: string[]): Args {
  const pos: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      pos.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (BOOLEAN.has(name)) flags.set(name, "1");
    else if (eq >= 0) flags.set(name, a.slice(eq + 1));
    else {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`--${name} needs a value`);
      flags.set(name, v);
    }
  }
  return { pos, flags };
}

// ---------- Folder state ----------

interface FolderConfig {
  v: 1;
  server: string;
  vaultId: string;
  deviceId: string;
  deviceName: string;
}

const stateDir = (folder: string) => join(folder, STATE_DIR);

function writeSecretFile(path: string, text: string): void {
  atomicWrite(path, new TextEncoder().encode(text), 0o600);
  chmodSync(path, 0o600);
}

function loadFolder(folder: string): { config: FolderConfig; token: string } {
  const dir = stateDir(folder);
  if (!existsSync(join(dir, "config.json"))) throw new UsageError(`${folder} is not set up. Run: yase init`);
  const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as FolderConfig;
  const token = readFileSync(join(dir, "token"), "utf8").trim();
  return { config, token };
}

function transportFor(io: Io, server: string, token: string): Transport {
  return new HttpTransport(server, token, { platform: `cli-${process.platform}`, version: VERSION, ...(io.fetch ? { fetch: io.fetch } : {}) });
}

async function readPassphrase(io: Io, flags: Map<string, string>, prompt: string): Promise<string> {
  const file = flags.get("passphrase-file");
  if (file) return readFileSync(file, "utf8").replace(/\r?\n$/, "");
  return io.secret(prompt);
}

/** Cached master key (only with --remember) or the passphrase. */
async function unlockFolder(io: Io, folder: string, t: Transport, flags: Map<string, string>): Promise<UnlockedVault> {
  const cached = join(stateDir(folder), "master.key");
  if (existsSync(cached)) {
    const c = await loadConfig(t);
    if (!c) throw new VaultNotInitialisedError();
    const keys = deriveKeys(fromHex(readFileSync(cached, "utf8").trim()), c.config.vaultId);
    if (checkValue(keys.checkKey) !== c.config.check) throw new YaseError(`The master key in ${cached} does not match this vault. Delete it and use the passphrase.`);
    return { ...c, keys };
  }
  return unlockVault(t, { passphrase: await readPassphrase(io, flags, "Passphrase: ") });
}

function remember(folder: string, keys: VaultKeys): void {
  writeSecretFile(join(stateDir(folder), "master.key"), toHex(keys.masterKey) + "\n");
}

const kb = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

// ---------- Commands ----------

async function cmdInit(io: Io, a: Args): Promise<number> {
  const server = a.flags.get("server");
  const invite = a.flags.get("invite");
  const folder = a.pos[1];
  if (!server || !invite || !folder) throw new UsageError("init needs --server, --invite and a folder");
  const dir = resolve(folder);
  if (existsSync(join(stateDir(dir), "config.json"))) throw new UsageError(`${folder} is already set up`);
  const name = a.flags.get("name") ?? hostname();
  const redeemed = await redeemInvite(server, invite, `cli-${process.platform}`, VERSION, io.fetch);
  const t = transportFor(io, server, redeemed.token);
  mkdirSync(stateDir(dir), { recursive: true, mode: 0o700 });
  writeSecretFile(join(stateDir(dir), "token"), redeemed.token + "\n");
  const cfg: FolderConfig = { v: 1, server, vaultId: redeemed.vaultId, deviceId: redeemed.deviceId, deviceName: name };
  atomicWrite(join(stateDir(dir), "config.json"), new TextEncoder().encode(JSON.stringify(cfg, null, 2) + "\n"));

  const exists = await loadConfig(t);
  let passphrase = await readPassphrase(io, a.flags, exists ? "Passphrase of this vault: " : "Choose a passphrase: ");
  if (!exists && !a.flags.has("passphrase-file")) {
    if ((await io.secret("Repeat the passphrase: ")) !== passphrase) throw new UsageError("The passphrases differ");
  }
  const r = await initVault(t, { vaultId: redeemed.vaultId, passphrase });
  passphrase = "";
  if (a.flags.has("remember")) remember(dir, r.keys);
  if (r.created) {
    io.out(`Vault created.\n\nRecovery key (shown once, keep it somewhere safe):\n\n  ${r.recoveryKey}\n\nWith the passphrase lost, this key is the only way back in.`);
  } else io.out("Joined the existing vault.");
  io.out(`\nDevice "${name}" is set up in ${dir}.\nNext: yase sync ${folder}${exists ? " --first merge" : ""}`);
  return 0;
}

function printEvent(io: Io, e: SyncEvent): void {
  if (e.type === "warning") io.err(`warning: ${e.message}`);
}

async function cmdSync(io: Io, a: Args): Promise<number> {
  const folder = a.pos[1];
  if (!folder) throw new UsageError("sync needs a folder");
  const dir = resolve(folder);
  const { config, token } = loadFolder(dir);
  const first = a.flags.get("first");
  if (first !== undefined && first !== "merge" && first !== "server") throw new UsageError("--first is merge or server");
  const t = transportFor(io, config.server, token);
  const u = await unlockFolder(io, dir, t, a.flags);
  if (a.flags.has("remember")) remember(dir, u.keys);
  const engine = new SyncEngine({
    fs: new NodeFs(dir), transport: t, state: new FileStateStore(stateDir(dir)), keys: u.keys, config: u.config,
    device: config.deviceName, clock: io.clock ?? Date.now, concurrency: CLI_CONCURRENCY, skip: (p) => p === STATE_DIR || p.startsWith(STATE_DIR + "/"),
    onEvent: (e) => printEvent(io, e),
  });
  try {
    const r = await engine.sync({ full: a.flags.has("full"), ...(first ? { first } : {}), allowMassChange: a.flags.has("allow-mass-change") });
    io.out(
      `${r.commitId ? "Synced" : "Up to date"}: uploaded ${r.uploaded.files} files (${kb(r.uploaded.bytes)}), ` +
        `downloaded ${r.downloaded.files} files (${kb(r.downloaded.bytes)}), ${r.deleted} deleted locally, ${r.requests} requests.`,
    );
    for (const c of r.conflicts) io.out(`conflict copy: ${c}`);
    if (r.changedSettings) io.out("Settings changed. Reload Obsidian to apply.");
    return 0;
  } catch (e) {
    if (e instanceof MassChangeError) {
      io.err(`${e.message}\nNothing was changed. Run again with --allow-mass-change if this is what you want.`);
      return 2;
    }
    throw e;
  }
}

async function cmdStatus(io: Io, a: Args): Promise<number> {
  const folder = a.pos[1];
  if (!folder) throw new UsageError("status needs a folder");
  const dir = resolve(folder);
  const { config, token } = loadFolder(dir);
  const t = transportFor(io, config.server, token);
  const u = await unlockFolder(io, dir, t, a.flags);
  const engine = new SyncEngine({
    fs: new NodeFs(dir), transport: t, state: new FileStateStore(stateDir(dir)), keys: u.keys, config: u.config,
    device: config.deviceName, clock: io.clock ?? Date.now, concurrency: CLI_CONCURRENCY, skip: (p) => p === STATE_DIR || p.startsWith(STATE_DIR + "/"),
  });
  const s = await engine.status();
  io.out(`server:  ${config.server}\nvault:   ${config.vaultId}\ndevice:  ${config.deviceName} (${config.deviceId})`);
  io.out(`base:    ${s.baseCommitId ?? "none"}\nhead:    ${s.headCommitId ?? "empty"}${s.behind ? "  (server has newer changes)" : ""}`);
  if (s.pending) io.out("An unfinished sync will be completed on the next run.");
  const n = s.local.added.length + s.local.changed.length + s.local.deleted.length;
  io.out(`local changes: ${n} (${s.local.added.length} new, ${s.local.changed.length} changed, ${s.local.deleted.length} deleted)`);
  for (const p of s.local.added) io.out(`  + ${p}`);
  for (const p of s.local.changed) io.out(`  ~ ${p}`);
  for (const p of s.local.deleted) io.out(`  - ${p}`);
  if (s.notLocal.length) io.out(`${s.notLocal.length} files on the server are not on this device (name or case clash).`);
  return 0;
}

async function cmdLog(io: Io, a: Args): Promise<number> {
  const folder = a.pos[1];
  if (!folder) throw new UsageError("log needs a folder");
  const { config, token } = loadFolder(resolve(folder));
  const t = transportFor(io, config.server, token);
  const limit = Number(a.flags.get("limit") ?? 20);
  const commits = await t.log({ limit });
  if (a.flags.has("json")) io.out(JSON.stringify(commits, null, 2));
  else for (const c of commits) io.out(`${c.commitId}  ${new Date(c.createdAt).toISOString()}  ${c.deviceName}`);
  return 0;
}

async function cmdFsck(io: Io, a: Args): Promise<number> {
  const folder = a.pos[1];
  if (!folder) throw new UsageError("fsck needs a folder");
  const dir = resolve(folder);
  const { config, token } = loadFolder(dir);
  const t = transportFor(io, config.server, token);
  const u = await unlockFolder(io, dir, t, a.flags);
  const r = await fsck(t, u.keys, { shallow: a.flags.has("shallow") });
  io.out(`${r.commits} commits, ${r.blobs} blobs checked (${kb(r.bytes)}).`);
  for (const m of r.missing) io.out(`MISSING  ${m.id}  commit ${m.commit}${m.path ? `  ${m.path}` : ""}`);
  for (const c of r.corrupt) io.out(`CORRUPT  ${c.id}  commit ${c.commit}${c.path ? `  ${c.path}` : ""}  ${c.detail}`);
  io.out(r.ok ? "Vault is healthy." : "Problems found.");
  return r.ok ? 0 : 1;
}

async function cmdRestore(io: Io, a: Args): Promise<number> {
  const out = a.flags.get("out");
  if (!out) throw new UsageError("restore needs --out DIR");
  const commit = a.flags.get("commit") ?? "head";
  let t: Transport;
  let u: UnlockedVault;
  if (a.pos[1]) {
    const dir = resolve(a.pos[1]);
    const { config, token } = loadFolder(dir);
    t = transportFor(io, config.server, token);
    u = await unlockFolder(io, dir, t, a.flags);
  } else {
    const server = a.flags.get("server");
    const token = a.flags.get("token");
    if (!server || !token) throw new UsageError("restore needs a folder, or --server and --token");
    t = transportFor(io, server, token);
    u = a.flags.has("recovery-key")
      ? await unlockVault(t, { recoveryKey: await io.secret("Recovery key: ") })
      : await unlockVault(t, { passphrase: await readPassphrase(io, a.flags, "Passphrase: ") });
  }
  const dest = resolve(out);
  if (existsSync(dest) && readdirSync(dest).length > 0) throw new UsageError(`${out} is not empty`);
  const r = await restoreCommit(t, u.keys, commit, new NodeFs(dest, { caseInsensitive: false, windowsNames: false }));
  io.out(`Restored ${r.files} files (${kb(r.bytes)}) to ${dest}.`);
  return 0;
}

async function cmdPasswd(io: Io, a: Args): Promise<number> {
  const folder = a.pos[1];
  if (!folder) throw new UsageError("passwd needs a folder");
  const dir = resolve(folder);
  const { config, token } = loadFolder(dir);
  const t = transportFor(io, config.server, token);
  const u = await unlockFolder(io, dir, t, a.flags);
  const p1 = await io.secret("New passphrase: ");
  if ((await io.secret("Repeat the new passphrase: ")) !== p1) throw new UsageError("The passphrases differ");
  await changeVaultPassphrase(t, u.keys, p1);
  io.out("Passphrase changed. Other devices keep working; they hold the master key. New devices need the new passphrase.");
  return 0;
}

async function cmdRecoveryKey(io: Io, a: Args): Promise<number> {
  const folder = a.pos[1];
  if (!folder) throw new UsageError("recovery-key needs a folder");
  const dir = resolve(folder);
  const { config, token } = loadFolder(dir);
  const t = transportFor(io, config.server, token);
  const u = await unlockFolder(io, dir, t, a.flags);
  const key = await renewRecoveryKey(t, u.keys);
  io.out(`New recovery key (shown once, the old one no longer works):\n\n  ${key}`);
  return 0;
}

async function cmdDevices(io: Io, a: Args): Promise<number> {
  const folder = a.pos[1];
  if (!folder) throw new UsageError("devices needs a folder");
  const { config, token } = loadFolder(resolve(folder));
  const { devices, events } = await transportFor(io, config.server, token).devices();
  for (const d of devices)
    io.out(`${d.deviceId}  ${d.name.padEnd(16)} ${d.platform} ${d.version}  last seen ${d.lastSeen ? new Date(d.lastSeen).toISOString() : "never"}  ip ${d.lastIp ?? "-"}  base ${d.baseCommit?.slice(0, 8) ?? "-"}${d.revoked ? "  REVOKED" : ""}`);
  io.out("\nrecent events:");
  for (const e of events) io.out(`${new Date(e.time).toISOString()}  ${e.type}  ${e.deviceId ?? "-"}  ${e.detail}`);
  return 0;
}

async function cmdInvite(io: Io, a: Args): Promise<number> {
  const folder = a.pos[1];
  const name = a.flags.get("name");
  if (!folder || !name) throw new UsageError("invite needs a folder and --name");
  const { config, token } = loadFolder(resolve(folder));
  const r = await transportFor(io, config.server, token).createInvite(name);
  const link = setupLink(config.server, r.invite);
  io.out(`invite:  ${r.invite.replace(/(.{5})(?=.)/g, "$1 ")}\nexpires: ${new Date(r.expiresAt).toISOString()} (10 minutes, one use)\nlink:    ${link}\n\n${terminalQr(link)}`);
  return 0;
}

const COMMANDS: Record<string, (io: Io, a: Args) => Promise<number>> = {
  init: cmdInit, sync: cmdSync, status: cmdStatus, log: cmdLog, fsck: cmdFsck, restore: cmdRestore,
  passwd: cmdPasswd, "recovery-key": cmdRecoveryKey, devices: cmdDevices, invite: cmdInvite,
};

/** Returns the exit code. */
export async function main(argv: string[], io: Io): Promise<number> {
  try {
    const a = parseArgs(argv);
    const cmd = a.pos[0];
    if (!cmd || a.flags.has("help") || !COMMANDS[cmd]) {
      io.out(USAGE);
      return cmd && !a.flags.has("help") ? 1 : 0;
    }
    return await COMMANDS[cmd]!(io, a);
  } catch (e) {
    if (e instanceof UsageError) io.err(`error: ${e.message}`);
    else if (e instanceof WrongPassphraseError || e instanceof VaultNotInitialisedError || e instanceof UnknownCommitError || e instanceof YaseError) io.err(`error: ${e.message}`);
    else if (e instanceof TransportError) io.err(`error: server said ${e.message}`);
    else io.err(`error: ${(e as Error).message ?? String(e)}`);
    return 1;
  }
}

// ---------- Real terminal ----------

let lineIter: AsyncIterator<string> | null = null;

async function ttySecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const { createInterface } = await import("node:readline");
    lineIter ??= createInterface({ input: stdin })[Symbol.asyncIterator]();
    const next = await lineIter.next();
    return next.done ? "" : next.value;
  }
  process.stderr.write(prompt);
  return new Promise((done) => {
    let buf = "";
    stdin.setRawMode(true);
    stdin.resume();
    const onData = (d: Uint8Array) => {
      for (const ch of new TextDecoder().decode(d)) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          return done(buf);
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          process.stderr.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") buf = [...buf].slice(0, -1).join("");
        else buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2), {
    out: (s) => console.log(s),
    err: (s) => console.error(s),
    secret: ttySecret,
  });
  process.exit(code);
}

