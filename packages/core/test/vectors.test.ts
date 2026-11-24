import { argon2id as nobleArgon2id } from "@noble/hashes/argon2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { expect, test } from "bun:test";
import { decodeBase32, encodeBase32, formatRecoveryKey, parseRecoveryKey, RecoveryKeyFormatError } from "../src";
import { aeadDecrypt, aeadEncrypt, argon2id, hmacSha256 } from "../src/crypto/primitives";
import { hex, unhex } from "./helpers";

const enc = new TextEncoder();

test("HKDF-SHA256, RFC 5869 test case 1", () => {
  const okm = hkdf(sha256, new Uint8Array(22).fill(0x0b), unhex("000102030405060708090a0b0c"), unhex("f0f1f2f3f4f5f6f7f8f9"), 42);
  expect(hex(okm)).toBe("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865");
});

test("HMAC-SHA256, RFC 4231 test cases 1 and 2", () => {
  expect(hex(hmacSha256(new Uint8Array(20).fill(0x0b), enc.encode("Hi There")))).toBe(
    "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
  );
  expect(hex(hmacSha256(enc.encode("Jefe"), enc.encode("what do ya want for nothing?")))).toBe(
    "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
  );
});

test("HMAC with several parts equals HMAC of the concatenation", () => {
  const k = enc.encode("key");
  expect(hex(hmacSha256(k, enc.encode("ab"), enc.encode("cd")))).toBe(hex(hmacSha256(k, enc.encode("abcd"))));
});

test("AES-256-GCM, McGrew and Viega test case 16 (256-bit key, with AAD)", async () => {
  const key = unhex("feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308");
  const iv = unhex("cafebabefacedbaddecaf888");
  const aad = unhex("feedfacedeadbeeffeedfacedeadbeefabaddad2");
  const pt = unhex(
    "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39",
  );
  const ct = "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662";
  const tag = "76fc6ece0f4e1768cddf8853bb2d551b";
  const sealed = await aeadEncrypt(key, iv, aad, pt);
  expect(hex(sealed)).toBe(ct + tag);
  expect(await aeadDecrypt(key, iv, aad, sealed)).toEqual(pt);
  const bad = sealed.slice();
  bad[0]! ^= 1;
  await expect(aeadDecrypt(key, iv, aad, bad)).rejects.toThrow();
  await expect(aeadDecrypt(key, iv, new Uint8Array(0), sealed)).rejects.toThrow();
});

test("Argon2id, RFC 9106 section 5.3 (noble, which supports secret and associated data)", () => {
  const tag = nobleArgon2id(new Uint8Array(32).fill(1), new Uint8Array(16).fill(2), {
    t: 3,
    m: 32,
    p: 4,
    dkLen: 32,
    key: new Uint8Array(8).fill(3),
    personalization: new Uint8Array(12).fill(4),
  });
  expect(hex(tag)).toBe("0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659");
});

test("hash-wasm Argon2id (the one core uses) agrees with noble", async () => {
  for (const [m, t, p] of [
    [8, 1, 1],
    [64, 2, 1],
    [32, 3, 4],
  ] as const) {
    const pw = enc.encode("pässword");
    const salt = new Uint8Array(16).fill(9);
    const a = await argon2id(pw, salt, { m, t, p });
    expect(hex(a)).toBe(hex(nobleArgon2id(pw, salt, { m, t, p, dkLen: 32 })));
  }
});

test("base32, RFC 4648 section 10", () => {
  const cases: [string, string][] = [
    ["", ""],
    ["f", "MY======"],
    ["fo", "MZXQ===="],
    ["foo", "MZXW6==="],
    ["foob", "MZXW6YQ="],
    ["fooba", "MZXW6YTB"],
    ["foobar", "MZXW6YTBOI======"],
  ];
  for (const [plain, coded] of cases) {
    expect(encodeBase32(enc.encode(plain), { pad: true })).toBe(coded);
    expect(encodeBase32(enc.encode(plain))).toBe(coded.replace(/=+$/, ""));
    expect(new TextDecoder().decode(decodeBase32(coded))).toBe(plain);
  }
  expect(() => decodeBase32("MZXW1")).toThrow();
});

test("recovery key: 13 groups of 4, tolerant parse", () => {
  const bytes = new Uint8Array(32).map((_, i) => i * 7 + 1);
  const text = formatRecoveryKey(bytes);
  expect(text).toMatch(/^([A-Z2-7]{4}-){12}[A-Z2-7]{4}$/);
  expect(parseRecoveryKey(text)).toEqual(bytes);
  expect(parseRecoveryKey(text.toLowerCase())).toEqual(bytes);
  expect(parseRecoveryKey(text.replaceAll("-", " "))).toEqual(bytes);
  expect(parseRecoveryKey("  " + text.replaceAll("-", "") + "\n")).toEqual(bytes);
  expect(() => parseRecoveryKey(text.slice(0, -1))).toThrow(RecoveryKeyFormatError);
  expect(() => parseRecoveryKey(text.slice(0, -1) + "1")).toThrow(RecoveryKeyFormatError);
  expect(() => parseRecoveryKey("")).toThrow(RecoveryKeyFormatError);
});
