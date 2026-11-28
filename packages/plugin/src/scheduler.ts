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
/** After a failed sync with edits left, try again after this, doubling up to RETRY_MAX_MS. */
export const RETRY_MIN_MS = 30_000;
export const RETRY_MAX_MS = 10 * 60_000;
/** The longest yase holds up quitting Obsidian. */
export const QUIT_BUDGET_MS = 3_000;

export class Scheduler {
  private running: Promise<void> | null = null;
  private queued: Trigger | null = null;
  private debounce: unknown = null;
  private interval: unknown = null;
  private retry: unknown = null;
  private retryMs = RETRY_MIN_MS;
  private stopped = false;
  /** Edits seen, and how many of them a sync that finished has covered. */
  private edits = 0;
  private syncedEdits = 0;

  constructor(
    /**
     * Runs one sync. Errors are the caller's to report; the scheduler only keeps going.
     * Resolve false (or throw) when the sync did not finish, so its edits still count as unsynced.
     */
    private run: (t: Trigger) => Promise<boolean | void>,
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
    this.edits++;
    if (this.debounce !== null) this.timers.clearTimeout(this.debounce);
    this.debounce = this.timers.setTimeout(() => {
      this.debounce = null;
      void this.trigger("edit");
    }, this.debounceMs);
  }

  get busy(): boolean {
    return this.running !== null;
  }

  /** True if an edit has not been synced yet. Quitting only waits for a sync when this is true. */
  get dirty(): boolean {
    return this.edits > this.syncedEdits;
  }

  /**
   * On quit: sync the unsynced edits, but give up after `budgetMs`. Every sync step is safe to
   * cut off, and the next launch finishes the job. Resolves at once when nothing is unsynced.
   */
  async flush(budgetMs: number): Promise<void> {
    if (!this.dirty || this.stopped) return;
    let h: unknown = null;
    const timeout = new Promise<void>((r) => {
      h = this.timers.setTimeout(r, budgetMs);
    });
    try {
      await Promise.race([this.trigger("background"), timeout]);
    } finally {
      this.timers.clearTimeout(h);
    }
  }

  /** Sync now, or right after the running sync. Resolves when the requested run is done. */
  trigger(t: Trigger): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.retry !== null) {
      // This run is the retry.
      this.timers.clearTimeout(this.retry);
      this.retry = null;
    }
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
      let failed = false;
      try {
        while (next && !this.stopped) {
          this.queued = null;
          // Each run syncs everything, so it covers every edit made before it started.
          const covers = this.edits;
          let ok = false;
          try {
            ok = (await this.run(next)) !== false;
          } catch {
            // Reported by `run`. Keep the scheduler alive. Its edits stay unsynced.
          }
          if (ok) {
            this.syncedEdits = Math.max(this.syncedEdits, covers);
            this.retryMs = RETRY_MIN_MS;
          } else if (this.edits > this.syncedEdits) {
            failed = true;
          }
          next = this.queued;
        }
      } finally {
        // In the same step as the last check of `queued`, so no trigger can slip in between.
        this.running = null;
        // Edits are left over after a failure: try again later, so they never wait for the next edit.
        if (failed && this.dirty && !this.stopped && this.debounce === null && this.retry === null) {
          this.retry = this.timers.setTimeout(() => {
            this.retry = null;
            void this.trigger("edit");
          }, this.retryMs);
          this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
        }
      }
    })();
    return this.running;
  }

  /** Stop all timers. A running sync finishes on its own. */
  stop(): Promise<void> {
    this.stopped = true;
    if (this.debounce !== null) this.timers.clearTimeout(this.debounce);
    if (this.interval !== null) this.timers.clearInterval(this.interval);
    if (this.retry !== null) this.timers.clearTimeout(this.retry);
    this.debounce = this.interval = this.retry = null;
    return this.running ?? Promise.resolve();
  }
}
