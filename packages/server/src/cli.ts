#!/usr/bin/env bun
// Admin CLI. Admin is never exposed over HTTP.

import { defineCommand, runMain } from "citty";
import { readFileSync } from "node:fs";
import * as admin from "./admin";
import { publicUrlWarnings } from "./checks";
import { status } from "./db";
import { runGc, runGcAll } from "./gc";
import { groupInvite } from "./ids";
import { createServer, type ListenTls, type Server } from "./server";
import { safeText, setupLink } from "./term";

export { publicUrlWarnings, safeText, setupLink };
export const terminalQr = async (text: string) => (await import("./qr")).terminalQr(text);

export interface ListenConfig {
  port: number;
  hostname: string;
  tls?: ListenTls;
}

/** Where and how `serve` listens. TLS turns on when both a certificate and a key file are set. */
export function listenConfig(env: Record<string, string | undefined>, portFlag?: string, read = (p: string) => readFileSync(p, "utf8")): ListenConfig {
  const rawPort = portFlag ?? env.PORT ?? "8787";
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port > 65535) throw new Error(`bad port: ${rawPort}`);
  const hostname = env.YASE_HOST || "0.0.0.0";
  // A common mix-up behind a tunnel: YASE_HOST is where yase listens on this machine, not the public address.
  if (/[/:]/.test(hostname) && !/^[0-9a-f:.]+$/i.test(hostname.replace(/^\[|\]$/g, "")))
    throw new Error(`YASE_HOST must be an address on this machine, such as 127.0.0.1 or 0.0.0.0, not ${hostname}. Put the public address in YASE_PUBLIC_URL.`);
  const cert = env.YASE_TLS_CERT || undefined;
  const key = env.YASE_TLS_KEY || undefined;
  if (!cert !== !key) throw new Error("set both YASE_TLS_CERT and YASE_TLS_KEY, or neither");
  if (!cert || !key) return { port, hostname };
  // Behind a proxy, devices never reach yase's UDP port, and an Alt-Svc header passed through would send them to a dead port.
  const http3 = env.YASE_HTTP3 ? env.YASE_HTTP3 !== "0" : !env.TRUST_PROXY;
  return { port, hostname, tls: { cert: read(cert), key: read(key), http3 } };
}

const out = (s: string) => console.log(s);

/** --data is global: it may come before or after the command. */
let dataDir = process.env.YASE_DATA || "./data";

function open(): Server {
  try {
    return createServer({ dataDir });
  } catch (e) {
    const uid = process.getuid?.();
    throw new Error(`can't open the data folder ${dataDir}: ${(e as Error).message}\nIt must exist or be creatable, and be writable${uid === undefined ? "" : ` by uid ${uid}`}. With Docker: chown 1000:1000 <folder>.`);
  }
}

/** Run an admin action against the data folder, then close it. Errors print as one line and exit 1. */
async function withServer(fn: (s: Server) => void | Promise<void>): Promise<void> {
  let server: Server | undefined;
  try {
    server = open();
    await fn(server);
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    process.exitCode = 1;
  } finally {
    server?.stop();
  }
}

function publicUrl(): string {
  const port = Number(process.env.PORT ?? 8787);
  const tlsOn = !!(process.env.YASE_TLS_CERT && process.env.YASE_TLS_KEY);
  return process.env.YASE_PUBLIC_URL ?? `${tlsOn ? "https" : "http"}://localhost:${port}`;
}

async function printInvite(s: Server, vault: string, name: string) {
  for (const w of publicUrlWarnings(process.env.YASE_PUBLIC_URL)) console.error(`warning: ${w}`);
  const i = admin.createInvite(s.ctx, vault, name, null);
  const link = setupLink(publicUrl(), i.invite);
  out(`invite:  ${groupInvite(i.invite)}\nexpires: ${new Date(i.expiresAt).toISOString()} (10 minutes, one use)\nlink:    ${link}\n\n${await terminalQr(link)}`);
}

const vaultArg = { type: "positional", description: "Vault name or ID", required: true } as const;

// `defineCommand` keeps `required: true` as a literal, so required arguments type as string.
const cmd = defineCommand;

const serve = cmd({
  meta: { name: "serve", description: "Run the server" },
  args: { port: { type: "string", description: "Port (default: PORT or 8787)" } },
  run({ args }) {
    const server = (() => {
      try {
        return open();
      } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        process.exitCode = 1;
        return null;
      }
    })();
    if (!server) return;
    try {
      const l = listenConfig(process.env, args.port);
      for (const w of publicUrlWarnings(process.env.YASE_PUBLIC_URL)) console.error(`warning: ${w}`);
      try {
        server.listen(l.port, l.hostname, l.tls);
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === "ENOTFOUND" || code === "EADDRNOTAVAIL" || code === "EINVAL")
          throw new Error(`can't listen on ${l.hostname}:${l.port} (${code}). YASE_HOST must be an address on this machine, such as 127.0.0.1 or 0.0.0.0. Put the public address in YASE_PUBLIC_URL.`);
        throw e;
      }
      server.scheduleGc(Number(process.env.YASE_GC_HOUR ?? 3));
      const proto = l.tls ? (l.tls.http3 ? "https (HTTP/1.1, HTTP/2, HTTP/3)" : "https (HTTP/1.1, HTTP/2)") : "http";
      out(`yase-server listening on ${l.hostname}:${l.port} over ${proto}, data in ${dataDir}`);
    } catch (e) {
      console.error(`error: ${(e as Error).message}`);
      process.exitCode = 1;
      server.stop();
    }
  },
});

const vault = cmd({
  meta: { name: "vault", description: "Make, list and delete vaults" },
  subCommands: {
    create: cmd({
      meta: { name: "create", description: "Make a vault and print a first invite" },
      args: { name: { type: "positional", description: "Vault name", required: true } },
      run: ({ args }) =>
        withServer(async (s) => {
          const id = admin.createVault(s.ctx, args.name);
          out(`vault id: ${id}`);
          await printInvite(s, id, "first device");
        }),
    }),
    list: cmd({
      meta: { name: "list", description: "List vaults" },
      run: () =>
        withServer((s) => {
          const vaults = admin.listVaults(s.ctx);
          if (!vaults.length) return out("no vaults. Make one with: vault create <name>");
          for (const v of vaults) out(safeText(`${v.id}  ${v.name}  ${v.devices} devices  made ${new Date(v.createdAt).toISOString()}`));
        }),
    }),
    rename: cmd({
      meta: { name: "rename", description: "Give a vault a new name" },
      args: { vault: vaultArg, name: { type: "positional", description: "New name", required: true } },
      run: ({ args }) =>
        withServer((s) => {
          admin.renameVault(s.ctx, args.vault, args.name);
          out("renamed");
        }),
    }),
    delete: cmd({
      meta: { name: "delete", description: "Delete a vault, its devices, history and data. Can't be undone." },
      args: {
        vault: vaultArg,
        confirm: { type: "string", description: "The vault name again, to confirm", required: true },
      },
      run: ({ args }) =>
        withServer((s) => {
          const r = admin.deleteVault(s.ctx, args.vault, args.confirm);
          out(`deleted vault ${safeText(r.name)}: ${r.devices} devices, ${r.blobs} blobs. Only a backup can bring it back.`);
        }),
    }),
  },
});

const device = cmd({
  meta: { name: "device", description: "Add, list and revoke devices" },
  subCommands: {
    add: cmd({
      meta: { name: "add", description: "Print an invite, setup link and QR code" },
      args: { vault: vaultArg, name: { type: "positional", description: "Device name", required: true } },
      run: ({ args }) => withServer((s) => printInvite(s, admin.resolveVault(s.ctx, args.vault), args.name)),
    }),
    list: cmd({
      meta: { name: "list", description: "Show devices, last seen and last IP" },
      args: { vault: vaultArg },
      run: ({ args }) =>
        withServer((s) => {
          for (const d of admin.listDevices(s.ctx, admin.resolveVault(s.ctx, args.vault)))
            out(safeText(`${d.deviceId}  ${d.name}  ${d.platform} ${d.version}  last seen ${d.lastSeen ? new Date(d.lastSeen).toISOString() : "never"}  ip ${d.lastIp ?? "-"}  base ${d.baseCommit ?? "-"}${d.revoked ? "  REVOKED" : ""}`));
        }),
    }),
    rename: cmd({
      meta: { name: "rename", description: "Give a device a new name" },
      args: {
        vault: vaultArg,
        deviceId: { type: "positional", description: "Device ID, from device list", required: true },
        name: { type: "positional", description: "New name", required: true },
      },
      run: ({ args }) =>
        withServer((s) => {
          admin.renameDevice(s.ctx, admin.resolveVault(s.ctx, args.vault), args.deviceId, args.name);
          out("renamed");
        }),
    }),
    revoke: cmd({
      meta: { name: "revoke", description: "Stop a device syncing. Can't be undone." },
      args: { vault: vaultArg, deviceId: { type: "positional", description: "Device ID, from device list", required: true } },
      run: ({ args }) =>
        withServer((s) => {
          admin.revokeDevice(s.ctx, admin.resolveVault(s.ctx, args.vault), args.deviceId);
          out("revoked");
        }),
    }),
  },
});

const log = cmd({
  meta: { name: "log", description: "Show recent commits, newest first. Use an ID with rollback." },
  args: { vault: vaultArg, limit: { type: "string", description: "How many commits (default 20)" } },
  run: ({ args }) =>
    withServer((s) => {
      const commits = admin.commitLog(s.ctx, admin.resolveVault(s.ctx, args.vault), Number(args.limit ?? 20));
      if (!commits.length) return out("no commits yet");
      for (const c of commits) out(safeText(`${c.commitId}  ${new Date(c.createdAt).toISOString()}  ${c.device}`));
    }),
});

const check = cmd({
  meta: { name: "check", description: "Check the setup: data folder, address, TLS files and vaults" },
  run: () =>
    withServer((s) => {
      const problems: string[] = [];
      problems.push(...publicUrlWarnings(process.env.YASE_PUBLIC_URL));
      try {
        listenConfig(process.env);
      } catch (e) {
        problems.push((e as Error).message);
      }
      if (!admin.listVaults(s.ctx).length) problems.push("No vault yet. Make one with: vault create <name>");
      out(`data folder ${dataDir}: ok`);
      for (const p of problems) out(`problem: ${p}`);
      out(problems.length ? `${problems.length} problem${problems.length > 1 ? "s" : ""}` : "ready. Open /status-internal from a device's network to check the address and proxy too.");
      if (problems.length) process.exitCode = 1;
    }),
});

const verify = cmd({
  meta: { name: "verify", description: "Check every blob file against the database, for example after a restore" },
  args: { vault: { type: "positional", description: "Vault name or ID (default: all)", required: false } },
  run: ({ args }) =>
    withServer((s) => {
      const ids = args.vault ? [admin.resolveVault(s.ctx, args.vault)] : admin.listVaults(s.ctx).map((v) => v.id);
      let bad = 0;
      for (const id of ids) {
        const r = admin.verifyVault(s.ctx, id);
        const n = r.missingFiles.length + r.wrongSize.length + r.unreachable.length;
        bad += n;
        out(`${id}: ${r.blobs} blobs, ${n ? `${r.missingFiles.length} files missing, ${r.wrongSize.length} wrong size, ${r.unreachable.length} referenced but not stored` : "ok"}`);
        for (const b of [...r.missingFiles, ...r.wrongSize, ...r.unreachable].slice(0, 20)) out(`  ${b}`);
      }
      if (bad) process.exitCode = 1;
    }),
});

const rollback = cmd({
  meta: { name: "rollback", description: "Make the vault look like an older commit again" },
  args: { vault: vaultArg, commitId: { type: "positional", description: "Commit ID", required: true } },
  run: ({ args }) => withServer((s) => out(`new commit ${admin.rollback(s.ctx, admin.resolveVault(s.ctx, args.vault), args.commitId)}`)),
});

const gc = cmd({
  meta: { name: "gc", description: "Prune old history now" },
  args: {
    "dry-run": { type: "boolean", description: "Only show what would be deleted" },
    apply: { type: "string", description: "Run a paused prune from its report file" },
  },
  run: ({ args }) =>
    withServer((s) => {
      const reports = args.apply
        ? [runGc(s.ctx, (JSON.parse(readFileSync(args.apply, "utf8")) as { vault: string }).vault, { reportPath: args.apply })]
        : runGcAll(s.ctx, { dryRun: !!args["dry-run"] });
      for (const r of reports)
        out(`${r.vault}: ${r.paused ? `PAUSED (${r.reason})` : r.dryRun ? "dry run" : "done"}, ${r.commitsToDrop.length} commits, ${r.blobsToDelete.length} blobs, ${r.bytes} bytes`);
    }),
});

const audit = cmd({
  meta: { name: "audit", description: "Show the audit log" },
  args: { vault: vaultArg, limit: { type: "string", description: "How many events (default 50)" } },
  run: ({ args }) =>
    withServer((s) => {
      for (const e of admin.auditLog(s.ctx, admin.resolveVault(s.ctx, args.vault), Number(args.limit ?? 50)))
        out(safeText(`${new Date(e.time).toISOString()}  ${e.type}  ${e.deviceId ?? "-"}  ${e.detail}`));
    }),
});

const statusCmd = cmd({
  meta: { name: "status", description: "Show sizes and the last prune" },
  args: { vault: vaultArg },
  run: ({ args }) => withServer((s) => out(JSON.stringify(status(s.ctx, admin.resolveVault(s.ctx, args.vault)), null, 2))),
});

export const root = cmd({
  meta: { name: "yase-server", description: "yase server and admin commands. Set YASE_DATA, or pass --data DIR." },
  subCommands: { serve, check, vault, device, log, rollback, gc, audit, status: statusCmd, verify },
});

/** Pull the global --data flag out, wherever it sits, then run the command. */
export async function main(argv: string[]): Promise<void> {
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--data") dataDir = argv[++i] ?? dataDir;
    else if (a.startsWith("--data=")) dataDir = a.slice(7);
    else rest.push(a);
  }
  await runMain(root, { rawArgs: rest.length ? rest : ["--help"] });
}

if (import.meta.main) await main(process.argv.slice(2));
