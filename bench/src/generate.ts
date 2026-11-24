// Seeded synthetic vault generator. The same profile, config and seed give a
// byte-identical vault on any machine. Every entry has its own child PRNG, so
// entries do not depend on each other's size or order.

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { detExp, mixSeed, Rng } from "./rng";

export const GENERATOR_VERSION = 1;

export type ProfileName = "small" | "medium" | "large";
export const PROFILE_NAMES: readonly ProfileName[] = ["small", "medium", "large"];

export interface VaultConfig {
  notes: number;
  images: number;
  /** Number of large PDFs. Set per profile, can be overridden. */
  pdfs: number;
  pdfBytes: number;
  imageMinBytes: number;
  imageMaxBytes: number;
  noteMedianBytes: number;
}

const BASE: Omit<VaultConfig, "notes" | "images" | "pdfs"> = {
  pdfBytes: 50 * 1024 * 1024,
  imageMinBytes: 100 * 1024,
  imageMaxBytes: 5 * 1024 * 1024,
  noteMedianBytes: 3000,
};

export const PROFILES: Record<ProfileName, VaultConfig> = {
  small: { ...BASE, notes: 500, images: 20, pdfs: 0 },
  medium: { ...BASE, notes: 5000, images: 200, pdfs: 1 },
  large: { ...BASE, notes: 20000, images: 1000, pdfs: 3 },
};

export type EntryKind = "note" | "image" | "pdf" | "config";

export interface VaultEntry {
  /** Vault-relative path with `/` separators. */
  path: string;
  kind: EntryKind;
  /** Makes the bytes. Deterministic. Call it again for the same bytes. */
  read(): Uint8Array;
}

export interface FileInfo {
  path: string;
  size: number;
  sha256: string;
}

const enc = new TextEncoder();

export function sha256Hex(data: Uint8Array | string): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(data);
  return h.digest("hex");
}

/** Hash of a whole vault: sha256 over sorted `path NUL size NUL sha256 LF` lines. */
export function manifestHash(files: readonly FileInfo[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const h = new Bun.CryptoHasher("sha256");
  for (const f of sorted) h.update(`${f.path}\0${f.size}\0${f.sha256}\n`);
  return h.digest("hex");
}

// ---------- Words ----------

const ONSETS = ["b", "br", "c", "ch", "d", "dr", "f", "fl", "g", "gr", "h", "j", "k", "l", "m", "n", "p", "pr", "qu", "r", "s", "sh", "st", "t", "th", "tr", "v", "w", "z", ""];
const VOWELS = ["a", "e", "i", "o", "u", "ai", "ea", "io", "ou", "oo"];
const CODAS = ["", "", "n", "r", "s", "l", "t", "m", "nd", "st", "ng"];

let vocabCache: string[] | undefined;

/** A fixed list of 3000 pseudo-words, the same for every vault. */
export function vocabulary(): readonly string[] {
  if (vocabCache) return vocabCache;
  const rng = new Rng(0xc0ffee);
  const seen = new Set<string>();
  const out: string[] = [];
  while (out.length < 3000) {
    let w = "";
    const syl = rng.int(1, 3);
    for (let i = 0; i < syl; i++) w += rng.pick(ONSETS) + rng.pick(VOWELS) + (i === syl - 1 ? rng.pick(CODAS) : "");
    if (w.length < 2 || seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  vocabCache = out;
  return out;
}

/** A word with a Zipf-like skew, so common words repeat as they do in real text. */
function word(rng: Rng): string {
  const v = vocabulary();
  const u = rng.float();
  return v[Math.floor(v.length * u * u * u)]!;
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function title(rng: Rng): string {
  const n = rng.int(1, 4);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) parts.push(i === 0 || rng.chance(0.6) ? cap(word(rng)) : word(rng));
  return parts.join(" ");
}

// ---------- Text ----------

export interface TextContext {
  /** Note names that links can point at. */
  names: readonly string[];
  /** Chance that a sentence holds a wikilink. */
  linkRate: number;
}

export function wikilink(rng: Rng, names: readonly string[]): string {
  if (names.length === 0) return `[[${title(rng)}]]`;
  const name = rng.pick(names);
  const r = rng.float();
  if (r < 0.7) return `[[${name}]]`;
  if (r < 0.9) return `[[${name}|${word(rng)} ${word(rng)}]]`;
  return `[[${name}#${cap(word(rng))} ${word(rng)}]]`;
}

export function sentence(rng: Rng, ctx: TextContext): string {
  const n = rng.int(6, 18);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    let w = word(rng);
    if (i === 0) w = cap(w);
    const r = rng.float();
    if (r < 0.015) w = `**${w}**`;
    else if (r < 0.03) w = `*${w}*`;
    else if (r < 0.04) w = `\`${w}\``;
    else if (r < 0.05) w = `#${w}`;
    parts.push(w);
  }
  if (rng.chance(ctx.linkRate)) {
    const links = rng.chance(0.3) ? 2 : 1;
    for (let k = 0; k < links; k++) parts.splice(rng.int(1, parts.length), 0, wikilink(rng, ctx.names));
  }
  return parts.join(" ") + (rng.chance(0.1) ? "?" : ".");
}

function paragraph(rng: Rng, ctx: TextContext): string {
  const n = rng.int(2, 6);
  const s: string[] = [];
  for (let i = 0; i < n; i++) s.push(sentence(rng, ctx));
  return s.join(" ");
}

function block(rng: Rng, ctx: TextContext): string {
  const r = rng.float();
  if (r < 0.52) return paragraph(rng, ctx);
  if (r < 0.62) return `${"#".repeat(rng.int(2, 3))} ${title(rng)}`;
  if (r < 0.74) {
    const n = rng.int(2, 7);
    const lines: string[] = [];
    for (let i = 0; i < n; i++) lines.push(`- ${sentence(rng, ctx)}`);
    return lines.join("\n");
  }
  if (r < 0.79) {
    const n = rng.int(2, 6);
    const lines: string[] = [];
    for (let i = 0; i < n; i++) lines.push(`${i + 1}. ${sentence(rng, ctx)}`);
    return lines.join("\n");
  }
  if (r < 0.88) {
    const n = rng.int(1, 5);
    const lines: string[] = [];
    for (let i = 0; i < n; i++) lines.push(`- [${rng.chance(0.4) ? "x" : " "}] ${sentence(rng, ctx)}`);
    return lines.join("\n");
  }
  if (r < 0.93) return `> ${sentence(rng, ctx)}`;
  if (r < 0.97) {
    const n = rng.int(2, 6);
    const lines: string[] = [];
    for (let i = 0; i < n; i++) lines.push(`  const ${word(rng)} = ${rng.int(0, 999)};`);
    return "```js\n" + lines.join("\n") + "\n```";
  }
  // A line of links, like a hub or index note.
  const n = rng.int(3, 8);
  const links: string[] = [];
  for (let i = 0; i < n; i++) links.push(`- ${wikilink(rng, ctx.names)}`);
  return links.join("\n");
}

function isoDate(day: number): string {
  const d = new Date(Date.UTC(2022, 0, 1) + day * 86400000);
  return d.toISOString().slice(0, 10);
}

function frontmatter(rng: Rng): string {
  const lines = ["---"];
  const nTags = rng.int(1, 4);
  const tags: string[] = [];
  for (let i = 0; i < nTags; i++) tags.push(word(rng));
  lines.push(`tags: [${tags.join(", ")}]`);
  lines.push(`created: ${isoDate(rng.int(0, 1400))}`);
  if (rng.chance(0.3)) lines.push(`aliases: [${title(rng)}]`);
  if (rng.chance(0.3)) lines.push(`status: ${rng.pick(["draft", "active", "done", "someday"])}`);
  if (rng.chance(0.15)) lines.push(`rating: ${rng.int(1, 5)}`);
  lines.push("---", "");
  return lines.join("\n") + "\n";
}

export const NOTE_MAX_BYTES = 200_000;

export function makeNote(rng: Rng, noteTitle: string, names: readonly string[], linkHeavy: boolean, medianBytes: number): string {
  const target = Math.min(NOTE_MAX_BYTES, Math.max(120, Math.round(rng.lognormal(medianBytes, 1.0))));
  const ctx: TextContext = { names, linkRate: linkHeavy ? 0.3 : 0.04 };
  let text = rng.chance(0.3) ? frontmatter(rng) : "";
  text += `# ${noteTitle}\n\n`;
  const parts: string[] = [];
  let len = text.length;
  while (len < target) {
    const b = block(rng, ctx);
    parts.push(b);
    len += b.length + 2;
  }
  return text + parts.join("\n\n") + "\n";
}

// ---------- Binary files ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Log-uniform integer between lo and hi. */
function logUniform(rng: Rng, lo: number, hi: number): number {
  const span = hi / lo;
  // Math.log is not promised bit-identical across machines, so round it to 6 places first.
  const lnSpan = Math.round(Math.log(span) * 1e6) / 1e6;
  return Math.min(hi, Math.max(lo, Math.round(lo * detExp(rng.float() * lnSpan))));
}

export function makeImage(rng: Rng, size: number, format: "png" | "jpg"): Uint8Array {
  const out = new Uint8Array(size);
  rng.fill(out);
  let head: number[];
  if (format === "png") {
    const ihdr = new Uint8Array(17);
    ihdr.set([0x49, 0x48, 0x44, 0x52]);
    const dv = new DataView(ihdr.buffer);
    dv.setUint32(4, rng.int(200, 3000));
    dv.setUint32(8, rng.int(200, 3000));
    ihdr.set([8, 6, 0, 0, 0], 12);
    const crc = crc32(ihdr);
    head = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...ihdr, crc >>> 24, crc >>> 16, crc >>> 8, crc].map((x) => x & 0xff);
    head.push(0, 0, 0, 0, 0x49, 0x44, 0x41, 0x54); // IDAT marker, then random bytes
  } else {
    head = [0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
    out[size - 2] = 0xff;
    out[size - 1] = 0xd9;
  }
  out.set(head.slice(0, Math.min(head.length, size)));
  return out;
}

export function makePdf(rng: Rng, size: number): Uint8Array {
  const out = new Uint8Array(size);
  rng.fill(out);
  const head = enc.encode("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n");
  const tail = enc.encode("\n%%EOF\n");
  out.set(head);
  out.set(tail, size - tail.length);
  return out;
}

// ---------- .obsidian ----------

function json(v: unknown): string {
  return JSON.stringify(v, null, 2) + "\n";
}

function pseudoJs(rng: Rng, target: number): string {
  const lines = ['"use strict";', "var __bench = Object.create(null);"];
  let len = 0;
  const id = (): string => word(rng).replace(/[^a-z]/g, "") + rng.int(0, 99);
  while (len < target) {
    const a = id();
    const b = id();
    const c = id();
    const line = rng.pick([
      `function ${a}(${b}, ${c}) { return ${b} > ${rng.int(0, 500)} ? ${b}.slice(0, ${c}) : ${b} + "${word(rng)}"; }`,
      `__bench.${a} = function (${b}) { if (!${b}) throw new Error("${word(rng)} ${word(rng)}"); return [${b}, ${rng.int(0, 9999)}, "${word(rng)}"]; };`,
      `class ${cap(a)} { constructor(${b}) { this.${c} = ${b}; this.${a} = new Map(); } ${id()}() { for (const [k, v] of this.${a}) { if (v === this.${c}) return k; } return null; } }`,
    ]);
    lines.push(line);
    len += line.length + 1;
  }
  return lines.join("\n") + "\n";
}

function obsidianFiles(seed: number): { path: string; content: string }[] {
  const rng = Rng.for(seed, "obsidian");
  const plugins = [
    { id: "bench-calendar", name: "Bench Calendar", size: 90_000 },
    { id: "bench-kanban", name: "Bench Kanban", size: 240_000 },
    { id: "bench-templater", name: "Bench Templater", size: 60_000 },
  ];
  const files: { path: string; content: string }[] = [
    { path: ".obsidian/app.json", content: json({ alwaysUpdateLinks: true, newFileLocation: "folder", newFileFolderPath: "Inbox", attachmentFolderPath: "attachments", showLineNumber: rng.chance(0.5), strictLineBreaks: false, useMarkdownLinks: false, promptDelete: false }) },
    { path: ".obsidian/appearance.json", content: json({ baseFontSize: rng.int(14, 18), theme: "obsidian", cssTheme: "", enabledCssSnippets: ["tidy-callouts", "wide-tables", "hide-status"], accentColor: "" }) },
    { path: ".obsidian/hotkeys.json", content: json({ "editor:toggle-bold": [{ modifiers: ["Mod"], key: "B" }], "app:go-back": [{ modifiers: ["Alt"], key: "ArrowLeft" }], "bench-kanban:new-board": [{ modifiers: ["Mod", "Shift"], key: "K" }] }) },
    { path: ".obsidian/community-plugins.json", content: json(plugins.map((p) => p.id)) },
    { path: ".obsidian/core-plugins.json", content: json(["file-explorer", "global-search", "switcher", "graph", "backlink", "outgoing-link", "tag-pane", "page-preview", "daily-notes", "templates", "command-palette", "outline", "word-count"]) },
    { path: ".obsidian/daily-notes.json", content: json({ folder: "Journal", format: "YYYY-MM-DD", template: "Templates/Daily" }) },
    { path: ".obsidian/graph.json", content: json({ "collapse-filter": true, search: "", showTags: false, showAttachments: false, scale: 1.1, repelStrength: 10, linkDistance: 250 }) },
    { path: ".obsidian/bookmarks.json", content: json({ items: [{ type: "file", ctime: 1700000000000, path: "Inbox/Start.md" }] }) },
    // Skipped by yase. Present so the benchmark proves the skip list works.
    { path: ".obsidian/workspace.json", content: json({ main: { id: seed.toString(16), type: "split", children: [{ type: "tabs", children: [] }] }, active: seed.toString(16), lastOpenFiles: [] }) },
    { path: ".obsidian/workspace-mobile.json", content: json({ main: { id: (seed + 1).toString(16), type: "split", children: [] }, active: (seed + 1).toString(16) }) },
  ];
  for (const p of plugins) {
    files.push(
      { path: `.obsidian/plugins/${p.id}/manifest.json`, content: json({ id: p.id, name: p.name, version: `${rng.int(0, 3)}.${rng.int(0, 20)}.${rng.int(0, 9)}`, minAppVersion: "1.5.0", description: `${cap(word(rng))} ${word(rng)} for Obsidian.`, author: cap(word(rng)), isDesktopOnly: false }) },
      { path: `.obsidian/plugins/${p.id}/main.js`, content: pseudoJs(rng, p.size) },
      { path: `.obsidian/plugins/${p.id}/data.json`, content: json({ firstDay: rng.int(0, 6), showWeekNumbers: rng.chance(0.5), folder: title(rng), recent: Array.from({ length: 5 }, () => title(rng)) }) },
      { path: `.obsidian/plugins/${p.id}/styles.css`, content: `.${p.id} { padding: ${rng.int(2, 12)}px; }\n.${p.id}-card { border-radius: ${rng.int(2, 10)}px; }\n` },
    );
  }
  for (const s of ["tidy-callouts", "wide-tables", "hide-status"]) {
    files.push({ path: `.obsidian/snippets/${s}.css`, content: `/* ${s} */\n` + Array.from({ length: rng.int(5, 30) }, () => `.${word(rng)}-${word(rng)} { margin: ${rng.int(0, 20)}px; color: var(--text-${rng.pick(["normal", "muted", "faint"])}); }`).join("\n") + "\n" });
  }
  return files;
}

// ---------- Plan ----------

const TOP_FOLDERS = ["Projects", "Journal", "Areas", "Resources", "Archive", "Inbox", "People", "Reading", "Work", "Ideas", "Templates", "Meetings"];

function planFolders(rng: Rng, notes: number): string[] {
  const folders: string[] = [""];
  for (const t of TOP_FOLDERS) folders.push(t);
  const extra = Math.max(4, Math.floor(notes / 20));
  const seen = new Set(folders);
  while (folders.length < extra + TOP_FOLDERS.length + 1) {
    const parent = folders[rng.int(1, folders.length - 1)]!;
    if (parent.split("/").length >= 4) continue;
    const f = `${parent}/${cap(word(rng))}${rng.chance(0.3) ? " " + word(rng) : ""}`;
    if (seen.has(f)) continue;
    seen.add(f);
    folders.push(f);
  }
  return folders;
}

export function planVault(config: VaultConfig, seed: number): VaultEntry[] {
  const entries: VaultEntry[] = [];
  const plan = Rng.for(seed, "plan");
  const folders = planFolders(plan, config.notes);

  // Note paths first, so links can point at any note.
  const used = new Set<string>();
  const notePaths: string[] = [];
  const names: string[] = [];
  for (let i = 0; i < config.notes; i++) {
    const r = Rng.for(seed, "note-name", i);
    let name = title(r);
    if (used.has(name.toLowerCase())) name = `${name} ${i}`;
    used.add(name.toLowerCase());
    // Zipf-like folder choice: a few busy folders, a long tail.
    const u = r.float();
    const folder = r.chance(0.08) ? "" : folders[1 + Math.floor((folders.length - 1) * u * u)]!;
    names.push(name);
    notePaths.push(`${folder ? folder + "/" : ""}${name}.md`);
  }

  for (let i = 0; i < config.notes; i++) {
    const path = notePaths[i]!;
    const name = names[i]!;
    entries.push({
      path,
      kind: "note",
      read: () => {
        const r = Rng.for(seed, "note", i);
        const linkHeavy = r.chance(0.1);
        // Sample link targets from the whole list without copying it.
        const view = sampledNames(names, r, linkHeavy ? 60 : 12);
        return enc.encode(makeNote(r, name, view, linkHeavy, config.noteMedianBytes));
      },
    });
  }

  for (let i = 0; i < config.images; i++) {
    const r = Rng.for(seed, "image-plan", i);
    const fmt = r.chance(0.7) ? "png" : "jpg";
    const size = logUniform(r, config.imageMinBytes, config.imageMaxBytes);
    const stamp = isoDate(r.int(0, 1400)).replace(/-/g, "") + String(r.int(0, 235959)).padStart(6, "0");
    entries.push({
      path: `attachments/Pasted image ${stamp}${i}.${fmt}`,
      kind: "image",
      read: () => makeImage(Rng.for(seed, "image", i), size, fmt),
    });
  }

  for (let i = 0; i < config.pdfs; i++) {
    entries.push({
      path: `Resources/Papers/paper-${String(i + 1).padStart(2, "0")}.pdf`,
      kind: "pdf",
      read: () => makePdf(Rng.for(seed, "pdf", i), config.pdfBytes),
    });
  }

  for (const f of obsidianFiles(seed)) entries.push({ path: f.path, kind: "config", read: () => enc.encode(f.content) });

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

/** A small random pool of note names for one note to link to. Always a mix of near and far. */
function sampledNames(names: readonly string[], rng: Rng, count: number): string[] {
  const out: string[] = [];
  const n = Math.min(count, names.length);
  for (let i = 0; i < n; i++) out.push(names[rng.int(0, names.length - 1)]!);
  return out;
}

// ---------- Listing and writing ----------

/** Read every entry into memory. For small vaults and tests. */
export function readAll(entries: readonly VaultEntry[]): Map<string, Uint8Array> {
  const m = new Map<string, Uint8Array>();
  for (const e of entries) m.set(e.path, e.read());
  return m;
}

/** Hash an in-memory listing without writing it. */
export function hashEntries(entries: readonly VaultEntry[]): { files: FileInfo[]; hash: string } {
  const files: FileInfo[] = [];
  for (const e of entries) {
    const b = e.read();
    files.push({ path: e.path, size: b.length, sha256: sha256Hex(b) });
  }
  return { files, hash: manifestHash(files) };
}

export function writeVault(entries: readonly VaultEntry[], dir: string): { files: FileInfo[]; hash: string; bytes: number } {
  const made = new Set<string>();
  const files: FileInfo[] = [];
  let bytes = 0;
  for (const e of entries) {
    const full = join(dir, e.path);
    const d = dirname(full);
    if (!made.has(d)) {
      mkdirSync(d, { recursive: true });
      made.add(d);
    }
    const b = e.read();
    writeFileSync(full, b);
    bytes += b.length;
    files.push({ path: e.path, size: b.length, sha256: sha256Hex(b) });
  }
  return { files, hash: manifestHash(files), bytes };
}

// ---------- Cache ----------

export interface CachedVaultManifest {
  generatorVersion: number;
  profile: ProfileName;
  seed: number;
  config: VaultConfig;
  hash: string;
  fileCount: number;
  totalBytes: number;
  files: FileInfo[];
}

export interface EnsureVaultOptions {
  profile: ProfileName;
  seed?: number;
  /** Override profile numbers, for example `{ pdfs: 0 }`. */
  config?: Partial<VaultConfig>;
  /** Cache root. Default: bench/.vaults. */
  root?: string;
  /** Rehash every file when reusing a cache entry. Default: compare sizes only. */
  verify?: boolean;
}

export const DEFAULT_SEED = 1;
export const DEFAULT_VAULT_ROOT = join(import.meta.dir, "..", ".vaults");

export interface CachedVault {
  /** The vault files. Treat as read only; copy before changing. */
  vaultDir: string;
  manifest: CachedVaultManifest;
  reused: boolean;
}

function sameConfig(a: VaultConfig, b: VaultConfig): boolean {
  return (Object.keys(a) as (keyof VaultConfig)[]).every((k) => a[k] === b[k]);
}

export function ensureVault(opts: EnsureVaultOptions): CachedVault {
  const seed = opts.seed ?? DEFAULT_SEED;
  const config: VaultConfig = { ...PROFILES[opts.profile], ...opts.config };
  const base = join(opts.root ?? DEFAULT_VAULT_ROOT, `${opts.profile}-${seed}`);
  const vaultDir = join(base, "vault");
  const manifestPath = join(base, "manifest.json");

  if (existsSync(manifestPath)) {
    try {
      const m = JSON.parse(readFileSync(manifestPath, "utf8")) as CachedVaultManifest;
      if (m.generatorVersion === GENERATOR_VERSION && m.seed === seed && sameConfig(m.config, config) && manifestHash(m.files) === m.hash) {
        const ok = m.files.every((f) => {
          try {
            const p = join(vaultDir, f.path);
            if (statSync(p).size !== f.size) return false;
            return !opts.verify || sha256Hex(readFileSync(p)) === f.sha256;
          } catch {
            return false;
          }
        });
        if (ok) return { vaultDir, manifest: m, reused: true };
      }
    } catch {
      // Fall through and rebuild.
    }
  }

  rmSync(base, { recursive: true, force: true });
  mkdirSync(vaultDir, { recursive: true });
  const w = writeVault(planVault(config, seed), vaultDir);
  const manifest: CachedVaultManifest = { generatorVersion: GENERATOR_VERSION, profile: opts.profile, seed, config, hash: w.hash, fileCount: w.files.length, totalBytes: w.bytes, files: w.files };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return { vaultDir, manifest, reused: false };
}

export { mixSeed };
