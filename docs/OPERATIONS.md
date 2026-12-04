# Running the server

The full guide is in the [wiki](https://github.com/Hysterelius/yase/wiki). Its pages live in [`docs/wiki`](wiki/Home.md). Change them there and run `scripts/wiki.sh` to publish.

## Quick start with Docker

```sh
git clone https://github.com/Hysterelius/yase.git && cd yase
cp deploy/.env.example deploy/.env   # then set YASE_PUBLIC_URL and TRUST_PROXY in it
mkdir -p deploy/data && sudo chown 1000:1000 deploy/data
docker compose -f deploy/compose.yaml up -d
docker compose -f deploy/compose.yaml exec yase bun packages/server/src/cli.ts vault create notes
```

Scan the QR code it prints with your phone. Then open `https://<your address>/status-internal` to check the setup.

## Guide

| Page | Covers |
|---|---|
| [Install](https://github.com/Hysterelius/yase/wiki/Install) | Docker, Bun, Nix, the port, making a vault |
| [HTTPS](https://github.com/Hysterelius/yase/wiki/HTTPS) | Cloudflare (tunnel or DNS), yase's own TLS, Caddy, Tailscale |
| [Updating](https://github.com/Hysterelius/yase/wiki/Updating) | Moving to a new version, for each install |
| [Admin commands](https://github.com/Hysterelius/yase/wiki/Admin-commands) | Devices, invites, rollback, pruning |
| [Settings](https://github.com/Hysterelius/yase/wiki/Settings) | Every environment variable |
| [Backups and restore](https://github.com/Hysterelius/yase/wiki/Backups-and-restore) | Backups, restores, pruning, lost passphrase |
| [Troubleshooting](https://github.com/Hysterelius/yase/wiki/Troubleshooting) | The status page, bots, common problems |

Moving from LiveSync: see [MIGRATING.md](MIGRATING.md).
