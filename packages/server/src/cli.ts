#!/usr/bin/env bun
// Admin CLI. Admin is never exposed over HTTP.

import qrcode from "qrcode-generator";
import { readFileSync } from "node:fs";
import * as admin from "./admin";
import { status } from "./db";
import { runGc, runGcAll } from "./gc";
import { createServer } from "./server";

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

export function setupLink(server: string, invite: string): string {
  return `obsidian://yase-setup?server=${encodeURIComponent(server)}&invite=${invite}`;
}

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
  const publicUrl = process.env.YASE_PUBLIC_URL ?? `http://localhost:${port}`;
  const server = createServer({ dataDir });
  const ctx = server.ctx;
  const out = (s: string) => console.log(s);
  const invite = (vault: string, name: string) => {
    const i = admin.createInvite(ctx, vault, name, null);
    const link = setupLink(publicUrl, i.invite);
    out(`invite:  ${i.invite}\nexpires: ${new Date(i.expiresAt).toISOString()} (10 minutes, one use)\nlink:    ${link}\n\n${terminalQr(link)}`);
  };
  const [cmd, sub] = pos;
  try {
    if (cmd === "serve") {
      server.listen(port);
      server.scheduleGc(Number(process.env.YASE_GC_HOUR ?? 3));
      out(`yase-server listening on :${port}, data in ${dataDir}`);
      return;
    }
    if (cmd === "vault" && sub === "create" && pos[2]) {
      const id = admin.createVault(ctx, pos[2]);
      out(`vault id: ${id}`);
      invite(id, "first device");
    } else if (cmd === "device" && sub === "add" && pos[2] && pos[3]) invite(admin.resolveVault(ctx, pos[2]), pos[3]);
    else if (cmd === "device" && sub === "list" && pos[2]) {
      for (const d of admin.listDevices(ctx, admin.resolveVault(ctx, pos[2])))
        out(`${d.deviceId}  ${d.name}  ${d.platform} ${d.version}  last seen ${d.lastSeen ? new Date(d.lastSeen).toISOString() : "never"}  ip ${d.lastIp ?? "-"}  base ${d.baseCommit ?? "-"}${d.revoked ? "  REVOKED" : ""}`);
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
        out(`${new Date(e.time).toISOString()}  ${e.type}  ${e.deviceId ?? "-"}  ${e.detail}`);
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
