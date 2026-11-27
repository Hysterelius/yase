// A tiny file store interface, so edits work on a folder or on memory.

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isSkipped } from "@yase/core";

export interface VaultStore {
  /** Sorted vault-relative paths of all files. */
  list(): string[];
  read(path: string): Uint8Array;
  write(path: string, data: Uint8Array): void;
  remove(path: string): void;
  rename(from: string, to: string): void;
}

export class MemStore implements VaultStore {
  readonly files: Map<string, Uint8Array>;
  constructor(files?: Map<string, Uint8Array>) {
    this.files = new Map(files);
  }
  list(): string[] {
    return [...this.files.keys()].sort();
  }
  read(path: string): Uint8Array {
    const b = this.files.get(path);
    if (!b) throw new Error(`no such file: ${path}`);
    return b;
  }
  write(path: string, data: Uint8Array): void {
    this.files.set(path, data);
  }
  remove(path: string): void {
    this.files.delete(path);
  }
  rename(from: string, to: string): void {
    this.files.set(to, this.read(from));
    this.files.delete(from);
  }
}

export class FsStore implements VaultStore {
  constructor(readonly root: string) {}
  list(): string[] {
    return walkFiles(this.root);
  }
  read(path: string): Uint8Array {
    return readFileSync(join(this.root, path));
  }
  write(path: string, data: Uint8Array): void {
    const full = join(this.root, path);
    mkdirSync(dirname(full), { recursive: true });
    // Temp file then rename, so a hard-linked copy never changes its source.
    const tmp = `${full}.${process.pid}.bench-tmp`;
    writeFileSync(tmp, data);
    renameSync(tmp, full);
  }
  remove(path: string): void {
    rmSync(join(this.root, path), { force: true });
  }
  rename(from: string, to: string): void {
    const dest = join(this.root, to);
    mkdirSync(dirname(dest), { recursive: true });
    renameSync(join(this.root, from), dest);
  }
}

/** All files under `root`, relative, sorted by code unit. Skips nothing. */
export function walkFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (rel: string): void => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) visit(r);
      else if (e.isFile()) out.push(r);
    }
  };
  visit("");
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The files a sync tool should handle: everything except the fixed skip list. */
export function syncedFiles(root: string): string[] {
  return walkFiles(root).filter((p) => !isSkipped(p));
}

/** Sum of file sizes under a folder (apparent size, like `du -sb`). Missing folder gives 0. */
export function dirBytes(dir: string): number {
  let total = 0;
  const visit = (d: string): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) visit(p);
      else if (e.isFile()) total += statSync(p).size;
    }
  };
  visit(dir);
  return total;
}
