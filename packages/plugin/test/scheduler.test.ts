// The scheduler's quit path, by example and as a property.
//
// Obsidian shows "Saving..." and waits for every quit task with no time limit. yase must add a
// quit task only for edits that are not on the server yet, and must give up after the budget.

import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { QUIT_BUDGET_MS, Scheduler, type Trigger } from "../src/scheduler";
import { FakeTimers } from "./fake-timers";

/** A sync the test finishes by hand. */
function manualRuns() {
  const active: { trigger: Trigger; finish: (r: "ok" | "fail" | "throw") => void }[] = [];
  const started: Trigger[] = [];
  let most = 0;
  const run = (t: Trigger) =>
    new Promise<boolean>((resolve, reject) => {
      started.push(t);
      const me = {
        trigger: t,
        finish: (r: "ok" | "fail" | "throw") => {
          active.splice(active.indexOf(me), 1);
          if (r === "throw") reject(new Error("boom"));
          else resolve(r === "ok");
        },
      };
      active.push(me);
      most = Math.max(most, active.length);
    });
  return { run, active, started, most: () => most };
}

const ticks = async (n = 10) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

describe("scheduler quit path", () => {
  test("nothing edited: not dirty, flush returns at once without a sync", async () => {
    const timers = new FakeTimers();
    const m = manualRuns();
    const s = new Scheduler(m.run, timers);
    expect(s.dirty).toBe(false);
    await s.flush(QUIT_BUDGET_MS);
    expect(m.started).toEqual([]);
  });

  test("an edit is dirty until a sync that started after it succeeds", async () => {
    const timers = new FakeTimers();
    const m = manualRuns();
    const s = new Scheduler(m.run, timers);
    s.edited();
    expect(s.dirty).toBe(true);
    void s.trigger("manual");
    await ticks();
    // Still running: the edit is not on the server yet, so quitting must still wait.
    expect(s.dirty).toBe(true);
    m.active[0]!.finish("fail");
    await ticks();
    expect(s.dirty).toBe(true);
    void s.trigger("manual");
    await ticks();
    s.edited(); // During the run: this run may have missed it.
    m.active[0]!.finish("ok");
    await ticks();
    expect(s.dirty).toBe(true);
    void s.trigger("manual");
    await ticks();
    m.active[0]!.finish("ok");
    await ticks();
    expect(s.dirty).toBe(false);
  });

  test("flush gives up after the budget when the sync hangs", async () => {
    const timers = new FakeTimers();
    const m = manualRuns();
    const s = new Scheduler(m.run, timers);
    s.edited();
    let done = false;
    void s.flush(QUIT_BUDGET_MS).then(() => {
      done = true;
    });
    await ticks();
    expect(m.started).toEqual(["background"]);
    await timers.advance(QUIT_BUDGET_MS - 1);
    expect(done).toBe(false);
    await timers.advance(1);
    expect(done).toBe(true);
  });

  test("flush returns as soon as a quick sync is done, and leaves no timer behind", async () => {
    const timers = new FakeTimers();
    const s = new Scheduler(async () => true, timers);
    s.edited();
    await timers.advance(1000);
    // The debounce timer is still waiting; flush runs now instead.
    await s.flush(QUIT_BUDGET_MS);
    expect(s.dirty).toBe(false);
    expect(timers.jobs.size).toBe(0);
  });
});

// ---------- Property ----------

const seed = process.env.YASE_PROP_SEED ? Number(process.env.YASE_PROP_SEED) : process.env.CI ? 20261128 : Math.floor(Math.random() * 2 ** 31);
const runs = Number(process.env.YASE_PROP_RUNS ?? 300);

type Op =
  | { k: "edit" }
  | { k: "trigger"; t: Trigger }
  | { k: "advance"; ms: number }
  | { k: "finish"; r: "ok" | "fail" | "throw" }
  | { k: "flush"; budget: number }
  | { k: "interval"; minutes: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.constant({ k: "edit" as const }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("trigger" as const), t: fc.constantFrom<Trigger>("open", "manual", "interval", "background") }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant("advance" as const), ms: fc.integer({ min: 0, max: 12_000 }) }) },
  { weight: 4, arbitrary: fc.record({ k: fc.constant("finish" as const), r: fc.constantFrom<"ok" | "fail" | "throw">("ok", "ok", "fail", "throw") }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("flush" as const), budget: fc.integer({ min: 0, max: 5_000 }) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("interval" as const), minutes: fc.constantFrom(0, 1, 5) }) },
);

/** A hang must fail the run with its counterexample, not stall the test suite. */
async function withLimit(ops: Op[], body: () => Promise<void>): Promise<void> {
  let h: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    h = setTimeout(() => reject(new Error(`hung on ${JSON.stringify(ops)}`)), 2_000);
  });
  try {
    await Promise.race([body(), limit]);
  } finally {
    clearTimeout(h);
  }
}

describe("scheduler, property", () => {
  test(`dirty never lies, one sync at a time, flush keeps its budget, every edit gets synced (seed ${seed}, ${runs} runs)`, async () => {
    try {
      await fc.assert(
        fc.asyncProperty(fc.array(opArb, { maxLength: 60 }), (ops) => withLimit(ops, async () => {
          const timers = new FakeTimers();
          const m = manualRuns();
          // The spec, kept apart from the code: which edits a successful sync covered.
          let edits = 0;
          let synced = 0;
          const covers = new Map<object, number>();
          const run = (t: Trigger) => {
            const p = m.run(t);
            const me = m.active.at(-1)!;
            covers.set(me, edits);
            return p.then(
              (ok) => {
                if (ok) synced = Math.max(synced, covers.get(me)!);
                return ok;
              },
              (e: unknown) => {
                throw e;
              },
            );
          };
          const s = new Scheduler(run, timers);
          const flushes: { deadline: number; done: boolean }[] = [];

          const check = (timeMoved: boolean) => {
            expect(m.active.length).toBeLessThanOrEqual(1);
            // Quitting skips the sync only when every edit is really on the server.
            expect(s.dirty).toBe(edits > synced);
            // Fake time moves only in advance(), so a deadline can only have passed after one.
            if (timeMoved) for (const f of flushes) if (timers.now >= f.deadline) expect(f.done).toBe(true);
          };

          for (const op of ops) {
            if (op.k === "edit") {
              s.edited();
              edits++;
            } else if (op.k === "trigger") void s.trigger(op.t);
            else if (op.k === "advance") await timers.advance(op.ms);
            else if (op.k === "finish") m.active[0]?.finish(op.r);
            else if (op.k === "interval") s.setInterval(op.minutes);
            else {
              const wasDirty = s.dirty;
              const f = { deadline: timers.now + op.budget, done: false };
              flushes.push(f);
              void s.flush(op.budget).then(() => {
                f.done = true;
              });
              await ticks();
              if (!wasDirty) expect(f.done).toBe(true);
            }
            await ticks();
            check(op.k === "advance");
          }

          // Liveness: let every sync succeed and time pass. Every edit ends up synced.
          for (let i = 0; i < 20 && (s.dirty || m.active.length); i++) {
            m.active[0]?.finish("ok");
            await ticks();
            // Longer than the longest retry wait.
            await timers.advance(11 * 60_000);
            check(true);
          }
          expect(s.dirty).toBe(false);
          expect(m.most()).toBe(1 > m.started.length ? 0 : 1);
          s.setInterval(0);
          // stop() waits for a running sync, as it should. Let that one finish.
          const stopped = s.stop();
          m.active[0]?.finish("ok");
          await stopped;
          const before = m.started.length;
          s.edited();
          await timers.advance(60_000);
          expect(m.started.length).toBe(before);
          await s.flush(QUIT_BUDGET_MS);
          expect(m.started.length).toBe(before);
        })),
        { seed, numRuns: runs },
      );
    } catch (e) {
      console.error(`fast-check seed for the scheduler: ${seed} (YASE_PROP_SEED=${seed} to repeat)`);
      throw e;
    }
  }, 120_000);
});
