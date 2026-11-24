// Path rules: NFC, the fixed skip list, case collisions, Windows names, conflict copy names.
// See PLAN.md ("What syncs", "Merging and conflicts") and docs/SYNC.md ("Paths").

import { compareCodePoints } from "../bytes";
import type { VaultPath } from "../types";

export function normalizePath(path: string): VaultPath {
  return path.normalize("NFC");
}

/**
 * True for a path that is safe as a vault path: relative, NFC, no NUL, no empty, "." or ".." parts.
 * Windows rules (backslash and so on) are separate: see `windowsNameProblem`.
 */
export function isSafePath(path: string): boolean {
  if (path.length === 0 || path.startsWith("/") || path.includes("\0")) return false;
  if (path !== path.normalize("NFC")) return false;
  return path.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

// ---------- Skip list ----------

const SKIP_DIRS_AT_ROOT = [".obsidian/plugins/yase", ".trash"];
const SKIP_FILES_AT_ROOT = [".obsidian/workspace.json", ".obsidian/workspace-mobile.json"];
const JUNK_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

/**
 * The fixed skip list. Not a setting. Matches PLAN.md:
 * `.obsidian/plugins/yase/`, `.obsidian/workspace*.json`, `.git/` (at any depth),
 * `.trash/` (vault root), and junk file names at any depth.
 */
export function isSkipped(path: string): boolean {
  const p = normalizePath(path);
  for (const d of SKIP_DIRS_AT_ROOT) if (p === d || p.startsWith(d + "/")) return true;
  if (SKIP_FILES_AT_ROOT.includes(p)) return true;
  const parts = p.split("/");
  if (parts.slice(0, -1).includes(".git") || parts[parts.length - 1] === ".git") return true;
  const name = parts[parts.length - 1]!;
  const lower = name.toLowerCase();
  return JUNK_NAMES.has(lower) || lower.endsWith(".tmp") || name.startsWith("~$") || lower.endsWith(".yase-tmp");
}

// ---------- Case collisions ----------

/** The key two paths share when a case-insensitive file system treats them as one. */
export function caseKey(path: string): string {
  return normalizePath(path).toUpperCase().toLowerCase();
}

/**
 * Groups of paths that differ only by case. Each group has at least two paths, sorted by
 * code point. The first one wins; the sync engine skips the others. Groups are sorted too.
 */
export function findCaseCollisions(paths: Iterable<string>): VaultPath[][] {
  const by = new Map<string, Set<string>>();
  for (const raw of paths) {
    const p = normalizePath(raw);
    const k = caseKey(p);
    let g = by.get(k);
    if (!g) by.set(k, (g = new Set()));
    g.add(p);
  }
  return [...by.values()]
    .filter((g) => g.size > 1)
    .map((g) => [...g].sort(compareCodePoints))
    .sort((a, b) => compareCodePoints(a[0]!, b[0]!));
}

/**
 * A file whose name equals a folder name, ignoring case ("Notes" and "notes/x.md"). On a
 * case-insensitive file system they cannot both exist. (Same case also clashes on any system,
 * so it is included.) Folder case alone ("notes/a.md" and "Notes/b.md") is not a collision:
 * both land in one folder. Each pair is `{ file, folder }`, sorted by code point.
 */
export function findFileFolderCollisions(paths: Iterable<string>): { file: VaultPath; folder: VaultPath }[] {
  const all = [...new Set([...paths].map(normalizePath))];
  const folders = new Map<string, Set<string>>();
  for (const p of all) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const k = caseKey(dir);
      let g = folders.get(k);
      if (!g) folders.set(k, (g = new Set()));
      g.add(dir);
    }
  }
  const out: { file: VaultPath; folder: VaultPath }[] = [];
  for (const file of all) {
    for (const folder of folders.get(caseKey(file)) ?? []) out.push({ file, folder });
  }
  return out.sort((a, b) => compareCodePoints(a.file, b.file) || compareCodePoints(a.folder, b.folder));
}

// ---------- Windows names ----------

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export type WindowsProblem = "illegal-character" | "control-character" | "trailing-dot-or-space" | "reserved-name";

/** First Windows naming problem in any segment of the path, or null. */
export function windowsNameProblem(path: string): { segment: string; problem: WindowsProblem } | null {
  for (const segment of path.split("/")) {
    if (/[<>:"|?*\\]/.test(segment)) return { segment, problem: "illegal-character" };
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(segment)) return { segment, problem: "control-character" };
    if (/[. ]$/.test(segment)) return { segment, problem: "trailing-dot-or-space" };
    // "CON", "con.txt" and "CON.tar.gz" are all reserved: the part before the first dot counts.
    if (RESERVED.test(segment.split(".")[0]!.trimEnd())) return { segment, problem: "reserved-name" };
  }
  return null;
}

export function isWindowsIllegal(path: string): boolean {
  return windowsNameProblem(path) !== null;
}

// ---------- Conflict copies ----------

export interface ConflictNameOptions {
  /** Local date and time, in whatever zone the caller wants shown. Never read from the clock here. */
  date: Date;
  /** Device name, for example "ipad". */
  device: string;
  /** True if this path is already taken (on disk, in the manifest, or planned). */
  taken?: (path: VaultPath) => boolean;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export function conflictStamp(d: Date): string {
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function cleanDevice(device: string): string {
  // eslint-disable-next-line no-control-regex
  const d = device.normalize("NFC").replace(/[\u0000-\u001f\u007f/\\<>:"|?*()]/g, "-").trim();
  return d === "" ? "device" : d;
}

/** Split "dir/name.ext" into dir, stem, ext. A leading dot is part of the stem. */
export function splitPath(path: string): { dir: string; stem: string; ext: string } {
  const slash = path.lastIndexOf("/");
  const dir = slash < 0 ? "" : path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return { dir, stem: name, ext: "" };
  return { dir, stem: name.slice(0, dot), ext: name.slice(dot) };
}

/** `Note.md` becomes `Note (conflict 2026-11-24 1530 ipad).md`. Adds " 2", " 3"... if that is taken. */
export function conflictName(path: string, opts: ConflictNameOptions): VaultPath {
  const { dir, stem, ext } = splitPath(normalizePath(path));
  const base = `${stem} (conflict ${conflictStamp(opts.date)} ${cleanDevice(opts.device)}`;
  const taken = opts.taken ?? (() => false);
  for (let n = 1; ; n++) {
    const candidate = `${dir}${base}${n === 1 ? "" : ` ${n}`})${ext}`;
    if (!taken(candidate)) return candidate;
  }
}

/** True if the file name looks like a conflict copy. For the status bar count. */
export function isConflictCopy(path: string): boolean {
  return /\(conflict \d{4}-\d{2}-\d{2} \d{4} [^()]*\)(\.[^./]*)?$/.test(path);
}
