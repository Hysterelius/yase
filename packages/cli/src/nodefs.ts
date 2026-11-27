// Fs and StateStore over a folder, using node:fs. Not for core: this runs under Node or Bun only.

import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { FsError, type FileStat, type Fs, type StateName, type StateStore, type VaultPath } from "@yase/core";

/** The CLI keeps its own state here. It is never listed and never synced. */
export const STATE_DIR = ".yase";
const TMP = ".yase-tmp";
const STALE_TMP_MS = 10 * 60_000;

const PATH_ERRORS = new Set(["ENOTDIR", "EISDIR", "ENAMETOOLONG", "EINVAL", "EEXIST", "ENOTEMPTY", "ELOOP", "EILSEQ"]);

function wrapErr(e: unknown): never {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code && PATH_ERRORS.has(code)) throw new FsError(`${code}: ${(e as Error).message}`);
  throw e;
}

let counter = 0;
const tmpName = (path: string) => `${path}.${process.pid}-${Date.now().toString(36)}-${counter++}${TMP}`;

export interface NodeFsOptions {
  caseInsensitive?: boolean;
  windowsNames?: boolean;
  /** Test hook: runs after the temp file is written and synced, before the rename. */
  beforeRename?: (tmp: string, target: string) => void;
}

/** Write a file atomically: temp file in the same folder, fsync, rename. A crash leaves the old file or the new one. */
export function atomicWrite(path: string, data: Uint8Array, mode?: number, beforeRename?: NodeFsOptions["beforeRename"]): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = tmpName(path);
  const fd = openSync(tmp, "w", mode ?? 0o666);
  try {
    let off = 0;
    while (off < data.length) off += writeSync(fd, data, off, data.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  beforeRename?.(tmp, path);
  renameSync(tmp, path);
  try {
    const dfd = openSync(dirname(path), "r");
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    // Not every platform can fsync a folder. The rename itself is still atomic.
  }
}

/**
 * The same as atomicWrite, with the fsyncs off the event loop, so parallel writes overlap
 * them. A sync gets just as durable a result, much faster.
 */
export async function atomicWriteAsync(path: string, data: Uint8Array, beforeRename?: NodeFsOptions["beforeRename"]): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = tmpName(path);
  const fh = await open(tmp, "w", 0o666);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  beforeRename?.(tmp, path);
  renameSync(tmp, path);
  try {
    const dh = await open(dirname(path), "r");
    try {
      await dh.sync();
    } finally {
      await dh.close();
    }
  } catch {
    // Not every platform can fsync a folder. The rename itself is still atomic.
  }
}

/** True if the folder's file system ignores case. Probes with a temp file; falls back to the platform default. */
export function detectCaseInsensitive(dir: string): boolean {
  const fallback = process.platform === "win32" || process.platform === "darwin";
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.yase-case-probe-${process.pid}${TMP}`);
    const upper = probe.replace(/probe/, "PROBE");
    writeSync(openSync(probe, "w"), "x");
    let same = false;
    try {
      statSync(upper);
      same = true;
    } catch {}
    unlinkSync(probe);
    return same;
  } catch {
    return fallback;
  }
}

export class NodeFs implements Fs {
  readonly caseInsensitive: boolean;
  readonly windowsNames: boolean;

  constructor(
    readonly root: string,
    private opts: NodeFsOptions = {},
  ) {
    mkdirSync(root, { recursive: true });
    this.caseInsensitive = opts.caseInsensitive ?? detectCaseInsensitive(root);
    this.windowsNames = opts.windowsNames ?? process.platform === "win32";
  }

  private abs(path: VaultPath): string {
    if (path === "" || path.startsWith("/") || path.includes("\0") || path.split("/").some((s) => s === ".." || s === "." || s === "")) throw new FsError(`bad path ${path}`);
    if (path === STATE_DIR || path.startsWith(STATE_DIR + "/")) throw new FsError(`${STATE_DIR} is reserved`);
    return join(this.root, ...path.split("/"));
  }

  async list(): Promise<VaultPath[]> {
    const out: VaultPath[] = [];
    const now = Date.now();
    const walk = (rel: string): void => {
      const dir = rel ? join(this.root, rel) : this.root;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (p === STATE_DIR) continue;
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) {
          if (e.name.endsWith(TMP)) {
            // A leftover from a crash. Remove it once it is clearly not in use.
            try {
              if (now - statSync(join(dir, e.name)).mtimeMs > STALE_TMP_MS) unlinkSync(join(dir, e.name));
            } catch {}
            continue;
          }
          out.push(p);
        }
      }
    };
    walk("");
    return out.sort();
  }

  async stat(path: VaultPath): Promise<FileStat | null> {
    try {
      const s = lstatSync(this.abs(path));
      if (!s.isFile()) return null;
      return { size: s.size, mtime: Math.floor(s.mtimeMs) };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      return wrapErr(e);
    }
  }

  async read(path: VaultPath): Promise<Uint8Array> {
    return new Uint8Array(readFileSync(this.abs(path)));
  }

  async write(path: VaultPath, data: Uint8Array): Promise<void> {
    try {
      await atomicWriteAsync(this.abs(path), data, this.opts.beforeRename);
    } catch (e) {
      wrapErr(e);
    }
  }

  async rename(from: VaultPath, to: VaultPath): Promise<void> {
    try {
      mkdirSync(dirname(this.abs(to)), { recursive: true });
      renameSync(this.abs(from), this.abs(to));
    } catch (e) {
      wrapErr(e);
    }
  }

  async remove(path: VaultPath): Promise<void> {
    const a = this.abs(path);
    try {
      unlinkSync(a);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") wrapErr(e);
    }
    // Drop folders that are now empty, up to the root.
    let dir = dirname(a);
    while (dir !== this.root && dir.startsWith(this.root + sep)) {
      try {
        rmdirSync(dir);
      } catch {
        break;
      }
      dir = dirname(dir);
    }
  }
}

/** State documents as JSON files in `<folder>/.yase/`, written atomically with mode 600. */
export class FileStateStore implements StateStore {
  constructor(private dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  private file(name: StateName): string {
    return join(this.dir, `${name}.json`);
  }
  async read(name: StateName): Promise<unknown | null> {
    try {
      return JSON.parse(readFileSync(this.file(name), "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }
  async write(name: StateName, value: unknown): Promise<void> {
    atomicWrite(this.file(name), new TextEncoder().encode(JSON.stringify(value)), 0o600);
  }
  async delete(name: StateName): Promise<void> {
    rmSync(this.file(name), { force: true });
  }
}
