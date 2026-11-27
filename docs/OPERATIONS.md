# Running the server

## Start it

You need Docker, a domain name, and ports 80 and 443 open. If you use Tailscale instead, skip to [Tailscale](#tailscale).

1. Copy `deploy/` to the server.
2. In `deploy/compose.yaml`, set `YASE_PUBLIC_URL` to your address. In `deploy/Caddyfile`, set the domain.
3. Start it:

   ```sh
   docker compose -f deploy/compose.yaml up -d
   ```

4. Make a vault. This prints a one-time invite and a QR code:

   ```sh
   docker compose -f deploy/compose.yaml exec yase bun packages/server/src/cli.ts vault create notes
   ```

5. Scan the QR code with your phone, or paste the link into Obsidian on a computer. You have 10 minutes.

Without Docker: install Bun 1.4.5 or later, run `bun install`, then `YASE_DATA=./data bun packages/server/src/cli.ts serve`.

### Tailscale

Run the server on any machine in your tailnet, then let Tailscale handle HTTPS:

```sh
YASE_DATA=./data PORT=8787 bun packages/server/src/cli.ts serve
tailscale serve --bg 8787
```

Set `YASE_PUBLIC_URL` to the `https://<machine>.<tailnet>.ts.net` address Tailscale prints. Your devices must be on the tailnet to sync.

## Admin commands

Run these on the server. There is no admin web page.

| Command | Does |
|---|---|
| `vault create <name>` | Makes a vault and prints a first invite |
| `device add <vault> <name>` | Prints an invite, setup link and QR code |
| `device list <vault>` | Shows devices, last seen and last IP |
| `device revoke <vault> <deviceId>` | Stops a device syncing. Can't be undone. |
| `rollback <vault> <commitId>` | Makes the vault look like that commit again |
| `gc --dry-run` | Shows what pruning would delete |
| `gc --apply <report>` | Runs a paused prune |
| `audit <vault>` | Shows the audit log |
| `status <vault>` | Shows sizes and the last prune |

Prefix each with `bun packages/server/src/cli.ts` (or `docker compose … exec yase bun packages/server/src/cli.ts`).

## Settings

All optional, as environment variables.

| Variable | Default | Meaning |
|---|---|---|
| `YASE_DATA` | `./data` | Data folder |
| `PORT` | `8787` | Port |
| `YASE_PUBLIC_URL` | `http://localhost:8787` | Address used in setup links |
| `TRUST_PROXY` | off | Read the client IP from `X-Forwarded-For`. Turn on behind Caddy. |
| `YASE_GC_HOUR` | `3` | Hour of the nightly prune, server time |
| `YASE_RETAIN_FULL_DAYS` | `14` | Keep every commit this long |
| `YASE_RETAIN_DAILY_DAYS` | `90` | Then one a day until this age, then one a month |
| `YASE_GC_MAX_DELETE_FRACTION` | `0.25` | Pause a prune that would delete more than this share of live data |
| `YASE_MAX_BLOB_BYTES` | `16777216` | Largest upload |
| `YASE_RATE_PER_SEC`, `YASE_RATE_BURST` | `50`, `200` | Requests per device |

## Pruning

Each night the server drops old commits by the retention rules, then deletes blobs nothing kept points to. It never deletes:

- anything the newest commit uses
- any device's last synced commit
- anything uploaded in the last 24 hours

Every run writes a report to `data/gc-reports/` first. If a run would delete more than 25% of live data, it stops and waits. Check the report, then run `gc --apply <report>`. `status` shows when this happens.

## Backups

Your devices hold a full copy of the latest vault, but not the history. Back up the server too.

1. Install `sqlite3` and `restic`, and set up a restic repository.
2. Copy `deploy/backup.env.example` to `deploy/.env` and fill it in.
3. Run `deploy/backup.sh` once by hand, then add it to cron for 02:30.

The script copies the database safely while the server runs, then backs up the copy and the blob folder. Blobs never change, so the copy and the blobs always match.

## Restore the server

1. Stop the server.
2. `restic restore latest --target /tmp/yase-restore`
3. Put `yase.db` and `blobs/` back in the data folder.
4. Start the server. Run `yase fsck <folder>` from a device to check every blob.

Devices that synced after the backup see the server as behind. They push their changes on the next sync.

## Restore a vault into a plain folder

You need the server address, a device token and your passphrase or recovery key:

```sh
yase restore --server https://yase.example.com --token <token> --commit <id> --out ./restored
```

[FORMAT.md](FORMAT.md) describes the format well enough to write your own restore.

## Lost passphrase

- **A device is still set up:** it holds the master key. On it, run `yase passwd <folder>` (or use the plugin) to set a new passphrase. You don't need the old one.
- **You have the recovery key:** use it wherever yase asks for the passphrase, then set a new passphrase.
- **Neither:** the vault can't be decrypted. Not by you, and not by the server. That is the point of end-to-end encryption.

## Moving from LiveSync

1. Run a final LiveSync sync on every device and check they match.
2. Turn LiveSync off on every device.
3. Create the yase vault from one device. It uploads everything.
4. On each other device, set up yase and choose **Use server copy**. Your local files go to `.trash/yase/` for 30 days.
5. When all is well, stop CouchDB.
