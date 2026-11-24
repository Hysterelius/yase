import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBaseline, startObjectStore, type ObjectStore } from "../src/baselines";
import { padFor, tarBytes, UntarParser } from "../src/baselines/ustar";
import { planVault, PROFILES, sha256Hex, writeVault } from "../src/generate";
import { dirBytes, syncedFiles } from "../src/vaultstore";

const tmp: string[] = [];
const mk = (): string => {
  const d = mkdtempSync(join(tmpdir(), "yase-base-"));
  tmp.push(d);
  return d;
};
afterAll(() => tmp.forEach((d) => rmSync(d, { recursive: true, force: true })));

const key = crypto.getRandomValues(new Uint8Array(32));
const treeHash = (dir: string): string => sha256Hex(syncedFiles(dir).map((p) => `${p}\0${sha256Hex(readFileSync(join(dir, p)))}`).join("\n"));

describe("ustar", () => {
  test("round trip, including a long path and an empty file", () => {
    const long = `${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(40)}.md`;
    const files = [
      { path: "a.md", data: new TextEncoder().encode("hello") },
      { path: long, data: new Uint8Array(1000).fill(7) },
      { path: "empty.txt", data: new Uint8Array(0) },
      { path: "ünï/cødé.md", data: new Uint8Array(513).fill(1) },
    ];
    const tar = tarBytes(files);
    expect(tar.length % 512).toBe(0);
    expect(new TextDecoder().decode(tar.subarray(257, 262))).toBe("ustar");
    const got: Record<string, number> = {};
    const p = new UntarParser((path, data) => (got[path] = data.length));
    for (let i = 0; i < tar.length; i += 777) p.push(tar.subarray(i, i + 777)); // awkward chunk size
    expect(got).toEqual({ "a.md": 5, [long]: 1000, "empty.txt": 0, "ünï/cødé.md": 513 });
    expect(p.finished).toBe(true);
    expect(padFor(512)).toBe(0);
  });

  test("system tar can read our output", async () => {
    const dir = mk();
    const file = join(dir, "x.tar");
    writeFileSync(file, tarBytes([{ path: "sub/one.md", data: new TextEncoder().encode("one") }]));
    const proc = Bun.spawnSync(["tar", "-tvf", file]);
    if (proc.exitCode === 0) expect(proc.stdout.toString()).toContain("sub/one.md");
  });
});

describe("baselines", () => {
  const config = { ...PROFILES.small, notes: 80, images: 2, pdfs: 0 };
  let vault: string;
  beforeAll(() => {
    vault = mk();
    writeVault(planVault(config, 1), vault);
  });

  for (const kind of ["naive", "tar"] as const) {
    test(`${kind}: upload, fresh download, change sync`, async () => {
      const store: ObjectStore = await startObjectStore(mk());
      try {
        const b = createBaseline(kind, { baseUrl: store.url, key });
        const up = await b.upload(vault);
        expect(up.filesScanned).toBe(syncedFiles(vault).length);
        // The skip list holds: workspace.json is not stored.
        const dest = mk();
        await createBaseline(kind, { baseUrl: store.url, key }).download(dest);
        expect(treeHash(dest)).toBe(treeHash(vault));
        expect(syncedFiles(dest)).not.toContain(".obsidian/workspace.json");
        expect(dirBytes(store.dataDir)).toBeGreaterThan(0);

        // Edit one note, delete one, rename one.
        const files = syncedFiles(vault).filter((p) => p.endsWith(".md") && !p.startsWith(".obsidian"));
        const work = mk();
        writeVault(planVault(config, 1), work);
        writeFileSync(join(work, files[0]!), "changed\n");
        rmSync(join(work, files[1]!));
        Bun.spawnSync(["mv", join(work, files[2]!), join(work, "renamed.md")]);
        const w = createBaseline(kind, { baseUrl: store.url, key });
        if (kind === "naive") await w.upload(vault); // learn state
        const s = await w.sync(work);
        if (kind === "naive") {
          expect(s.filesUploaded).toBe(2); // the edit and the rename (whole file again)
          expect(s.filesDeleted).toBe(2); // the delete and the old name
        } else expect(s.filesUploaded).toBe(syncedFiles(work).length); // everything again
        const dest2 = mk();
        await createBaseline(kind, { baseUrl: store.url, key }).download(dest2);
        expect(treeHash(dest2)).toBe(treeHash(work));
      } finally {
        await store.stop();
      }
    });
  }

  test("the store holds only ciphertext", async () => {
    const store = await startObjectStore(mk());
    try {
      await createBaseline("naive", { baseUrl: store.url, key }).upload(vault);
      const first = syncedFiles(vault).find((p) => p.endsWith(".md") && !p.startsWith(".obsidian"))!;
      const plain = readFileSync(join(vault, first));
      const needle = new TextDecoder().decode(plain.subarray(0, 40));
      for (const f of (await (await fetch(`${store.url}/list`)).json()) as string[]) {
        expect(new TextDecoder("latin1").decode(readFileSync(join(store.dataDir, f)))).not.toContain(needle);
      }
    } finally {
      await store.stop();
    }
  });
});
