// Run a function N times and collect wall time, CPU time, peak RSS, network
// counts and server size. Summaries use median and p95.

import type { NetStats } from "./proxy";
import { dirBytes } from "./vaultstore";

export const DEFAULT_RUNS = 10;

export interface RunSample {
  wallMs: number;
  /** User plus system CPU time of this process. Other processes are not counted. */
  cpuMs: number;
  /** Highest RSS seen by sampling every 20 ms, plus the start and end values. */
  peakRssBytes: number;
  bytesUp: number;
  bytesDown: number;
  requests: number;
  /** Bytes under the server data dir after the run, when there is one. */
  serverBytes: number | null;
}

export interface Stat {
  median: number;
  p95: number;
}

export interface MetricsSummary {
  runs: number;
  wallMs: Stat;
  cpuMs: Stat;
  peakRssBytes: Stat;
  bytesUp: Stat;
  bytesDown: Stat;
  requests: Stat;
  serverBytes: Stat | null;
}

/**
 * Nearest-rank percentile. Sort ascending, take rank = ceil(p/100 * n), return
 * the value at that 1-based rank. For n = 10, p95 is the 10th value (the max).
 * The median is the 50th percentile by the same rule: for even n it is the lower
 * of the two middle values, so the result is always a value that was measured.
 */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) throw new Error("no values");
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1]!;
}

export function stat(values: readonly number[]): Stat {
  return { median: percentile(values, 50), p95: percentile(values, 95) };
}

export function summarize(samples: readonly RunSample[]): MetricsSummary {
  const col = (f: (s: RunSample) => number): Stat => stat(samples.map(f));
  const sizes = samples.map((s) => s.serverBytes).filter((x): x is number => x !== null);
  return {
    runs: samples.length,
    wallMs: col((s) => s.wallMs),
    cpuMs: col((s) => s.cpuMs),
    peakRssBytes: col((s) => s.peakRssBytes),
    bytesUp: col((s) => s.bytesUp),
    bytesDown: col((s) => s.bytesDown),
    requests: col((s) => s.requests),
    serverBytes: sizes.length === samples.length ? stat(sizes) : null,
  };
}

export interface MeasureHooks {
  /** Current network counters. Called before and after the run; the difference is used. */
  net?: () => NetStats;
  /** Server data dir to size after the run. */
  serverDir?: () => string | undefined;
}

/** Time one call of `fn`. Setup and teardown stay outside. */
export async function measureOnce<T>(fn: () => Promise<T>, hooks: MeasureHooks = {}): Promise<{ sample: RunSample; value: T }> {
  const net0 = hooks.net?.();
  let peak = process.memoryUsage.rss();
  const timer = setInterval(() => {
    const r = process.memoryUsage.rss();
    if (r > peak) peak = r;
  }, 20);
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  let value: T;
  try {
    value = await fn();
  } finally {
    clearInterval(timer);
  }
  const wallMs = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  peak = Math.max(peak, process.memoryUsage.rss());
  const net1 = hooks.net?.();
  const dir = hooks.serverDir?.();
  return {
    value,
    sample: {
      wallMs,
      cpuMs: (cpu.user + cpu.system) / 1000,
      peakRssBytes: peak,
      bytesUp: net0 && net1 ? net1.bytesUp - net0.bytesUp : 0,
      bytesDown: net0 && net1 ? net1.bytesDown - net0.bytesDown : 0,
      requests: net0 && net1 ? net1.requests - net0.requests : 0,
      serverBytes: dir ? dirBytes(dir) : null,
    },
  };
}

export interface RepeatOptions<S, X> extends MeasureHooks {
  runs?: number;
  /** Before each run, not timed. */
  setup?: (run: number) => Promise<S>;
  run: (state: S, run: number) => Promise<X>;
  /** After each run, not timed. Runs even when the run throws. */
  teardown?: (state: S, run: number) => Promise<void>;
}

export async function repeat<S, X>(opts: RepeatOptions<S, X>): Promise<{ samples: RunSample[]; extras: X[]; summary: MetricsSummary }> {
  const runs = opts.runs ?? DEFAULT_RUNS;
  const samples: RunSample[] = [];
  const extras: X[] = [];
  for (let i = 0; i < runs; i++) {
    const state = opts.setup ? await opts.setup(i) : (undefined as S);
    try {
      const { sample, value } = await measureOnce(() => opts.run(state, i), opts);
      samples.push(sample);
      extras.push(value);
    } finally {
      await opts.teardown?.(state, i);
    }
  }
  return { samples, extras, summary: summarize(samples) };
}
