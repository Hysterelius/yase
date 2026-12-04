#!/usr/bin/env bash
# Publish docs/wiki to the GitHub wiki. GitHub only makes the wiki repo once a first page is saved on the
# website: open https://github.com/Hysterelius/yase/wiki, click "Create the first page", save, then run this.
set -euo pipefail
root=$(git rev-parse --show-toplevel)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git clone -q https://github.com/Hysterelius/yase.wiki.git "$tmp"
find "$tmp" -maxdepth 1 -name '*.md' -delete
cp "$root"/docs/wiki/*.md "$tmp"/
cd "$tmp"
git add -A
if git diff --cached --quiet; then echo "wiki is up to date"; exit 0; fi
git commit -qm "Update from docs/wiki at $(git -C "$root" rev-parse --short HEAD)"
git push -q origin HEAD
echo "pushed to https://github.com/Hysterelius/yase/wiki"
