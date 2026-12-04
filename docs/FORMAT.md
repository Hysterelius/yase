# yase format, version 1

This is everything you need to read a yase vault without yase. With the vault config, the blob files and the passphrase (or recovery key), you can rebuild any commit.

Format version 1 is frozen. A change makes version 2. Readers keep reading version 1.

## Conventions

- Bytes are shown as hex. IDs are 32 bytes, written as 64 lowercase hex characters.
- Commit IDs are 16 random bytes, written as 32 lowercase hex characters.
- `||` means concatenate. Integers are unsigned big-endian.
- Text is UTF-8. JSON has no byte order mark.
- `deflate` means raw DEFLATE (RFC 1951, no zlib header). In Python: `zlib.decompress(data, -15)`. In a browser: `DecompressionStream("deflate-raw")`.

## Keys

```
kek        = Argon2id(passphrase, salt, m, t, p, length 32)
masterKey  = 32 random bytes, made once per vault
encKey     = HKDF-SHA256(ikm = masterKey, salt = vaultId bytes, info = "yase v1 enc",   length 32)
idKey      = HKDF-SHA256(ikm = masterKey, salt = vaultId bytes, info = "yase v1 id",    length 32)
shardKey   = HKDF-SHA256(ikm = masterKey, salt = vaultId bytes, info = "yase v1 shard", length 32)
checkKey   = HKDF-SHA256(ikm = masterKey, salt = vaultId bytes, info = "yase v1 check", length 32)
```

`vaultId bytes` is the vault ID decoded from hex (16 bytes). The passphrase is NFC-normalised UTF-8.

### Recovery key

32 random bytes, made when the vault is created. Written as RFC 4648 base32 (no padding, 52 characters) in 13 groups of 4, joined with `-`. When reading, ignore case, spaces and dashes.

## Vault config

Plain JSON, stored on the server. It holds nothing secret.

```json
{
  "format": 1,
  "vaultId": "<32 hex>",
  "cipher": "aes-256-gcm",
  "chunkSize": 8388608,
  "kdf": { "alg": "argon2id", "m": 65536, "t": 3, "p": 1, "salt": "<32 hex>" },
  "wrappedByPassphrase": "<hex>",
  "wrappedByRecoveryKey": "<hex>",
  "check": "<32 hex>"
}
```

- `m` is in KiB. `salt` is 16 random bytes.
- `wrappedByPassphrase` = `nonce(12) || AES-256-GCM(key = kek, nonce, plaintext = masterKey, aad = "yase v1 wrap" || vaultId bytes)`. The GCM output is ciphertext followed by the 16-byte tag.
- `wrappedByRecoveryKey` is the same with key = the recovery key's 32 bytes.
- `check` = first 16 bytes of `HMAC-SHA256(checkKey, "yase v1 check")`. After unwrapping, compare it. A wrong passphrase fails at unwrap, instantly. A mismatch here means a damaged config.
- Changing the passphrase replaces `kdf.salt` and `wrappedByPassphrase`. Nothing else changes.
- Making a new recovery key replaces `wrappedByRecoveryKey`. The old recovery key stops working.

## Blobs

Every stored object is a blob. A blob file is:

```
offset  size    field
0       4       magic "YAS1" (59 41 53 31)
4       1       kind: 1 = file data, 2 = shard, 3 = root
5       1       cipher: 1 = AES-256-GCM
6       2       reserved, zero
8       32      blob ID
40      4       ref count n
44      32*n    refs: IDs of the blobs this one points to
44+32n  12      nonce (random)
56+32n  ...     ciphertext || 16-byte tag
```

- Header = bytes `0 .. 44+32n`. It is the AEAD associated data, so the ID, kind and refs can't be changed without decryption failing.
- Plaintext is decrypted with `encKey`. Each blob has a fresh random nonce. Random 12-byte nonces are safe for far more blobs than a vault will ever hold (the limit is about 4 billion per key).
- Blob ID = `HMAC-SHA256(idKey, "yase v1 blob" || kind byte || content)`. For file data, content is the plaintext. For shards and roots, content is the JSON before compression, so different compressors still give the same ID. Equal content gives an equal ID, so it is stored once. After decrypting (and inflating), a reader recomputes the ID and rejects a mismatch.
- The server checks the magic, kind, cipher, that the header ID matches the URL, the ref count and the size. It can't check the ID itself because it has no key.

### Kind 1: file data

Plaintext is the file's bytes, or one chunk of them. No refs. A file larger than `chunkSize` is split into chunks of exactly `chunkSize` bytes (the last may be shorter), each its own blob.

### Kind 2: shard

Plaintext is deflated JSON. Refs are every file data blob ID used by its entries, sorted, without repeats.

```json
{
  "v": 1,
  "files": {
    "Attachments/scan.pdf": { "b": ["<id>", "<id>", "<id>"], "m": 1764000000000, "s": 20000000 },
    "Daily/2026-11-24.md": { "b": ["<id>"], "m": 1764000000000, "s": 2048 }
  }
}
```

- Keys are vault-relative paths, `/` separated, NFC-normalised, no leading `/`.
- `b`: data blob IDs in order. Concatenated plaintexts are the file. An empty file has `"b": []`.
- `s`: size in bytes. `m`: modified time in ms since 1970. Informational only; never used to decide anything.
- A path belongs to shard `HMAC-SHA256(shardKey, "yase v1 shard" || path)[0]` (a number 0 to 255).
- The JSON is canonical: no spaces, and the keys of every object sorted by code point (so `b`, `m`, `s`). Equal shards have equal IDs.

### Kind 3: root

Plaintext is deflated JSON. Refs are the shard IDs, sorted.

```json
{
  "v": 1,
  "parent": "<commit id or null>",
  "device": "ipad",
  "time": 1764000000000,
  "shards": { "0": "<id>", "17": "<id>", "255": "<id>" }
}
```

Empty shards are left out. `parent`, `device` and `time` are informational. Because `time` differs, roots are never shared between commits.

## Commits

The server keeps commits in SQLite: `commitId`, `parentId`, `rootId`, `deviceId`, `createdAt` (server time). History is a single line. The head is the newest commit of a vault.

## Restoring a commit by hand

1. Read the vault config. Run Argon2id on the passphrase, unwrap the master key, derive the keys.
2. Read the root blob (`rootId` of the commit), decrypt, inflate, parse.
3. For each shard ID, read, decrypt, inflate, parse.
4. For each file, decrypt its data blobs in order and write them to the path.

Check each decrypted blob's ID as you go.

## Server API

All requests use HTTPS and `Authorization: Bearer <device token>`, except `POST /v1/invites/redeem`. Clients also send `X-Yase-Platform` and `X-Yase-Version`. JSON bodies use `Content-Type: application/json`.

| Method and path | Body | Answer |
|---|---|---|
| `GET /v1/config` | | `{ version, config }` or 404 if not set |
| `PUT /v1/config` | `{ expectedVersion, config }` | `{ version }`, 409 if `expectedVersion` is stale. The first write uses `expectedVersion: 0`. |
| `GET /v1/head` | | `{ commitId, rootId }`, both `null` for an empty vault |
| `POST /v1/blobs/missing` | `{ ids: [...] }` (up to 10,000) | `{ missing: [...] }` |
| `PUT /v1/blobs/:id` | blob bytes | 201 created, 200 already there, 400 bad header, 413 too big |
| `GET /v1/blobs/:id` | | blob bytes or 404 |
| `POST /v1/commit` | `{ expectedHead, commitId, rootId }` | `{ commitId }`; 409 `{ head: { commitId, rootId } }` if the head moved; 422 `{ missing: [...] }` if any reachable blob is absent |
| `GET /v1/log?before=&limit=` | | `{ commits: [{ commitId, parentId, rootId, deviceId, deviceName, createdAt }] }`, newest first |
| `POST /v1/ack` | `{ commitId }` | 204. Marks this device's base, which GC keeps. |
| `GET /v1/status` | | sizes, counts, last commit, last GC |
| `GET /v1/devices` | | `{ devices: [...], events: [...] }` (last 20 audit events) |
| `POST /v1/invites` | `{ name }` | `{ invite, expiresAt }`. One-time, 10 minutes. |
| `POST /v1/invites/redeem` | `{ invite, platform, version }` | `{ token, deviceId, vaultId }` |

`expectedHead` is `null` for the first commit. Errors are `{ error: "<message>" }`.

A request with no `Authorization` header gets an empty 404, except `POST /v1/invites/redeem`. So does any path outside `/v1/`. An address with many failed requests also gets empty 404s until it calms down. A valid token is never refused this way.

### Opaque values

Clients must treat these as opaque strings. None is part of the encrypted format, so they changed without a format version bump.

| Value | Since 0.2.0 | Before |
|---|---|---|
| Device token | 43 characters of base64url (256 bits) | 64 hex characters. Still accepted. |
| Invite code | 25 characters, `0-9` and `a-z` (128 bits). The server ignores case and spaces. | 32 hex characters |
| Device ID | cuid2, 24 characters | 16 hex characters. Old IDs stay. |

Vault, commit and blob IDs stay hex. The vault ID salts the key derivation, and commit and blob IDs are checked as hex.

### Setup link

```
obsidian://yase-setup?server=<url-encoded base URL>&invite=<invite code>
```

## Why AES-256-GCM

Measured in Bun on the development machine (phase 1): AES-256-GCM through WebCrypto ran at about 1,900 MB/s encrypting 50 MB, against about 105 MB/s for XChaCha20-Poly1305 in pure JavaScript. Phones are slower again, and the 5 second target matters more than XChaCha's larger nonce. WebCrypto AES-GCM is hardware accelerated on every target platform and needs no dependency. The bench suite records current numbers.

## Changes

- Version 1: first version.
