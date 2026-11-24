// Microbenchmark, not a test. Run: bun packages/core/test/cipher-speed.ts
// Measures AES-256-GCM (as core uses it) and the unlock time at the default Argon2id settings.
import { DEFAULT_KDF, createVault, unlockWithPassphrase } from "../src";
import { aeadDecrypt, aeadEncrypt } from "../src/crypto/primitives";

async function time(label: string, mb: number, fn: () => Promise<unknown>, runs = 3) {
  await fn(); // warm up
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await fn();
    times.push(performance.now() - t);
  }
  const best = Math.min(...times);
  console.log(`${label.padEnd(26)} ${String(mb).padStart(2)} MB  best ${best.toFixed(1)} ms  ${((mb / best) * 1000).toFixed(0)} MB/s`);
}

for (const mb of [1, 8, 50]) {
  const data = new Uint8Array(mb * 1024 * 1024);
  for (let o = 0; o < data.length; o += 65536) crypto.getRandomValues(data.subarray(o, o + 65536));
  const key = crypto.getRandomValues(new Uint8Array(32));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const aad = new Uint8Array(44);
  const sealed = await aeadEncrypt(key, nonce, aad, data);
  await time("aes-256-gcm encrypt", mb, () => aeadEncrypt(key, nonce, aad, data));
  await time("aes-256-gcm decrypt", mb, () => aeadDecrypt(key, nonce, aad, sealed));
}

console.log(`Argon2id default params ${JSON.stringify(DEFAULT_KDF)}`);
const created = performance.now();
const v = await createVault("benchmark passphrase");
console.log(`createVault              ${(performance.now() - created).toFixed(0)} ms (one Argon2id run)`);
for (let i = 0; i < 3; i++) {
  const t = performance.now();
  await unlockWithPassphrase(v.config, "benchmark passphrase");
  console.log(`unlockWithPassphrase     ${(performance.now() - t).toFixed(0)} ms`);
}
