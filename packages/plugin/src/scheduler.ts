// When to sync. One sync at a time. A trigger during a sync queues one more run after it.
// Correctness never depends on a trigger: each run syncs everything.

export type Trigger = "open" | "edit" | "interval" | "background" | "manual";

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(h: unknown): void;
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (h) => globalThis.clearInterval(h as ReturnType<typeof setInterval>),
};

export const EDIT_DEBOUNCE_MS = 5_000;

export class Scheduler {
  private running: Promise<void> | null = null;
  private queued: Trigger | null = null;
  private debounce: unknown = null;
  private interval: unknown = null;
  private stopped = false;

  constructor(
    /** Runs one sync. Errors are the caller's to report; the scheduler only keeps going. */
    private run: (t: Trigger) => Promise<void>,
    private timers: Timers = realTimers,
    private debounceMs = EDIT_DEBOUNCE_MS,
  ) {}

  /** Minutes between syncs. 0 turns the interval off. */
  setInterval(minutes: number): void {
    if (this.interval !== null) this.timers.clearInterval(this.interval);
    this.interval = null;
    if (this.stopped || !(minutes > 0)) return;
    this.interval = this.timers.setInterval(() => void this.trigger("interval"), minutes * 60_000);
  }

  /** A file changed. Sync once edits have stopped for the debounce time. */
  edited(): void {
    if (this.stopped) return;
    if (this.debounce !== null) this.timers.clearTimeout(this.debounce);
    this.debounce = this.timers.setTimeout(() => {
      this.debounce = null;
      void this.trigger("edit");
    }, this.debounceMs);
  }

  get busy(): boolean {
    return this.running !== null;
  }

  /** Sync now, or right after the running sync. Resolves when the requested run is done. */
  trigger(t: Trigger): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (t !== "edit" && this.debounce !== null) {
      // This run picks up the pending edits too.
      this.timers.clearTimeout(this.debounce);
      this.debounce = null;
    }
    if (this.running) {
      // The running loop picks this up, so its promise covers the queued run too.
      this.queued ??= t;
      return this.running;
    }
    this.running = (async () => {
      let next: Trigger | null = t;
      try {
        while (next && !this.stopped) {
          this.queued = null;
          try {
            await this.run(next);
          } catch {
            // Reported by `run`. Keep the scheduler alive.
          }
          next = this.queued;
        }
      } finally {
        // In the same step as the last check of `queued`, so no trigger can slip in between.
        this.running = null;
      }
    })();
    return this.running;
  }

  /** Stop all timers. A running sync finishes on its own. */
  stop(): Promise<void> {
    this.stopped = true;
    if (this.debounce !== null) this.timers.clearTimeout(this.debounce);
    if (this.interval !== null) this.timers.clearInterval(this.interval);
    this.debounce = this.interval = null;
    return this.running ?? Promise.resolve();
  }
}
