import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyRandomEdits } from "../src/edits";
import { ensureVault, hashEntries, manifestHash, planVault, PROFILES, readAll, sha256Hex, writeVault, type VaultConfig } from "../src/generate";
import { Rng } from "../src/rng";
import { MemStore } from "../src/vaultstore";

const tiny: VaultConfig = { ...PROFILES.small, notes: 200, images: 4, pdfs: 1, pdfBytes: 300_000 };
const tmp: string[] = [];
const mk = (): string => {
  const d = mkdtempSync(join(tmpdir(), "yase-gen-"));
  tmp.push(d);
  return d;
};
afterAll(() => tmp.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("rng", () => {
  test("same seed, same stream; different seed, different stream", () => {
    const a = new Rng(5);
    const b = new Rng(5);
    const c = new Rng(6);
    const xs = Array.from({ length: 20 }, () => a.next());
    expect(Array.from({ length: 20 }, () => b.next())).toEqual(xs);
    expect(Array.from({ length: 20 }, () => c.next())).not.toEqual(xs);
  });
});

describe("generator", () => {
  test("same seed gives the same hash", () => {
    expect(hashEntries(planVault(tiny, 7)).hash).toBe(hashEntries(planVault(tiny, 7)).hash);
  });

  test("different seed gives a different hash", () => {
    expect(hashEntries(planVault(tiny, 7)).hash).not.toBe(hashEntries(planVault(tiny, 8)).hash);
  });

  test("golden hash: output does not drift (bump GENERATOR_VERSION and update when you change the generator)", () => {
    expect(hashEntries(planVault({ ...tiny, pdfs: 0, images: 2 }, 1)).hash).toBe(GOLDEN);
  });

  test("writing to disk gives the same hash as the in-memory listing", () => {
    const dir = mk();
    const w = writeVault(planVault(tiny, 3), dir);
    expect(w.hash).toBe(hashEntries(planVault(tiny, 3)).hash);
    expect(sha256Hex(readFileSync(join(dir, w.files[0]!.path)))).toBe(w.files[0]!.sha256);
  });

  test("note sizes: median near 3 KB, long tail, capped", () => {
    const entries = planVault({ ...tiny, notes: 2000, images: 0, pdfs: 0 }, 11).filter((e) => e.kind === "note");
    expect(entries.length).toBe(2000);
    const sizes = entries.map((e) => e.read().length).sort((a, b) => a - b);
    const median = sizes[1000]!;
    expect(median).toBeGreaterThan(2400);
    expect(median).toBeLessThan(4200);
    expect(sizes[1900]!).toBeGreaterThan(median * 3);
    expect(sizes[sizes.length - 1]!).toBeLessThan(260_000);
  });

  test("notes have headings, tasks, frontmatter and links that resolve", () => {
    const files = readAll(planVault({ ...tiny, notes: 300, images: 0, pdfs: 0 }, 2));
    const names = new Set([...files.keys()].filter((p) => p.endsWith(".md")).map((p) => p.slice(p.lastIndexOf("/") + 1, -3)));
    const text = [...files].filter(([p]) => p.endsWith(".md")).map(([, b]) => new TextDecoder().decode(b));
    expect(text.some((t) => t.startsWith("---\n"))).toBe(true);
    expect(text.some((t) => t.includes("\n- [ ] "))).toBe(true);
    expect(text.every((t) => t.includes("# "))).toBe(true);
    let links = 0;
    let resolved = 0;
    for (const t of text) {
      for (const m of t.matchAll(/\[\[([^\]|#]+)/g)) {
        links++;
        if (names.has(m[1]!)) resolved++;
      }
    }
    expect(links).toBeGreaterThan(300);
    expect(resolved).toBeGreaterThan(links * 0.8);
    expect([...files.keys()].some((p) => p.split("/").length >= 4)).toBe(true);
  });

  test("images and pdfs: size range, headers", () => {
    const files = planVault({ ...tiny, images: 12 }, 4);
    const imgs = files.filter((e) => e.kind === "image");
    expect(imgs.length).toBe(12);
    for (const e of imgs) {
      const b = e.read();
      expect(b.length).toBeGreaterThanOrEqual(100 * 1024);
      expect(b.length).toBeLessThanOrEqual(5 * 1024 * 1024);
      if (e.path.endsWith(".png")) expect(Array.from(b.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
      else expect(Array.from(b.subarray(0, 3))).toEqual([0xff, 0xd8, 0xff]);
    }
    const pdf = files.find((e) => e.kind === "pdf")!.read();
    expect(pdf.length).toBe(300_000);
    expect(new TextDecoder().decode(pdf.subarray(0, 8))).toBe("%PDF-1.7");
  });

  test("pdf counts per profile", () => {
    expect([PROFILES.small.pdfs, PROFILES.medium.pdfs, PROFILES.large.pdfs]).toEqual([0, 1, 3]);
    expect([PROFILES.small.notes, PROFILES.medium.notes, PROFILES.large.notes]).toEqual([500, 5000, 20000]);
    expect([PROFILES.small.images, PROFILES.medium.images, PROFILES.large.images]).toEqual([20, 200, 1000]);
  });

  test(".obsidian is present and includes workspace.json", () => {
    const paths = planVault(tiny, 1).map((e) => e.path);
    for (const p of [".obsidian/app.json", ".obsidian/appearance.json", ".obsidian/hotkeys.json", ".obsidian/community-plugins.json", ".obsidian/workspace.json"]) expect(paths).toContain(p);
    expect(paths.filter((p) => p.startsWith(".obsidian/plugins/") && p.endsWith("manifest.json")).length).toBeGreaterThanOrEqual(2);
    expect(paths.filter((p) => p.startsWith(".obsidian/snippets/") && p.endsWith(".css")).length).toBeGreaterThanOrEqual(2);
  });
});

describe("cache", () => {
  test("reuses a cached vault and rebuilds a damaged one", () => {
    const root = mk();
    const opts = { profile: "small" as const, seed: 9, root, config: { notes: 30, images: 1, pdfs: 0 } };
    const a = ensureVault(opts);
    expect(a.reused).toBe(false);
    const b = ensureVault(opts);
    expect(b.reused).toBe(true);
    expect(b.manifest.hash).toBe(a.manifest.hash);
    expect(manifestHash(b.manifest.files)).toBe(b.manifest.hash);
    truncateSync(join(a.vaultDir, a.manifest.files[0]!.path), 0);
    const c = ensureVault(opts);
    expect(c.reused).toBe(false);
    expect(c.manifest.hash).toBe(a.manifest.hash);
    expect(ensureVault({ ...opts, config: { notes: 31, images: 1, pdfs: 0 } }).reused).toBe(false);
  });
});

describe("edits", () => {
  const base = (): MemStore => new MemStore(readAll(planVault({ ...tiny, notes: 60, images: 2, pdfs: 0 }, 5)));
  const digest = (s: MemStore): string => manifestHash(s.list().map((p) => ({ path: p, size: s.read(p).length, sha256: sha256Hex(s.read(p)) })));

  test("seeded edits are repeatable and change the vault", () => {
    const a = base();
    const b = base();
    const before = digest(a);
    const logA = applyRandomEdits(a, 100, 42, { imageMinBytes: 1000, imageMaxBytes: 5000 });
    const logB = applyRandomEdits(b, 100, 42, { imageMinBytes: 1000, imageMaxBytes: 5000 });
    expect(logA).toEqual(logB);
    expect(digest(a)).toBe(digest(b));
    expect(digest(a)).not.toBe(before);
    const kinds = new Set(logA.map((l) => l.op));
    expect(kinds).toEqual(new Set(["edit", "add-image", "rename", "delete"]));
    const c = base();
    applyRandomEdits(c, 100, 43, { imageMinBytes: 1000, imageMaxBytes: 5000 });
    expect(digest(c)).not.toBe(digest(a));
  });
});

// Recorded from the generator. Update it with GENERATOR_VERSION when the output changes on purpose.
const GOLDEN = "cf46f77491945231168d75a0d2b075590913ef6aeef5f730e6e2d47c3a6eaff2";
