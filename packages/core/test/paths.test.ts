import fc from "fast-check";
import { expect, test } from "bun:test";
import {
  conflictName,
  findCaseCollisions,
  findFileFolderCollisions,
  isConflictCopy,
  isSafePath,
  isSkipped,
  isWindowsIllegal,
  normalizePath,
  splitPath,
  windowsNameProblem,
} from "../src";
import { fcParams } from "./helpers";

test("NFC: composed and decomposed spellings become one path", () => {
  const composed = "café/é.md";
  const decomposed = "café/é.md";
  expect(composed).not.toBe(decomposed);
  expect(normalizePath(decomposed)).toBe(composed);
  expect(normalizePath(composed)).toBe(composed);
  expect(isSafePath(decomposed)).toBe(false);
  expect(isSafePath(composed)).toBe(true);
  expect(findCaseCollisions([composed, decomposed])).toEqual([]); // same path after NFC, not a collision
  fc.assert(fc.property(fc.string(), (s) => normalizePath(normalizePath(s)) === normalizePath(s)), fcParams());
});

test("safe paths", () => {
  for (const ok of ["a", "a/b.md", ".obsidian/app.json", "a b/c.md", "...", "a/.../b"]) expect(isSafePath(ok)).toBe(true);
  for (const bad of ["", "/a", "a//b", "a/", "./a", "a/./b", "../a", "a/../b", "a\0b"]) expect(isSafePath(bad)).toBe(false);
});

test("skip list: skipped", () => {
  const skipped = [
    ".obsidian/plugins/yase/data.json",
    ".obsidian/plugins/yase/state/base.json",
    ".obsidian/workspace.json",
    ".obsidian/workspace-mobile.json",
    ".git/config",
    ".git/objects/ab/cdef",
    "sub/.git/HEAD",
    ".trash/old.md",
    ".trash/yase/2026-11-24/a.md",
    ".DS_Store",
    "Notes/.DS_Store",
    "Thumbs.db",
    "pics/thumbs.db",
    "desktop.ini",
    "Notes/Desktop.ini",
    "scratch.tmp",
    "a/b/c.TMP",
    "~$report.docx",
    "a/~$lock",
    "note.md.yase-tmp",
    "x/.obsidian.yase-tmp",
  ];
  for (const p of skipped) expect(isSkipped(p)).toBe(true);
});

test("skip list: everything else syncs, dotfiles and .obsidian included", () => {
  const kept = [
    ".obsidian/app.json",
    ".obsidian/appearance.json",
    ".obsidian/core-plugins.json",
    ".obsidian/plugins/other/data.json",
    ".obsidian/plugins/other/main.js",
    ".obsidian/plugins/yase-helper/data.json", // prefix of the skipped folder name, but a different folder
    ".obsidian/plugins/yase.json",
    ".obsidian/snippets/x.css",
    ".obsidian/themes/Minimal/theme.css",
    ".obsidian/workspace.json.bak",
    ".obsidian/workspaces.json",
    "sub/.obsidian/workspace.json", // only the vault's own .obsidian is special
    ".gitignore",
    ".github/workflows/ci.yml",
    "notes/.git-notes.md",
    ".trashcan/a.md",
    "sub/.trash/a.md",
    ".env",
    "a.md",
    "tmp.md",
    "Notes/attachments.tmpl",
    "~notes.md",
    "$~x.md",
    "yase-tmp.md",
  ];
  for (const p of kept) expect([p, isSkipped(p)]).toEqual([p, false]);
});

test("skip list is decided on the NFC form", () => {
  expect(isSkipped("a/é.md")).toBe(false);
  expect(isSkipped(".obsidian/plugins/yase/x")).toBe(true);
});

test("case collisions", () => {
  expect(findCaseCollisions(["a.md", "b.md"])).toEqual([]);
  expect(findCaseCollisions(["Note.md", "note.md", "NOTE.MD", "other.md"])).toEqual([["NOTE.MD", "Note.md", "note.md"]]);
  expect(findCaseCollisions(["A/x.md", "a/x.md", "q.md", "Q.md"])).toEqual([
    ["A/x.md", "a/x.md"],
    ["Q.md", "q.md"],
  ]);
  expect(findCaseCollisions(["a.md", "a.md"])).toEqual([]); // the same path twice is not a collision
  expect(findCaseCollisions(["É.md", "é.md"])).toEqual([["É.md", "é.md"]]);
  expect(findCaseCollisions([])).toEqual([]);
});

test("property: collision groups are order independent and cover every case-insensitive duplicate", () => {
  fc.assert(
    fc.property(fc.array(fc.constantFrom("a.md", "A.md", "b/C.md", "b/c.md", "B/c.md", "d"), { maxLength: 12 }), (paths) => {
      const g1 = findCaseCollisions(paths);
      const g2 = findCaseCollisions([...paths].reverse());
      expect(g2).toEqual(g1);
      const grouped = new Set(g1.flat());
      const distinct = new Set(paths);
      for (const p of distinct) {
        const clash = [...distinct].some((q) => q !== p && q.toLowerCase() === p.toLowerCase());
        expect(grouped.has(p)).toBe(clash);
      }
    }),
    fcParams(),
  );
});

test("Windows: forbidden characters", () => {
  for (const ch of ["<", ">", ":", '"', "|", "?", "*", "\\"]) {
    expect(windowsNameProblem(`a${ch}b.md`)).toEqual({ segment: `a${ch}b.md`, problem: "illegal-character" });
    expect(windowsNameProblem(`dir/a${ch}b/c.md`)?.problem).toBe("illegal-character");
  }
  expect(isWindowsIllegal("Meeting: notes.md")).toBe(true);
});

test("Windows: control characters", () => {
  for (let c = 0; c < 32; c++) expect(windowsNameProblem(`a${String.fromCharCode(c)}b`)?.problem).toBe("control-character");
  expect(windowsNameProblem("a\u007fb")?.problem).toBe("control-character");
});

test("Windows: trailing dot or space, in the file name or a folder name", () => {
  expect(windowsNameProblem("note.")?.problem).toBe("trailing-dot-or-space");
  expect(windowsNameProblem("note ")?.problem).toBe("trailing-dot-or-space");
  expect(windowsNameProblem("folder./note.md")).toEqual({ segment: "folder.", problem: "trailing-dot-or-space" });
  expect(windowsNameProblem("folder /note.md")?.problem).toBe("trailing-dot-or-space");
  expect(windowsNameProblem("note..")?.problem).toBe("trailing-dot-or-space");
});

test("Windows: reserved names with or without extension, any case, any folder", () => {
  const names = ["CON", "PRN", "AUX", "NUL", ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`), ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`)];
  for (const n of names) {
    for (const v of [n, n.toLowerCase(), n[0] + n.slice(1).toLowerCase(), `${n}.md`, `${n}.tar.gz`, `${n}.`]) {
      expect(isWindowsIllegal(v)).toBe(true);
      expect(isWindowsIllegal(`dir/${v}`)).toBe(true);
      expect(isWindowsIllegal(`${v}/inside.md`)).toBe(true);
    }
  }
  expect(windowsNameProblem("con.md")?.problem).toBe("reserved-name");
});

test("Windows: names that are fine", () => {
  for (const ok of ["a.md", "CONSOLE.md", "COM0.md", "COM10", "LPT0", "my.con", "x.con.md", "NUL_note.md", "a b.md", ".gitignore", ".obsidian/app.json", "Daily/2026-11-24.md", "café.md", "a-b_c (1).md", "...hidden", "COMx"]) {
    expect([ok, windowsNameProblem(ok)]).toEqual([ok, null]);
  }
});

const d = new Date(2026, 10, 24, 15, 30); // local time, so the test does not depend on the time zone

test("conflict names: extension, folders, dotfiles, no extension", () => {
  const o = { date: d, device: "ipad" };
  expect(conflictName("Note.md", o)).toBe("Note (conflict 2026-11-24 1530 ipad).md");
  expect(conflictName("Daily/2026-11-24.md", o)).toBe("Daily/2026-11-24 (conflict 2026-11-24 1530 ipad).md");
  expect(conflictName("a.b.c.md", o)).toBe("a.b.c (conflict 2026-11-24 1530 ipad).md");
  expect(conflictName(".gitignore", o)).toBe(".gitignore (conflict 2026-11-24 1530 ipad)");
  expect(conflictName(".obsidian/app.json", o)).toBe(".obsidian/app (conflict 2026-11-24 1530 ipad).json");
  expect(conflictName(".eslintrc.json", o)).toBe(".eslintrc (conflict 2026-11-24 1530 ipad).json");
  expect(conflictName("LICENSE", o)).toBe("LICENSE (conflict 2026-11-24 1530 ipad)");
  expect(conflictName("dir.d/README", o)).toBe("dir.d/README (conflict 2026-11-24 1530 ipad)");
  expect(conflictName("odd.", o)).toBe("odd. (conflict 2026-11-24 1530 ipad)");
  expect(conflictName("café.md", o)).toBe("café (conflict 2026-11-24 1530 ipad).md");
});

test("conflict names: zero padding and device cleaning", () => {
  expect(conflictName("a.md", { date: new Date(2026, 0, 5, 7, 4), device: "Pixel 8" })).toBe("a (conflict 2026-01-05 0704 Pixel 8).md");
  expect(conflictName("a.md", { date: d, device: "my/dev:ice" })).toBe("a (conflict 2026-11-24 1530 my-dev-ice).md");
  expect(conflictName("a.md", { date: d, device: "  " })).toBe("a (conflict 2026-11-24 1530 device).md");
  expect(isWindowsIllegal(conflictName("a.md", { date: d, device: 'x<>:"|?*\\/y' }))).toBe(false);
});

test("conflict names: made unique when taken", () => {
  const taken = new Set(["a (conflict 2026-11-24 1530 ipad).md", "a (conflict 2026-11-24 1530 ipad 2).md"]);
  const name = conflictName("a.md", { date: d, device: "ipad", taken: (p) => taken.has(p) });
  expect(name).toBe("a (conflict 2026-11-24 1530 ipad 3).md");
  expect(conflictName("a.md", { date: d, device: "ipad", taken: () => false })).toBe("a (conflict 2026-11-24 1530 ipad).md");
});

test("conflict copies are recognised, and are not skipped", () => {
  const name = conflictName("Note.md", { date: d, device: "ipad" });
  expect(isConflictCopy(name)).toBe(true);
  expect(isConflictCopy(conflictName(".gitignore", { date: d, device: "pc" }))).toBe(true);
  expect(isConflictCopy(conflictName("a.md", { date: d, device: "ipad", taken: (p) => !p.includes(" 2)") }))).toBe(true);
  expect(isConflictCopy("Note.md")).toBe(false);
  expect(isConflictCopy("Note (conflict).md")).toBe(false);
  expect(isSkipped(name)).toBe(false);
});

test("property: conflict names keep dir and extension, are NFC and never equal the original", () => {
  fc.assert(
    fc.property(
      fc.array(fc.stringMatching(/^[a-zA-Z0-9 ._-]{0,7}[a-zA-Z0-9_-]$/), { minLength: 1, maxLength: 3 }),
      fc.stringMatching(/^[a-z]{1,6}$/),
      (parts, device) => {
        const path = normalizePath(parts.join("/"));
        const out = conflictName(path, { date: d, device });
        const a = splitPath(path);
        const b = splitPath(out);
        expect(b.dir).toBe(a.dir);
        expect(b.ext).toBe(a.ext);
        expect(out).not.toBe(path);
        expect(out.startsWith(a.dir + a.stem + " (conflict ")).toBe(true);
        expect(out).toBe(out.normalize("NFC"));
      },
    ),
    fcParams(),
  );
});

test("file vs folder collisions", () => {
  expect(findFileFolderCollisions(["Notes", "notes/x.md"])).toEqual([{ file: "Notes", folder: "notes" }]);
  expect(findFileFolderCollisions(["a/Docs", "A/docs/y.md", "A/docs/z/w.md"])).toEqual([{ file: "a/Docs", folder: "A/docs" }]);
  expect(findFileFolderCollisions(["Notes", "Notes/x.md"])).toEqual([{ file: "Notes", folder: "Notes" }]); // clashes everywhere
  // Folder case alone is fine, and so are different names.
  expect(findFileFolderCollisions(["notes/a.md", "Notes/b.md"])).toEqual([]);
  expect(findFileFolderCollisions(["Notes/a.md", "notes.md"])).toEqual([]);
  expect(findFileFolderCollisions(["a.md", "b/a.md"])).toEqual([]);
  expect(findFileFolderCollisions([])).toEqual([]);
  // Only a file counts: a nested file named like its parent folder is not a clash.
  expect(findFileFolderCollisions(["notes/notes", "other.md"])).toEqual([]);
});
