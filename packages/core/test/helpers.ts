import { BlobKind, chunkFile, toHex, type RandomBytes } from "../src";
import { hmacSha512 } from "../src/crypto/primitives";

/** Light Argon2 settings so tests stay fast. */
export const FAST_KDF = { m: 8, t: 1, p: 1 } as const;

/** fast-check settings: fixed seed in CI, random locally. Failures print the seed. */
export function fcParams(numRuns = 100): { numRuns: number; seed?: number; verbose?: boolean } {
  const ci = Boolean(process.env.CI);
  return ci ? { numRuns, seed: 20261124 } : { numRuns };
}

/** Deterministic bytes: the nth byte handed out is (n * 31 + seed) mod 256. */
export function seqRandom(seed = 0): RandomBytes {
  let n = 0;
  return (len) => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = (n++ * 31 + seed) & 255;
    return out;
  };
}

export function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export function unhex(s: string): Uint8Array {
  return new Uint8Array((s.match(/../g) ?? []).map((x) => parseInt(x, 16)));
}

const BLOB_LABEL = new TextEncoder().encode("yase v1 blob");

/** A file's data blob IDs joined with ",", worked out synchronously the way blobId does (kind 1, no refs). */
export function syncFileIds(idKey: Uint8Array, data: Uint8Array, chunkSize: number): string {
  return chunkFile(data, chunkSize)
    .map((c) => toHex(hmacSha512(idKey, BLOB_LABEL, new Uint8Array([BlobKind.File, 0]), c).subarray(0, 32)))
    .join(",");
}
