import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsError } from "@yase/core";
import { FileStateStore, NodeFs } from "../../src/nodefs";

const dirs: string[] = [];
const tmp = () => dirs[dirs.push(mkdtempSync(join(tmpdir(), "yase-nodefs-"))) - 1]!;
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const enc = (s: string) => new TextEncoder().encode(s);

test("list is recursive, includes dotfiles, hides .yase and symlinks, sorts", async () => {
  const root = tmp();
  const fs = new NodeFs(root);
  await fs.write("b.md", enc("b"));
  await fs.write(".obsidian/app.json", enc("{}"));
  await fs.write("deep/er/c.md", enc("c"));
  mkdirSync(join(root, ".yase"));
  writeFileSync(join(root, ".yase", "token"), "secret");
  symlinkSync(join(root, "b.md"), join(root, "link.md"));
  expect(await fs.list()).toEqual([".obsidian/app.json", "b.md", "deep/er/c.md"]);
  await expect(fs.read(".yase/token")).rejects.toBeInstanceOf(FsError);
});

test("write is atomic: a crash between the temp file and the rename leaves the old file", async () => {
  const root = tmp();
  let boom = false;
  const fs = new NodeFs(root, {
    beforeRename: () => {
      if (boom) throw new Error("killed");
    },
  });
  await fs.write("n.md", enc("old"));
  boom = true;
  await expect(fs.write("n.md", enc("new content that is longer"))).rejects.toThrow("killed");
  expect(readFileSync(join(root, "n.md"), "utf8")).toBe("old");
  // The leftover temp file is not listed (the fixed skip list covers *.yase-tmp).
  expect(readdirSync(root).some((f) => f.endsWith(".yase-tmp"))).toBe(true);
  expect(await fs.list()).toEqual(["n.md"]);
});

test("a real process killed between the temp write and the rename leaves the old file", async () => {
  const root = tmp();
  await new NodeFs(root).write("n.md", enc("old"));
  const p = Bun.spawn(["bun", join(import.meta.dir, "nodefs-child.ts"), root], { stdout: "pipe", stderr: "pipe" });
  const code = await p.exited;
  expect(code).toBe(9);
  expect(readFileSync(join(root, "n.md"), "utf8")).toBe("old");
  expect(readdirSync(root).filter((f) => f.endsWith(".yase-tmp")).length).toBe(1);
});

test("write creates folders; remove prunes empty ones; rename overwrites", async () => {
  const root = tmp();
  const fs = new NodeFs(root);
  await fs.write("a/b/c.md", enc("c"));
  await fs.write("x.md", enc("x"));
  await fs.rename("x.md", "a/b/c.md");
  expect(readFileSync(join(root, "a/b/c.md"), "utf8")).toBe("x");
  await fs.remove("a/b/c.md");
  expect(existsSync(join(root, "a"))).toBe(false);
  await fs.remove("a/b/c.md"); // already gone: fine
  expect(await fs.stat("nope.md")).toBeNull();
});

test("a file where a folder is needed is an FsError", async () => {
  const root = tmp();
  const fs = new NodeFs(root);
  await fs.write("dup", enc("file"));
  await expect(fs.write("dup/inner.md", enc("x"))).rejects.toBeInstanceOf(FsError);
  await fs.write("dir/inner.md", enc("x"));
  await expect(fs.write("dir", enc("x"))).rejects.toBeInstanceOf(FsError);
});

test("paths cannot leave the root", async () => {
  const fs = new NodeFs(tmp());
  await expect(fs.write("../evil.md", enc("x"))).rejects.toBeInstanceOf(FsError);
  await expect(fs.read("/etc/passwd")).rejects.toBeInstanceOf(FsError);
});

test("state store: atomic JSON, mode 600, missing is null", async () => {
  const root = tmp();
  const s = new FileStateStore(join(root, ".yase"));
  expect(await s.read("base")).toBeNull();
  await s.write("base", { v: 1, x: [1, 2] });
  expect(await s.read("base")).toEqual({ v: 1, x: [1, 2] });
  expect(Bun.file(join(root, ".yase", "base.json")).size).toBeGreaterThan(0);
  const { statSync } = await import("node:fs");
  expect(statSync(join(root, ".yase", "base.json")).mode & 0o777).toBe(0o600);
  await s.delete("base");
  await s.delete("base");
  expect(await s.read("base")).toBeNull();
});

test("case detection returns a boolean without leaving files behind", () => {
  const root = tmp();
  const fs = new NodeFs(root);
  expect(typeof fs.caseInsensitive).toBe("boolean");
  expect(readdirSync(root)).toEqual([]);
});
