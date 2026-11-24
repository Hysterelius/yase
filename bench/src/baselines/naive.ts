// Naive baseline: every changed file is re-uploaded whole as its own
// AES-256-GCM object. No manifest, no dedup, no chunking, no rename detection.
// It finds changes by rescanning the folder and hashing every file each sync.
//
// Object id: sha256(key || path) in hex. Object body: seal(u32 pathLen || path || content).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { sha256Hex } from "../generate";
import { syncedFiles } from "../vaultstore";
import { importKey, open, pool, seal } from "./crypto";
import { emptyStats, type Baseline, type BaselineOptions, type BaselineStats } from "./types";

const enc = new TextEncoder();
const dec = new TextDecoder();

export function createNaive(opts: BaselineOptions): Baseline {
  const limit = opts.concurrency ?? 8;
  const base = opts.baseUrl.replace(/\/+$/, "");
  const keyP = importKey(opts.key);
  const idFor = (path: string): string => {
    const h = new Bun.CryptoHasher("sha256");
    h.update(opts.key);
    h.update(path);
    return h.digest("hex");
  };

  // path -> content hash of what is on the server.
  const known = new Map<string, string>();
  if (opts.stateFile && existsSync(opts.stateFile)) {
    for (const [p, h] of Object.entries(JSON.parse(readFileSync(opts.stateFile, "utf8")) as Record<string, string>)) known.set(p, h);
  }
  const saveState = (): void => {
    if (opts.stateFile) writeFileSync(opts.stateFile, JSON.stringify(Object.fromEntries(known)));
  };

  const put = async (id: string, body: Uint8Array): Promise<void> => {
    const r = await fetch(`${base}/o/${id}`, { method: "PUT", body: body as BodyInit });
    if (!r.ok) throw new Error(`PUT ${id}: ${r.status}`);
  };

  const sync = async (vaultDir: string): Promise<BaselineStats> => {
    const stats = emptyStats();
    const key = await keyP;
    const files = syncedFiles(vaultDir);
    stats.filesScanned = files.length;
    const now = new Map<string, string>();
    const changed: { path: string; hash: string; data: Uint8Array }[] = [];
    for (const path of files) {
      const data = readFileSync(join(vaultDir, path));
      const hash = sha256Hex(data);
      stats.filesHashed++;
      now.set(path, hash);
      if (known.get(path) !== hash) changed.push({ path, hash, data });
    }
    await pool(changed, limit, async (c) => {
      const p = enc.encode(c.path);
      const plain = new Uint8Array(4 + p.length + c.data.length);
      new DataView(plain.buffer).setUint32(0, p.length);
      plain.set(p, 4);
      plain.set(c.data, 4 + p.length);
      await put(idFor(c.path), await seal(key, plain));
      known.set(c.path, c.hash);
      stats.filesUploaded++;
      stats.contentBytes += c.data.length;
    });
    const gone = [...known.keys()].filter((p) => !now.has(p));
    await pool(gone, limit, async (path) => {
      const r = await fetch(`${base}/o/${idFor(path)}`, { method: "DELETE" });
      if (!r.ok) throw new Error(`DELETE: ${r.status}`);
      known.delete(path);
      stats.filesDeleted++;
    });
    saveState();
    return stats;
  };

  return {
    kind: "naive",
    upload: sync,
    sync,
    async download(destDir) {
      const stats = emptyStats();
      const key = await keyP;
      const listRes = await fetch(`${base}/list`);
      const ids = (await listRes.json()) as string[];
      const root = resolve(destDir);
      mkdirSync(root, { recursive: true });
      await pool(ids, limit, async (id) => {
        const r = await fetch(`${base}/o/${id}`);
        if (!r.ok) throw new Error(`GET ${id}: ${r.status}`);
        const plain = await open(key, new Uint8Array(await r.arrayBuffer()));
        const n = new DataView(plain.buffer, plain.byteOffset).getUint32(0);
        const path = dec.decode(plain.subarray(4, 4 + n));
        const data = plain.subarray(4 + n);
        const full = resolve(root, path);
        if (!full.startsWith(root + sep)) throw new Error(`bad path in object: ${path}`);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, data);
        known.set(path, sha256Hex(data));
        stats.filesDownloaded++;
        stats.contentBytes += data.length;
      });
      saveState();
      return stats;
    },
  };
}
