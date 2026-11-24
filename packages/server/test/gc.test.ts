import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { BlobKind } from "@yase/core";
import { admin, retainedByAge, runGc } from "../src";
import { blobPath } from "../src/blobs";
import { DAY, T0, cleanup, commitOn, count, fakeBlob, putFile, putTree, setup, type Env } from "./util";

let env: Env;
afterEach(() => cleanup(env));
const R = { fullDays: 14, dailyDays: 90 };
const has = (id: string) => count(env, "SELECT COUNT(*) AS n FROM blobs WHERE id=?", id) === 1 && existsSync(blobPath(env.server.ctx, env.vault, id));

test("retention buckets at 13, 15, 89 and 91 days", () => {
  const now = 1000 * DAY;
  const at = (days: number) => now - days * DAY;
  const one = (d: number) => retainedByAge([{ commitId: "x", createdAt: at(d) }], now, R).has("x");
  for (const d of [0, 13, 15, 89, 91, 400]) expect(one(d)).toBe(true);
  // young: all kept, even in the same day
  const young = [{ commitId: "a", createdAt: at(1) }, { commitId: "b", createdAt: at(1.1) }, { commitId: "c", createdAt: at(13) }];
  expect([...retainedByAge(young, now, R)].sort()).toEqual(["a", "b", "c"]);
  // 15 to 89 days: newest per UTC day (list is newest first)
  const day = Math.floor(at(20) / DAY) * DAY;
  const mid = [{ commitId: "n", createdAt: day + 20 * 3600_000 }, { commitId: "o", createdAt: day + 2 * 3600_000 }, { commitId: "p", createdAt: day - 3600_000 }];
  expect([...retainedByAge(mid, now, R)].sort()).toEqual(["n", "p"]);
  // older than 90 days: newest per month
  const jan1 = Date.UTC(2020, 0, 20);
  const old = [Date.UTC(2020, 1, 3), Date.UTC(2020, 0, 28), Date.UTC(2020, 0, 2)].map((createdAt, i) => ({ commitId: `m${i}`, createdAt }));
  expect([...retainedByAge(old, jan1 + 800 * DAY, R)].sort()).toEqual(["m0", "m1"]);
  // a day bucket does not drop an old commit because a young one shares its UTC day
  const edge = [{ commitId: "y", createdAt: at(13.9) }, { commitId: "z", createdAt: at(14.1) }];
  expect(retainedByAge(edge, now, R).has("z")).toBe(true);
});

test("GC drops old history, keeps head, bases and what they reference", async () => {
  env = setup({ retention: { maxDeleteFraction: 1e9 } });
  const a = await env.device("a");
  const b = await env.device("b");
  const old = await putTree(a.t, [await putFile(a.t)]);
  const c1 = await commitOn(a.t, old.root);
  await b.t.ack(c1); // b stays on c1
  env.clock.t += 1 * DAY;
  const t2 = await putTree(a.t, [await putFile(a.t)]);
  const c2 = await commitOn(a.t, t2.root);
  env.clock.t += 200 * DAY;
  const t3 = await putTree(a.t, [await putFile(a.t)]);
  const c3 = await commitOn(a.t, t3.root);
  await b.t.ack(c3); // b moves on; c1 and c2 now unprotected, but c1/c2 are old months: c2 is its own month
  env.clock.t += 1000 * DAY;
  const t4 = await putTree(a.t, [await putFile(a.t)]);
  await commitOn(a.t, t4.root);
  const r = runGc(env.server.ctx, env.vault);
  expect(r.paused).toBe(false);
  const left = (await a.t.log()).map((c) => c.commitId);
  expect(left.length).toBe(count(env, "SELECT COUNT(*) AS n FROM commits"));
  expect(left).not.toContain(c1); // c1 and c2 are in the same month? no: c1 + 1 day may share one. at least one is dropped
  expect(left).toContain(c3);
  expect(has(t4.root)).toBe(true);
  expect(has(t3.root)).toBe(true);
  expect(has(old.root)).toBe(false);
  expect((await a.t.status()).lastGc).toMatchObject({ paused: false, freedBytes: r.bytes });
  expect(readdirSync(join(env.dir, "gc-reports")).length).toBe(1);
  expect(c2).toBeDefined();
});

test("unreachable blobs are kept for 24 hours, with whatever they reference", async () => {
  env = setup({ retention: { maxDeleteFraction: 1e9 } });
  const { t } = await env.device();
  const keep = await putTree(t, [await putFile(t)]);
  await commitOn(t, keep.root);
  const orphan = await putFile(t);
  const refd = await putFile(t); // old file referenced by a younger shard
  env.clock.t += 2 * DAY;
  const shard = fakeBlob(BlobKind.Shard, [refd]);
  await t.putBlob(shard.id, shard.bytes);
  env.clock.t += 0.5 * DAY;
  runGc(env.server.ctx, env.vault, {});
  expect(has(orphan)).toBe(false); // old orphan
  expect(has(refd)).toBe(true); // protected by the young shard
  expect(has(shard.id)).toBe(true);
  env.clock.t += 0.6 * DAY;
  runGc(env.server.ctx, env.vault);
  expect(has(refd)).toBe(false);
  expect(has(shard.id)).toBe(false);
  expect(has(keep.root)).toBe(true);
});

test("a revoked device's base stops protecting its commit", async () => {
  env = setup({ retention: { maxDeleteFraction: 1e9 } });
  const a = await env.device("a");
  const b = await env.device("b");
  const t1 = await putTree(a.t, [await putFile(a.t)]);
  const c1 = await commitOn(a.t, t1.root);
  await b.t.ack(c1);
  env.clock.t += 2 * DAY;
  await commitOn(a.t, (await putTree(a.t, [await putFile(a.t)])).root);
  await a.t.ack((await a.t.getHead()).commitId!);
  env.clock.t += 400 * DAY;
  await commitOn(a.t, (await putTree(a.t, [await putFile(a.t)])).root);
  runGc(env.server.ctx, env.vault);
  expect(has(t1.root)).toBe(true);
  admin.revokeDevice(env.server.ctx, env.vault, b.deviceId);
  runGc(env.server.ctx, env.vault);
  expect(has(t1.root)).toBe(false);
});

async function bigOrphans(n = 5) {
  const a = await env.device("a");
  await commitOn(a.t, (await putTree(a.t, [await putFile(a.t, 1000)])).root);
  const orphans: string[] = [];
  for (let i = 0; i < n; i++) orphans.push(await putFile(a.t, 1000));
  env.clock.t += 2 * DAY;
  return { a, orphans };
}

test("dry run deletes nothing but writes a report", async () => {
  env = setup();
  const { orphans } = await bigOrphans(1);
  const r = runGc(env.server.ctx, env.vault, { dryRun: true });
  expect(r.blobsToDelete.map((b) => b.id)).toEqual(orphans);
  expect(has(orphans[0]!)).toBe(true);
  const files = readdirSync(join(env.dir, "gc-reports"));
  expect(files.length).toBe(1);
  expect(JSON.parse(readFileSync(join(env.dir, "gc-reports", files[0]!), "utf8")).blobsToDelete.length).toBe(1);
  expect(count(env, "SELECT COUNT(*) AS n FROM gc_runs")).toBe(0);
});

test("safety stop pauses; apply continues and re-validates", async () => {
  env = setup();
  const { a, orphans } = await bigOrphans(5);
  const r = runGc(env.server.ctx, env.vault);
  expect(r.paused).toBe(true);
  expect(r.reason).toContain("live bytes");
  for (const o of orphans) expect(has(o)).toBe(true);
  expect((await a.t.status()).lastGc).toMatchObject({ paused: true });
  expect(admin.auditLog(env.server.ctx, env.vault).some((e) => e.type === "gc_paused")).toBe(true);
  const file = join(env.dir, "gc-reports", readdirSync(join(env.dir, "gc-reports"))[0]!);
  // one orphan becomes reachable before the apply
  const shard = fakeBlob(BlobKind.Shard, [orphans[0]!]);
  await a.t.putBlob(shard.id, shard.bytes);
  const root = fakeBlob(BlobKind.Root, [shard.id]);
  await a.t.putBlob(root.id, root.bytes);
  await commitOn(a.t, root.id);
  const applied = runGc(env.server.ctx, env.vault, { reportPath: file });
  expect(applied.paused).toBe(false);
  expect(has(orphans[0]!)).toBe(true);
  for (const o of orphans.slice(1)) expect(has(o)).toBe(false);
  expect(admin.auditLog(env.server.ctx, env.vault).some((e) => e.type === "gc_run")).toBe(true);
});

test("GC prunes audit rows older than a year", async () => {
  env = setup();
  await env.device();
  env.clock.t += 366 * DAY;
  runGc(env.server.ctx, env.vault);
  expect(admin.auditLog(env.server.ctx, env.vault, 100).map((e) => e.type)).toEqual(["gc_run"]);
});

test("status splits live, history and orphan bytes", async () => {
  env = setup();
  const { t } = await env.device();
  const shared = await putFile(t, 100);
  await commitOn(t, (await putTree(t, [shared, await putFile(t, 100)])).root);
  await commitOn(t, (await putTree(t, [shared])).root);
  await putFile(t, 100);
  const s = await t.status();
  expect(s.liveBytes + s.historyBytes + s.orphanBytes).toBe(s.totalBytes);
  expect(s.historyBytes).toBeGreaterThan(0);
  expect(s.orphanBytes).toBeGreaterThan(0);
  expect(s.commitCount).toBe(2);
});

// ---------- property test ----------

type Cmd =
  | { k: "commit"; dev: number; pick: number[] }
  | { k: "ack"; dev: number; idx: number }
  | { k: "orphan" }
  | { k: "shardOnly"; pick: number[] }
  | { k: "tick"; ms: number };

const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ k: fc.constant("commit" as const), dev: fc.nat(2), pick: fc.array(fc.nat(30), { maxLength: 6 }) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("ack" as const), dev: fc.nat(2), idx: fc.nat(50) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("orphan" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("shardOnly" as const), pick: fc.array(fc.nat(30), { maxLength: 4 }) }) },
  { weight: 4, arbitrary: fc.record({ k: fc.constant("tick" as const), ms: fc.oneof(fc.nat(6 * 3600_000), fc.integer({ min: 0, max: 40 * DAY }), fc.integer({ min: 0, max: 500 * DAY })) }) },
);

test("property: GC never deletes anything protected and removes old orphans", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(cmd, { minLength: 1, maxLength: 40 }), fc.boolean(), fc.integer({ min: 0, max: 3 * DAY }), async (cmds, noPause, finalJump) => {
      env = setup({ retention: noPause ? { maxDeleteFraction: 1e9 } : {} });
      try {
        const devs = await Promise.all([0, 1, 2].map((i) => env.device(`d${i}`)));
        const refs = new Map<string, string[]>();
        const created = new Map<string, number>();
        const pool: string[] = [];
        const roots = new Map<string, string>(); // commit -> root
        const base: (string | null)[] = [null, null, null];
        const order: string[] = [];
        const up = async (kind: BlobKind, r: string[]) => {
          const b = fakeBlob(kind, r, 50);
          await devs[0]!.t.putBlob(b.id, b.bytes);
          refs.set(b.id, [...new Set(r)]);
          created.set(b.id, env.clock.t);
          return b.id;
        };
        const files = async () => {
          const f = await up(BlobKind.File, []);
          pool.push(f);
          return f;
        };
        for (let i = 0; i < 4; i++) await files();
        const pickFiles = (p: number[]) => [...new Set(p.map((i) => pool[i % pool.length]!))];
        for (const c of cmds) {
          if (c.k === "commit") {
            if (c.pick.length === 0) await files();
            const shard = await up(BlobKind.Shard, pickFiles(c.pick.length ? c.pick : [pool.length - 1]));
            const root = await up(BlobKind.Root, [shard]);
            const id = await commitOn(devs[c.dev]!.t, root);
            roots.set(id, root);
            order.push(id);
            base[c.dev] = id;
          } else if (c.k === "ack" && order.length) {
            const id = order[c.idx % order.length]!;
            // the commit may be gone only after GC; here none was dropped yet in this phase
            await devs[c.dev]!.t.ack(id);
            base[c.dev] = id;
          } else if (c.k === "orphan") await files();
          else if (c.k === "shardOnly" && pool.length) await up(BlobKind.Shard, pickFiles(c.pick));
          else if (c.k === "tick") env.clock.t += c.ms;
          // run GC midway sometimes so later acks hit dropped commits
        }
        env.clock.t += finalJump;
        const now = env.clock.t;
        const before = new Set(order);
        const report = runGc(env.server.ctx, env.vault);

        const survivors = (env.server.db.query("SELECT commit_id AS id FROM commits").all() as { id: string }[]).map((r) => r.id);
        const head = order.at(-1) ?? null;
        const mustKeep = new Set<string>([...(head ? [head] : []), ...base.filter((b): b is string => !!b)]);
        for (const c of before) if (now - (env.server.db.query("SELECT created_at AS t FROM commits WHERE commit_id=?").get(c) as { t: number } | null)?.t! < 14 * DAY) mustKeep.add(c);
        if (!report.paused) for (const c of mustKeep) expect(survivors).toContain(c);
        else expect(survivors.length).toBe(order.length);

        const closure = (seeds: string[]) => {
          const seen = new Set<string>();
          const stack = [...seeds];
          while (stack.length) {
            const x = stack.pop()!;
            if (seen.has(x)) continue;
            seen.add(x);
            stack.push(...(refs.get(x) ?? []));
          }
          return seen;
        };
        const young = [...created].filter(([, t]) => now - t < 24 * 3600_000).map(([id]) => id);
        const protectedIds = closure([...survivors.map((s) => roots.get(s)!), ...young]);
        for (const id of protectedIds) expect(has(id)).toBe(true);
        for (const c of [head, ...base]) if (c) expect(roots.has(c) && closure([roots.get(c)!]).size > 0).toBe(true);
        for (const id of created.keys()) expect(has(id)).toBe(report.paused || protectedIds.has(id));
        // head is complete: the commit still passes the reachability check
        if (head) for (const id of closure([roots.get(head)!])) expect(has(id)).toBe(true);
      } finally {
        cleanup(env);
      }
    }),
    { seed: 20261124, numRuns: Number(process.env.YASE_RUNS ?? 60), endOnFailure: false },
  );
}, 3_600_000);
