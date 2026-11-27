// Text for the "Edit merged" box: both versions, with conflict markers only where they differ.
// The markers exist only in memory, in the edit box. A note on disk never gets them.

import { diffHunks, splitLines } from "@yase/core";

export const MARK_THIS = "<<<<<<< this device";
export const MARK_SPLIT = "=======";
export const MARK_OTHER = ">>>>>>> other device";

export function mergeDraft(mine: string, other: string): string {
  const a = splitLines(mine);
  const b = splitLines(other);
  const out: string[] = [];
  let ai = 0;
  const nl = (s: string) => (s.endsWith("\n") ? s : s + "\n");
  for (const h of diffHunks(a, b)) {
    out.push(...a.slice(ai, h.aStart));
    out.push(MARK_THIS + "\n", ...a.slice(h.aStart, h.aEnd).map(nl), MARK_SPLIT + "\n", ...b.slice(h.bStart, h.bEnd).map(nl), MARK_OTHER + "\n");
    ai = h.aEnd;
  }
  out.push(...a.slice(ai));
  return out.join("");
}

export function hasMarkers(text: string): boolean {
  return text.split("\n").some((l) => l === MARK_THIS || l === MARK_SPLIT || l === MARK_OTHER);
}

export interface Row {
  kind: "same" | "change";
  left: string | null;
  right: string | null;
}

/** Side-by-side rows. Used when the diff library cannot load. */
export function sideBySide(mine: string, other: string): Row[] {
  const a = splitLines(mine).map((l) => l.replace(/\r?\n$/, ""));
  const b = splitLines(other).map((l) => l.replace(/\r?\n$/, ""));
  const rows: Row[] = [];
  let ai = 0;
  let bi = 0;
  for (const h of diffHunks(a, b)) {
    while (ai < h.aStart) rows.push({ kind: "same", left: a[ai++]!, right: b[bi++]! });
    const n = Math.max(h.aEnd - h.aStart, h.bEnd - h.bStart);
    for (let i = 0; i < n; i++) rows.push({ kind: "change", left: a[h.aStart + i] ?? null, right: b[h.bStart + i] ?? null });
    ai = h.aEnd;
    bi = h.bEnd;
  }
  while (ai < a.length) rows.push({ kind: "same", left: a[ai++]!, right: b[bi++]! });
  return rows;
}
