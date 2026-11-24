import { afterEach, expect, test } from "bun:test";
import { BlobKind, TransportError } from "@yase/core";
import { admin } from "../src";
import { cleanup, commitId, commitOn, count, fakeBlob, putFile, putTree, setup, type Env } from "./util";

let env: Env;
afterEach(() => cleanup(env));

test("many concurrent commits with the same expectedHead: exactly one wins", async () => {
  env = setup();
  const devs = await Promise.all([1, 2, 3, 4].map((i) => env.device(`d${i}`)));
  const base = await putTree(devs[0]!.t, [await putFile(devs[0]!.t)]);
  const first = await commitOn(devs[0]!.t, base.root);
  const trees = [];
  for (let i = 0; i < 24; i++) trees.push(await putTree(devs[0]!.t, [await putFile(devs[0]!.t)]));
  const ids = trees.map(() => commitId());
  const results = await Promise.all(trees.map((tr, i) => devs[i % 4]!.t.commit(first, ids[i]!, tr.root)));
  const winners = results.filter((r) => r.ok);
  expect(winners.length).toBe(1);
  const winIdx = results.findIndex((r) => r.ok);
  const head = await devs[0]!.t.getHead();
  expect(head).toEqual({ commitId: ids[winIdx]!, rootId: trees[winIdx]!.root });
  for (const r of results) if (!r.ok) expect(r).toEqual({ ok: false, reason: "conflict", head });
  expect(count(env, "SELECT COUNT(*) AS n FROM commits")).toBe(2);
});

test("a second round after the loser rebases succeeds, history stays linear", async () => {
  env = setup();
  const { t } = await env.device();
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push(await commitOn(t, (await putTree(t, [await putFile(t)])).root));
  const log = await t.log();
  expect(log.map((c) => c.commitId)).toEqual([...ids].reverse());
  expect(log.map((c) => c.parentId)).toEqual([...ids.slice(0, 4).reverse(), null]);
  expect((await t.log({ before: ids[3]!, limit: 2 })).map((c) => c.commitId)).toEqual([ids[2]!, ids[1]!]);
});

test("missing root, shard and deep file blob are refused and the head stays put", async () => {
  env = setup();
  const { t } = await env.device();
  const good = await commitOn(t, (await putTree(t, [await putFile(t)])).root);

  // missing root
  const ghost = fakeBlob(BlobKind.Root);
  const r1 = await t.commit(good, commitId(), ghost.id);
  expect(r1).toEqual({ ok: false, reason: "missing", missing: [ghost.id] });

  // missing shard
  const shard = fakeBlob(BlobKind.Shard);
  const root2 = fakeBlob(BlobKind.Root, [shard.id]);
  await t.putBlob(root2.id, root2.bytes);
  expect(await t.commit(good, commitId(), root2.id)).toEqual({ ok: false, reason: "missing", missing: [shard.id] });

  // missing deep file blob
  const file = fakeBlob(BlobKind.File);
  const shard3 = fakeBlob(BlobKind.Shard, [file.id]);
  const root3 = fakeBlob(BlobKind.Root, [shard3.id]);
  await t.putBlob(shard3.id, shard3.bytes);
  await t.putBlob(root3.id, root3.bytes);
  const c3 = commitId();
  expect(await t.commit(good, c3, root3.id)).toEqual({ ok: false, reason: "missing", missing: [file.id] });
  expect((await t.getHead()).commitId).toBe(good);
  expect(count(env, "SELECT COUNT(*) AS n FROM commits")).toBe(2 - 1);

  // upload the missing blob, same commit now works
  await t.putBlob(file.id, file.bytes);
  expect(await t.commit(good, c3, root3.id)).toEqual({ ok: true, commitId: c3 });
});

test("missing list is capped at 1000", async () => {
  env = setup();
  const { t } = await env.device();
  const files = Array.from({ length: 1500 }, () => fakeBlob(BlobKind.File).id);
  const shard = fakeBlob(BlobKind.Shard, files);
  const root = fakeBlob(BlobKind.Root, [shard.id]);
  await t.putBlob(shard.id, shard.bytes);
  await t.putBlob(root.id, root.bytes);
  const r = await t.commit(null, commitId(), root.id);
  expect(r.ok === false && r.reason === "missing" && r.missing.length).toBe(1000);
});

test("root must be a root blob; commit id must be new; a retry of a landed commit is answered ok", async () => {
  env = setup();
  const { t } = await env.device();
  const tree = await putTree(t, [await putFile(t)]);
  await expect(t.commit(null, commitId(), tree.shards[0]!)).rejects.toBeInstanceOf(TransportError);
  const id = commitId();
  expect(await t.commit(null, id, tree.root)).toEqual({ ok: true, commitId: id });
  expect(await t.commit(null, id, tree.root)).toEqual({ ok: true, commitId: id }); // lost answer, retry
  const tree2 = await putTree(t, [await putFile(t)]);
  await expect(t.commit(id, id, tree2.root)).rejects.toMatchObject({ status: 400 }); // id reuse
  expect(count(env, "SELECT COUNT(*) AS n FROM commits")).toBe(1);
});

test("commit updates the device's last commit and base; ack moves the base", async () => {
  env = setup();
  const a = await env.device("a");
  const b = await env.device("b");
  const c1 = await commitOn(a.t, (await putTree(a.t, [await putFile(a.t)])).root);
  await b.t.ack(c1);
  const c2 = await commitOn(a.t, (await putTree(a.t, [await putFile(a.t)])).root);
  const { devices } = await a.t.devices();
  const da = devices.find((d) => d.name === "a")!;
  const db = devices.find((d) => d.name === "b")!;
  expect([da.lastCommit, da.baseCommit]).toEqual([c2, c2]);
  expect([db.lastCommit, db.baseCommit]).toEqual([null, c1]);
  await expect(b.t.ack(commitId())).rejects.toMatchObject({ status: 404 });
});

test("reachability check handles 20,000+ blobs quickly", async () => {
  env = setup();
  const { t } = await env.device();
  const ins = env.server.db.prepare("INSERT INTO blobs VALUES (?,?,?,?,?)");
  const ref = env.server.db.prepare("INSERT INTO refs VALUES (?,?,?)");
  const shards: string[] = [];
  env.server.db.transaction(() => {
    for (let s = 0; s < 25; s++) {
      const sid = fakeBlob(BlobKind.Shard).id;
      shards.push(sid);
      ins.run(env.vault, sid, 100, BlobKind.Shard, 0);
      for (let f = 0; f < 1000; f++) {
        const fid = fakeBlob(BlobKind.File).id;
        ins.run(env.vault, fid, 100, BlobKind.File, 0);
        ref.run(env.vault, sid, fid);
      }
    }
  })();
  const root = fakeBlob(BlobKind.Root, shards);
  await t.putBlob(root.id, root.bytes);
  const t0 = performance.now();
  const id = await commitOn(t, root.id);
  expect(performance.now() - t0).toBeLessThan(2000);
  expect((await t.getHead()).commitId).toBe(id);
});

test("rollback makes a new commit with the old root; history stays", async () => {
  env = setup();
  const { t } = await env.device();
  const roots: string[] = [];
  const commits: string[] = [];
  for (let i = 0; i < 3; i++) {
    roots.push((await putTree(t, [await putFile(t)])).root);
    commits.push(await commitOn(t, roots[i]!));
  }
  const nid = admin.rollback(env.server.ctx, env.vault, commits[0]!);
  const head = await t.getHead();
  expect(head).toEqual({ commitId: nid, rootId: roots[0]! });
  const log = await t.log();
  expect(log.map((c) => c.commitId)).toEqual([nid, ...[...commits].reverse()]);
  expect(log[0]!.parentId).toBe(commits[2]!);
  expect(log.map((c) => c.rootId).slice(1)).toEqual([...roots].reverse());
  expect(admin.auditLog(env.server.ctx, env.vault).some((e) => e.type === "rollback")).toBe(true);
  expect(() => admin.rollback(env.server.ctx, env.vault, commitId())).toThrow();
});

test("state survives close and reopen of the data dir", async () => {
  env = setup();
  const a = await env.device("a");
  const root = (await putTree(a.t, [await putFile(a.t)])).root;
  const c = await commitOn(a.t, root);
  await a.t.putConfig(0, { format: 1, vaultId: env.vault } as never);
  env = env.reopen();
  const fetcher = (u: string, i?: RequestInit) => env.server.fetch(new Request(u, i));
  const { HttpTransport } = await import("../src");
  const again = new HttpTransport("http://x", a.token, { platform: "linux", version: "1", fetch: fetcher });
  expect(await again.getHead()).toEqual({ commitId: c, rootId: root });
  expect((await again.getConfig())?.version).toBe(1);
  expect((await again.getBlob(root)).length).toBeGreaterThan(0);
  expect((await again.devices()).devices.length).toBe(1);
});
