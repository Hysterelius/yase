import { describe, expect, test } from "bun:test";
import { classify, mergeFile, mergeText } from "../src/merge";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

function clean(b: string, l: string, r: string): string {
  const m = mergeText(b, l, r);
  if (!m.clean) throw new Error(`expected clean, got conflicts ${JSON.stringify(m.conflicts)}`);
  return m.text;
}

describe("text merge", () => {
  test("edits to different paragraphs", () => {
    const b = "# T\n\nOne.\n\nTwo.\n\nThree.\n\nFour.\n";
    const l = b.replace("One.", "ONE.");
    const r = b.replace("Four.", "FOUR.");
    expect(clean(b, l, r)).toBe("# T\n\nONE.\n\nTwo.\n\nThree.\n\nFOUR.\n");
  });

  test("same line: typo fix plus appended word merge at word level", () => {
    const b = "I recieve mail.\n";
    expect(clean(b, "I receive mail.\n", "I recieve mail today.\n")).toBe("I receive mail today.\n");
  });

  test("same word changed differently stays unclean, with positions", () => {
    const b = "a\nthe cat sat\nz\n";
    const m = mergeText(b, "a\nthe dog sat\nz\n", "a\nthe cow sat\nz\n");
    expect(m.clean).toBe(false);
    if (m.clean) return;
    expect(m.text).toBe("a\nthe dog sat\nz\n");
    expect(m.conflicts).toHaveLength(1);
    const c = m.conflicts[0]!;
    expect(c.local).toBe("the dog sat\n");
    expect(c.remote).toBe("the cow sat\n");
    expect(c.base).toBe("the cat sat\n");
    expect("a\nthe dog sat\nz\n".slice(c.localStart, c.localEnd)).toBe(c.local);
    expect("a\nthe cow sat\nz\n".slice(c.remoteStart, c.remoteEnd)).toBe(c.remote);
  });

  test("both append to the end of a note: local first", () => {
    const b = "# 2026-11-24\n- morning\n";
    expect(clean(b, b + "Local note.\n", b + "Remote note.\n")).toBe(b + "Local note.\nRemote note.\n");
  });

  test("both append the same text: no duplication", () => {
    const b = "x\n";
    expect(clean(b, b + "same\n", b + "same\n")).toBe(b + "same\n");
  });

  test("one append is a prefix of the other: no duplication", () => {
    const b = "x\n";
    expect(clean(b, b + "one\n", b + "one\ntwo\n")).toBe(b + "one\ntwo\n");
    expect(clean(b, b + "one\ntwo\n", b + "one\n")).toBe(b + "one\ntwo\n");
  });

  test("both append, local lacks a final newline: lines stay separate", () => {
    expect(clean("x\n", "x\nL", "x\nR\n")).toBe("x\nL\nR\n");
    expect(clean("x\r\n", "x\r\nL", "x\r\nR\r\n")).toBe("x\r\nL\r\nR\r\n");
  });

  test("never invents a line break when the inputs have none", () => {
    expect(mergeText("", "a", "b").clean).toBe(false);
  });

  test("both add list items at the same place: keep both, drop duplicates", () => {
    const b = "- a\n- b\n";
    expect(clean(b, b + "- c\n- d\n", b + "- e\n- d\n")).toBe(b + "- c\n- d\n- e\n");
    expect(clean(b, b + "- [ ] t1\n", b + "1. n\n")).toBe(b + "- [ ] t1\n1. n\n");
  });

  test("both add list items in the middle", () => {
    const b = "# L\n- a\n- b\n\nend\n";
    expect(clean(b, b.replace("- a\n", "- a\n- L\n"), b.replace("- a\n", "- a\n- R\n"))).toBe(
      "# L\n- a\n- L\n- R\n- b\n\nend\n",
    );
  });

  test("one side deletes a line the other edits: unclean", () => {
    expect(mergeText("a\nb\nc\n", "a\nc\n", "a\nB\nc\n").clean).toBe(false);
  });

  test("CRLF files keep CRLF", () => {
    const b = "one\r\ntwo\r\nthree\r\nfour\r\n";
    const out = clean(b, b.replace("one", "ONE"), b.replace("four", "FOUR"));
    expect(out).toBe("ONE\r\ntwo\r\nthree\r\nFOUR\r\n");
  });

  test("mixed endings are not normalised", () => {
    const b = "a\r\nb\nc\r\nd\n";
    expect(clean(b, b.replace("a", "A"), b.replace("d", "D"))).toBe("A\r\nb\nc\r\nD\n");
  });

  test("no final newline survives", () => {
    const b = "a\nb\nc";
    expect(clean(b, "A\nb\nc", "a\nb\nc")).toBe("A\nb\nc");
    expect(clean(b, "A\nb\nc", "a\nb\nC")).toBe("A\nb\nC");
    expect(clean("a\nb\n", "A\nb\n", "a\nb")).toBe("A\nb");
  });

  test("shifted lines are not paired by position", () => {
    // Both add the same item, local deletes b2, remote deletes b1. Pairing lines by position
    // used to bring b1 back. A conflict is the safe answer.
    const m = mergeText("b0\nb1\nb2\n", "b0\n- shared1\nb1\n", "b0\n- shared1\nb2\n");
    expect(m.clean).toBe(false);
    expect(m.text).toBe("b0\n- shared1\nb1\n");
  });

  test("empty base", () => {
    expect(clean("", "x\n", "x\n")).toBe("x\n");
    expect(clean("", "", "x\n")).toBe("x\n");
    expect(clean("", "a\n", "a\nb\n")).toBe("a\nb\n");
    expect(clean("", "L\n", "R\n")).toBe("L\nR\n");
  });

  test("unicode", () => {
    const b = "héllo wörld\n日本語のノート\n😀 emoji\n";
    const out = clean(b, b.replace("héllo", "HÉLLO"), b.replace("emoji", "emoji 🎉"));
    expect(out).toBe("HÉLLO wörld\n日本語のノート\n😀 emoji 🎉\n");
    expect(clean("日本語 text\n", "日本語 テキスト text\n", "日本語 text more\n")).toBe("日本語 テキスト text more\n");
  });

  test("very long lines merge by words", () => {
    const words = Array.from({ length: 40000 }, (_, i) => `w${i}`);
    const b = words.join(" ") + "\n";
    const l = b.replace("w100 ", "LOCAL ");
    const r = b.replace(" w39000 ", " REMOTE ");
    const out = clean(b, l, r);
    expect(out).toBe(b.replace("w100 ", "LOCAL ").replace(" w39000 ", " REMOTE "));
  });

  test("1 MB files with scattered edits merge in under a second", () => {
    const base: string[] = [];
    for (let i = 0; i < 20000; i++) base.push(`Line ${i}: the quick brown fox jumps over the lazy dog ${i}\n`);
    const b = base.join("");
    expect(b.length).toBeGreaterThan(1_000_000);
    const l = base.slice();
    const r = base.slice();
    for (let i = 5; i < 20000; i += 200) l[i] = `Local edit ${i}\n`;
    for (let i = 105; i < 20000; i += 200) r[i] = `Remote edit ${i}\n`;
    for (let i = 53; i < 20000; i += 997) l[i] = l[i]!.replace("quick", "slow");
    const t = performance.now();
    const m = mergeText(b, l.join(""), r.join(""));
    const ms = performance.now() - t;
    expect(m.clean).toBe(true);
    if (m.clean) {
      expect(m.text).toContain("Local edit 5\n");
      expect(m.text).toContain("Remote edit 105\n");
    }
    expect(ms).toBeLessThan(1000);
  });

  test("rewrites too big to diff fall back to unclean, not wrong", () => {
    const mk = (p: string) => Array.from({ length: 5000 }, (_, i) => `${p}${i}\n`).join("");
    const m = mergeText("", mk("l"), mk("r"));
    // base empty: both inserted, so keep both
    expect(m.clean).toBe(true);
    const b = mk("b");
    expect(mergeText(b, mk("l"), mk("r")).clean).toBe(false);
  });
});

describe("frontmatter", () => {
  const fm = (s: string): string => `---\n${s}---\n`;
  test("different keys merge", () => {
    const b = fm("title: A\ntags: x\n") + "body\n";
    const l = fm("title: B\ntags: x\n") + "body\n";
    const r = fm("title: A\ntags: x\nstatus: done\n") + "body\n";
    expect(clean(b, l, r)).toBe(fm("title: B\ntags: x\nstatus: done\n") + "body\n");
  });

  test("keys with continuation lines are one value", () => {
    const b = fm("tags:\n  - a\n  - b\nx: 1\n");
    const l = fm("tags:\n  - a\n  - b\n  - c\nx: 1\n");
    const r = fm("tags:\n  - a\n  - b\nx: 2\n");
    expect(clean(b, l, r)).toBe(fm("tags:\n  - a\n  - b\n  - c\nx: 2\n"));
  });

  test("same key changed differently clashes", () => {
    const b = fm("title: A\n");
    const m = mergeText(b + "x\n", fm("title: B\n") + "x\n", fm("title: C\n") + "x\n");
    expect(m.clean).toBe(false);
    if (m.clean) return;
    expect(m.conflicts[0]!.key).toBe("title");
    expect(m.conflicts[0]!.reason).toBe("frontmatter");
  });

  test("same key changed the same way is fine", () => {
    const b = fm("title: A\n");
    expect(clean(b, fm("title: B\n"), fm("title: B\nz: 1\n"))).toBe(fm("title: B\nz: 1\n"));
  });

  test("delete vs change on the same key clashes; delete alone applies", () => {
    const b = fm("a: 1\nb: 2\n");
    expect(mergeText(b, fm("b: 2\n"), fm("a: 5\nb: 2\n")).clean).toBe(false);
    expect(clean(b, fm("b: 2\n"), fm("a: 1\nb: 3\n"))).toBe(fm("b: 3\n"));
  });

  test("frontmatter and body edits combine", () => {
    const b = fm("a: 1\n") + "l1\nl2\nl3\nl4\nl5\n";
    const l = fm("a: 2\n") + "l1\nl2\nl3\nl4\nl5\n";
    const r = fm("a: 1\n") + "l1\nL2\nl3\nl4\nl5\n";
    expect(clean(b, l, r)).toBe(fm("a: 2\n") + "l1\nL2\nl3\nl4\nl5\n");
  });

  test("body conflict offsets include the frontmatter", () => {
    const b = fm("a: 1\n") + "x\n";
    const l = fm("a: 1\nb: 2\n") + "L\n";
    const r = fm("a: 1\n") + "R\n";
    const m = mergeText(b, l, r);
    expect(m.clean).toBe(false);
    if (m.clean) return;
    const c = m.conflicts[0]!;
    expect(l.slice(c.localStart, c.localEnd)).toBe("L\n");
    expect(r.slice(c.remoteStart, c.remoteEnd)).toBe("R\n");
  });

  test("unparseable frontmatter falls back to text merge", () => {
    const b = fm("# comment\na: 1\nb: 2\nc: 3\nd: 4\n");
    const l = b.replace("a: 1", "a: 9");
    const r = b.replace("d: 4", "d: 8");
    expect(clean(b, l, r)).toBe(fm("# comment\na: 9\nb: 2\nc: 3\nd: 8\n"));
  });

  test("CRLF frontmatter", () => {
    const f = (s: string) => `---\r\n${s}---\r\n`;
    expect(clean(f("a: 1\r\n"), f("a: 2\r\n"), f("a: 1\r\nb: 1\r\n"))).toBe(f("a: 2\r\nb: 1\r\n"));
  });

  test("both add frontmatter to a note with empty base", () => {
    expect(clean("", fm("a: 1\n") + "x\n", fm("b: 2\n") + "x\n")).toBe(fm("a: 1\nb: 2\n") + "x\n");
  });

  test("a thematic break later in the note is not frontmatter", () => {
    const b = "intro\n---\ncontent\n---\nend\n";
    expect(clean(b, b.replace("intro", "INTRO"), b.replace("end", "END"))).toBe("INTRO\n---\ncontent\n---\nEND\n");
  });
});

describe("classify and mergeFile", () => {
  test("classify by extension and content", () => {
    expect(classify("a/app.json", enc("{"))).toBe("json");
    expect(classify("x.canvas", enc(""))).toBe("json");
    expect(classify("n.MD", new Uint8Array([0xff, 0xfe]))).toBe("text");
    for (const e of ["txt", "css", "js", "csv", "html", "yaml", "yml", "svg"]) expect(classify(`f.${e}`, enc("x"))).toBe("text");
    expect(classify("README", enc("hello\n"))).toBe("text");
    expect(classify("x.bin", new Uint8Array([1, 2, 0, 3]))).toBe("binary");
    expect(classify("x.bin", new Uint8Array([0xc3, 0x28]))).toBe("binary");
    expect(classify("x.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0]))).toBe("binary");
    expect(classify("x.dat", enc("日本語"))).toBe("text");
  });

  test("mergeFile text", () => {
    const b = "a\nb\nc\nd\ne\n";
    const r = mergeFile("n.md", enc(b), enc(b.replace("a", "A")), enc(b.replace("e", "E")));
    expect(r.clean).toBe(true);
    expect(r.kind).toBe("text");
    expect(dec(r.merged)).toBe("A\nb\nc\nd\nE\n");
  });

  test("mergeFile keeps a BOM", () => {
    const bom = "\ufeff";
    const r = mergeFile("n.md", enc(bom + "a\nb\nc\nd\ne\n"), enc(bom + "A\nb\nc\nd\ne\n"), enc(bom + "a\nb\nc\nd\nE\n"));
    expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(r.merged)).toBe(bom + "A\nb\nc\nd\nE\n");
    expect(r.merged[0]).toBe(0xef);
  });

  test("mergeFile base null: different text is never joined, it becomes a conflict", () => {
    // The 0.3.0 bug: a first sync from LiveSync joined both copies of every note.
    const r = mergeFile("daily.md", null, enc("L\n"), enc("R\n"));
    expect(r.clean).toBe(false);
    expect(dec(r.merged)).toBe("L\n");
    const note = "# Title\n\nline one\nline two\n";
    const edited = "# Title\n\nline one, changed\nline two\n";
    const m = mergeFile("n.md", null, enc(note), enc(edited));
    expect(m.clean).toBe(false);
    expect(dec(m.merged)).toBe(note);
  });

  test("mergeFile base null: the same file apart from line endings or trailing space is clean", () => {
    const r = mergeFile("n.md", null, enc("a\r\nb\r\n"), enc("a\nb\n\n"));
    expect(r.clean).toBe(true);
    expect(dec(r.merged)).toBe("a\nb\n\n");
  });

  test("mergeFile base null: a side that holds every line of the other wins, with nothing doubled", () => {
    const short = "a\nb\nc\n";
    const long = "a\nnew\nb\nc\nmore\n";
    for (const [l, r] of [[short, long], [long, short]] as const) {
      const m = mergeFile("n.md", null, enc(l), enc(r));
      expect(m.clean).toBe(true);
      expect(dec(m.merged)).toBe(long);
    }
  });

  test("mergeFile base null: JSON still merges by key", () => {
    const j = mergeFile("a.json", null, enc('{"a":1}'), enc('{"b":2}'));
    expect(j.clean).toBe(true);
    expect(JSON.parse(dec(j.merged))).toEqual({ a: 1, b: 2 });
  });

  test("mergeFile unclean text keeps local bytes", () => {
    const r = mergeFile("n.md", enc("a\n"), enc("b\n"), enc("c\n"));
    expect(r.clean).toBe(false);
    expect(dec(r.merged)).toBe("b\n");
    expect(r.detail.kind).toBe("text");
  });

  test("binary is clean only when equal", () => {
    const a = new Uint8Array([0, 1, 2]);
    const b = new Uint8Array([0, 1, 3]);
    expect(mergeFile("x.png", a, a, a).clean).toBe(true);
    expect(mergeFile("x.png", null, a, new Uint8Array(a)).clean).toBe(true);
    const r = mergeFile("x.png", a, a, b);
    expect(r.clean).toBe(false);
    expect(r.kind).toBe("binary");
    expect(r.merged).toEqual(a);
    expect(mergeFile("x.png", a, b, a).clean).toBe(false);
  });

  test("a .md file that is not UTF-8 is treated as binary", () => {
    const r = mergeFile("n.md", null, new Uint8Array([0xff, 0xfe, 0x41]), new Uint8Array([0xff, 0xfe, 0x42]));
    expect(r.kind).toBe("binary");
    expect(r.clean).toBe(false);
  });

  test("unknown extension with text on one side and NUL on the other is binary", () => {
    expect(mergeFile("x.dat", null, enc("hello\n"), new Uint8Array([104, 0, 105])).kind).toBe("binary");
  });

  test("invalid JSON file is not clean", () => {
    const r = mergeFile("a.json", enc("{}"), enc("{oops"), enc('{"a":1}'));
    expect(r.clean).toBe(false);
    expect(dec(r.merged)).toBe("{oops");
  });
});
