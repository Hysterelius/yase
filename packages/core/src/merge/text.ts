// Layered three-way text merge: lines, then words, then Markdown rules,
// with YAML frontmatter merged by top-level key.
import { diff3, type Chunk } from "./diff";

export interface TextConflict {
  reason: "lines" | "frontmatter";
  /** Frontmatter key, when reason is "frontmatter" and a key clashed. */
  key?: string;
  base: string;
  local: string;
  remote: string;
  /** Character offsets of the clashing region in the local text. */
  localStart: number;
  localEnd: number;
  /** Character offsets of the clashing region in the remote text. */
  remoteStart: number;
  remoteEnd: number;
}

export type TextMerge =
  | { clean: true; text: string }
  | { clean: false; text: string; conflicts: TextConflict[] };

/** Split into lines that keep their line endings. Joining the result gives the input back. */
export function splitLines(s: string): string[] {
  return s.length === 0 ? [] : (s.match(/[^\n]*\n|[^\n]+$/g) as string[]);
}

const WORD_TOKEN = /[\p{L}\p{N}\p{M}_]+|\s+|[\s\S]/gu;

/** Runs of word characters, runs of whitespace, single other characters. */
export function splitWords(s: string): string[] {
  return s.length === 0 ? [] : (s.match(WORD_TOKEN) as string[]);
}

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])(?:\s|$)/;

function isListLine(line: string): boolean {
  return LIST_ITEM.test(line);
}

function startsWith(a: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length > a.length) return false;
  for (let i = 0; i < prefix.length; i++) if (a[i] !== prefix[i]) return false;
  return true;
}

/** Word-level retry, then Markdown rules. Returns the resolved text or null. */
function resolveChunk(
  c: Extract<Chunk<string>, { kind: "conflict" }>,
  eol: string | null,
): string | null {
  // Words only for edits inside lines, line by line. Every side must have the same number of
  // lines, and no side line may equal a base line at another position: that would mean lines
  // moved, and pairing them by position would splice the wrong lines together.
  const baseSet = new Set(c.base);
  const inPlace = (side: readonly string[]) => side.every((l, i) => l === c.base[i] || !baseSet.has(l));
  if (c.base.length > 0 && c.local.length === c.base.length && c.remote.length === c.base.length && inPlace(c.local) && inPlace(c.remote)) {
    let out = "";
    for (let i = 0; i < c.base.length; i++) {
      const word = diff3(splitWords(c.base[i]!), splitWords(c.local[i]!), splitWords(c.remote[i]!));
      if (!word.every((w) => w.kind === "stable")) {
        out = "";
        break;
      }
      out += word.map((w) => (w as { items: string[] }).items.join("")).join("");
      if (i === c.base.length - 1) return out;
    }
  }

  if (c.base.length === 0) {
    if (startsWith(c.local, c.remote)) return c.local.join("");
    if (startsWith(c.remote, c.local)) return c.remote.join("");
    let remote = c.remote;
    if (c.local.every(isListLine) && c.remote.every(isListLine)) {
      const seen = new Set(c.local);
      remote = remote.filter((l) => !seen.has(l));
    }
    const first = c.local.join("");
    if (first.length > 0 && !first.endsWith("\n")) {
      // Joining needs a line break. Without one in the inputs we would have to invent it.
      if (eol === null) return null;
      return first + eol + remote.join("");
    }
    return first + remote.join("");
  }
  return null;
}

function offsets(lines: readonly string[]): number[] {
  const out = new Array<number>(lines.length + 1);
  let n = 0;
  for (let i = 0; i < lines.length; i++) {
    out[i] = n;
    n += lines[i]!.length;
  }
  out[lines.length] = n;
  return out;
}

/** Layered merge with no frontmatter handling. */
function mergeBody(base: string, local: string, remote: string): TextMerge {
  const bl = splitLines(base);
  const ll = splitLines(local);
  const rl = splitLines(remote);
  const chunks = diff3(bl, ll, rl);
  // A line break taken from the inputs, in local's style first. Null if none exists.
  const eol = local.includes("\r\n")
    ? "\r\n"
    : [local, remote, base].some((t) => t.includes("\n"))
      ? "\n"
      : null;
  const lo = offsets(ll);
  const ro = offsets(rl);
  let out = "";
  const conflicts: TextConflict[] = [];
  for (const c of chunks) {
    if (c.kind === "stable") {
      out += c.items.join("");
      continue;
    }
    const resolved = resolveChunk(c, eol);
    if (resolved !== null) {
      out += resolved;
      continue;
    }
    conflicts.push({
      reason: "lines",
      base: c.base.join(""),
      local: c.local.join(""),
      remote: c.remote.join(""),
      localStart: lo[c.localStart]!,
      localEnd: lo[c.localStart + c.local.length]!,
      remoteStart: ro[c.remoteStart]!,
      remoteEnd: ro[c.remoteStart + c.remote.length]!,
    });
  }
  return conflicts.length === 0 ? { clean: true, text: out } : { clean: false, text: local, conflicts };
}

// ---------------------------------------------------------------- frontmatter

interface Split {
  /** Opening line, key lines and closing line. */
  fm: string;
  open: string;
  inner: string;
  close: string;
  body: string;
}

function isFence(line: string): boolean {
  return line === "---" || line === "---\n" || line === "---\r\n";
}

function splitFrontmatter(text: string): Split | null {
  if (!text.startsWith("---")) return null;
  const lines = splitLines(text);
  if (!isFence(lines[0]!)) return null;
  for (let i = 1; i < lines.length; i++) {
    if (isFence(lines[i]!)) {
      const open = lines[0]!;
      const inner = lines.slice(1, i).join("");
      const close = lines[i]!;
      return { fm: open + inner + close, open, inner, close, body: lines.slice(i + 1).join("") };
    }
  }
  return null;
}

interface Entry {
  key: string;
  raw: string;
  start: number;
}

const KEY_LINE = /^([A-Za-z0-9_][^:\n]*?):(?:[ \t]|\r?\n|$)/;

/** Top-level `key: value` entries with their continuation lines. Null if the block does not fit. */
function parseEntries(inner: string): Map<string, Entry> | null {
  const map = new Map<string, Entry>();
  let cur: Entry | null = null;
  let pos = 0;
  for (const line of splitLines(inner)) {
    const m = KEY_LINE.exec(line);
    if (m) {
      const key = m[1]!.trim();
      if (map.has(key)) return null;
      cur = { key, raw: line, start: pos };
      map.set(key, cur);
    } else if (cur && (/^[ \t]/.test(line) || /^\r?\n$/.test(line) || /^-(?:[ \t]|\r?\n|$)/.test(line))) {
      cur.raw += line;
    } else return null;
    pos += line.length;
  }
  return map;
}

function mergeFrontmatter(
  b: Split | null,
  l: Split,
  r: Split,
  baseText: string,
): { text: string; conflicts: TextConflict[] } {
  const bText = b ? b.fm : baseText;
  if (l.fm === r.fm) return { text: l.fm, conflicts: [] };
  if (b && l.fm === b.fm) return { text: r.fm, conflicts: [] };
  if (b && r.fm === b.fm) return { text: l.fm, conflicts: [] };
  const be = b ? parseEntries(b.inner) : new Map<string, Entry>();
  const le = parseEntries(l.inner);
  const re = parseEntries(r.inner);
  if (!be || !le || !re) {
    const m = mergeBody(bText, l.fm, r.fm);
    if (m.clean) return { text: m.text, conflicts: [] };
    return { text: l.fm, conflicts: m.conflicts.map((c) => ({ ...c, reason: "frontmatter" as const })) };
  }
  const keys = [...le.keys()];
  for (const k of re.keys()) if (!le.has(k)) keys.push(k);
  let inner = "";
  const conflicts: TextConflict[] = [];
  const openLen = l.open.length;
  const rOpenLen = r.open.length;
  for (const k of keys) {
    const lv = le.get(k);
    const rv = re.get(k);
    const bv = be.get(k)?.raw;
    let val: string | undefined;
    if (lv?.raw === rv?.raw) val = lv?.raw;
    else if (lv?.raw === bv) val = rv?.raw;
    else if (rv?.raw === bv) val = lv?.raw;
    else {
      val = lv?.raw ?? rv?.raw;
      conflicts.push({
        reason: "frontmatter",
        key: k,
        base: bv ?? "",
        local: lv?.raw ?? "",
        remote: rv?.raw ?? "",
        localStart: lv ? openLen + lv.start : 0,
        localEnd: lv ? openLen + lv.start + lv.raw.length : 0,
        remoteStart: rv ? rOpenLen + rv.start : 0,
        remoteEnd: rv ? rOpenLen + rv.start + rv.raw.length : 0,
      });
    }
    if (val !== undefined) inner += val;
  }
  return { text: l.open + inner + l.close, conflicts };
}

/**
 * Three-way merge of text. Clean means the text is the merge. Not clean means
 * `text` is the local version and `conflicts` says where the sides clash.
 * Every character of a clean result comes from base, local or remote.
 */
export function mergeText(base: string, local: string, remote: string): TextMerge {
  if (local === remote) return { clean: true, text: local };
  if (local === base) return { clean: true, text: remote };
  if (remote === base) return { clean: true, text: local };

  const l = splitFrontmatter(local);
  const r = splitFrontmatter(remote);
  const b = splitFrontmatter(base);
  if (l && r && (b || base === "")) {
    const fm = mergeFrontmatter(b, l, r, base);
    const body = mergeBody(b ? b.body : "", l.body, r.body);
    const conflicts = [...fm.conflicts];
    if (!body.clean) {
      for (const c of body.conflicts)
        conflicts.push({
          ...c,
          localStart: c.localStart + l.fm.length,
          localEnd: c.localEnd + l.fm.length,
          remoteStart: c.remoteStart + r.fm.length,
          remoteEnd: c.remoteEnd + r.fm.length,
        });
    }
    if (conflicts.length === 0 && body.clean) return { clean: true, text: fm.text + body.text };
    return { clean: false, text: local, conflicts };
  }
  return mergeBody(base, local, remote);
}
