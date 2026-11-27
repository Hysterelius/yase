// Setup snapshots. Most scenarios start from "the vault is uploaded and synced". Building that
// state means a full upload, which for the medium vault takes over a minute. So each state is
// built once per bench process and then cloned for every run with hard links.
//
// Hard links are safe here because nothing writes a file in place: the server, NodeFs, the
// state store, FsStore and the object store all write a temp file and rename it. The SQLite
// database is the exception, so it is copied, not linked.

import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createBaseline } from "./baselines";
import { startObjectStore } from "./baselines/store";
import type { BaselineKind } from "./baselines/types";
import { addDevice, linkCopy, startYaseServer, type VaultSecret } from "./yase";

const ROOT = join(import.meta.dir, "..", ".tmp", `snap-${process.pid}`);
let cleanupSet = false;

function snapDir(name: string): string {
  if (!cleanupSet) {
    cleanupSet = true;
    process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }));
  }
  const d = join(ROOT, name);
  rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
  return d;
}

const DB_FILES = ["yase.db", "yase.db-wal", "yase.db-shm"];

/** Clone a server data dir: blobs by hard link, the database by copy. */
export function cloneServerDir(src: string, dest: string): void {
  linkCopy(src, dest);
  for (const f of DB_FILES) {
    const s = join(src, f);
    if (!existsSync(s)) continue;
    rmSync(join(dest, f), { force: true });
    copyFileSync(s, join(dest, f));
  }
}

export interface YaseSnapshot {
  /** Server data dir. Clone it with cloneServerDir. */
  server: string;
  /** Device folders (with their `.yase` state), in order: "bench-a", then "bench-b". */
  devices: { name: string; folder: string; token: string }[];
  secret: VaultSecret;
}

const yaseCache = new Map<string, Promise<YaseSnapshot>>();

/**
 * The vault uploaded by device A and, with `devices: 2`, merged onto device B from the same
 * files. Built once per vault folder and device count.
 */
export function yaseSnapshot(vaultDir: string, devices: 1 | 2): Promise<YaseSnapshot> {
  const key = `${vaultDir}|${devices}`;
  let p = yaseCache.get(key);
  if (!p) {
    p = buildYase(vaultDir, devices, `yase-${yaseCache.size}`);
    yaseCache.set(key, p);
  }
  return p;
}

async function buildYase(vaultDir: string, n: 1 | 2, name: string): Promise<YaseSnapshot> {
  const dir = snapDir(name);
  const y = await startYaseServer(join(dir, "server"));
  try {
    const out: YaseSnapshot["devices"] = [];
    linkCopy(vaultDir, join(dir, "a"));
    const a = await addDevice(y, y.url, join(dir, "a"), "bench-a");
    await a.device.setup.sync();
    out.push({ name: "bench-a", folder: join(dir, "a"), token: a.device.token });
    if (n === 2) {
      linkCopy(vaultDir, join(dir, "b"));
      const b = await addDevice(y, y.url, join(dir, "b"), "bench-b", a.secret);
      await b.device.setup.sync({ first: "merge" });
      out.push({ name: "bench-b", folder: join(dir, "b"), token: b.device.token });
    }
    return { server: join(dir, "server"), devices: out, secret: a.secret };
  } finally {
    await y.stop();
  }
}

export interface BaselineSnapshot {
  /** Object store dir after the first upload. */
  store: string;
  /** The naive baseline's record of what it uploaded. Missing for the tar baseline. */
  stateFile: string;
}

const baseCache = new Map<string, Promise<BaselineSnapshot>>();

export function baselineSnapshot(vaultDir: string, kind: BaselineKind, key: Uint8Array): Promise<BaselineSnapshot> {
  const k = `${vaultDir}|${kind}`;
  let p = baseCache.get(k);
  if (!p) {
    p = (async () => {
      const dir = snapDir(`${kind}-${baseCache.size}`);
      const store = await startObjectStore(join(dir, "store"));
      try {
        const stateFile = join(dir, "naive-state.json");
        await createBaseline(kind, { baseUrl: store.url, key, stateFile }).upload(vaultDir);
        return { store: join(dir, "store"), stateFile };
      } finally {
        await store.stop();
      }
    })();
    baseCache.set(k, p);
  }
  return p;
}
