#!/usr/bin/env bun
// Admin CLI. Admin is never exposed over HTTP.

import qrcode from "qrcode-generator";
import { readFileSync } from "node:fs";
import * as admin from "./admin";
import { publicUrlWarnings } from "./checks";
import { groupInvite } from "./ids";
import { status } from "./db";
import { runGc, runGcAll } from "./gc";
import { createServer, type ListenTls } from "./server";

/** ANSI QR code: black modules on a white background, two rows per text line. */
export function terminalQr(text: string): string {
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  const dark = (r: number, c: number) => r >= 0 && c >= 0 && r < n && c < n && q.isDark(r, c);
  const lines: string[] = [];
  for (let r = -2; r < n + 2; r += 2) {
    let line = "\x1b[47m\x1b[30m";
    for (let c = -2; c < n + 2; c++) line += dark(r, c) ? (dark(r + 1, c) ? "█" : "▀") : dark(r + 1, c) ? "▄" : " ";
    lines.push(line + "\x1b[0m");
  }
  return lines.join("\n");
}

/** Strip control and bidi-override characters from text a client sent, so it can't move the cursor or reorder a terminal line. */
export function safeText(s: string): string {
  return s.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "?");
}

export function setupLink(server: string, invite: string): string {
  return `obsidian://yase-setup?server=${encodeURIComponent(server)}&invite=${invite}`;
}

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

export { publicUrlWarnings };

function parse(argv: string[]) {
  const flags = new Map<string, string>();
  const pos: string[] = [];
  const bool = new Set(["dry-run"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) flags.set(a.slice(2), bool.has(a.slice(2)) ? "1" : (argv[++i] ?? ""));
    else pos.push(a);
  }
  return { flags, pos };
}

const usage = `usage: yase-server [--data DIR] <command>
  serve [--port N]            run the server
  vault create <name>         make a vault and a first invite
  device add <vault> <name>   print an invite, setup link and QR code
  device list <vault>
  device revoke <vault> <deviceId>
  rollback <vault> <commitId>
  gc [--dry-run] [--apply <report>]
  audit <vault> [--limit N]
  status <vault>`;

export async function main(argv: string[]): Promise<void> {
  const { flags, pos } = parse(argv);
  const dataDir = flags.get("data") ?? process.env.YASE_DATA ?? "./data";
  const port = Number(flags.get("port") ?? process.env.PORT ?? 8787);
  const tlsOn = !!(process.env.YASE_TLS_CERT && process.env.YASE_TLS_KEY);
  const publicUrl = process.env.YASE_PUBLIC_URL ?? `${tlsOn ? "https" : "http"}://localhost:${port}`;
  let server: ReturnType<typeof createServer>;
  try {
    server = createServer({ dataDir });
  } catch (e) {
    const uid = process.getuid?.();
    console.error(`error: can't open the data folder ${dataDir}: ${(e as Error).message}`);
    console.error(`It must exist or be creatable, and be writable${uid === undefined ? "" : ` by uid ${uid}`}. With Docker: chown 1000:1000 <folder>.`);
    process.exitCode = 1;
    return;
  }
  const ctx = server.ctx;
  const out = (s: string) => console.log(s);
  const invite = (vault: string, name: string) => {
    for (const w of publicUrlWarnings(process.env.YASE_PUBLIC_URL)) console.error(`warning: ${w}`);
    const i = admin.createInvite(ctx, vault, name, null);
    const link = setupLink(publicUrl, i.invite);
    out(`invite:  ${groupInvite(i.invite)}\nexpires: ${new Date(i.expiresAt).toISOString()} (10 minutes, one use)\nlink:    ${link}\n\n${terminalQr(link)}`);
  };
  const [cmd, sub] = pos;
  try {
    if (cmd === "serve") {
      const l = listenConfig(process.env, flags.get("port"));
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
      return;
    }
    if (cmd === "vault" && sub === "create" && pos[2]) {
      const id = admin.createVault(ctx, pos[2]);
      out(`vault id: ${id}`);
      invite(id, "first device");
    } else if (cmd === "device" && sub === "add" && pos[2] && pos[3]) invite(admin.resolveVault(ctx, pos[2]), pos[3]);
    else if (cmd === "device" && sub === "list" && pos[2]) {
      for (const d of admin.listDevices(ctx, admin.resolveVault(ctx, pos[2])))
        out(safeText(`${d.deviceId}  ${d.name}  ${d.platform} ${d.version}  last seen ${d.lastSeen ? new Date(d.lastSeen).toISOString() : "never"}  ip ${d.lastIp ?? "-"}  base ${d.baseCommit ?? "-"}${d.revoked ? "  REVOKED" : ""}`));
    } else if (cmd === "device" && sub === "revoke" && pos[2] && pos[3]) {
      admin.revokeDevice(ctx, admin.resolveVault(ctx, pos[2]), pos[3]);
      out("revoked");
    } else if (cmd === "rollback" && sub && pos[2]) out(`new commit ${admin.rollback(ctx, admin.resolveVault(ctx, sub), pos[2])}`);
    else if (cmd === "gc") {
      const apply = flags.get("apply");
      const reports = apply
        ? [runGc(ctx, (JSON.parse(readFileSync(apply, "utf8")) as { vault: string }).vault, { reportPath: apply })]
        : runGcAll(ctx, { dryRun: flags.has("dry-run") });
      for (const r of reports)
        out(`${r.vault}: ${r.paused ? `PAUSED (${r.reason})` : r.dryRun ? "dry run" : "done"}, ${r.commitsToDrop.length} commits, ${r.blobsToDelete.length} blobs, ${r.bytes} bytes`);
    } else if (cmd === "audit" && sub) {
      for (const e of admin.auditLog(ctx, admin.resolveVault(ctx, sub), Number(flags.get("limit") ?? 50)))
        out(safeText(`${new Date(e.time).toISOString()}  ${e.type}  ${e.deviceId ?? "-"}  ${e.detail}`));
    } else if (cmd === "status" && sub) out(JSON.stringify(status(ctx, admin.resolveVault(ctx, sub)), null, 2));
    else {
      out(usage);
      process.exitCode = 1;
    }
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    process.exitCode = 1;
  }
  server.stop();
}

if (import.meta.main) await main(process.argv.slice(2));
