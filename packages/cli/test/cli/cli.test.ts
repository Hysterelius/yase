// The CLI against a real server on a random port.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admin, createServer, type Server } from "@yase/server";
import { main, type Io } from "../../src/cli";

let server: Server;
let listener: ReturnType<Server["listen"]>;
let url: string;
let root: string;
let vault: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "yase-cli-"));
  server = createServer({ dataDir: join(root, "server"), log: false, rate: { perSec: 1e6, burst: 1e6 } });
  listener = server.listen(0, "127.0.0.1");
  url = `http://127.0.0.1:${listener.port}`;
  vault = admin.createVault(server.ctx, "main");
});
afterAll(() => {
  server.stop();
  rmSync(root, { recursive: true, force: true });
});

interface Run {
  code: number;
  out: string;
  err: string;
}

/** Run one command. `secrets` answers the prompts in order. */
async function yase(args: string[], secrets: string[] = []): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const queue = [...secrets];
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    secret: async () => {
      if (!queue.length) throw new Error("unexpected prompt");
      return queue.shift()!;
    },
  };
  const code = await main(args, io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const newInvite = (name: string) => admin.createInvite(server.ctx, vault, name, null).invite;
const dir = (name: string) => join(root, name);
const put = (d: string, p: string, c: string | Uint8Array) => {
  mkdirSync(join(d, p, ".."), { recursive: true });
  writeFileSync(join(d, p), c);
};
const text = (d: string, p: string) => readFileSync(join(d, p), "utf8");
let recovery = "";

test("init creates the vault, prints the recovery key once, and keeps state out of the folder listing", async () => {
  const r = await yase(["init", "--server", url, "--invite", newInvite("laptop"), dir("a"), "--name", "laptop", "--remember"], ["correct horse", "correct horse"]);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  const m = /\n\s+((?:[A-Z2-7]{4}-){12}[A-Z2-7]{4})\n/.exec(r.out);
  expect(m).not.toBeNull();
  recovery = m![1]!;
  expect(existsSync(join(dir("a"), ".yase", "config.json"))).toBe(true);
  expect(statSync(join(dir("a"), ".yase", "token")).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir("a"), ".yase", "master.key")).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(dir("a"), ".yase", "config.json"), "utf8")).not.toContain("correct horse");
  expect(JSON.stringify(process.argv)).not.toContain("correct horse");
}, 60_000);

test("init refuses mismatched passphrases", async () => {
  const r = await yase(["init", "--server", url, "--invite", newInvite("x"), dir("bad")], ["a", "b"]);
  expect(r.code).toBe(1);
});

test("sync uploads, a second device joins and pulls", async () => {
  put(dir("a"), "Home.md", "# Home\n");
  put(dir("a"), "Daily/2026-11-24.md", "today\n");
  put(dir("a"), ".obsidian/app.json", '{"theme":"dark"}');
  put(dir("a"), "img.png", new Uint8Array([137, 80, 78, 71, 0, 1, 2]));
  const s = await yase(["sync", dir("a")]);
  expect(s.err).toBe("");
  expect(s.out).toContain("Synced: uploaded 4 files");

  const link = await yase(["invite", dir("a"), "--name", "phone"]);
  expect(link.code).toBe(0);
  expect(link.out).toContain("obsidian://yase-setup?server=");
  const code = /invite:\s+((?:[0-9a-z]{5} ?){5})/.exec(link.out)![1]!;
  const i = await yase(["init", "--server", url, "--invite", code, dir("b"), "--name", "phone"], ["correct horse"]);
  expect(i.code).toBe(0);
  expect(i.out).toContain("Joined the existing vault");
  const b = await yase(["sync", dir("b")], ["correct horse"]);
  expect(b.code).toBe(0);
  expect(b.out).toContain("downloaded 4 files");
  expect(b.out).toContain("Settings changed");
  expect(text(dir("b"), "Home.md")).toBe("# Home\n");
  expect([...readFileSync(join(dir("b"), "img.png"))]).toEqual([137, 80, 78, 71, 0, 1, 2]);
  expect(readdirSync(dir("b")).sort()).toEqual([".obsidian", ".yase", "Daily", "Home.md", "img.png"]);
  const again = await yase(["sync", dir("b")], ["correct horse"]);
  expect(again.out).toContain("Up to date");
}, 60_000);

test("a wrong passphrase fails at once", async () => {
  const r = await yase(["sync", dir("b")], ["wrong"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("Wrong passphrase");
}, 30_000);

test("status, log, devices", async () => {
  put(dir("a"), "new.md", "n\n");
  put(dir("a"), "Home.md", "# Home edited\n");
  const s = await yase(["status", dir("a")]);
  expect(s.out).toContain("local changes: 2 (1 new, 1 changed, 0 deleted)");
  expect(s.out).toContain("+ new.md");
  await yase(["sync", dir("a")]);
  const log = await yase(["log", dir("a"), "--limit", "5"]);
  expect(log.out.split("\n").length).toBe(2);
  expect(log.out).toContain("laptop");
  const d = await yase(["devices", dir("a")]);
  expect(d.out).toContain("laptop");
  expect(d.out).toContain("phone");
  expect(d.out).toContain("invite_redeemed");
  const st = await yase(["status", dir("b")], ["correct horse"]);
  expect(st.out).toContain("server has newer changes");
}, 60_000);

test("a conflict makes a copy and reports it", async () => {
  await yase(["sync", dir("b")], ["correct horse"]);
  put(dir("a"), "pic.bin", new Uint8Array([0, 1]));
  await yase(["sync", dir("a")]);
  await yase(["sync", dir("b")], ["correct horse"]);
  put(dir("a"), "pic.bin", new Uint8Array([0, 2]));
  put(dir("b"), "pic.bin", new Uint8Array([0, 3]));
  await yase(["sync", dir("a")]);
  const r = await yase(["sync", dir("b")], ["correct horse"]);
  expect(r.out).toContain("conflict copy: pic (conflict");
  expect(readdirSync(dir("b")).filter((f) => f.includes("(conflict")).length).toBe(1);
  await yase(["sync", dir("a")]);
  expect(readdirSync(dir("a")).filter((f) => f.includes("(conflict")).length).toBe(1);
}, 60_000);

test("mass change: exit code 2 and nothing changed, then it goes through with the flag", async () => {
  for (let i = 0; i < 12; i++) put(dir("a"), `bulk/n${i}.md`, `n${i}\n`);
  await yase(["sync", dir("a")]);
  await yase(["sync", dir("b")], ["correct horse"]);
  for (let i = 0; i < 12; i++) rmSync(join(dir("a"), `bulk/n${i}.md`));
  await yase(["sync", dir("a"), "--allow-mass-change"]);
  const r = await yase(["sync", dir("b")], ["correct horse"]);
  expect(r.code).toBe(2);
  expect(r.err).toContain("--allow-mass-change");
  expect(existsSync(join(dir("b"), "bulk/n0.md"))).toBe(true);
  const ok = await yase(["sync", dir("b"), "--allow-mass-change"], ["correct horse"]);
  expect(ok.code).toBe(0);
  expect(existsSync(join(dir("b"), "bulk/n0.md"))).toBe(false);
  expect(readdirSync(join(dir("b"), ".trash/yase")).length).toBe(1);
}, 60_000);

test("fsck on a healthy vault; restore from the folder, from passphrase alone, and from the recovery key", async () => {
  const f = await yase(["fsck", dir("a")]);
  expect(f.code).toBe(0);
  expect(f.out).toContain("Vault is healthy.");
  const r1 = await yase(["restore", dir("a"), "--out", dir("r1")]);
  expect(r1.code).toBe(0);
  expect(text(dir("r1"), "Home.md")).toBe("# Home edited\n");
  expect(existsSync(join(dir("r1"), ".yase"))).toBe(false);
  const token = readFileSync(join(dir("b"), ".yase", "token"), "utf8").trim();
  const r2 = await yase(["restore", "--server", url, "--token", token, "--out", dir("r2")], ["correct horse"]);
  expect(r2.code).toBe(0);
  expect(text(dir("r2"), "new.md")).toBe("n\n");
  const r3 = await yase(["restore", "--server", url, "--token", token, "--recovery-key", "--out", dir("r3")], [recovery.toLowerCase()]);
  expect(r3.code).toBe(0);
  expect(readdirSync(dir("r3")).sort()).toEqual(readdirSync(dir("r2")).sort());
  const r4 = await yase(["restore", "--server", url, "--token", token, "--out", dir("r2")], ["correct horse"]);
  expect(r4.code).toBe(1);
  expect(r4.err).toContain("not empty");
  // An old commit.
  const log = await yase(["log", dir("a"), "--json", "--limit", "50"]);
  const commits = JSON.parse(log.out) as { commitId: string }[];
  const oldest = commits[commits.length - 1]!.commitId;
  const r5 = await yase(["restore", dir("a"), "--commit", oldest, "--out", dir("r5")]);
  expect(r5.code).toBe(0);
  expect(readdirSync(dir("r5")).sort()).toEqual([".obsidian", "Daily", "Home.md", "img.png"]);
  expect(text(dir("r5"), "Home.md")).toBe("# Home\n");
}, 120_000);

test("fsck reports a corrupted blob and exits 1", async () => {
  const id = (server.db.query("SELECT id FROM blobs WHERE kind = 1 LIMIT 1").get() as { id: string }).id;
  const file = join(root, "server", "blobs", vault, id.slice(0, 2), id);
  const orig = readFileSync(file);
  const bad = Buffer.from(orig);
  bad[bad.length - 5] = bad[bad.length - 5]! ^ 0xff;
  writeFileSync(file, bad);
  const f = await yase(["fsck", dir("a")]);
  expect(f.code).toBe(1);
  expect(f.out).toContain("CORRUPT");
  writeFileSync(file, orig);
  expect((await yase(["fsck", dir("a")])).code).toBe(0);
}, 60_000);

test("passwd: the other device keeps working, a new device needs the new passphrase", async () => {
  const p = await yase(["passwd", dir("a")], ["new pass", "new pass"]);
  expect(p.code).toBe(0);
  put(dir("b"), "after-passwd.md", "x\n");
  const s = await yase(["sync", dir("b")], ["correct horse"]); // b has no cached key: the old passphrase no longer works
  expect(s.code).toBe(1);
  const s2 = await yase(["sync", dir("b")], ["new pass"]);
  expect(s2.code).toBe(0);
  const c = await yase(["init", "--server", url, "--invite", newInvite("tablet"), dir("c")], ["correct horse"]);
  expect(c.code).toBe(1);
  const c2 = await yase(["init", "--server", url, "--invite", newInvite("tablet"), dir("c2")], ["new pass"]);
  expect(c2.code).toBe(0);
  const sc = await yase(["sync", dir("c2"), "--first", "server"], ["new pass"]);
  expect(sc.code).toBe(0);
  expect(text(dir("c2"), "after-passwd.md")).toBe("x\n");
}, 120_000);

test("recovery-key makes a new key; the old one stops working", async () => {
  const r = await yase(["recovery-key", dir("a")]);
  expect(r.code).toBe(0);
  const fresh = /((?:[A-Z2-7]{4}-){12}[A-Z2-7]{4})/.exec(r.out)![1]!;
  expect(fresh).not.toBe(recovery);
  const token = readFileSync(join(dir("a"), ".yase", "token"), "utf8").trim();
  const old = await yase(["restore", "--server", url, "--token", token, "--recovery-key", "--out", dir("r6")], [recovery]);
  expect(old.code).toBe(1);
  const good = await yase(["restore", "--server", url, "--token", token, "--recovery-key", "--out", dir("r7")], [fresh]);
  expect(good.code).toBe(0);
}, 60_000);

test("--passphrase-file works, and the bin entry runs as a real process", async () => {
  const pf = join(root, "pass.txt");
  writeFileSync(pf, "new pass\n");
  const p = Bun.spawn(["bun", join(import.meta.dir, "../../src/cli.ts"), "sync", dir("b"), "--passphrase-file", pf], { stdout: "pipe", stderr: "pipe" });
  expect(await p.exited).toBe(0);
  expect(await new Response(p.stdout).text()).toContain("Up to date");
  const h = Bun.spawn(["bun", join(import.meta.dir, "../../src/cli.ts"), "--help"], { stdout: "pipe" });
  expect(await h.exited).toBe(0);
  expect(await new Response(h.stdout).text()).toContain("usage: yase");
  const bin = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8")).bin;
  expect(bin).toEqual({ yase: "src/cli.ts" });
}, 60_000);

test("unknown commands print usage and fail", async () => {
  const r = await yase(["frobnicate"]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("usage: yase");
});
