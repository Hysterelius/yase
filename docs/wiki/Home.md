# yase server guide

yase syncs one person's Obsidian vault across devices, end-to-end encrypted. This wiki covers running the server. The code is at <https://github.com/Hysterelius/yase>.

## Get started

1. [Install](Install): run the server with Docker, Bun or Nix, and make a vault.
2. [HTTPS](HTTPS): put it on an `https://` address with Cloudflare, yase's own TLS, Caddy or Tailscale.
3. Open `https://<your address>/status-internal`. It says whether the server is ready.
4. Scan the invite QR code with your phone, or paste the link into Obsidian.

## Run it

- [Updating](Updating): move to a new version.
- [Admin commands](Admin-commands): devices, invites, rollback, pruning.
- [Settings](Settings): every environment variable.
- [Backups and restore](Backups-and-restore): backups, restores, pruning and a lost passphrase.
- [Troubleshooting](Troubleshooting): the status page, bots, and common mix-ups.

## Before you choose

- [Comparison](Comparison): yase next to Obsidian Sync, LiveSync, Remotely Save, Obsidian Git, Syncthing and cloud drives.

## Other docs in the repo

- [FORMAT.md](https://github.com/Hysterelius/yase/blob/main/docs/FORMAT.md): the wire and storage format.
- [SYNC.md](https://github.com/Hysterelius/yase/blob/main/docs/SYNC.md): how sync works.
- [THREAT-MODEL.md](https://github.com/Hysterelius/yase/blob/main/docs/THREAT-MODEL.md): what the server can and can't see.
- [MIGRATING.md](https://github.com/Hysterelius/yase/blob/main/docs/MIGRATING.md): moving from Self-hosted LiveSync.

These pages come from [`docs/wiki`](https://github.com/Hysterelius/yase/tree/main/docs/wiki) in the repo. Change them there.
