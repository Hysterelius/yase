#!/bin/sh
# Nightly backup of a yase server data folder with restic.
# Needs: sqlite3, restic. Settings come from deploy/.env (see backup.env.example).
# Cron example (02:30, before the 03:00 prune):
#   30 2 * * * /opt/yase/deploy/backup.sh >> /var/log/yase-backup.log 2>&1
set -eu

cd "$(dirname "$0")"
[ -f .env ] && . ./.env
: "${YASE_DATA:?set YASE_DATA to the server data folder}"
: "${RESTIC_REPOSITORY:?set RESTIC_REPOSITORY}"
: "${RESTIC_PASSWORD_FILE:?set RESTIC_PASSWORD_FILE}"
export RESTIC_REPOSITORY RESTIC_PASSWORD_FILE

stage="$YASE_DATA/backup-staging"
mkdir -p "$stage"
# A consistent copy of the database while the server keeps running.
sqlite3 "$YASE_DATA/yase.db" ".backup '$stage/yase.db'"

# Blobs never change, so backing them up after the database copy is safe:
# every blob the copy refers to already exists.
restic backup --tag yase "$stage/yase.db" "$YASE_DATA/blobs"
restic forget --tag yase --keep-daily 14 --keep-weekly 8 --keep-monthly 12 --prune
rm -f "$stage/yase.db"
echo "backup done $(date -u +%FT%TZ)"
