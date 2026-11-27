// Scenario 12: crypto microbenchmarks in Bun. The WebView is not measured here.

import { BlobKind, createVault, deriveKeys, fileBlobIds, openBlob, sealBlob, unlockWithPassphrase } from "@yase/core";
import { stat } from "../metrics";
import type { Scenario } from "./index";

const MIB = 1024 * 1024;
const REPS = 10;

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let o = 0; o < n; o += 65536) crypto.getRandomValues(out.subarray(o, Math.min(n, o + 65536)));
  return out;
}

async function times(fn: () => Promise<unknown> | unknown, reps = REPS): Promise<number[]> {
  await fn(); // warm up
  const out: number[] = [];
  for (let i = 0; i < reps; i++) {
    const t = performance.now();
    await fn();
    out.push(performance.now() - t);
  }
  return out;
}

const round = (n: number, d = 1): number => Math.round(n * 10 ** d) / 10 ** d;

/** Throughput rows: the median time gives the median MiB/s, the p95 time gives the slow end. */
function rate(operation: string, mib: number, ms: number[]) {
  const s = stat(ms);
  return { operation, median: round((mib / s.median) * 1000, 0), p95: round((mib / s.p95) * 1000, 0), unit: "MiB/s (p95 is the slow end)" };
}

export const cryptoBench: Scenario<null> = {
  id: 12,
  title: "Crypto microbenchmarks",
  vaultless: true,
  setup: async () => null,
  async run() {
    const keys = deriveKeys(randomBytes(32), "00112233445566778899aabbccddeeff");
    const rows = [];
    for (const mib of [1, 8]) {
      const data = randomBytes(mib * MIB);
      const sealed = await sealBlob(keys, BlobKind.File, data);
      rows.push(rate(`Seal file blob, ${mib} MiB (ID + AES-256-GCM)`, mib, await times(() => sealBlob(keys, BlobKind.File, data))));
      rows.push(rate(`Open file blob, ${mib} MiB (decrypt + ID check)`, mib, await times(() => openBlob(keys, sealed.bytes, sealed.id))));
    }
    const big = randomBytes(64 * MIB);
    rows.push(rate("Blob IDs of a 64 MiB file (HMAC-SHA-256)", 64, await times(() => fileBlobIds(keys.idKey, big, 8 * MIB), 5)));
    const v = await createVault("benchmark passphrase");
    const unlock = stat(await times(() => unlockWithPassphrase(v.config, "benchmark passphrase"), 5));
    rows.push({ operation: "Unlock with passphrase (Argon2id, 64 MiB, 3 passes)", median: round(unlock.median, 0), p95: round(unlock.p95, 0), unit: "ms" });
    return { rows, webview: "not measured" };
  },
  async teardown() {},
};
