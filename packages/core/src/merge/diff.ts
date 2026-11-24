// Myers O(ND) diff and a diff3 three-way merge, generic over tokens.
// Pure TypeScript. No platform APIs.

/** A changed region: a[aStart, aEnd) became b[bStart, bEnd). */
export interface Hunk {
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

/**
 * Longest edit distance the diff will follow. Past it the diff gives up and
 * reports the middle as fully replaced. That is safe (more conflicts, never
 * lost data) and keeps time and memory bounded.
 */
export const MAX_EDIT_DISTANCE = 3000;

/**
 * Matching token pairs between a and b, as a flat list [ai0, bi0, ai1, bi1, ...]
 * in increasing order. Everything else is a change.
 */
export function diffMatches<T>(a: readonly T[], b: readonly T[]): number[] {
  const out: number[] = [];
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  for (let i = 0; i < start; i++) out.push(i, i);
  const n = endA - start;
  const m = endB - start;
  if (n > 0 && m > 0) {
    const mid = myers(a, b, start, n, m);
    for (let i = 0; i < mid.length; i += 2) out.push(mid[i]! + start, mid[i + 1]! + start);
  }
  for (let i = 0; i < a.length - endA; i++) out.push(endA + i, endB + i);
  return out;
}

/** Myers on a[s, s+n) and b[s, s+m). Returns matches relative to s, or [] on giving up. */
function myers<T>(a: readonly T[], b: readonly T[], s: number, n: number, m: number): number[] {
  const max = Math.min(n + m, MAX_EDIT_DISTANCE);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(off - d, off + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!)) x = v[off + k + 1]!;
      else x = v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[s + x] === b[s + y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return [];
  const rev: number[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const vv = trace[d]!;
    const k = x - y;
    const down = k === -d || (k !== d && vv[k - 1 + d]! < vv[k + 1 + d]!);
    const prevK = down ? k + 1 : k - 1;
    const prevX = vv[prevK + d]!;
    const prevY = prevX - prevK;
    const midX = down ? prevX : prevX + 1;
    const midY = midX - k;
    while (x > midX && y > midY) {
      x--;
      y--;
      rev.push(y, x);
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    rev.push(y, x);
  }
  const out: number[] = new Array(rev.length);
  for (let i = 0; i < rev.length; i += 2) {
    out[rev.length - 2 - i] = rev[i + 1]!;
    out[rev.length - 1 - i] = rev[i]!;
  }
  return out;
}

/** The changed regions between a and b. Adjacent changes are one hunk. */
export function diffHunks<T>(a: readonly T[], b: readonly T[]): Hunk[] {
  const m = diffMatches(a, b);
  const hunks: Hunk[] = [];
  let ai = 0;
  let bi = 0;
  for (let i = 0; i <= m.length; i += 2) {
    const ma = i < m.length ? m[i]! : a.length;
    const mb = i < m.length ? m[i + 1]! : b.length;
    if (ma > ai || mb > bi) hunks.push({ aStart: ai, aEnd: ma, bStart: bi, bEnd: mb });
    ai = ma + 1;
    bi = mb + 1;
  }
  return hunks;
}

export type Chunk<T> =
  | { kind: "stable"; items: T[] }
  | {
      kind: "conflict";
      base: T[];
      local: T[];
      remote: T[];
      /** Token index where each side's chunk starts. */
      baseStart: number;
      localStart: number;
      remoteStart: number;
    };

function sameItems<T>(x: readonly T[], y: readonly T[]): boolean {
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

/**
 * Standard diff3. Changes that touch or overlap in the base form one cluster.
 * A cluster changed by one side, or by both in the same way, is stable.
 * Otherwise it is a conflict. Which side is "local" never changes which
 * chunks conflict.
 */
export function diff3<T>(base: readonly T[], local: readonly T[], remote: readonly T[]): Chunk<T>[] {
  const hl = diffHunks(base, local);
  const hr = diffHunks(base, remote);
  const chunks: Chunk<T>[] = [];
  const pushStable = (items: readonly T[]): void => {
    if (items.length === 0) return;
    const last = chunks[chunks.length - 1];
    if (last && last.kind === "stable") for (const it of items) last.items.push(it);
    else chunks.push({ kind: "stable", items: items.slice() });
  };
  let i = 0;
  let j = 0;
  let pos = 0;
  let dl = 0;
  let dr = 0;
  while (i < hl.length || j < hr.length) {
    const nl = hl[i];
    const nr = hr[j];
    const start = nl && nr ? Math.min(nl.aStart, nr.aStart) : (nl ?? nr)!.aStart;
    pushStable(base.slice(pos, start));
    let end = start;
    let usedL = false;
    let usedR = false;
    let ndl = dl;
    let ndr = dr;
    for (;;) {
      const a = hl[i];
      const b = hr[j];
      if (a && a.aStart <= end) {
        end = Math.max(end, a.aEnd);
        ndl += a.bEnd - a.bStart - (a.aEnd - a.aStart);
        usedL = true;
        i++;
      } else if (b && b.aStart <= end) {
        end = Math.max(end, b.aEnd);
        ndr += b.bEnd - b.bStart - (b.aEnd - b.aStart);
        usedR = true;
        j++;
      } else break;
    }
    const ls = start + dl;
    const rs = start + dr;
    const localItems = local.slice(ls, end + ndl);
    const remoteItems = remote.slice(rs, end + ndr);
    if (usedL && !usedR) pushStable(localItems);
    else if (usedR && !usedL) pushStable(remoteItems);
    else if (sameItems(localItems, remoteItems)) pushStable(localItems);
    else
      chunks.push({
        kind: "conflict",
        base: base.slice(start, end),
        local: localItems,
        remote: remoteItems,
        baseStart: start,
        localStart: ls,
        remoteStart: rs,
      });
    pos = end;
    dl = ndl;
    dr = ndr;
  }
  pushStable(base.slice(pos));
  return chunks;
}
