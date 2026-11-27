// Fs and StateStore over Obsidian's vault adapter. No `obsidian` import, so tests can use a fake adapter.
//
// Atomic write. Obsidian's adapter writes in place and its rename refuses to overwrite, so a write is:
//
//   1. write  `<path>.<n>.yase-tmp`            (may be cut short by a crash)
//   2. rename it to `<path>.<n>.ready.yase-tmp` (now known complete)
//   3. remove `<path>` if it exists
//   4. rename the ready file to `<path>`
//
// A crash between 3 and 4 leaves no `<path>` but a complete ready file. `list()` finishes that
// rename before anything else looks at the folder. A plain temp file is never promoted, since it
// may be half written. All temp names end in `.yase-tmp`, which core never syncs.

import { FsError, isSkipped, type FileStat, type Fs, type StateName, type StateStore, type VaultPath } from "@yase/core";

/** The subset of Obsidian's DataAdapter that yase uses. Paths are vault-relative with "/". */
export interface AdapterLike {
  list(path: string): Promise<{ files: string[]; folders: string[] }>;
  stat(path: string): Promise<{ type: "file" | "folder"; size: number; mtime: number } | null>;
  exists(path: string, sensitive?: boolean): Promise<boolean>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  rmdir(path: string, recursive: boolean): Promise<void>;
}

const TMP = ".yase-tmp";
const READY = ".ready" + TMP;
const STALE_TMP_MS = 10 * 60_000;

let counter = 0;
const tmpBase = (path: string) => `${path}.${Date.now().toString(36)}${(counter++).toString(36)}`;

export function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength && data.buffer instanceof ArrayBuffer) return data.buffer;
  return data.slice().buffer as ArrayBuffer;
}

const parent = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

function checkPath(path: VaultPath): void {
  if (path === "" || path.startsWith("/") || path.includes("\0") || path.includes("\\") || path.split("/").some((s) => s === "" || s === "." || s === ".."))
    throw new FsError(`bad path ${path}`);
}

/** Create every missing folder above `path`. */
export async function ensureParent(a: AdapterLike, path: string): Promise<void> {
  const dir = parent(path);
  if (!dir) return;
  const st = await a.stat(dir);
  if (st?.type === "folder") return;
  if (st?.type === "file") throw new FsError(`${dir} is a file`);
  await ensureParent(a, dir);
  try {
    await a.mkdir(dir);
  } catch (e) {
    if ((await a.stat(dir))?.type !== "folder") throw e;
  }
}

/** Write atomically (see the top of this file). */
export async function atomicWrite(a: AdapterLike, path: string, data: Uint8Array): Promise<void> {
  await ensureParent(a, path);
  const t = tmpBase(path);
  const tmp = t + TMP;
  const ready = t + READY;
  await a.writeBinary(tmp, toArrayBuffer(data));
  await a.rename(tmp, ready);
  const st = await a.stat(path);
  if (st?.type === "folder") {
    await a.remove(ready);
    throw new FsError(`${path} is a folder`);
  }
  if (st) await a.remove(path);
  await a.rename(ready, path);
}

export interface VaultFsOptions {
  caseInsensitive: boolean;
  windowsNames: boolean;
  /** Folders never listed (this plugin's own folder). Others on the fixed skip list are pruned too. */
  hidden?: readonly string[];
  now?: () => number;
}

export class VaultFs implements Fs {
  readonly caseInsensitive: boolean;
  readonly windowsNames: boolean;
  private hidden: readonly string[];
  private now: () => number;

  constructor(
    private a: AdapterLike,
    o: VaultFsOptions,
  ) {
    this.caseInsensitive = o.caseInsensitive;
    this.windowsNames = o.windowsNames;
    this.hidden = o.hidden ?? [];
    this.now = o.now ?? Date.now;
  }

  private isHidden(folder: string): boolean {
    if (this.hidden.some((h) => folder === h || folder.startsWith(h + "/"))) return true;
    // Prune skipped folders such as .git, but keep .trash: core reads .trash/yase to expire it.
    return folder !== ".trash" && !folder.startsWith(".trash/") && isSkipped(folder + "/x");
  }

  async list(): Promise<VaultPath[]> {
    const out: VaultPath[] = [];
    const temps: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      const r = await this.a.list(dir);
      for (const f of r.files) {
        const p = f.replace(/^\/+/, "");
        if (p.endsWith(TMP)) temps.push(p);
        else out.push(p);
      }
      for (const d of r.folders) {
        const p = d.replace(/^\/+/, "");
        if (!this.isHidden(p)) await walk(p);
      }
    };
    await walk("");
    const present = new Set(out);
    for (const t of temps) {
      if (t.endsWith(READY)) {
        const target = t.slice(0, -READY.length).replace(/\.[0-9a-z]+$/, "");
        if (!present.has(target) && !(await this.a.stat(target))) {
          // A crash came between removing the old file and renaming the new one in.
          await this.a.rename(t, target);
          out.push(target);
          present.add(target);
          continue;
        }
      }
      try {
        const st = await this.a.stat(t);
        if (st && this.now() - st.mtime > STALE_TMP_MS) await this.a.remove(t);
      } catch {
        // Left for a later run.
      }
    }
    return out.sort();
  }

  async stat(path: VaultPath): Promise<FileStat | null> {
    checkPath(path);
    const s = await this.a.stat(path);
    if (!s || s.type !== "file") return null;
    return { size: s.size, mtime: Math.floor(s.mtime) };
  }

  async read(path: VaultPath): Promise<Uint8Array> {
    checkPath(path);
    return new Uint8Array(await this.a.readBinary(path));
  }

  async write(path: VaultPath, data: Uint8Array): Promise<void> {
    checkPath(path);
    await atomicWrite(this.a, path, data);
  }

  async rename(from: VaultPath, to: VaultPath): Promise<void> {
    checkPath(from);
    checkPath(to);
    await ensureParent(this.a, to);
    if (from !== to && (await this.a.stat(to))) await this.a.remove(to);
    await this.a.rename(from, to);
  }

  async remove(path: VaultPath): Promise<void> {
    checkPath(path);
    if (!(await this.a.stat(path))) return;
    await this.a.remove(path);
    // Drop folders that are now empty, like the CLI does.
    let dir = parent(path);
    while (dir) {
      try {
        const r = await this.a.list(dir);
        if (r.files.length || r.folders.length) break;
        await this.a.rmdir(dir, false);
      } catch {
        break;
      }
      dir = parent(dir);
    }
  }
}

/** State documents as JSON files in one folder, written atomically. */
export class AdapterStateStore implements StateStore {
  constructor(
    private a: AdapterLike,
    private dir: string,
  ) {}
  private file(name: string): string {
    return `${this.dir}/${name}.json`;
  }
  async read(name: StateName): Promise<unknown | null> {
    return readJson(this.a, this.file(name));
  }
  async write(name: StateName, value: unknown): Promise<void> {
    await writeJson(this.a, this.file(name), value);
    // Temp files of earlier interrupted writes are stale now.
    const f = this.file(name);
    const r = await this.a.list(this.dir);
    for (const x of r.files.map((p) => p.replace(/^\/+/, ""))) if (x.startsWith(f + ".") && x.endsWith(TMP)) await this.a.remove(x);
  }
  async delete(name: StateName): Promise<void> {
    const f = this.file(name);
    // Ready files first, or a later read would bring the document back.
    const r = await this.a.list(this.dir).catch(() => ({ files: [] as string[], folders: [] }));
    for (const x of r.files.map((p) => p.replace(/^\/+/, ""))) if (x.startsWith(f + ".") && x.endsWith(TMP)) await this.a.remove(x);
    if (await this.a.stat(f)) await this.a.remove(f);
  }
}

export async function readJson(a: AdapterLike, path: string): Promise<unknown | null> {
  if (!(await a.stat(path))) {
    // A crash may have left only the ready file of the last write.
    const r = await a.list(parent(path)).catch(() => ({ files: [] as string[], folders: [] }));
    const ready = r.files.map((f) => f.replace(/^\/+/, "")).find((f) => f.startsWith(path + ".") && f.endsWith(READY));
    if (!ready) return null;
    await a.rename(ready, path);
  }
  return JSON.parse(new TextDecoder().decode(new Uint8Array(await a.readBinary(path))));
}

export async function writeJson(a: AdapterLike, path: string, value: unknown): Promise<void> {
  await atomicWrite(a, path, new TextEncoder().encode(JSON.stringify(value)));
}
