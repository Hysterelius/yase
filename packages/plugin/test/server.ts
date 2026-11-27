// A real yase server in this process, for plugin tests. Requests go straight to its handler.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admin, createServer, type Server } from "../../server/src/index";
import type { RequestUrlLike } from "../src/http";

export const BASE = "http://yase.test";
export const FAST_KDF = { m: 8, t: 1, p: 1 } as const;

export interface TestServer {
  server: Server;
  vault: string;
  /** Fetch straight into the handler. */
  fetch: (u: string, i?: RequestInit) => Promise<Response>;
  /** Obsidian's requestUrl, over the same handler. */
  requestUrl: RequestUrlLike;
  invite(name?: string): string;
  close(): void;
}

export function startServer(): TestServer {
  const dir = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "yase-plugin-"));
  const server = createServer({ dataDir: dir, log: false, rate: { perSec: 1e6, burst: 1e6 } });
  const vault = admin.createVault(server.ctx, "test");
  const fetch = (u: string, i?: RequestInit) => server.fetch(new Request(u, i), "10.0.0.2");
  const requestUrl: RequestUrlLike = async (p) => {
    const headers: Record<string, string> = { ...(p.headers ?? {}) };
    if (p.contentType) headers["content-type"] = p.contentType;
    const res = await fetch(p.url, { method: p.method ?? "GET", headers, ...(p.body !== undefined ? { body: p.body } : {}) });
    const h: Record<string, string> = {};
    res.headers.forEach((v, k) => (h[k] = v));
    return { status: res.status, headers: h, arrayBuffer: await res.arrayBuffer() };
  };
  return {
    server, vault, fetch, requestUrl,
    invite: (name = "phone") => admin.createInvite(server.ctx, vault, name, null).invite,
    close() {
      try {
        server.stop();
      } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
