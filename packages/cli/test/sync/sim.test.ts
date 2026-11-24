import { expect, test } from "bun:test";
import { runSim } from "./sim";

const runs = Number(process.env.YASE_SIM_RUNS ?? 50);
const seed0 = Number(process.env.YASE_SIM_SEED ?? (process.env.CI ? 20261124 : Date.now() % 1_000_000_000));

test(`three-device simulation, ${runs} runs from seed ${seed0}`, async () => {
  console.log(`simulation seed ${seed0}, ${runs} runs (YASE_SIM_SEED=${seed0} to repeat)`);
  const t0 = performance.now();
  let conflicts = 0;
  for (let i = 0; i < runs; i++) {
    const r = await runSim(seed0 + i);
    conflicts += r.conflicts;
  }
  console.log(`simulation done in ${Math.round(performance.now() - t0)} ms, ${conflicts} conflict copies in total`);
  expect(conflicts).toBeGreaterThanOrEqual(0);
}, 3_600_000);

test(`simulation with a case-insensitive device, ${Math.max(10, Math.floor(runs / 2))} runs from seed ${seed0}`, async () => {
  const n = Math.max(10, Math.floor(runs / 2));
  for (let i = 0; i < n; i++) await runSim(seed0 + i, { caseInsensitive: true });
}, 3_600_000);
