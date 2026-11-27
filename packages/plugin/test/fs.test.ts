import { describe, expect, test } from "bun:test";
import { FsError } from "@yase/core";
import { AdapterStateStore, VaultFs, atomicWrite } from "../src/fs";
import { AdapterFault, Crash, FakeAdapter } from "./fake-adapter";

const enc = (s: string) => new TextEncoder().encode(s);
const make = (a = new FakeAdapter(), now = () => 0) => new VaultFs(a, { caseInsensitive: false, windowsNames: false, hidden: [".obsidian/plugins/yase"], now });

describe("VaultFs", () => {
  test("lists every file recursively, dotfiles and .obsidian included", async () => {
    const a = new FakeAdapter();
    a.put("a.md", "a");
    a.put(".obsidian/app.json", "{}");
    a.put(".hidden/x.txt", "x");
    a.put("d/e/f.md", "f");
    a.put(".trash/yase/2026-01-01/old.md", "old");
    a.put(".obsidian/plugins/yase/state/base.json", "{}");
    a.put(".git/HEAD", "ref");
    expect(await make(a).list()).toEqual([".hidden/x.txt", ".obsidian/app.json", ".trash/yase/2026-01-01/old.md", "a.md", "d/e/f.md"]);
  });

  test("write creates folders, overwrites, and reads back", async () => {
    const a = new FakeAdapter();
    const fs = make(a);
    await fs.write("x/y/z.md", enc("one"));
    await fs.write("x/y/z.md", enc("two"));
    expect(new TextDecoder().decode(await fs.read("x/y/z.md"))).toBe("two");
    expect((await fs.stat("x/y/z.md"))?.size).toBe(3);
    expect([...a.files.keys()].filter((p) => p.endsWith(".yase-tmp"))).toEqual([]);
  });

  test("write under a file is a path error", async () => {
    const a = new FakeAdapter();
    a.put("x", "file");
    await expect(make(a).write("x/y.md", enc("n"))).rejects.toBeInstanceOf(FsError);
  });

  test("rename overwrites the target, remove drops empty folders", async () => {
    const a = new FakeAdapter();
    a.put("a/one.md", "1");
    a.put("b/two.md", "2");
    const fs = make(a);
    await fs.rename("a/one.md", "b/two.md");
    expect(a.text("b/two.md")).toBe("1");
    expect(a.folders.has("a")).toBe(true);
    await fs.remove("b/two.md");
    expect(a.folders.has("b")).toBe(false);
    await fs.remove("b/two.md"); // gone already: fine
  });

  test("rejects bad paths", async () => {
    const fs = make();
    for (const p of ["", "/abs", "a/../b", "a//b", "a\\b"]) await expect(fs.stat(p)).rejects.toBeInstanceOf(FsError);
  });

  test("a crash at any step of a write leaves the old or the new content, never a torn or missing file", async () => {
    for (const existed of [true, false]) {
      for (let at = 0; ; at++) {
        const a = new FakeAdapter();
        if (existed) a.put("n/note.md", "old content");
        a.fault = new AdapterFault(at);
        let crashed = false;
        try {
          await atomicWrite(a, "n/note.md", enc("new content!"));
        } catch (e) {
          if (!(e instanceof Crash)) throw e;
          crashed = true;
        }
        a.fault = null;
        const listed = await make(a, () => 0).list();
        const got = a.files.has("n/note.md") ? a.text("n/note.md") : null;
        if (existed) expect(["old content", "new content!"]).toContain(got!);
        else expect([null, "new content!"]).toContain(got);
        expect(listed.every((p) => !p.endsWith(".yase-tmp"))).toBe(true);
        if (!crashed) break;
      }
    }
  });

  test("old temp files are removed, fresh ones kept", async () => {
    const a = new FakeAdapter();
    a.put("a.md.x1.yase-tmp", "half");
    a.put("a.md", "a");
    let now = 0;
    const fs = make(a, () => now);
    await fs.list();
    expect(a.files.has("a.md.x1.yase-tmp")).toBe(true);
    now = a.tick + 11 * 60_000;
    await fs.list();
    expect(a.files.has("a.md.x1.yase-tmp")).toBe(false);
  });
});

describe("AdapterStateStore", () => {
  test("round trip, delete, and recovery of an interrupted write", async () => {
    const a = new FakeAdapter();
    const s = new AdapterStateStore(a, ".obsidian/plugins/yase/state");
    expect(await s.read("base")).toBeNull();
    await s.write("base", { v: 1, n: 1 });
    expect(await s.read("base")).toEqual({ v: 1, n: 1 });
    for (let at = 0; at < 8; at++) {
      a.fault = new AdapterFault(at);
      try {
        await s.write("base", { v: 1, n: 2 });
      } catch {}
      a.fault = null;
      expect([1, 2]).toContain(((await s.read("base")) as { n: number }).n);
    }
    await s.delete("base");
    await s.delete("base");
    expect(await s.read("base")).toBeNull();
  });
});
