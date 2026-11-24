import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { diff3, diffMatches, mergeText, splitLines } from "../src/merge";

const seed = process.env.CI ? 20260101 : Math.floor(Math.random() * 2 ** 31);
const RUNS = 2500;

function check<T>(name: string, prop: fc.IProperty<T>, runs = RUNS): void {
  test(name, () => {
    try {
      fc.assert(prop, { seed, numRuns: runs });
    } catch (e) {
      console.error(`fast-check seed for "${name}": ${seed}`);
      throw e;
    }
  });
}

const POOL = ["a\n", "b\n", "c\n", "a b c\n", "- x\n", "- y\n", "1. z\n", "\n", "k: v\n", "k: w\n", "j: 1\n", "  - q\n", "---\n", "d\r\n", "tail"];
const lines = fc.array(fc.constantFrom(...POOL), { maxLength: 8 });
const doc = fc
  .tuple(fc.boolean(), fc.array(fc.constantFrom("k: v\n", "k: w\n", "j: 1\n", "  - q\n", "m:\n", "- i\n"), { maxLength: 4 }), lines)
  .map(([fm, fmLines, body]) => (fm ? `---\n${fmLines.join("")}---\n` : "") + body.join(""));
const rawText = fc.string({ unit: fc.constantFrom("a", "b", " ", "-", "\n", "\r", ":", "é", "\u{1F600}"), maxLength: 14 });
const anyDoc = fc.oneof(doc, rawText);

// The engine without the equality shortcuts in mergeText.
function engine(b: string, l: string, r: string): string | null {
  const chunks = diff3(splitLines(b), splitLines(l), splitLines(r));
  if (chunks.some((c) => c.kind === "conflict")) return null;
  return chunks.map((c) => (c.kind === "stable" ? c.items.join("") : "")).join("");
}

describe("merge properties", () => {
  check("merge(b, a, a) = a, clean", fc.property(anyDoc, anyDoc, (b, a) => {
    const m = mergeText(b, a, a);
    expect(m.clean && m.text === a).toBe(true);
  }));
  check("merge(b, b, x) = x", fc.property(anyDoc, anyDoc, (b, x) => {
    const m = mergeText(b, b, x);
    expect(m.clean && m.text === x).toBe(true);
  }));
  check("merge(b, x, b) = x", fc.property(anyDoc, anyDoc, (b, x) => {
    const m = mergeText(b, x, b);
    expect(m.clean && m.text === x).toBe(true);
  }));
  check("diff3 engine alone: identities hold", fc.property(anyDoc, anyDoc, (b, x) => {
    expect(engine(b, b, x)).toBe(x);
    expect(engine(b, x, b)).toBe(x);
    expect(engine(b, x, x)).toBe(x);
  }));
  check("deterministic", fc.property(anyDoc, anyDoc, anyDoc, (b, x, y) => {
    expect(mergeText(b, x, y)).toEqual(mergeText(b, x, y));
  }));
  check("cleanliness is symmetric", fc.property(anyDoc, anyDoc, anyDoc, (b, x, y) => {
    expect(mergeText(b, x, y).clean).toBe(mergeText(b, y, x).clean);
  }));
  check("unclean result is the local text", fc.property(anyDoc, anyDoc, anyDoc, (b, x, y) => {
    const m = mergeText(b, x, y);
    if (!m.clean) {
      expect(m.text).toBe(x);
      expect(m.conflicts.length).toBeGreaterThan(0);
    }
  }));
  check("no invented characters", fc.property(anyDoc, anyDoc, anyDoc, (b, x, y) => {
    const m = mergeText(b, x, y);
    if (!m.clean) return;
    const allowed = new Set([...b, ...x, ...y]);
    for (const ch of m.text) expect(allowed.has(ch)).toBe(true);
  }));
  check("diff matches are increasing and equal", fc.property(
    fc.array(fc.integer({ min: 0, max: 4 }), { maxLength: 30 }),
    fc.array(fc.integer({ min: 0, max: 4 }), { maxLength: 30 }),
    (a, b) => {
      const m = diffMatches(a, b);
      for (let i = 0; i < m.length; i += 2) {
        expect(a[m[i]!]).toBe(b[m[i + 1]!]);
        if (i > 0) {
          expect(m[i]!).toBeGreaterThan(m[i - 2]!);
          expect(m[i + 1]!).toBeGreaterThan(m[i - 1]!);
        }
      }
      // Myers gives a longest common subsequence.
      const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
      for (let i = 1; i <= a.length; i++)
        for (let j = 1; j <= b.length; j++)
          dp[i]![j] = a[i - 1] === b[j - 1] ? dp[i - 1]![j - 1]! + 1 : Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
      expect(m.length / 2).toBe(dp[a.length]![b.length]!);
    },
  ));
});

// Unique-line model: base lines b0..bn, each side deletes some and inserts new ones.
interface Side {
  keep: boolean[];
  ins: { pos: number; tag: number }[];
}
const sideArb = fc.record({
  keep: fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
  ins: fc.array(fc.record({ pos: fc.integer({ min: 0, max: 8 }), tag: fc.integer({ min: 0, max: 3 }) }), { maxLength: 4 }),
});

function build(n: number, side: Side, name: string): { lines: string[]; kept: Set<string>; added: Set<string> } {
  const out: string[] = [];
  const kept = new Set<string>();
  const added = new Set<string>();
  for (let i = 0; i <= n; i++) {
    side.ins.forEach((ins, k) => {
      if (ins.pos !== i) return;
      const line =
        ins.tag === 0 ? `${name}${i}.${k}\n` : ins.tag === 1 ? `- ${name}${i}.${k}\n` : ins.tag === 2 ? `shared${ins.pos}\n` : `- shared${ins.pos}\n`;
      out.push(line);
      added.add(line);
    });
    if (i < n && side.keep[i]) {
      out.push(`b${i}\n`);
      kept.add(`b${i}\n`);
    }
  }
  return { lines: out, kept, added };
}

describe("merge: no data loss (unique lines)", () => {
  check("clean results keep additions, keep common lines, drop one-sided deletes", fc.property(
    fc.integer({ min: 0, max: 8 }), sideArb, sideArb, (n, sl, sr) => {
      const base = Array.from({ length: n }, (_, i) => `b${i}\n`);
      const L = build(n, sl, "L");
      const R = build(n, sr, "R");
      const m = mergeText(base.join(""), L.lines.join(""), R.lines.join(""));
      const m2 = mergeText(base.join(""), R.lines.join(""), L.lines.join(""));
      expect(m.clean).toBe(m2.clean);
      if (!m.clean) return;
      const got = new Set(splitLines(m.text));
      for (const a of [...L.added, ...R.added]) expect(got.has(a)).toBe(true);
      for (const b of base) {
        if (L.kept.has(b) && R.kept.has(b)) expect(got.has(b)).toBe(true);
        if (L.kept.has(b) !== R.kept.has(b)) expect(got.has(b)).toBe(false);
        if (!L.kept.has(b) && !R.kept.has(b)) expect(got.has(b)).toBe(false);
      }
      // every output line came from one of the inputs
      const all = new Set([...base, ...L.lines, ...R.lines]);
      for (const line of splitLines(m.text)) expect(all.has(line)).toBe(true);
      // and the result is the same set whichever side is local
      expect(new Set(splitLines(m2.text))).toEqual(got);
    },
  ));
});

describe("merge: model of independent line edits", () => {
  check("edits far apart always merge cleanly", fc.property(
    fc.array(fc.string({ unit: fc.constantFrom("a", "b", "c", " "), minLength: 1, maxLength: 5 }), { minLength: 6, maxLength: 12 }),
    fc.integer({ min: 0, max: 100 }), (words, k) => {
      const base = words.map((w, i) => `${i}${w}\n`);
      const i = k % base.length;
      const j = (i + 3) % base.length;
      if (Math.abs(i - j) < 2) return;
      const local = base.slice();
      local[i] = "LOCAL\n";
      const remote = base.slice();
      remote[j] = "REMOTE\n";
      const m = mergeText(base.join(""), local.join(""), remote.join(""));
      expect(m.clean).toBe(true);
      const want = base.slice();
      want[i] = "LOCAL\n";
      want[j] = "REMOTE\n";
      if (m.clean) expect(m.text).toBe(want.join(""));
    },
  ));
});
