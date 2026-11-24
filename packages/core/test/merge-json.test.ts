import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { mergeFile, mergeJson } from "../src/merge";

const j = (v: unknown, indent: string | number = 2): string => JSON.stringify(v, null, indent) + "\n";

describe("mergeJson", () => {
  test("app.json: different keys merge", () => {
    const b = { alwaysUpdateLinks: true, newFileLocation: "root", vimMode: false };
    const l = { ...b, vimMode: true };
    const r = { ...b, showLineNumber: true };
    const m = mergeJson(j(b), j(l), j(r));
    expect(m.clean).toBe(true);
    expect(JSON.parse(m.text)).toEqual({ alwaysUpdateLinks: true, newFileLocation: "root", vimMode: true, showLineNumber: true });
    expect(Object.keys(JSON.parse(m.text))).toEqual(["alwaysUpdateLinks", "newFileLocation", "vimMode", "showLineNumber"]);
    expect(m.text).toBe(j(JSON.parse(m.text)));
  });

  test("same key changed identically is fine", () => {
    const b = { a: 1, b: 2 };
    const m = mergeJson(j(b), j({ a: 5, b: 2 }), j({ a: 5, b: 3 }));
    expect(m.clean).toBe(true);
    expect(JSON.parse(m.text)).toEqual({ a: 5, b: 3 });
  });

  test("same key changed differently: local wins, clash recorded", () => {
    const b = { theme: "moonstone", baseFontSize: 16 };
    const m = mergeJson(j(b), j({ ...b, theme: "obsidian" }), j({ ...b, theme: "system", baseFontSize: 18 }));
    expect(m.clean).toBe(false);
    expect(JSON.parse(m.text)).toEqual({ theme: "obsidian", baseFontSize: 18 });
    expect(m.clashes).toEqual([{ path: ["theme"], local: "obsidian", remote: "system" }]);
  });

  test("nested objects merge by key, clash path is full", () => {
    const b = { plugin: { a: { x: 1, y: 2 }, b: 1 }, z: 0 };
    const l = { plugin: { a: { x: 10, y: 2 }, b: 1 }, z: 0 };
    const r = { plugin: { a: { x: 1, y: 20 }, b: 2 }, z: 0 };
    const m = mergeJson(j(b), j(l), j(r));
    expect(m.clean).toBe(true);
    expect(JSON.parse(m.text)).toEqual({ plugin: { a: { x: 10, y: 20 }, b: 2 }, z: 0 });
    const c = mergeJson(j(b), j(l), j({ ...r, plugin: { ...r.plugin, a: { x: 11, y: 2 } } }));
    expect(c.clashes).toEqual([{ path: ["plugin", "a", "x"], local: 10, remote: 11 }]);
  });

  test("deleted on one side, changed on the other: keep the changed value", () => {
    const b = { a: 1, b: 2, c: { d: 1 } };
    const m = mergeJson(j(b), j({ b: 2, c: { d: 1 } }), j({ a: 9, b: 2, c: { d: 1 } }));
    expect(m.clean).toBe(true);
    expect(JSON.parse(m.text)).toEqual({ a: 9, b: 2, c: { d: 1 } });
    const m2 = mergeJson(j(b), j({ a: 7, b: 2, c: { d: 1 } }), j({ b: 2, c: { d: 1 } }));
    expect(JSON.parse(m2.text)).toEqual({ a: 7, b: 2, c: { d: 1 } });
  });

  test("deleted on one side, untouched on the other: deleted", () => {
    const b = { a: 1, b: 2 };
    const m = mergeJson(j(b), j({ b: 2 }), j({ a: 1, b: 2, c: 3 }));
    expect(JSON.parse(m.text)).toEqual({ b: 2, c: 3 });
    expect(m.clean).toBe(true);
  });

  test("community-plugins.json: arrays are atomic", () => {
    const b = ["a", "b"];
    const same = mergeJson(j(b), j(["a", "b", "c"]), j(["a", "b", "c"]));
    expect(same.clean).toBe(true);
    const m = mergeJson(j(b), j(["a", "b", "c"]), j(["a", "b", "d"]));
    expect(m.clean).toBe(false);
    expect(JSON.parse(m.text)).toEqual(["a", "b", "c"]);
    expect(m.clashes).toEqual([{ path: [], local: ["a", "b", "c"], remote: ["a", "b", "d"] }]);
    const one = mergeJson(j(b), j(b), j(["a"]));
    expect(JSON.parse(one.text)).toEqual(["a"]);
  });

  test("array inside an object is atomic too", () => {
    const b = { list: [1, 2], n: 1 };
    const m = mergeJson(j(b), j({ list: [1, 2, 3], n: 1 }), j({ list: [1, 2], n: 2 }));
    expect(m.clean).toBe(true);
    expect(JSON.parse(m.text)).toEqual({ list: [1, 2, 3], n: 2 });
  });

  test("hotkeys.json", () => {
    const b = { "editor:toggle-bold": [{ modifiers: ["Mod"], key: "B" }] };
    const l = { ...b, "app:go-back": [{ modifiers: ["Alt"], key: "ArrowLeft" }] };
    const r = { ...b, "app:go-forward": [{ modifiers: ["Alt"], key: "ArrowRight" }] };
    const m = mergeJson(j(b), j(l), j(r));
    expect(m.clean).toBe(true);
    expect(Object.keys(JSON.parse(m.text))).toEqual(["editor:toggle-bold", "app:go-back", "app:go-forward"]);
  });

  test("plugin data.json with churny settings", () => {
    const b = { version: 1, lastRun: "2026-11-01", settings: { sort: "name", limit: 10 }, recent: ["a"] };
    const l = { ...b, lastRun: "2026-11-20", settings: { sort: "name", limit: 20 } };
    const r = { ...b, settings: { sort: "date", limit: 10 }, recent: ["a", "b"] };
    const m = mergeJson(j(b), j(l), j(r));
    expect(m.clean).toBe(true);
    expect(JSON.parse(m.text)).toEqual({
      version: 1,
      lastRun: "2026-11-20",
      settings: { sort: "date", limit: 20 },
      recent: ["a", "b"],
    });
  });

  test("indentation of local is kept: 2, 4, tab, minified, CRLF", () => {
    const b = { a: 1, b: 2 };
    for (const indent of [2, 4, "\t"] as const) {
      const m = mergeJson(j(b, indent), j({ a: 9, b: 2 }, indent), j({ a: 1, b: 2, c: 3 }, 2));
      expect(m.text).toBe(j({ a: 9, b: 2, c: 3 }, indent));
    }
    const min = mergeJson(JSON.stringify(b), JSON.stringify({ a: 9, b: 2 }), JSON.stringify({ a: 1, b: 2, c: 3 }, null, 4));
    expect(min.text).toBe('{"a":9,"b":2,"c":3}');
    const crlf = mergeJson(j(b).replace(/\n/g, "\r\n"), j({ a: 9, b: 2 }).replace(/\n/g, "\r\n"), j({ ...b, c: 3 }));
    expect(crlf.text).toBe(j({ a: 9, b: 2, c: 3 }).replace(/\n/g, "\r\n"));
  });

  test("no trailing newline stays absent", () => {
    const b = { a: 1 };
    const m = mergeJson(JSON.stringify(b, null, 2), JSON.stringify({ a: 2 }, null, 2), JSON.stringify({ a: 1, b: 1 }, null, 2));
    expect(m.text).toBe(JSON.stringify({ a: 2, b: 1 }, null, 2));
  });

  test("invalid JSON on any side is not clean", () => {
    const ok = j({ a: 1 });
    for (const [b, l, r] of [["{", ok, ok], [ok, "{", ok], [ok, ok, "nope"], [ok, "", ok]] as const) {
      const m = mergeJson(b, l, r);
      expect(m.clean).toBe(false);
      expect(m.parseError).toBe(true);
      expect(m.text).toBe(l);
    }
  });

  test("odd keys and values are safe", () => {
    const b = '{"__proto__": 1, "a": null}';
    const m = mergeJson(b, '{"__proto__": 2, "a": null}', '{"__proto__": 1, "a": null, "constructor": {"x": 1}}');
    expect(m.clean).toBe(true);
    const out = JSON.parse(m.text);
    expect(Object.getOwnPropertyDescriptor(out, "__proto__")?.value).toBe(2);
    expect(out.constructor.x).toBe(1);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  test("canvas through mergeFile", () => {
    const node = (id: string, x: number) => ({ id, type: "text", text: id, x, y: 0, width: 100, height: 50 });
    const b = { nodes: [node("a", 0)], edges: [] };
    const l = { ...b, nodes: [node("a", 10)] };
    const r = { ...b, edges: [{ id: "e", fromNode: "a", toNode: "a" }] };
    const e = new TextEncoder();
    const res = mergeFile("board.canvas", e.encode(j(b, "\t")), e.encode(j(l, "\t")), e.encode(j(r, "\t")));
    expect(res.clean).toBe(true);
    expect(res.kind).toBe("json");
    expect(JSON.parse(new TextDecoder().decode(res.merged))).toEqual({ nodes: l.nodes, edges: r.edges });
  });

  test("mergeFile json clash keeps merged doc with local winning", () => {
    const e = new TextEncoder();
    const res = mergeFile("app.json", e.encode('{"a":1}'), e.encode('{"a":2}'), e.encode('{"a":3,"b":1}'));
    expect(res.clean).toBe(false);
    expect(JSON.parse(new TextDecoder().decode(res.merged))).toEqual({ a: 2, b: 1 });
    expect(res.detail).toEqual({ kind: "json", clashes: [{ path: ["a"], local: 2, remote: 3 }], parseError: false, lossyNumbers: false, reorderedKeys: false });
  });
});

describe("mergeJson never changes data silently", () => {
  test("data.json with a 19-digit ID: re-serialising would change it, so not clean", () => {
    const b = '{\n  "id": 1234567890123456789,\n  "n": 1\n}\n';
    const l = '{\n  "id": 1234567890123456789,\n  "n": 2\n}\n';
    const r = '{\n  "id": 1234567890123456789,\n  "m": 1\n}\n';
    const m = mergeJson(b, l, r);
    expect(m.clean).toBe(false);
    expect(m.lossyNumbers).toBe(true);
    expect(m.clashes).toEqual([]);
    expect(m.text).toBe(l);
    const f = mergeFile("data.json", new TextEncoder().encode(b), new TextEncoder().encode(l), new TextEncoder().encode(r));
    expect(f.clean).toBe(false);
    expect(new TextDecoder().decode(f.merged)).toBe(l);
    expect(f.detail).toMatchObject({ lossyNumbers: true });
  });

  test("odd number forms in any input block a re-serialising merge", () => {
    for (const lit of ["1.0", "1e5", "-0", "1E2", "0.10"]) {
      const ok = '{"a":1}';
      expect(mergeJson(`{"a":1,"x":${lit}}`, `{"a":2,"x":${lit}}`, `{"a":1,"x":${lit},"b":1}`).lossyNumbers).toBe(true);
      expect(mergeJson(ok, `{"a":2,"x":${lit}}`, `{"a":1,"b":1}`).lossyNumbers).toBe(true);
      expect(mergeJson(ok, `{"a":2}`, `{"a":1,"x":${lit}}`).lossyNumbers).toBe(true);
    }
  });

  test("lossy numbers are fine when no re-serialising is needed", () => {
    const b = '{"id":12345678901234567890,"n":1}';
    const l = '{"id":12345678901234567890,"n":2}';
    // remote unchanged: local text returned as is
    expect(mergeJson(b, l, b)).toEqual({ clean: true, text: l, clashes: [] });
    // local unchanged: remote text returned as is
    const r = '{"id":12345678901234567890,"n":3.0}';
    expect(mergeJson(b, b, r)).toEqual({ clean: true, text: r, clashes: [] });
    // merged equals local
    expect(mergeJson(b, l, '{"id":12345678901234567890,"n":1}\n').clean).toBe(true);
  });

  test("numbers inside strings are ignored", () => {
    const m = mergeJson('{"s":"1.0 and 1e5","a":1}', '{"s":"1.0 and 1e5","a":2}', '{"s":"1.0 and 1e5","a":1,"b":1}');
    expect(m.clean).toBe(true);
    expect(m.lossyNumbers).toBeUndefined();
  });

  test("safe numbers still re-serialise", () => {
    const m = mergeJson('{"a":1.5,"b":-2,"c":1e21}'.replace("1e21", "1"), '{"a":1.5,"b":-3,"c":1}', '{"a":1.5,"b":-2,"c":1,"d":0.25}');
    expect(m.clean).toBe(true);
  });

  test("integer-like keys: re-serialising could reorder, so not clean", () => {
    const b = '{"b":1,"2":"x","1":"y"}';
    const l = '{"b":2,"2":"x","1":"y"}';
    const r = '{"b":1,"2":"x","1":"y","c":1}';
    const m = mergeJson(b, l, r);
    expect(m.clean).toBe(false);
    expect(m.reorderedKeys).toBe(true);
    expect(m.clashes).toEqual([]);
    expect(m.text).toBe(l);
    // nested
    expect(mergeJson('{"o":{"10":1,"a":1}}', '{"o":{"10":1,"a":2}}', '{"o":{"10":1,"a":1},"z":1}').reorderedKeys).toBe(true);
    // not index-like: fine
    expect(mergeJson('{"a":1,"01":1}', '{"a":2,"01":1}', '{"a":1,"01":1,"z":1}').clean).toBe(true);
  });
});

const seed = process.env.CI ? 20260102 : Math.floor(Math.random() * 2 ** 31);
const key = fc.constantFrom("a", "b", "c", "d", "e");
const val: fc.Arbitrary<unknown> = fc.oneof(fc.integer({ min: 0, max: 2 }), fc.constant("s"), fc.constant(null), fc.constant([1]), fc.dictionary(key, fc.integer({ min: 0, max: 2 })));
const doc = fc.dictionary(key, val);

describe("mergeJson properties", () => {
  test("identities, symmetry of cleanliness, key-level model", () => {
    try {
      fc.assert(
        fc.property(doc, doc, doc, (b, l, r) => {
          const B = j(b), L = j(l), R = j(r);
          const m = mergeJson(B, L, R);
          const m2 = mergeJson(B, R, L);
          expect(m.clean).toBe(m2.clean);
          expect(JSON.parse(m.text)).toBeDefined();
          expect(mergeJson(B, L, L).clean).toBe(true);
          expect(JSON.parse(mergeJson(B, B, R).text)).toEqual(r);
          expect(JSON.parse(mergeJson(B, L, B).text)).toEqual(l);
          expect(mergeJson(B, L, R)).toEqual(m);
          // Flat model: a top-level key that is not an object value merges by the three-way rule.
          const merged = JSON.parse(m.text) as Record<string, unknown>;
          for (const k of ["a", "b", "c", "d", "e"]) {
            const bv = b[k], lv = l[k], rv = r[k];
            const isObj = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
            if (isObj(lv) && isObj(rv)) continue;
            const canon = (x: unknown): string => JSON.stringify(x, (_k, v: unknown) => (isObj(v) ? Object.fromEntries(Object.entries(v as object).sort()) : v));
            const eq = (x: unknown, y: unknown) => canon(x) === canon(y);
            if (eq(lv, bv) && !eq(rv, bv)) expect(merged[k]).toEqual(rv);
            else if (eq(rv, bv) && !eq(lv, bv)) expect(merged[k]).toEqual(lv);
            else if (eq(lv, rv)) expect(merged[k]).toEqual(lv);
            else if (lv === undefined) expect(merged[k]).toEqual(rv);
            else expect(merged[k]).toEqual(lv);
          }
        }),
        { seed, numRuns: 2000 },
      );
    } catch (e) {
      console.error(`fast-check seed for json properties: ${seed}`);
      throw e;
    }
  });
});
