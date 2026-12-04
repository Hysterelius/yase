# Backups and restore

## Pruning

Each night the server drops old commits by the retention rules, then deletes blobs nothing kept points to. It never deletes:

- anything the newest commit uses
- any device's last synced commit
- anything uploaded in the last 24 hours

Every run writes a report to `data/gc-reports/` first. If a run would delete more than 25% of live data, it stops and waits. Check the report, then run `gc --apply <report>`. `status` shows when this happens. See [Settings](Settings#pruning) to change the rules.

## Backups

Your devices hold a full copy of the latest vault, but not the history. Back up the server too.

1. Install `sqlite3` and `restic`, and set up a restic repository.
2. Fill in the backup part of `deploy/.env` (copy `deploy/.env.example` if you have none). With Docker, `YASE_DATA=./data` is already right.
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

[FORMAT.md](https://github.com/Hysterelius/yase/blob/main/docs/FORMAT.md) describes the format well enough to write your own restore.

## Lost passphrase

- **A device is still set up:** it holds the master key. On it, run `yase passwd <folder>` (or use the plugin) to set a new passphrase. You don't need the old one.
- **You have the recovery key:** use it wherever yase asks for the passphrase, then set a new passphrase.
- **Neither:** the vault can't be decrypted. Not by you, and not by the server. That is the point of end-to-end encryption.
