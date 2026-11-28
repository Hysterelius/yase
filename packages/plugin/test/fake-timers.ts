// Timers that only move when a test calls advance().

import type { Timers } from "../src/scheduler";

export class FakeTimers implements Timers {
  now = 0;
  private next = 1;
  jobs = new Map<number, { at: number; fn: () => void; every: number | null }>();
  setTimeout(fn: () => void, ms: number) {
    const id = this.next++;
    this.jobs.set(id, { at: this.now + ms, fn, every: null });
    return id;
  }
  clearTimeout(h: unknown) {
    this.jobs.delete(h as number);
  }
  setInterval(fn: () => void, ms: number) {
    const id = this.next++;
    this.jobs.set(id, { at: this.now + ms, fn, every: ms });
    return id;
  }
  clearInterval(h: unknown) {
    this.jobs.delete(h as number);
  }
  async advance(ms: number) {
    const end = this.now + ms;
    for (let fired = 0; ; fired++) {
      if (fired > 100_000) throw new Error("FakeTimers: more than 100000 timers fired in one advance, a timer loop?");
      const due = [...this.jobs].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, j] = due;
      this.now = j.at;
      if (j.every) j.at += j.every;
      else this.jobs.delete(id);
      j.fn();
      await Promise.resolve();
    }
    this.now = end;
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }
}
