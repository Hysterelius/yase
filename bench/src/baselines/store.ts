// A trivial object store for the baselines: PUT/GET/DELETE /o/<id> and GET /list.
// Objects are files in `dataDir`. No manifest, no dedup, no versions.

import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

export interface ObjectStore {
  url: string;
  dataDir: string;
  stop(): Promise<void>;
}

const ID = /^[0-9a-z_-]{1,128}$/;

export async function startObjectStore(dataDir: string, port = 0): Promise<ObjectStore> {
  mkdirSync(dataDir, { recursive: true });
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    maxRequestBodySize: 4 * 1024 ** 3,
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/list" && req.method === "GET") {
        const ids = readdirSync(dataDir).filter((f) => !f.endsWith(".part")).sort();
        return Response.json(ids);
      }
      const m = /^\/o\/([^/]+)$/.exec(url.pathname);
      if (!m || !ID.test(m[1]!)) return new Response("not found", { status: 404 });
      const path = join(dataDir, m[1]!);
      if (req.method === "PUT") {
        const tmp = `${path}.part`;
        const w = Bun.file(tmp).writer();
        if (req.body) {
          const reader = req.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            w.write(value);
          }
        }
        await w.end();
        renameSync(tmp, path);
        return new Response(null, { status: 204 });
      }
      if (req.method === "GET") {
        const f = Bun.file(path);
        return (await f.exists()) ? new Response(f) : new Response("not found", { status: 404 });
      }
      if (req.method === "DELETE") {
        rmSync(path, { force: true });
        return new Response(null, { status: 204 });
      }
      return new Response("bad method", { status: 405 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, dataDir, stop: async () => void (await server.stop(true)) };
}
