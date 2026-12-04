# yase format, version 1

This is everything you need to read a yase vault without yase. With the vault config, the blob files and the passphrase (or recovery key), you can rebuild any commit.

Format version 1 is frozen. A change makes version 2. Readers keep reading version 1. (One revision was made before anyone used it. See Changes.)

## Conventions

- Bytes are shown as hex. Blob IDs are 32 bytes, written as 64 lowercase hex characters in URLs and in the API.
- Commit IDs are 16 random bytes, written as 32 lowercase hex characters.
- `||` means concatenate. Fixed-size integers are unsigned big-endian.
- `varint` is unsigned LEB128: 7 bits a byte, low bits first, the top bit set on every byte but the last. It must be minimal (no trailing `80`), and at most 4 bytes.
- Text is UTF-8. JSON has no byte order mark.
- `deflate` means raw DEFLATE (RFC 1951, no zlib header). In Python: `zlib.decompress(data, -15)`. In a browser: `DecompressionStream("deflate-raw")`.

## Keys

```
kek        = Argon2id(passphrase, salt, m, t, p, length 32)
masterKey  = 32 random bytes, made once per vault
encKey     = HKDF-SHA512(ikm = masterKey, salt = vaultId bytes, info = "yase v1 enc",   length 32)
idKey      = HKDF-SHA512(ikm = masterKey, salt = vaultId bytes, info = "yase v1 id",    length 32)
shardKey   = HKDF-SHA512(ikm = masterKey, salt = vaultId bytes, info = "yase v1 shard", length 32)
checkKey   = HKDF-SHA512(ikm = masterKey, salt = vaultId bytes, info = "yase v1 check", length 32)
blobKey    = HKDF-SHA512(ikm = encKey, salt = empty, info = "yase v1 blob key" || blob ID bytes, length 32)
```

`vaultId bytes` is the vault ID decoded from hex (16 bytes). `blob ID bytes` is the 32-byte ID. The passphrase is NFC-normalised UTF-8.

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
  "wrappedByPassphrase": "<120 hex>",
  "wrappedByRecoveryKey": "<120 hex>",
  "check": "<32 hex>"
}
```

- `m` is in KiB. `salt` is 16 random bytes.
- `wrappedByPassphrase` = `nonce(12) || AES-256-GCM(key = kek, nonce, plaintext = masterKey, aad = "yase v1 wrap" || vaultId bytes)`. The nonce is random. The GCM output is ciphertext followed by the 16-byte tag.
- `wrappedByRecoveryKey` is the same with key = the recovery key's 32 bytes.
- `check` = first 16 bytes of `HMAC-SHA512(checkKey, "yase v1 check")`. After unwrapping, compare it. A wrong passphrase fails at unwrap, instantly. A mismatch here means a damaged config.
- Changing the passphrase replaces `kdf.salt` and `wrappedByPassphrase`. Nothing else changes.
- Making a new recovery key replaces `wrappedByRecoveryKey`. The old recovery key stops working.

## Blobs

Every stored object is a blob. A blob file is:

```
size        field
1           magic 59 ("Y")
1           format version: 01
1           kind: 01 = file data, 02 = shard, 03 = root
1           cipher: 01 = AES-256-GCM
1 to 4      ref count n, varint
32*n        refs: IDs of the blobs this one points to
0 or 12     nonce: none for file data, 12 random bytes for shards and roots
...         ciphertext || 16-byte tag
```

The header is everything before the nonce. The blob ID is not stored in the blob. It is the name the blob is stored under, so a reader always knows it before reading.

### Blob ID

```
id = first 32 bytes of HMAC-SHA512(idKey, "yase v1 blob" || kind byte || varint(n) || refs || content)
```

- For file data, content is the plaintext. For shards and roots, content is the JSON before compression, so different compressors still give the same ID.
- The refs are part of the input. Two shards with the same JSON but different refs get different IDs.
- Equal content gives an equal ID, so it is stored once.

### Encryption

```
key       = blobKey for this ID
iv        = the nonce, or 12 zero bytes for file data
aad       = header || id bytes
output    = AES-256-GCM(key, iv, aad, plaintext)
```

- Each blob has its own key, made from its ID. The ID is in the associated data, so a blob stored under another name fails to decrypt. So does any change to the kind or the refs.
- File data needs no nonce. Its key comes from the ID, and the ID comes from the plaintext, so one key only ever encrypts one plaintext. Encrypting it twice gives the same bytes.
- Shards and roots carry a random nonce. Their plaintext is deflate output, and two platforms can deflate the same JSON to different bytes. Those would share an ID and a key, so a fixed nonce would reuse the keystream. With a random nonce, the limit is about 4 billion encryptions per key, and each key belongs to one shard or root content.
- After decrypting (and inflating shards and roots), a reader recomputes the ID from the header refs and the content, and rejects a mismatch. Only someone with `encKey` could make a blob that decrypts but fails this check.

### What the server checks

The magic, version, kind and cipher bytes; that the ref count is minimal and fits the blob; that file data has no refs; that a root has at most 256 refs and repeats none; that shard refs are sorted and unique; the minimum size; and the size limit. It can't check the ID or the content, because it has no key.

### Kind 1: file data

Plaintext is the file's bytes, or one chunk of them. No refs. A file larger than `chunkSize` is split into chunks of exactly `chunkSize` bytes (the last may be shorter), each its own blob.

### Kind 2: shard

Plaintext is deflated JSON. Refs are every file data blob ID used by its entries, sorted by byte value, without repeats.

```json
{
  "v": 1,
  "files": {
    "Attachments/scan.pdf": { "b": [0, 1, 2], "m": 1764000000000, "s": 20000000 },
    "Daily/2026-11-24.md": { "b": [3], "m": 1764000000000, "s": 2048 }
  }
}
```

- Keys are vault-relative paths, `/` separated, NFC-normalised, no leading `/`.
- `b`: the file's data blobs in order, as indexes into the header refs (0 is the first ref). Concatenated plaintexts are the file. An empty file has `"b": []`. An index may repeat when a file has two equal chunks, or two files share one.
- `s`: size in bytes. `m`: modified time in ms since 1970. Informational only; never used to decide anything.
- A path belongs to shard `HMAC-SHA512(shardKey, "yase v1 shard" || path)[0]` (a number 0 to 255).
- The JSON is canonical: no spaces, and the keys of every object sorted by code point (so `b`, `m`, `s`). Equal shards have equal IDs.

### Kind 3: root

Plaintext is deflated JSON. Refs are the shard IDs, in ascending shard-number order.

```json
{ "device": "ipad", "parent": "<commit id or null>", "s": [0, 17, 255], "time": 1764000000000, "v": 1 }
```

- `s` lists the shard numbers, strictly ascending, one for each ref in the same order. Ref `i` is the shard with number `s[i]`.
- Empty shards are left out. A root has at most 256 refs.
- `parent`, `device` and `time` are informational. Because `time` differs, roots are never shared between commits.

## Commits

The server keeps commits in SQLite: `commitId`, `parentId`, `rootId`, `deviceId`, `createdAt` (server time). History is a single line. The head is the newest commit of a vault.

## Restoring a commit by hand

1. Read the vault config. Run Argon2id on the passphrase, unwrap the master key, derive the keys.
2. Read the root blob (`rootId` of the commit). Make its key from its ID, decrypt, inflate, parse. Pair each number in `s` with the ref at the same place.
3. For each shard, read, decrypt, inflate, parse. Turn each index in `b` into the ref at that place.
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

Vault, commit and blob IDs stay hex in URLs and the API. The vault ID salts the key derivation, and commit and blob IDs are checked as hex. Inside blobs, IDs are raw bytes.

### Setup link

```
obsidian://yase-setup?server=<url-encoded base URL>&invite=<invite code>
```

## Why AES-256-GCM

Measured in Bun on the development machine (phase 1): AES-256-GCM through WebCrypto ran at about 1,900 MB/s encrypting 50 MB, against about 105 MB/s for XChaCha20-Poly1305 in pure JavaScript. Phones are slower again, and the 5 second target matters more than XChaCha's larger nonce. WebCrypto AES-GCM is hardware accelerated on every target platform and needs no dependency. The bench suite records current numbers.

## Security notes

- Everything after the passphrase is symmetric: AES-256-GCM, HMAC-SHA-512, HKDF-SHA-512 and Argon2id. There is no public-key crypto in the format.
- A quantum computer with Grover's algorithm roughly halves symmetric strength. A 256-bit key keeps about 128 bits, which is still out of reach. Blob IDs are 256 bits; a quantum collision search would need about 2^85 work.
- The choices match NSA's CNSA 2.0 suite for symmetric use: AES-256 and the SHA-384 or SHA-512 family.
- The format can move to new algorithms without breaking old vaults. Each blob has a cipher byte, and the vault config names its `cipher` and `kdf`. A new algorithm gets a new value, and readers keep the old ones.
- The part exposed to a quantum attacker is TLS key exchange between devices and the server. Someone who records traffic today could decrypt the TLS layer later. They would get device tokens and the same ciphertext the server already holds, not your notes. Use a TLS stack with post-quantum key exchange (such as X25519MLKEM768) where you can.

## Size

Fixed costs a blob adds to its content:

| Blob | Header | Nonce | Tag | Total |
|---|---|---|---|---|
| File data | 5 | 0 | 16 | 21 |
| Shard or root, n refs, n < 128 | 5 + 32n | 12 | 16 | 33 + 32n |
| Shard or root, 128 ≤ n < 16384 | 6 + 32n | 12 | 16 | 34 + 32n |

Each ref is 32 bytes and appears once, in the header. The JSON points to refs by index, which takes one to a few digits instead of 66 characters for a quoted hex ID. A root holds just its shard numbers.

The ID is not stored, since the blob's name is its ID. File data stores no nonce, since its key is used once.

## Changes

- Version 1: first version.
- Version 1, revised on 4 December 2026 before anyone used it, so the version did not change: SHA-512 for every HMAC and HKDF, a key per blob, no stored ID, no nonce on file data, a 5-byte header with a varint ref count, and indexes instead of hex IDs in shard and root JSON. Earlier version 1 blobs can't be read.

- Version 1: first version.
