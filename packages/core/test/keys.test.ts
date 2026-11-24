import { expect, test } from "bun:test";
import {
  changePassphrase,
  checkValue,
  createVault,
  deriveKeys,
  InvalidConfigError,
  parseVaultConfig,
  UnsupportedFormatError,
  unlockWithPassphrase,
  unlockWithRecoveryKey,
  WrongPassphraseError,
  WrongRecoveryKeyError,
  RecoveryKeyFormatError,
  DEFAULT_KDF,
  newRecoveryKey,
  EmptyPassphraseError,
  type VaultConfig,
} from "../src";
import { FAST_KDF, hex } from "./helpers";

const kdf = FAST_KDF;

test("default Argon2 parameters are 64 MiB, 3 passes, 1 lane", () => {
  expect(DEFAULT_KDF).toEqual({ m: 65536, t: 3, p: 1 });
});

test("create then unlock with passphrase and with recovery key give the same keys", async () => {
  const v = await createVault("pässphrase", { kdf });
  const a = await unlockWithPassphrase(v.config, "pässphrase");
  const b = await unlockWithRecoveryKey(v.config, v.recoveryKey);
  expect(a).toEqual(v.keys);
  expect(b).toEqual(v.keys);
  expect(v.config.kdf).toMatchObject({ ...kdf, alg: "argon2id" });
  expect(v.config.chunkSize).toBe(8 * 1024 * 1024);
});

test("passphrase is NFC-normalised", async () => {
  const v = await createVault("café", { kdf });
  const k = await unlockWithPassphrase(v.config, "café");
  expect(k).toEqual(v.keys);
});

test("wrong passphrase fails with a typed error, and a retry still works", async () => {
  const v = await createVault("right", { kdf });
  await expect(unlockWithPassphrase(v.config, "wrong")).rejects.toBeInstanceOf(WrongPassphraseError);
  await expect(unlockWithPassphrase(v.config, "")).rejects.toBeInstanceOf(WrongPassphraseError);
  await expect(unlockWithPassphrase(v.config, "right ")).rejects.toBeInstanceOf(WrongPassphraseError);
  expect(await unlockWithPassphrase(v.config, "right")).toEqual(v.keys);
});

test("an empty passphrase is refused when setting, and never unlocks", async () => {
  await expect(createVault("", { kdf })).rejects.toBeInstanceOf(EmptyPassphraseError);
  const v = await createVault("x", { kdf });
  await expect(changePassphrase(v.config, v.keys, "")).rejects.toBeInstanceOf(EmptyPassphraseError);
});

test("wrong recovery key is a typed error; a badly formed one is a different typed error", async () => {
  const a = await createVault("x", { kdf });
  const b = await createVault("x", { kdf });
  await expect(unlockWithRecoveryKey(a.config, b.recoveryKey)).rejects.toThrow(WrongRecoveryKeyError);
  await expect(unlockWithRecoveryKey(a.config, "ABCD")).rejects.toThrow(RecoveryKeyFormatError);
});

test("changePassphrase keeps the master key, changes only salt and wrappedByPassphrase", async () => {
  const v = await createVault("old", { kdf });
  const next = await changePassphrase(v.config, v.keys, "new", {});
  const diff = Object.keys(next).filter((k) => JSON.stringify((next as never)[k]) !== JSON.stringify((v.config as never)[k]));
  expect(diff.sort()).toEqual(["kdf", "wrappedByPassphrase"]);
  expect({ ...next.kdf, salt: "" }).toEqual({ ...v.config.kdf, salt: "" });
  expect(next.kdf.salt).not.toBe(v.config.kdf.salt);
  await expect(unlockWithPassphrase(next, "old")).rejects.toBeInstanceOf(WrongPassphraseError);
  const keys = await unlockWithPassphrase(next, "new");
  expect(hex(keys.masterKey)).toBe(hex(v.keys.masterKey));
  expect(keys).toEqual(v.keys);
  // recovery key still works on the new config
  expect(await unlockWithRecoveryKey(next, v.recoveryKey)).toEqual(v.keys);
});

test("newRecoveryKey replaces only wrappedByRecoveryKey; the old key stops working", async () => {
  const v = await createVault("pw", { kdf });
  const n = await newRecoveryKey(v.config, v.keys);
  const diff = Object.keys(n.config).filter((x) => JSON.stringify((n.config as never)[x]) !== JSON.stringify((v.config as never)[x]));
  expect(diff).toEqual(["wrappedByRecoveryKey"]);
  expect(n.recoveryKey).not.toBe(v.recoveryKey);
  await expect(unlockWithRecoveryKey(n.config, v.recoveryKey)).rejects.toBeInstanceOf(WrongRecoveryKeyError);
  expect(await unlockWithRecoveryKey(n.config, n.recoveryKey)).toEqual(v.keys);
  expect(await unlockWithPassphrase(n.config, "pw")).toEqual(v.keys);
});

test("default Argon2 parameters work end to end (the one slow test)", async () => {
  const v = await createVault("slow but real");
  expect(v.config.kdf).toMatchObject({ m: 65536, t: 3, p: 1 });
  expect(await unlockWithPassphrase(v.config, "slow but real")).toEqual(v.keys);
  await expect(unlockWithPassphrase(v.config, "nope")).rejects.toBeInstanceOf(WrongPassphraseError);
}, 60000);

test("config checks: damaged check value, wrong format, hostile kdf", async () => {
  const v = await createVault("p", { kdf });
  const bad: VaultConfig = { ...v.config, check: "00".repeat(16) };
  await expect(unlockWithPassphrase(bad, "p")).rejects.toBeInstanceOf(InvalidConfigError);
  await expect(unlockWithRecoveryKey(bad, v.recoveryKey)).rejects.toThrow(InvalidConfigError);
  expect(() => parseVaultConfig({ ...v.config, format: 2 })).toThrow(UnsupportedFormatError);
  expect(() => parseVaultConfig({ ...v.config, kdf: { ...v.config.kdf, m: 2 ** 31 } })).toThrow(InvalidConfigError);
  expect(() => parseVaultConfig({ ...v.config, wrappedByPassphrase: "zz" })).toThrow(InvalidConfigError);
  expect(() => parseVaultConfig({ ...v.config, cipher: "xchacha20poly1305" })).toThrow(InvalidConfigError);
  expect(() => parseVaultConfig(null)).toThrow(InvalidConfigError);
  expect(parseVaultConfig(v.config)).toBe(v.config);
});

test("derived keys are distinct and depend on the vault ID", () => {
  const master = new Uint8Array(32).fill(7);
  const a = deriveKeys(master, "00".repeat(16));
  const b = deriveKeys(master, "01".repeat(16));
  const all = [a.encKey, a.idKey, a.shardKey, a.checkKey, b.encKey].map(hex);
  expect(new Set(all).size).toBe(5);
  expect(checkValue(a.checkKey)).toHaveLength(32);
});
