# Threat model

yase protects the content of your vault from the server and from anyone who gets a copy of the server's data. It does not hide that you use it, or roughly how much you store.

## What the server can't see

- File contents, file names, folder names and paths.
- Your passphrase, master key or recovery key. None of them are ever sent.
- Which blob is which file.

## What the server can see

- How many blobs there are, their sizes and when they were uploaded.
- Which blobs are file data, shards or roots, and which blobs point to which. A shard lists the data blobs of the files in it, so the server can group blobs by shard. A root lists its shards in shard-number order, so the server can tell when the same shard number changes between commits. It learns nothing from that about paths.
- When identical content is uploaded again, because the blob ID is the same. This is what saves space on renames.
- Commit times, which device made each commit, device names, platforms, app versions and last IP addresses.
- The vault config: Argon2id settings, salt and the wrapped master key. That is enough to try passphrases offline, so use a strong one. Argon2id at 64 MiB makes each guess slow.

## What an attacker with the server can do

- **Delete or withhold data.** Encryption can't stop this. Keep backups (see [Backups and restore](https://github.com/Hysterelius/yase/wiki/Backups-and-restore)) and keep at least one device synced.
- **Serve old data.** The server could show an older head. Your devices would see that as a remote rollback. The mass-change guard stops a sync that would delete or overwrite many files.
- **Change blobs.** Any change fails authentication when a device decrypts, and the sync stops with an error. Nothing is written.
- **Swap blobs.** Each blob's key comes from its ID, and the ID is in the authenticated data, so a blob served under another ID fails to decrypt. The ID is also recomputed after decrypting.
- **Guess weak passphrases** offline from the vault config.
- **Record traffic for a future quantum computer.** The format itself is symmetric, with 256-bit keys, so it keeps about 128-bit strength. TLS key exchange is the weak part: a recording could later expose device tokens and ciphertext, not your notes. See Security notes in [FORMAT.md](FORMAT.md).

## What a proxy in front can see

Cloudflare, a tunnel or any proxy that ends TLS sees what the server sees, plus device tokens, since they ride in each request. With a token it can do what a [stolen token](#what-a-stolen-device-token-allows) allows. It still can't read your notes. If you don't want to trust a proxy with tokens, let yase do TLS itself or use Tailscale.

With `TRUST_PROXY` set, the IP in the audit log comes from a header. Only set it when every request comes through the proxy. Otherwise anyone can write that header.

## What a stolen device token allows

A token belongs to one vault. With it, someone can download ciphertext, upload junk blobs, make invites and push commits. They can't read anything without the master key. Junk commits stay in history and can be rolled back. Revoke a lost token with `yase-server device revoke`.

Changing the vault config needs a token too. A thief could replace it with junk. Every old version is kept on the server, and devices that are set up keep working, because they hold the master key.

## What a stolen device allows

A set-up device holds the master key: in Obsidian's secret storage, or in `.yase/` for the CLI with `--remember`. Treat it like the vault itself. Revoke its token. If you think the master key was copied, make a new vault and sync into it. Changing the passphrase doesn't change the master key.

## Not covered

- Malware on your own devices.
- Traffic analysis beyond what is listed above.
- A server operator who changes the server code to log your IP address and timing. The audit log already records this.
