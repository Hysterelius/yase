# How a sync works

This is the client algorithm in `packages/core/src/sync`. Every step is safe to stop at any point and run again.

## Local state

Each device keeps, outside the synced files (`.obsidian/plugins/yase/state/` in Obsidian, `.yase/` for the CLI):

- `base.json`: the last commit this device fully synced, and its file list (path to blob IDs and size). This is the "base" for three-way decisions.
- `scan-cache.json`: path to size, mtime and blob IDs. Only a hint to skip rehashing.
- `pending.json`: present only between a commit and the end of applying it.
- `config.json`: server, vault ID, device ID (not secrets).

Each file is written to a temp file then renamed, so it is either old or new, never half.

## Steps

1. **Recover.** If `pending.json` exists, finish it first (see below).
2. **Read the head** from the server.
3. **Scan.** List local files, skipping the fixed skip list. Hash only files whose size or mtime differ from the scan cache. A file's identity is its list of blob IDs.
4. **Load remote.** If the head differs from the base, fetch the head's root and only the shards whose IDs differ from the base's.
5. **Decide per path** with base B, local L, remote R:
   - L = B: take R (add, change or delete).
   - R = B: keep L.
   - L = R: nothing to do.
   - Both changed, text: layered merge with the base content. Clean: use it. Not clean: keep L at the path, write R as a conflict copy.
   - Both changed, JSON: merge by key. Clashing keys: L wins in the file, R goes to a conflict copy.
   - Both changed, binary: keep L, R as a conflict copy.
   - Deleted on one side, changed on the other: keep the changed one.
   - Both added the same path with different content: treat B as empty.
6. **Guard.** If local deletes plus overwrites exceed 10% of files or 50 files, stop and ask.
7. **Upload** if the result differs from the head: ask `/blobs/missing`, upload data blobs, then shards, then the root.
8. **Write `pending.json`**: the new commit ID, its file list, and every local write planned (path, content blob IDs, and the blob IDs the file had when scanned).
9. **Commit** with compare-and-swap. On 409: delete `pending.json`, go back to step 2 with the same base. Give up after 5 tries.
10. **Apply** the planned local writes. Before each one, check the file still has the content it had when scanned. If it changed since, don't overwrite it: write the incoming version as a conflict copy. Deleted or overwritten files go to `.trash/yase/`.
11. **Finish**: write `base.json` with the new commit, delete `pending.json`, then tell the server with `POST /v1/ack`.

If nothing changed locally and only the remote moved, there is no commit. Steps 8 to 11 still run, with the head as the new base.

### Recovering `pending.json`

Look for the pending commit ID in the server log (or as the head).

- Found: the commit happened. Run steps 10 and 11. Writes already done are detected because the file already matches its target.
- Not found: the commit never happened. Delete `pending.json`. The uploaded blobs are harmless orphans.

## Rules the tests check

- No edit is ever lost. After any run, interrupted or not, every version a device had is in the vault, in a conflict copy, in local trash or in server history.
- The server head always points at a complete commit.
- Running sync twice in a row with no changes makes no commit and transfers almost nothing.
- Devices that stop editing and sync in any order end with identical files.

## Paths

- Paths are NFC-normalised before anything else.
- On a case-insensitive file system, if two remote paths differ only by case, the second is not written locally. A warning is shown, and the file stays on the server. It is not treated as deleted.
- On Windows, names with `< > : " | ? *`, a trailing dot or space, or reserved names (`CON`, `NUL`, `COM1` and so on) are not written locally. Same handling: warn, keep on the server, not a delete.
- Files skipped this way are recorded in `base.json` as not present locally, so their absence is never read as a delete.
