// Conflict copies: finding them, and the four ways to resolve one. Every change is an ordinary
// file change, so the next sync carries it. Nothing is dropped: replaced text goes to the local trash
// and stays in history on the server.

import { isConflictCopy, isSkipped, type Fs, type VaultPath } from "@yase/core";

const CONFLICT_RE = /^(.*) \(conflict (\d{4}-\d{2}-\d{2} \d{4}) ([^()]*?)( \d+)?\)(\.[^./]*)?$/;

export interface ConflictInfo {
  copy: VaultPath;
  /** The file the copy belongs to. */
  original: VaultPath;
  stamp: string;
  device: string;
}

export function parseConflict(copy: VaultPath): ConflictInfo | null {
  const m = CONFLICT_RE.exec(copy);
  if (!m) return null;
  return { copy, original: `${m[1]}${m[5] ?? ""}`, stamp: m[2]!, device: m[3]! };
}

/** The conflict copies this device knows about. */
export class ConflictTracker {
  private known = new Set<VaultPath>();
  private listeners = new Set<() => void>();

  get list(): VaultPath[] {
    return [...this.known].sort();
  }
  get count(): number {
    return this.known.size;
  }
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  /** Full scan. */
  async refresh(fs: Fs): Promise<void> {
    const next = new Set<VaultPath>();
    for (const p of await fs.list()) if (!p.startsWith(".trash/") && !isSkipped(p) && isConflictCopy(p)) next.add(p);
    this.known = next;
    this.emit();
  }

  /** After a sync: add the new copies, drop the ones that are gone. */
  async update(fs: Fs, added: readonly VaultPath[]): Promise<void> {
    for (const p of added) this.known.add(p);
    for (const p of [...this.known]) if (!(await fs.stat(p))) this.known.delete(p);
    this.emit();
  }

  /** A file appeared, moved or went away in the vault. */
  touched(path: VaultPath, exists: boolean): void {
    const was = this.known.has(path);
    if (exists && isConflictCopy(path) && !path.startsWith(".trash/")) this.known.add(path);
    else this.known.delete(path);
    if (was !== this.known.has(path)) this.emit();
  }
}

export type Resolution =
  /** Keep the file as it is. The copy goes to the trash. */
  | { kind: "keep-this" }
  /** Replace the file with the copy. The old text goes to the trash. */
  | { kind: "keep-other" }
  /** Keep both. The copy is renamed so it no longer counts as a conflict. */
  | { kind: "keep-both" }
  /** Write this text to the file. The copy goes to the trash. */
  | { kind: "merged"; text: string };

const pad = (n: number) => String(n).padStart(2, "0");
const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Copy a file into `.trash/yase/<date>/`, like core does before it overwrites or deletes. */
export async function toTrash(fs: Fs, path: VaultPath, now: Date): Promise<void> {
  const data = await fs.read(path);
  const base = `.trash/yase/${day(now)}/${path}`;
  const dot = base.lastIndexOf(".");
  const slash = base.lastIndexOf("/");
  const [stem, ext] = dot > slash + 1 ? [base.slice(0, dot), base.slice(dot)] : [base, ""];
  for (let n = 1; ; n++) {
    const p = n === 1 ? base : `${stem} (${n})${ext}`;
    const st = await fs.stat(p);
    if (!st) return fs.write(p, data);
    if (st.size === data.length && same(await fs.read(p), data)) return;
  }
}

/** A free name for a kept copy: `Note (2026-11-24 1530 ipad).md`. */
async function keptName(fs: Fs, c: ConflictInfo): Promise<VaultPath> {
  const dot = c.original.lastIndexOf(".");
  const slash = c.original.lastIndexOf("/");
  const [stem, ext] = dot > slash + 1 ? [c.original.slice(0, dot), c.original.slice(dot)] : [c.original, ""];
  for (let n = 1; ; n++) {
    const p = `${stem} (${c.stamp} ${c.device}${n === 1 ? "" : ` ${n}`})${ext}`;
    if (!(await fs.stat(p))) return p;
  }
}

export async function resolveConflict(fs: Fs, copy: VaultPath, r: Resolution, now = new Date()): Promise<VaultPath | null> {
  const c = parseConflict(copy);
  if (!c) throw new Error(`${copy} is not a conflict copy`);
  if (!(await fs.stat(copy))) throw new Error(`${copy} is gone`);
  const enc = new TextEncoder();
  switch (r.kind) {
    case "keep-this":
      await toTrash(fs, copy, now);
      await fs.remove(copy);
      return null;
    case "keep-other": {
      const data = await fs.read(copy);
      if (await fs.stat(c.original)) await toTrash(fs, c.original, now);
      await fs.write(c.original, data);
      await toTrash(fs, copy, now);
      await fs.remove(copy);
      return null;
    }
    case "keep-both": {
      const to = await keptName(fs, c);
      await fs.rename(copy, to);
      return to;
    }
    case "merged":
      if (await fs.stat(c.original)) await toTrash(fs, c.original, now);
      await fs.write(c.original, enc.encode(r.text));
      await toTrash(fs, copy, now);
      await fs.remove(copy);
      return null;
  }
}

