// Random IDs and secrets made by the server.
//
// - Device IDs: cuid2. Short, safe in URLs and terminals, and they don't show when or in what order they were made.
// - Invite codes: 128 random bits as 25 lowercase letters and digits. People type them, so case doesn't matter.
// - Device tokens: 256 random bits as 43 characters of base64url. Only programs handle them.
//
// Vault, blob and commit IDs stay hex. They are part of the format: the vault ID salts the key derivation,
// and blob and commit IDs are checked as hex by every client (see docs/FORMAT.md).

import { sha3_512 } from "@noble/hashes/sha3.js";

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const toBigInt = (b: Uint8Array) => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n);

export function randomHex(bytes: number): string {
  return Buffer.from(random(bytes)).toString("hex");
}

export function randomBase64url(bytes: number): string {
  return Buffer.from(random(bytes)).toString("base64url");
}

export const INVITE_LENGTH = 25;
export const INVITE_RE = /^[0-9a-z]{25}$/;

/** For people to read and type: groups of five. Spaces are ignored when redeeming. */
export const groupInvite = (invite: string) => invite.replace(/(.{5})(?=.)/g, "$1 ");

/** 128 random bits in base36, padded to a fixed length. */
export function newInvite(): string {
  return toBigInt(random(16)).toString(36).padStart(INVITE_LENGTH, "0");
}

/** Old tokens are 64 hex characters. New ones are 43 base64url characters. Both stay valid. */
export const TOKEN_RE = /^(?:[0-9a-f]{64}|[A-Za-z0-9_-]{43})$/;

export function newToken(): string {
  return randomBase64url(32);
}

// cuid2 (github.com/paralleldrive/cuid2), written here so the server needs no extra packages.
// The npm package pulls in bignumber.js; BigInt does the same job.
const CUID_LENGTH = 24;
const fingerprint = toBigInt(random(32)).toString(36);
let counter = Math.floor(Math.random() * 476782367);

export function cuid(length = CUID_LENGTH): string {
  const letter = String.fromCharCode(97 + (random(1)[0]! % 26));
  const entropy = toBigInt(random(length)).toString(36);
  const input = `${Date.now().toString(36)}${entropy}${(counter++).toString(36)}${fingerprint}`;
  const hash = toBigInt(sha3_512(new TextEncoder().encode(input))).toString(36);
  // The first hash digit is skewed (the top of the range), so cuid2 drops it.
  return letter + hash.slice(1, length);
}

export const CUID_RE = /^[a-z][0-9a-z]{23}$/;
