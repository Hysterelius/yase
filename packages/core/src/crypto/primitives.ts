// Thin wrappers over the audited primitives so the rest of core never imports them directly.
// SHA-512 everywhere (CNSA 2.0 lists SHA-384 or SHA-512).

import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { concat, utf8 } from "../bytes";

type Buf = Uint8Array<ArrayBuffer>;
const buf = (b: Uint8Array): Buf => b as Buf;

/** HMAC-SHA-512 of the concatenated parts, in JavaScript. Fastest for small inputs. */
export function hmacSha512(key: Uint8Array, ...parts: Uint8Array[]): Uint8Array {
  const h = hmac.create(sha512, key);
  for (const p of parts) h.update(p);
  return h.digest();
}

/** Above this many bytes, WebCrypto is faster than JavaScript despite its async start-up cost. */
export const WEBCRYPTO_MIN = 64 * 1024;

/** HMAC-SHA-512 of the concatenated parts. Same bytes as `hmacSha512`; native WebCrypto for large input. */
export async function hmacSha512Async(key: Uint8Array, ...parts: Uint8Array[]): Promise<Uint8Array> {
  let n = 0;
  for (const p of parts) n += p.length;
  if (n < WEBCRYPTO_MIN) return hmacSha512(key, ...parts);
  const k = await crypto.subtle.importKey("raw", buf(key), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, buf(parts.length === 1 ? parts[0]! : concat(...parts))));
}

export function hkdfSha512(ikm: Uint8Array, salt: Uint8Array, info: string | Uint8Array, length = 32): Uint8Array {
  return hkdf(sha512, ikm, salt, typeof info === "string" ? utf8(info) : info, length);
}

async function aesKey(key: Uint8Array, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", buf(key), "AES-GCM", false, [usage]);
}

/** AES-256-GCM. Output is ciphertext followed by the 16-byte tag. */
export async function aeadEncrypt(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const out = await crypto.subtle.encrypt({ name: "AES-GCM", iv: buf(nonce), additionalData: buf(aad), tagLength: 128 }, await aesKey(key, "encrypt"), buf(plaintext));
  return new Uint8Array(out);
}

/** Throws if authentication fails. */
export async function aeadDecrypt(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
  const out = await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf(nonce), additionalData: buf(aad), tagLength: 128 }, await aesKey(key, "decrypt"), buf(sealed));
  return new Uint8Array(out);
}

export interface Argon2Params {
  m: number;
  t: number;
  p: number;
}

/** Argon2id through hash-wasm. The WASM is only loaded when this is first called. */
export async function argon2id(password: Uint8Array, salt: Uint8Array, params: Argon2Params): Promise<Uint8Array> {
  const { argon2id: run } = await import("hash-wasm");
  return run({
    password,
    salt,
    iterations: params.t,
    parallelism: params.p,
    memorySize: params.m,
    hashLength: 32,
    outputType: "binary",
  });
}
