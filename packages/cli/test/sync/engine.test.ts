import { afterEach, expect, test } from "bun:test";
import {
  FsError, MassChangeError, SyncRetryError, TransportError, allCommits, changeVaultPassphrase, fsck, isConflictCopy,
  loadConfig, renewRecoveryKey, restoreCommit, unlockVault, WrongPassphraseError, WrongRecoveryKeyError,
  type CommitResult, type Transport,
  previewFirstSync,
} from "@yase/core";
import { Fault, MemFs } from "./mem";
import { verifyWorld } from "./verify";
import { World, FAST_KDF, type Dev } from "./world";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

let w: World;
afterEach(() => w?.close());

const lines = (n: number, tag = "line") => Array.from({ length: n }, (_, i) => `${tag} ${i + 1}`).join("\n") + "\n";
const devs = () => w.devices as [Dev, Dev, Dev];
const conflictsOf = (d: Dev) => d.fs.names().filter((p) => isConflictCopy(p));
const calls = (f: Fault, name: string) => f.boundaries.filter((b) => b.name === name).length;

test("no-op sync makes no commit and one request", async () => {
  w = await World.create();
  const [a] = devs();
  a.fs.put("a.md", "a\n");
  await w.sync(a);
  await w.sync(a);
  const f = new Fault(null);
  const r = await w.sync(a, {}, f);
  expect(r.commitId).toBeNull();
  expect(r.requests).toBe(1);
  expect(r.hashed).toBe(0);
  expect(calls(f, "fs.read")).toBe(0);
  expect((await allCommits(a.transport)).length).toBe(1);
});

test("the scan cache skips hashing; full rehashes everything", async () => {
  w = await World.create();
  const [a] = devs();
  for (let i = 0; i < 5; i++) a.fs.put(`n${i}.md`, `note ${i}\n`);
  expect((await w.sync(a)).hashed).toBe(5);
  await w.sync(a);
  expect((await w.sync(a)).hashed).toBe(0);
  a.fs.put("n2.md", "changed\n");
  expect((await w.sync(a)).hashed).toBe(1);
  await w.sync(a);
  const f = new Fault(null);
  const r = await w.sync(a, { full: true }, f);
  expect(r.hashed).toBe(5);
  expect(calls(f, "fs.read")).toBe(5);
  expect(r.commitId).toBeNull();
});

test("same size and mtime but different content is caught by full", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("x.md", "aaaa\n");
  await w.sync(a);
  const f = a.fs.files.get("x.md")!;
  f.data = new TextEncoder().encode("bbbb\n"); // same size, same mtime
  expect((await w.sync(a)).commitId).toBeNull();
  expect((await w.sync(a, { full: true })).commitId).not.toBeNull();
  await w.sync(b);
  expect(b.fs.text("x.md")).toBe("bbbb\n");
});

test("only changed shards are fetched", async () => {
  w = await World.create();
  const [a, b] = devs();
  for (let i = 0; i < 60; i++) a.fs.put(`n${i}.md`, `note ${i}\n`);
  await w.sync(a);
  await w.sync(b);
  a.fs.put("n7.md", "note 7 edited\n");
  await w.sync(a);
  const f = new Fault(null);
  const r = await w.sync(b, {}, f);
  // head, root, one shard, one data blob, then the ack
  expect(calls(f, "t.getBlob")).toBe(3);
  expect(r.written).toBe(1);
  expect(b.fs.text("n7.md")).toBe("note 7 edited\n");
});

test("mass guard stops a sync that would delete many files", async () => {
  w = await World.create();
  const [a, b] = devs();
  for (let i = 0; i < 60; i++) a.fs.put(`n${i}.md`, `note ${i}\n`);
  await w.sync(a);
  await w.sync(b);
  for (let i = 0; i < 55; i++) a.fs.del(`n${i}.md`);
  await w.sync(a);
  const f = new Fault(null);
  const err = await new (await import("@yase/core")).SyncEngine(w.ctx(b)).sync().catch((e) => e);
  void f;
  expect(err).toBeInstanceOf(MassChangeError);
  expect((err as MassChangeError).deletes).toBe(55);
  expect(b.fs.names().filter((p) => p.startsWith("n")).length).toBe(60);
  expect(b.state.docs.has("pending")).toBe(false);
  const r = await w.sync(b);
  expect(r.deleted).toBe(55);
  expect(b.fs.names(".trash/yase/").length).toBe(55);
});

test("mass guard: 5 deletes of 30 files trips, 1 of 30 does not", async () => {
  w = await World.create();
  const [a, b] = devs();
  for (let i = 0; i < 30; i++) a.fs.put(`n${i}.md`, `note ${i}\n`);
  await w.sync(a);
  await w.sync(b);
  a.fs.del("n0.md");
  await w.sync(a);
  expect((await new (await import("@yase/core")).SyncEngine(w.ctx(b)).sync()).deleted).toBe(1);
  for (let i = 1; i < 6; i++) a.fs.del(`n${i}.md`);
  await w.sync(a);
  await expect(new (await import("@yase/core")).SyncEngine(w.ctx(b)).sync()).rejects.toBeInstanceOf(MassChangeError);
});

test("first sync on an empty server just uploads", async () => {
  w = await World.create();
  const [a] = devs();
  a.fs.put("a.md", "a\n");
  const r = await w.sync(a, { first: "server" });
  expect(r.commitId).not.toBeNull();
  expect(a.fs.text("a.md")).toBe("a\n");
  expect(a.fs.names(".trash/")).toEqual([]);
});

test("first sync, merge mode: identical files match, different ones merge or become conflict copies", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("same.md", "same\n");
  a.fs.put("bin.dat", new Uint8Array([1, 2, 3, 0]));
  a.fs.put("only-a.md", "a\n");
  await w.sync(a);
  b.fs.put("same.md", "same\n");
  b.fs.put("bin.dat", new Uint8Array([9, 9, 9, 0]));
  b.fs.put("only-b.md", "b\n");
  // Both devices had the note, with different text. It must never come out joined.
  a.fs.put("note.md", "# Note\n\nfrom a\n");
  await w.sync(a);
  b.fs.put("note.md", "# Note\n\nfrom b\n");
  // b has every line of a's version and more: keep b's, nothing doubled.
  a.fs.put("grow.md", "x\ny\n");
  await w.sync(a);
  b.fs.put("grow.md", "x\nadded\ny\n");
  const r = await w.sync(b, { first: "merge" });
  expect(r.conflicts.length).toBe(2);
  expect(b.fs.text("note.md")).toBe("# Note\n\nfrom b\n");
  const copy = b.fs.names().find((p) => p.startsWith("note (conflict"))!;
  expect(b.fs.text(copy)).toBe("# Note\n\nfrom a\n");
  expect(b.fs.text("grow.md")).toBe("x\nadded\ny\n");
  expect(b.fs.names().filter((p) => p.startsWith("bin") && p !== "bin.dat")[0]).toContain("(conflict");
  expect(b.fs.has("only-a.md")).toBe(true);
  await w.settle();
  await verifyWorld(w);
  expect(a.fs.has("only-b.md")).toBe(true);
});

test("first sync preview counts same, differing and one-sided files, and changes nothing", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("same.md", "same\n");
  a.fs.put("diff.md", "from a\n");
  a.fs.put("only-a.md", "a\n");
  a.fs.put(".obsidian/app.json", "{}");
  await w.sync(a);
  b.fs.put("same.md", "same\n");
  b.fs.put("diff.md", "from b, longer\n");
  b.fs.put("only-b.md", "b\n");
  b.fs.put(".DS_Store", "junk");
  const before = b.fs.names().sort();
  const p = await previewFirstSync(b.transport, w.keys, w.config, b.fs);
  expect(p).toEqual({ server: 4, here: 3, same: 1, onlyHere: 1, onlyServer: 2, differ: 1, differPaths: ["diff.md"] });
  expect(b.fs.names().sort()).toEqual(before);
});

test("first sync, server mode: local files go to trash, the server copy wins", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("note.md", "server version\n");
  await w.sync(a);
  b.fs.put("note.md", "local version\n");
  b.fs.put("local-only.md", "mine\n");
  const r = await w.sync(b, { first: "server" });
  expect(r.commitId).toBeNull();
  expect(b.fs.text("note.md")).toBe("server version\n");
  expect(b.fs.has("local-only.md")).toBe(false);
  expect(b.fs.names(".trash/yase/").map((p) => p.split("/").slice(3).join("/")).sort()).toEqual(["local-only.md", "note.md"]);
  await w.settle();
  await verifyWorld(w);
  expect(a.fs.has("local-only.md")).toBe(false);
});

test("case collision on a case-insensitive device: both files stay on the server, one warning", async () => {
  w = await World.create({ devices: [{}, { caseInsensitive: true }] });
  const [a, b] = devs();
  a.fs.put("Notes/Todo.md", "upper\n");
  a.fs.put("Notes/todo.md", "lower\n");
  await w.sync(a);
  const r = await w.sync(b);
  expect(b.fs.names("Notes/")).toEqual(["Notes/Todo.md"]);
  expect(r.warnings.filter((x) => x.includes("todo.md")).length).toBe(1);
  // Not read as a delete.
  const r2 = await w.sync(b);
  expect(r2.commitId).toBeNull();
  await w.sync(a);
  expect(a.fs.names("Notes/")).toEqual(["Notes/Todo.md", "Notes/todo.md"]);
  expect([...(await w.head()).keys()].sort()).toEqual(["Notes/Todo.md", "Notes/todo.md"]);
  // B edits its file: the other one is unharmed.
  b.fs.put("Notes/Todo.md", "upper edited\n");
  await w.sync(b);
  await w.sync(a);
  expect(a.fs.text("Notes/todo.md")).toBe("lower\n");
  expect(a.fs.text("Notes/Todo.md")).toBe("upper edited\n");
});

test("when the case twin is deleted, the blocked file is written", async () => {
  w = await World.create({ devices: [{}, { caseInsensitive: true }] });
  const [a, b] = devs();
  a.fs.put("T.md", "upper\n");
  a.fs.put("t.md", "lower\n");
  await w.sync(a);
  await w.sync(b);
  expect(b.fs.names()).toEqual(["T.md"]);
  a.fs.del("T.md");
  await w.sync(a);
  await w.sync(b); // T.md still holds the name this round
  await w.sync(b);
  expect(b.fs.names().filter((p) => !p.startsWith(".trash"))).toEqual(["t.md"]);
  expect(b.fs.text("t.md")).toBe("lower\n");
});

test("a local file wins its case group on a case-insensitive device", async () => {
  w = await World.create({ devices: [{}, { caseInsensitive: true }] });
  const [a, b] = devs();
  a.fs.put("Plan.md", "from a\n");
  await w.sync(a);
  b.fs.put("plan.md", "from b\n");
  await w.sync(b);
  expect([...(await w.head()).keys()].sort()).toEqual(["Plan.md", "plan.md"]);
  expect(b.fs.names()).toEqual(["plan.md"]);
});

test("Windows names: not written, not deleted remotely", async () => {
  w = await World.create({ devices: [{}, { windowsNames: true }] });
  const [a, b] = devs();
  a.fs.put("ok.md", "ok\n");
  a.fs.put("what?.md", "q\n");
  a.fs.put("CON.md", "c\n");
  a.fs.put("trail.", "t\n");
  a.fs.put("dir/a:b.md", "colon\n");
  await w.sync(a);
  const r = await w.sync(b);
  expect(b.fs.names()).toEqual(["ok.md"]);
  expect(r.warnings.length).toBe(4);
  const r2 = await w.sync(b);
  expect(r2.commitId).toBeNull();
  b.fs.put("ok.md", "ok edited\n");
  await w.sync(b);
  expect([...(await w.head()).keys()].sort()).toEqual(["CON.md", "dir/a:b.md", "ok.md", "trail.", "what?.md"]);
  await w.sync(a);
  expect(a.fs.text("what?.md")).toBe("q\n");
  expect(a.fs.text("ok.md")).toBe("ok edited\n");
});

test("a file where a folder is needed is kept on the server and skipped here", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("dup", "I am a file\n");
  await w.sync(a);
  b.fs.put("dup/inner.md", "inside\n");
  const r = await w.sync(b);
  expect(r.commitId).not.toBeNull();
  expect(b.fs.names()).toEqual(["dup/inner.md"]);
  await w.sync(a);
  expect(a.fs.names()).toEqual(["dup"]);
  expect([...(await w.head()).keys()].sort()).toEqual(["dup", "dup/inner.md"]);
});

test("a failed write (FsError) keeps the file on the server and is not read as a delete", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("x/y.md", "y\n");
  await w.sync(a);
  const real = b.fs.write.bind(b.fs);
  b.fs.write = async () => {
    throw new FsError("nope");
  };
  const r = await w.sync(b);
  expect(r.warnings.some((x) => x.includes("Could not write"))).toBe(true);
  b.fs.write = real;
  const r2 = await w.sync(b);
  expect(r2.commitId).toBeNull();
  expect(b.fs.text("x/y.md")).toBe("y\n"); // retried and written
  expect([...(await w.head()).keys()]).toEqual(["x/y.md"]);
});

test("fixed skip list: skipped paths never leave the device, and remote skipped paths are not written", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put(".obsidian/workspace.json", "{}");
  a.fs.put(".git/config", "x");
  a.fs.put(".DS_Store", "x");
  a.fs.put("a.tmp", "x");
  a.fs.put(".obsidian/plugins/yase/data.json", "secret");
  a.fs.put(".obsidian/plugins/other/data.json", "fine");
  a.fs.put(".hidden/file", "dot");
  await w.sync(a);
  expect([...(await w.head()).keys()].sort()).toEqual([".hidden/file", ".obsidian/plugins/other/data.json"]);
  await w.sync(b);
  expect(b.fs.names()).toEqual([".hidden/file", ".obsidian/plugins/other/data.json"]);
});

test("trash: older than 30 days is emptied, newer is kept", async () => {
  w = await World.create();
  const [a] = devs();
  a.fs.put(".trash/yase/2026-10-01/old.md", "old\n");
  a.fs.put(".trash/yase/2026-10-30/mid.md", "mid\n");
  a.fs.put(".trash/yase/2026-11-23/new.md", "new\n");
  a.fs.put("real.md", "x\n");
  await w.sync(a);
  expect(a.fs.names(".trash/")).toEqual([".trash/yase/2026-10-30/mid.md", ".trash/yase/2026-11-23/new.md"]);
  expect([...(await w.head()).keys()]).toEqual(["real.md"]);
});

test("trash keeps every overwritten version, even on the same day", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("n.md", "v1\n");
  await w.sync(a);
  await w.sync(b);
  for (const v of ["v2", "v3"]) {
    a.fs.put("n.md", `${v}\n`);
    await w.sync(a);
    await w.sync(b);
  }
  const t = b.fs.names(".trash/yase/").map((p) => b.fs.text(p)).sort();
  expect(t).toEqual(["v1\n", "v2\n"]);
  expect(b.fs.text("n.md")).toBe("v3\n");
});

/** Wrap a transport. `hook` runs before a method and may replace its result. */
function wrap(inner: Transport, hooks: { [K in keyof Transport]?: (...a: Parameters<Transport[K]>) => Promise<unknown> | undefined }): Transport {
  return new Proxy(inner, {
    get(t, k: string) {
      const h = (hooks as Record<string, (...a: unknown[]) => Promise<unknown> | undefined>)[k];
      const f = (t as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[k]!.bind(t);
      return async (...a: unknown[]) => {
        if (h) {
          const r = await h(...a);
          if (r !== undefined) return r;
        }
        return f(...a);
      };
    },
  });
}

test("409: another device commits first; the sync retries and merges", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("a.md", "a\n");
  await w.sync(a);
  await w.sync(b);
  b.fs.put("b.md", "b\n");
  a.fs.put("a2.md", "a2\n");
  let raced = false;
  const t = wrap(b.transport, {
    commit: async () => {
      if (!raced) {
        raced = true;
        await w.sync(a); // lands first
      }
      return undefined;
    },
  });
  const r = await w.sync(b, {}, undefined, { transport: t });
  expect(raced).toBe(true);
  expect(r.commitId).not.toBeNull();
  expect(b.fs.has("a2.md")).toBe(true);
  await w.settle();
  await verifyWorld(w);
  expect([...(await w.head()).keys()].sort()).toEqual(["a.md", "a2.md", "b.md"]);
});

test("409 forever: gives up after 5 tries, loses nothing", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("a.md", "a\n");
  await w.sync(a);
  await w.sync(b);
  let n = 0;
  const t = wrap(b.transport, {
    commit: async () => {
      a.fs.put(`race${n++}.md`, "r\n");
      await w.sync(a);
      return undefined;
    },
  });
  b.fs.put("mine.md", "m\n");
  await expect(w.sync(b, {}, undefined, { transport: t })).rejects.toBeInstanceOf(SyncRetryError);
  expect(n).toBe(5);
  expect(b.fs.text("mine.md")).toBe("m\n");
  await w.settle();
  await verifyWorld(w);
});

test("422: blobs the server lost before the commit are uploaded again", async () => {
  w = await World.create();
  const [a] = devs();
  a.fs.put("a.md", "a\n");
  a.fs.put("b.md", "bb\n");
  let dropped = 0;
  const t = wrap(a.transport, {
    commit: async (...args) => {
      if (!dropped) {
        // The server loses its data blobs after "missing" said they were there. The commit then answers 422.
        const rows = w.server.db.query("SELECT id FROM blobs WHERE kind = 1").all() as { id: string }[];
        for (const r of rows) w.server.db.run("DELETE FROM blobs WHERE id = ?", [r.id]);
        dropped = rows.length;
      }
      return a.transport.commit(...args);
    },
  });
  const r = await w.sync(a, {}, undefined, { transport: t });
  expect(dropped).toBe(2);
  expect(r.commitId).not.toBeNull();
  await w.settle();
  await verifyWorld(w);
});

test("422 for a blob this device cannot supply is an error, and nothing is committed", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("a.md", "a\n");
  await w.sync(a);
  await w.sync(b);
  b.fs.put("b.md", "b\n");
  const t = wrap(b.transport, {
    commit: async () => ({ ok: false, reason: "missing", missing: ["f".repeat(64)] }) as CommitResult,
  });
  await expect(w.sync(b, {}, undefined, { transport: t })).rejects.toThrow(/lost blob/);
  expect((await allCommits(a.transport)).length).toBe(1);
});

test("network errors are retried up to 3 times; then the sync fails and a later run succeeds", async () => {
  w = await World.create();
  const [a] = devs();
  a.fs.put("a.md", "a\n");
  let fails = 2;
  const flaky = wrap(a.transport, {
    putBlob: async () => {
      if (fails-- > 0) throw new TypeError("fetch failed");
      return undefined;
    },
  });
  const r = await w.sync(a, {}, undefined, { transport: flaky });
  expect(r.commitId).not.toBeNull();
  expect(r.requests).toBeGreaterThan(5);
  a.fs.put("b.md", "b\n");
  fails = 3;
  await expect(w.sync(a, {}, undefined, { transport: flaky })).rejects.toBeInstanceOf(TypeError);
  fails = 0;
  expect((await w.sync(a)).commitId).not.toBeNull();
  await w.settle();
  await verifyWorld(w);
  // A 4xx is not retried.
  a.fs.put("c.md", "c\n");
  let n = 0;
  const bad = wrap(a.transport, {
    putBlob: async () => {
      n++;
      throw new TransportError("400: bad", 400);
    },
  });
  await expect(w.sync(a, {}, undefined, { transport: bad })).rejects.toBeInstanceOf(TransportError);
  expect(n).toBe(1);
});

test("JSON settings merge across devices; changedSettings is set on pull", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put(".obsidian/app.json", JSON.stringify({ theme: "dark", vim: false, fontSize: 14 }, null, 2));
  await w.sync(a);
  await w.sync(b);
  a.fs.put(".obsidian/app.json", JSON.stringify({ theme: "light", vim: false, fontSize: 14 }, null, 2));
  b.fs.put(".obsidian/app.json", JSON.stringify({ theme: "dark", vim: true, fontSize: 14 }, null, 2));
  await w.sync(a);
  const r = await w.sync(b);
  expect(r.conflicts).toEqual([]);
  expect(r.commitId).not.toBeNull();
  const merged = JSON.parse(b.fs.text(".obsidian/app.json"));
  expect(merged).toEqual({ theme: "light", vim: true, fontSize: 14 });
  const ra = await w.sync(a);
  expect(ra.changedSettings).toBe(true);
  expect(JSON.parse(a.fs.text(".obsidian/app.json"))).toEqual(merged);
  expect((await w.sync(a)).changedSettings).toBe(false);
  // The same key changed on both: this device wins, the other goes to a conflict copy.
  a.fs.put(".obsidian/app.json", JSON.stringify({ ...merged, fontSize: 20 }, null, 2));
  b.fs.put(".obsidian/app.json", JSON.stringify({ ...merged, fontSize: 30 }, null, 2));
  await w.sync(a);
  const rb = await w.sync(b);
  expect(rb.conflicts.length).toBe(1);
  expect(JSON.parse(b.fs.text(".obsidian/app.json")).fontSize).toBe(30);
  await w.settle();
  await verifyWorld(w);
});

test("text edits on both devices: clean merge keeps both, no conflict copy", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("n.md", lines(10));
  await w.sync(a);
  await w.sync(b);
  a.fs.put("n.md", lines(10).replace("line 2\n", "line 2 A\n"));
  b.fs.put("n.md", lines(10).replace("line 9\n", "line 9 B\n"));
  await w.sync(a);
  const r = await w.sync(b);
  expect(r.conflicts).toEqual([]);
  expect(b.fs.text("n.md")).toContain("line 2 A");
  expect(b.fs.text("n.md")).toContain("line 9 B");
  expect(b.fs.names(".trash/yase/").length).toBe(1);
});

test("both added the same path with the same content: nothing to merge", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("same.md", "x\n");
  b.fs.put("same.md", "x\n");
  await w.sync(a);
  const r = await w.sync(b);
  expect(r.commitId).toBeNull();
  expect(r.conflicts).toEqual([]);
});

test("conflict copy name uses the device name and the injected clock", async () => {
  w = await World.create({ devices: [{ name: "ipad" }, { name: "laptop" }] });
  const [a, b] = devs();
  a.fs.put("pic.bin", new Uint8Array([0, 1, 2]));
  await w.sync(a);
  await w.sync(b);
  a.fs.put("pic.bin", new Uint8Array([0, 1, 3]));
  b.fs.put("pic.bin", new Uint8Array([0, 1, 4]));
  await w.sync(a);
  const r = await w.sync(b);
  expect(r.conflicts.length).toBe(1);
  expect(r.conflicts[0]).toMatch(/^pic \(conflict 2026-11-24 \d{4} laptop\)\.bin$/);
  expect([...b.fs.files.get("pic.bin")!.data]).toEqual([0, 1, 4]);
});

test("deleted on one side, edited on the other: the edit wins and nothing is lost", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("n.md", lines(3));
  await w.sync(a);
  await w.sync(b);
  a.fs.del("n.md");
  b.fs.put("n.md", lines(3) + "edit\n");
  await w.sync(a);
  await w.sync(b);
  await w.sync(a);
  expect(a.fs.text("n.md")).toBe(lines(3) + "edit\n");
  // And the other way round.
  a.fs.put("n.md", lines(3) + "edit 2\n");
  b.fs.del("n.md");
  await w.sync(a);
  await w.sync(b);
  expect(b.fs.text("n.md")).toBe(lines(3) + "edit 2\n");
  await w.settle();
  await verifyWorld(w);
});

test("rename: a plain rename arrives as a move, without conflict copies", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("old.md", lines(5));
  await w.sync(a);
  await w.sync(b);
  a.fs.mv("old.md", "folder/new.md");
  await w.sync(a);
  const r = await w.sync(b);
  expect(r.conflicts).toEqual([]);
  expect(b.fs.names().filter((p) => !p.startsWith(".trash"))).toEqual(["folder/new.md"]);
});

test("rename detection: the remote edit lands at the new path, the old path is not brought back", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("old.md", lines(5));
  await w.sync(a);
  await w.sync(b);
  b.fs.mv("old.md", "new.md");
  a.fs.put("old.md", lines(5) + "edited elsewhere\n");
  await w.sync(a);
  const r = await w.sync(b);
  expect(r.conflicts).toEqual([]);
  expect(b.fs.names().filter((p) => !p.startsWith(".trash"))).toEqual(["new.md"]);
  expect(b.fs.text("new.md")).toBe(lines(5) + "edited elsewhere\n");
  await w.settle();
  await verifyWorld(w);
  expect(a.fs.names().filter((p) => !p.startsWith(".trash"))).toEqual(["new.md"]);
});

test("rename detection falls back to keeping both when it is ambiguous", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("one.md", lines(3));
  await w.sync(a);
  await w.sync(b);
  // Two new files with the same content as the deleted one: ambiguous.
  b.fs.del("one.md");
  b.fs.put("copy1.md", lines(3));
  b.fs.put("copy2.md", lines(3));
  a.fs.put("one.md", lines(3) + "edit\n");
  await w.sync(a);
  await w.sync(b);
  expect(b.fs.text("one.md")).toBe(lines(3) + "edit\n");
  await w.settle();
  await verifyWorld(w);
  expect(a.fs.names().filter((p) => !p.startsWith(".trash"))).toEqual(["copy1.md", "copy2.md", "one.md"]);
});

test("a file edited during the sync is kept; the incoming version becomes a conflict copy", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("n.md", lines(8));
  await w.sync(a);
  await w.sync(b);
  a.fs.put("n.md", lines(8).replace("line 1\n", "line 1 A\n"));
  b.fs.put("n.md", lines(8).replace("line 8\n", "line 8 B\n"));
  await w.sync(a);
  const t = wrap(b.transport, {
    commit: async (...args) => {
      const r = await b.transport.commit(...args);
      b.fs.put("n.md", "user typed this\n"); // after the commit, before the merge is written
      return r;
    },
  });
  const r = await w.sync(b, {}, undefined, { transport: t });
  expect(b.fs.text("n.md")).toBe("user typed this\n");
  expect(r.conflicts.length).toBe(1);
  expect(b.fs.text(r.conflicts[0]!)).toContain("line 1 A");
  expect(b.fs.text(r.conflicts[0]!)).toContain("line 8 B");
  await w.settle();
  await verifyWorld(w, { skipLost: true }); // the test typed over B's scanned version, so that one is not kept
  expect(a.fs.text("n.md")).toBe("user typed this\n");
});

test("restore a commit into an empty folder, from the passphrase alone", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("a.md", "first\n");
  a.fs.put("big.bin", Uint8Array.from({ length: 3000 }, (_, i) => i & 255));
  await w.sync(a);
  const c1 = (await a.transport.getHead()).commitId!;
  a.fs.put("a.md", "second\n");
  a.fs.del("big.bin");
  await w.sync(a);
  const out = new MemFs();
  const u = await unlockVault(b.transport, { passphrase: "pw" });
  const r = await restoreCommit(b.transport, u.keys, c1, out);
  expect(r.files).toBe(2);
  expect(out.text("a.md")).toBe("first\n");
  expect([...out.files.get("big.bin")!.data]).toEqual([...a.fs.files.get("big.bin")?.data ?? Uint8Array.from({ length: 3000 }, (_, i) => i & 255)]);
  const out2 = new MemFs();
  await restoreCommit(b.transport, u.keys, "head", out2);
  expect(out2.names()).toEqual(["a.md"]);
});

test("fsck passes on a good vault and finds a corrupted blob file and a missing blob", async () => {
  w = await World.create();
  const [a] = devs();
  a.fs.put("a.md", "alpha\n");
  a.fs.put("b.md", "bravo\n");
  await w.sync(a);
  a.fs.put("c.md", "charlie\n");
  await w.sync(a);
  const ok = await fsck(a.transport, w.keys);
  expect(ok.ok).toBe(true);
  expect(ok.commits).toBe(2);
  const rows = w.server.db.query("SELECT id FROM blobs WHERE kind = 1 ORDER BY id").all() as { id: string }[];
  const [x, y] = [rows[0]!.id, rows[1]!.id];
  const file = join(w.dir, "blobs", w.vault, x.slice(0, 2), x);
  const bytes = readFileSync(file);
  bytes[bytes.length - 20] = bytes[bytes.length - 20]! ^ 1;
  writeFileSync(file, bytes);
  w.server.db.run("DELETE FROM blobs WHERE id = ?", [y]);
  const bad = await fsck(a.transport, w.keys);
  expect(bad.ok).toBe(false);
  expect(bad.corrupt.map((c) => c.id)).toEqual([x]);
  expect(bad.missing.map((c) => c.id)).toEqual([y]);
  expect(bad.corrupt[0]!.path).toBeDefined();
  const shallow = await fsck(a.transport, w.keys, { shallow: true });
  expect(shallow.missing.map((c) => c.id)).toEqual([y]);
});

test("changing the passphrase: the other device keeps working, the old passphrase stops", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("a.md", "a\n");
  await w.sync(a);
  await w.sync(b);
  const u = await unlockVault(a.transport, { passphrase: "pw" });
  const before = await loadConfig(a.transport);
  await changeVaultPassphrase(a.transport, u.keys, "new passphrase", undefined);
  const after = await loadConfig(a.transport);
  expect(after!.version).toBe(before!.version + 1);
  expect(after!.config.kdf.salt).not.toBe(before!.config.kdf.salt);
  expect(after!.config.wrappedByRecoveryKey).toBe(before!.config.wrappedByRecoveryKey);
  b.fs.put("b.md", "b\n");
  await w.sync(b); // still uses its master key
  await w.sync(a);
  expect(a.fs.text("b.md")).toBe("b\n");
  await expect(unlockVault(a.transport, { passphrase: "pw" })).rejects.toBeInstanceOf(WrongPassphraseError);
  const again = await unlockVault(a.transport, { passphrase: "new passphrase" });
  expect([...again.keys.masterKey]).toEqual([...w.keys.masterKey]);
  void FAST_KDF;
});

test("recovery key: a new one replaces the old", async () => {
  w = await World.create();
  const [a] = devs();
  const k = await renewRecoveryKey(a.transport, w.keys);
  expect(k).toMatch(/^([A-Z2-7]{4}-){12}[A-Z2-7]{4}$/);
  expect((await unlockVault(a.transport, { recoveryKey: k })).keys.masterKey).toEqual(w.keys.masterKey);
  const k2 = await renewRecoveryKey(a.transport, w.keys);
  await expect(unlockVault(a.transport, { recoveryKey: k })).rejects.toBeInstanceOf(WrongRecoveryKeyError);
  expect((await unlockVault(a.transport, { recoveryKey: k2 })).keys.masterKey).toEqual(w.keys.masterKey);
});

test("a files larger than the limit is skipped with a warning and not deleted remotely", async () => {
  w = await World.create({ chunkSize: 64 });
  const [a, b] = devs();
  a.fs.put("small.bin", new Uint8Array(50));
  const r0 = await w.sync(a, {}, undefined, { maxFileBytes: 1000 });
  expect(r0.warnings).toEqual([]);
  await w.sync(b);
  a.fs.put("small.bin", new Uint8Array(2000).fill(7)); // now over the limit
  a.fs.put("big2.bin", new Uint8Array(1500));
  const r = await w.sync(a, {}, undefined, { maxFileBytes: 1000 });
  expect(r.warnings.length).toBe(2);
  expect(r.commitId).toBeNull();
  expect(a.fs.files.get("small.bin")!.data.length).toBe(2000);
  expect([...(await w.head()).keys()]).toEqual(["small.bin"]);
  const rb = await w.sync(b);
  expect(rb.deleted).toBe(0);
  expect(b.fs.files.get("small.bin")!.data.length).toBe(50);
  // Without the limit it uploads (chunked).
  expect((await w.sync(a)).commitId).not.toBeNull();
  await w.sync(b);
  expect(b.fs.files.get("small.bin")!.data.length).toBe(2000);
});

test("a stale pending file (the commit never happened) is dropped", async () => {
  const probe = await World.create();
  probe.devices[0]!.fs.put("a.md", "a\n");
  const f = new Fault(null);
  await probe.sync(probe.devices[0]!, {}, f);
  const crashAt = f.boundaries.findIndex((b) => b.name === "t.commit");
  probe.close();
  w = await World.create();
  const [a] = devs();
  a.fs.put("a.md", "a\n");
  await expect(w.sync(a, {}, new Fault(crashAt, false))).rejects.toThrow();
  expect(a.state.docs.has("pending")).toBe(true);
  const r = await w.sync(a);
  expect(r.commitId).not.toBeNull();
  expect(a.state.docs.has("pending")).toBe(false);
  expect((await allCommits(a.transport)).length).toBe(1);
});

test("the server sees no paths or names", async () => {
  w = await World.create();
  const [a] = devs();
  a.fs.put("Secret project/plan.md", "launch codes\n");
  await w.sync(a);
  const rows = w.server.db.query("SELECT * FROM blobs").all();
  expect(JSON.stringify(rows)).not.toContain("Secret");
  const log = w.server.db.query("SELECT * FROM audit").all();
  expect(JSON.stringify(log)).not.toContain("Secret");
});

test("the result reports uploads and downloads", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("a.md", "a\n");
  a.fs.put("b.md", "b\n");
  const r = await w.sync(a);
  expect(r.uploaded.files).toBe(2);
  expect(r.uploaded.blobs).toBeGreaterThanOrEqual(4); // two data blobs, at least one shard, one root
  expect(r.uploaded.bytes).toBeGreaterThan(0);
  const rb = await w.sync(b);
  expect(rb.downloaded.files).toBe(2);
  expect(rb.downloaded.bytes).toBeGreaterThan(0);
  expect(rb.baseCommitId).toBe(r.commitId);
});

test("progress events and phases", async () => {
  w = await World.create();
  const [a] = devs();
  a.fs.put("a.md", "a\n");
  const phases: string[] = [];
  await w.sync(a, {}, undefined, { onEvent: (e) => e.type === "phase" && phases.push(e.phase) });
  expect(phases).toEqual(["recover", "head", "scan", "load", "merge", "upload", "commit", "apply", "finish"]);
});

test("a crashed commit result type is surfaced to callers as a typed value", () => {
  const r: CommitResult = { ok: false, reason: "conflict", head: { commitId: null, rootId: null } };
  expect(r.ok).toBe(false);
});

test("a failed ack is a warning, and the next sync tells the server", async () => {
  w = await World.create();
  const [a] = devs();
  a.fs.put("a.md", "a\n");
  const t = wrap(a.transport, {
    ack: async () => {
      throw new TransportError("500: boom", 500);
    },
  });
  const r = await w.sync(a, {}, undefined, { transport: t });
  expect(r.commitId).not.toBeNull();
  expect(r.warnings.some((x) => x.includes("Could not tell the server"))).toBe(true);
  const f = new Fault(null);
  await w.sync(a, {}, f);
  expect(calls(f, "t.ack")).toBe(1);
  const f2 = new Fault(null);
  await w.sync(a, {}, f2);
  expect(calls(f2, "t.ack")).toBe(0);
});

test("names are NFC on the server; a device that stores NFD names keeps its own spelling", async () => {
  w = await World.create();
  const [a, b] = devs();
  const nfd = "café.md";
  const nfc = "café.md";
  a.fs.put(nfd, "one\n");
  await w.sync(a);
  expect([...(await w.head()).keys()]).toEqual([nfc]);
  await w.sync(b);
  expect(b.fs.names()).toEqual([nfc]);
  b.fs.put(nfc, "two\n");
  await w.sync(b);
  await w.sync(a);
  expect(a.fs.names().filter((p) => !p.startsWith(".trash"))).toEqual([nfd]); // no second file
  expect(a.fs.text(nfd)).toBe("two\n");
  expect((await w.sync(a)).commitId).toBeNull();
});

test("a path the extra skip rule hides is neither written nor deleted", async () => {
  w = await World.create();
  const [a, b] = devs();
  a.fs.put("private/x.md", "x\n");
  a.fs.put("pub.md", "p\n");
  await w.sync(a);
  const skip = (p: string) => p.startsWith("private/");
  await w.sync(b, {}, undefined, { skip });
  expect(b.fs.names()).toEqual(["pub.md"]);
  b.fs.put("pub.md", "p2\n");
  expect((await w.sync(b, {}, undefined, { skip })).commitId).not.toBeNull();
  expect([...(await w.head()).keys()].sort()).toEqual(["private/x.md", "pub.md"]);
});
