// Merge engine entry point. See docs/SYNC.md, "Merging and conflicts".
import { mergeJson, type JsonClash } from "./json";
import { diffMatches } from "./diff";
import { mergeText, type TextConflict } from "./text";

export { diff3, diffHunks, diffMatches, type Chunk, type Hunk } from "./diff";
export { mergeText, splitLines, splitWords, type TextConflict, type TextMerge } from "./text";
export { mergeJson, type JsonClash, type JsonMerge } from "./json";

export type FileKind = "text" | "json" | "binary";

export type MergeDetail =
  | { kind: "text"; conflicts: TextConflict[] }
  | { kind: "json"; clashes: JsonClash[]; parseError: boolean; lossyNumbers: boolean; reorderedKeys: boolean }
  | { kind: "binary" };

export interface FileMerge {
  clean: boolean;
  /**
   * The bytes to write at the path. Clean: the merge. Not clean: the version
   * that stays at the path (local, or for JSON the merge with local winning).
   * The caller writes remote as the conflict copy.
   */
  merged: Uint8Array;
  kind: FileKind;
  detail: MergeDetail;
}

const TEXT_EXT = new Set(["md", "txt", "css", "js", "csv", "html", "yaml", "yml", "svg"]);
const JSON_EXT = new Set(["json", "canvas"]);

function ext(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function decode(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function classify(path: string, bytes: Uint8Array): FileKind {
  const e = ext(path);
  if (JSON_EXT.has(e)) return "json";
  if (TEXT_EXT.has(e)) return "text";
  const head = Math.min(bytes.length, 8192);
  for (let i = 0; i < head; i++) if (bytes[i] === 0) return "binary";
  return decode(bytes) === null ? "binary" : "text";
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const lines = (s: string) => s.replace(/\r\n/g, "\n").split("\n");

/**
 * Both sides have the file and there is no common base: a first sync on a device that already had
 * files, or two devices adding the same path. A three-way merge against an empty base would treat
 * both whole files as added at the same spot and join them, so never do that. Instead:
 * - Equal apart from line endings and trailing blank space: the same file. Keep the remote one.
 * - One side holds every line of the other, in order: it already contains both. Keep it.
 * - Otherwise: not clean. The local file stays and the remote one becomes a conflict copy.
 */
export function twoWayText(local: string, remote: string): { clean: boolean; take: "local" | "remote" } {
  const norm = (s: string) => s.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  if (norm(local) === norm(remote)) return { clean: true, take: "remote" };
  const a = lines(norm(local));
  const b = lines(norm(remote));
  const matched = diffMatches(a, b).length / 2;
  if (matched === b.length) return { clean: true, take: "local" };
  if (matched === a.length) return { clean: true, take: "remote" };
  return { clean: false, take: "local" };
}

/**
 * Merge one file. `base` is null when both sides added the path. Binary files
 * are clean only when both sides are byte-equal.
 */
export function mergeFile(
  path: string,
  base: Uint8Array | null,
  local: Uint8Array,
  remote: Uint8Array,
): FileMerge {
  let kind = classify(path, local);
  const byContent = !JSON_EXT.has(ext(path)) && !TEXT_EXT.has(ext(path));
  const l = kind === "binary" ? null : decode(local);
  const r = kind === "binary" ? null : decode(remote);
  const b = base === null ? "" : decode(base);
  const nul = (x: Uint8Array | null): boolean => x !== null && x.subarray(0, 8192).includes(0);
  // Every side must decode. Files classified by content must also have no NUL bytes on any side.
  if (l === null || r === null || b === null || (byContent && (nul(remote) || nul(base)))) kind = "binary";
  if (kind === "binary") {
    return { clean: bytesEqual(local, remote), merged: local, kind, detail: { kind: "binary" } };
  }
  const enc = new TextEncoder();
  if (kind === "json") {
    const m = mergeJson(base === null ? "{}" : b!, l!, r!);
    return {
      clean: m.clean,
      merged: m.text === l ? local : m.text === r ? remote : enc.encode(m.text),
      kind,
      detail: { kind, clashes: m.clashes, parseError: m.parseError === true,
        lossyNumbers: m.lossyNumbers === true,
        reorderedKeys: m.reorderedKeys === true,
      },
    };
  }
  if (base === null) {
    const t = twoWayText(l!, r!);
    return { clean: t.clean, merged: t.take === "remote" ? remote : local, kind, detail: { kind, conflicts: [] } };
  }
  const m = mergeText(b!, l!, r!);
  return {
    clean: m.clean,
    merged: m.text === l ? local : m.text === r ? remote : enc.encode(m.text),
    kind,
    detail: { kind, conflicts: m.clean ? [] : m.conflicts },
  };
}
