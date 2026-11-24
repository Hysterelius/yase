import { describe, expect, test } from "bun:test";
import { measureOnce, percentile, repeat, stat, summarize, type RunSample } from "../src/metrics";

describe("percentile (nearest rank)", () => {
  test("p95 of 10 values is the largest", () => {
    expect(percentile([5, 1, 3, 2, 4, 6, 7, 8, 9, 10], 95)).toBe(10);
  });
  test("p95 of 100 values is the 95th", () => {
    const v = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(v, 95)).toBe(95);
    expect(percentile(v, 50)).toBe(50);
  });
  test("median: odd count is the middle, even count is the lower middle", () => {
    expect(percentile([3, 1, 2], 50)).toBe(2);
    expect(percentile([4, 1, 3, 2], 50)).toBe(2);
  });
  test("one value", () => {
    expect(stat([7])).toEqual({ median: 7, p95: 7 });
  });
  test("empty input throws", () => {
    expect(() => percentile([], 50)).toThrow();
  });
  test("does not change its input", () => {
    const v = [3, 1, 2];
    percentile(v, 50);
    expect(v).toEqual([3, 1, 2]);
  });
});

describe("summarize", () => {
  const s = (n: number, serverBytes: number | null = null): RunSample => ({ wallMs: n, cpuMs: n, peakRssBytes: n, bytesUp: n * 2, bytesDown: n * 3, requests: n, serverBytes });
  test("per column stats", () => {
    const m = summarize([s(1), s(2), s(3), s(4), s(5)]);
    expect(m.runs).toBe(5);
    expect(m.wallMs).toEqual({ median: 3, p95: 5 });
    expect(m.bytesDown).toEqual({ median: 9, p95: 15 });
    expect(m.serverBytes).toBeNull();
  });
  test("server bytes only when every run has them", () => {
    expect(summarize([s(1, 10), s(2, 20)]).serverBytes).toEqual({ median: 10, p95: 20 });
    expect(summarize([s(1, 10), s(2)]).serverBytes).toBeNull();
  });
});

describe("measureOnce and repeat", () => {
  test("measures wall time, net diff and runs setup and teardown outside the timing", async () => {
    let up = 100;
    const calls: string[] = [];
    const r = await repeat({
      runs: 3,
      net: () => ({ requests: 0, bytesUp: up, bytesDown: 0 }),
      setup: async (i) => (calls.push(`setup${i}`), up += 1000, i),
      run: async (i) => {
        await Bun.sleep(20);
        up += 5;
        return i;
      },
      teardown: async (i) => void calls.push(`teardown${i}`),
    });
    expect(calls).toEqual(["setup0", "teardown0", "setup1", "teardown1", "setup2", "teardown2"]);
    expect(r.samples.every((x) => x.bytesUp === 5)).toBe(true);
    expect(r.summary.wallMs.median).toBeGreaterThanOrEqual(18);
    expect(r.summary.wallMs.median).toBeLessThan(200);
    expect(r.extras).toEqual([0, 1, 2]);
  });

  test("peak RSS sees a big allocation and CPU time counts work", async () => {
    const { sample } = await measureOnce(async () => {
      const big = new Uint8Array(200 * 1024 * 1024);
      big.fill(1);
      let x = 0;
      for (let i = 0; i < 2e7; i++) x += i;
      await Bun.sleep(60);
      return x + big[5]!;
    });
    expect(sample.peakRssBytes).toBeGreaterThan(150 * 1024 * 1024);
    expect(sample.cpuMs).toBeGreaterThan(5);
  });
});
