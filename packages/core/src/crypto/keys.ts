// Vault keys and config. See docs/FORMAT.md, "Keys" and "Vault config".

import { concat, systemRandom, utf8, type RandomBytes } from "../bytes";
import {
  EmptyPassphraseError,
  InvalidConfigError,
  RecoveryKeyFormatError,
  UnsupportedFormatError,
  WrongPassphraseError,
  WrongRecoveryKeyError,
} from "../errors";
import { NONCE_LEN, fromHex, toHex } from "../format/header";
import { FORMAT_VERSION, type KdfParams, type VaultConfig } from "../types";
import { decodeBase32, encodeBase32 } from "./base32";
import { aeadDecrypt, aeadEncrypt, argon2id, hkdfSha512, hmacSha512 } from "./primitives";

export const DEFAULT_KDF = { m: 65536, t: 3, p: 1 } as const;
export const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024;

export interface VaultKeys {
  /** The root secret. Keep it in secret storage, never in plain settings. */
  masterKey: Uint8Array;
  encKey: Uint8Array;
  idKey: Uint8Array;
  shardKey: Uint8Array;
  checkKey: Uint8Array;
}

export interface CreateVaultOptions {
  /** Lighter Argon2 settings for tests. Default m=65536, t=3, p=1. */
  kdf?: { m: number; t: number; p: number };
  chunkSize?: number;
  /** Test hook: fixed randomness. */
  random?: RandomBytes;
}

export interface CreatedVault {
  config: VaultConfig;
  /** Formatted for display: 13 groups of 4. Shown once. */
  recoveryKey: string;
  keys: VaultKeys;
}

const WRAP_AAD = "yase v1 wrap";
const CHECK_LABEL = "yase v1 check";

function normPass(p: string): Uint8Array {
  return utf8(p.normalize("NFC"));
}

export function deriveKeys(masterKey: Uint8Array, vaultId: string): VaultKeys {
  const salt = fromHex(vaultId);
  return {
    masterKey,
    encKey: hkdfSha512(masterKey, salt, "yase v1 enc"),
    idKey: hkdfSha512(masterKey, salt, "yase v1 id"),
    shardKey: hkdfSha512(masterKey, salt, "yase v1 shard"),
    checkKey: hkdfSha512(masterKey, salt, "yase v1 check"),
  };
}

export function checkValue(checkKey: Uint8Array): string {
  return toHex(hmacSha512(checkKey, utf8(CHECK_LABEL)).subarray(0, 16));
}

async function wrap(key: Uint8Array, vaultId: string, masterKey: Uint8Array, random: RandomBytes): Promise<string> {
  const nonce = random(NONCE_LEN);
  const aad = concat(utf8(WRAP_AAD), fromHex(vaultId));
  return toHex(concat(nonce, await aeadEncrypt(key, nonce, aad, masterKey)));
}

/** Returns null if the key is wrong. */
async function unwrap(key: Uint8Array, vaultId: string, wrappedHex: string): Promise<Uint8Array | null> {
  let wrapped: Uint8Array;
  try {
    wrapped = fromHex(wrappedHex);
  } catch {
    throw new InvalidConfigError("wrapped key is not hex");
  }
  if (wrapped.length !== NONCE_LEN + 32 + 16) throw new InvalidConfigError("wrapped key has the wrong length");
  const aad = concat(utf8(WRAP_AAD), fromHex(vaultId));
  try {
    return await aeadDecrypt(key, wrapped.subarray(0, NONCE_LEN), aad, wrapped.subarray(NONCE_LEN));
  } catch {
    return null;
  }
}

async function kek(passphrase: string, kdf: KdfParams): Promise<Uint8Array> {
  return argon2id(normPass(passphrase), fromHex(kdf.salt), kdf);
}

const HEX32 = /^[0-9a-f]{32}$/;

/** Validate a config from the server. Throws a typed error. Returns the same object. */
export function parseVaultConfig(input: unknown): VaultConfig {
  if (typeof input !== "object" || input === null) throw new InvalidConfigError("config is not an object");
  const c = input as Record<string, unknown>;
  if (c.format !== FORMAT_VERSION) throw new UnsupportedFormatError(`unsupported format ${String(c.format)}`);
  if (c.cipher !== "aes-256-gcm") throw new InvalidConfigError("unknown cipher");
  const hex = (k: string, re: RegExp) => {
    const v = c[k];
    if (typeof v !== "string" || !re.test(v)) throw new InvalidConfigError(`bad ${k}`);
  };
  hex("vaultId", HEX32);
  hex("check", HEX32);
  hex("wrappedByPassphrase", /^[0-9a-f]{120}$/);
  hex("wrappedByRecoveryKey", /^[0-9a-f]{120}$/);
  const cs = c.chunkSize;
  if (typeof cs !== "number" || !Number.isInteger(cs) || cs < 1 || cs > 1 << 26) throw new InvalidConfigError("bad chunkSize");
  const k = c.kdf as Record<string, unknown> | null;
  if (typeof k !== "object" || k === null || k.alg !== "argon2id") throw new InvalidConfigError("bad kdf");
  const int = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
  // Bounds stop a hostile config from asking for gigabytes of memory.
  if (!int(k.m, 8, 1 << 20) || !int(k.t, 1, 64) || !int(k.p, 1, 16)) throw new InvalidConfigError("kdf parameters out of range");
  if (typeof k.salt !== "string" || !HEX32.test(k.salt)) throw new InvalidConfigError("bad kdf salt");
  return input as VaultConfig;
}

function finish(config: VaultConfig, masterKey: Uint8Array): VaultKeys {
  if (masterKey.length !== 32) throw new InvalidConfigError("master key has the wrong length");
  const keys = deriveKeys(masterKey, config.vaultId);
  if (checkValue(keys.checkKey) !== config.check) throw new InvalidConfigError("check value mismatch: the vault config is damaged");
  return keys;
}

export function formatRecoveryKey(bytes: Uint8Array): string {
  return encodeBase32(bytes).match(/.{4}/g)!.join("-");
}

/** Tolerant: ignores case, spaces and dashes. */
export function parseRecoveryKey(text: string): Uint8Array {
  const s = text.replace(/[\s-]+/g, "").toUpperCase();
  if (s.length !== 52) throw new RecoveryKeyFormatError("A recovery key has 52 letters and digits (13 groups of 4)");
  try {
    return decodeBase32(s);
  } catch {
    throw new RecoveryKeyFormatError("The recovery key has a character that is not allowed");
  }
}

export async function createVault(passphrase: string, opts: CreateVaultOptions = {}): Promise<CreatedVault> {
  if (passphrase === "") throw new EmptyPassphraseError();
  const random = opts.random ?? systemRandom;
  const params = opts.kdf ?? DEFAULT_KDF;
  const vaultId = toHex(random(16));
  const masterKey = random(32);
  const salt = toHex(random(16));
  const recoveryBytes = random(32);
  const kdf: KdfParams = { alg: "argon2id", m: params.m, t: params.t, p: params.p, salt };
  const keys = deriveKeys(masterKey, vaultId);
  const config: VaultConfig = {
    format: FORMAT_VERSION,
    vaultId,
    cipher: "aes-256-gcm",
    chunkSize: opts.chunkSize ?? DEFAULT_CHUNK_SIZE,
    kdf,
    wrappedByPassphrase: await wrap(await kek(passphrase, kdf), vaultId, masterKey, random),
    wrappedByRecoveryKey: await wrap(recoveryBytes, vaultId, masterKey, random),
    check: checkValue(keys.checkKey),
  };
  parseVaultConfig(config);
  return { config, recoveryKey: formatRecoveryKey(recoveryBytes), keys };
}

export async function unlockWithPassphrase(config: VaultConfig, passphrase: string): Promise<VaultKeys> {
  parseVaultConfig(config);
  if (passphrase === "") throw new WrongPassphraseError();
  const master = await unwrap(await kek(passphrase, config.kdf), config.vaultId, config.wrappedByPassphrase);
  if (!master) throw new WrongPassphraseError();
  return finish(config, master);
}

export async function unlockWithRecoveryKey(config: VaultConfig, recoveryKey: string): Promise<VaultKeys> {
  parseVaultConfig(config);
  const master = await unwrap(parseRecoveryKey(recoveryKey), config.vaultId, config.wrappedByRecoveryKey);
  if (!master) throw new WrongRecoveryKeyError();
  return finish(config, master);
}

/**
 * Rewrap the master key under a new passphrase. Only `kdf.salt` and `wrappedByPassphrase`
 * change. `kdf` m/t/p are kept unless `opts.kdf` is given (the spec allows changing them
 * later, but this call does not by default).
 */
export async function changePassphrase(
  config: VaultConfig,
  keys: VaultKeys,
  newPassphrase: string,
  opts: { random?: RandomBytes } = {},
): Promise<VaultConfig> {
  if (newPassphrase === "") throw new EmptyPassphraseError();
  const random = opts.random ?? systemRandom;
  const kdf: KdfParams = { ...config.kdf, salt: toHex(random(16)) };
  const wrapped = await wrap(await kek(newPassphrase, kdf), config.vaultId, keys.masterKey, random);
  return { ...config, kdf, wrappedByPassphrase: wrapped };
}


/** Make a new recovery key. Only `wrappedByRecoveryKey` changes. The old recovery key stops working. */
export async function newRecoveryKey(
  config: VaultConfig,
  keys: VaultKeys,
  opts: { random?: RandomBytes } = {},
): Promise<{ config: VaultConfig; recoveryKey: string }> {
  const random = opts.random ?? systemRandom;
  const bytes = random(32);
  return { config: { ...config, wrappedByRecoveryKey: await wrap(bytes, config.vaultId, keys.masterKey, random) }, recoveryKey: formatRecoveryKey(bytes) };
}
