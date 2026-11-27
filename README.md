<p align="center"><img src="assets/icon.svg" width="96" alt="yase icon: a locked chest"></p>

# yase

Yet another sync engine. It syncs an Obsidian vault across your devices through a small server you run. Everything is encrypted before it leaves the device.

It is not live sync. It syncs a few seconds after you stop typing, when you open the app and when you press sync. In return it stays correct when an app is killed mid-sync, and the server stays small.

**Status:** 0.1.0, the first release. The sync engine, server, CLI and Obsidian plugin work and are well tested. The plugin has not had months of real use yet, so keep a backup.

## How it works

- Files are encrypted and uploaded as blobs that never change.
- A sync uploads everything first, then moves one pointer. If it stops halfway, nothing is broken.
- If two devices edit the same note, yase merges the changes. If it can't, it keeps both copies.
- Deleted files go to trash and stay in history.
- Settings, themes, snippets and plugins sync too, so every device looks and works the same.
- The server only sees encrypted data. Old history is pruned each night.

## Get started

1. Run the server. [docs/OPERATIONS.md](docs/OPERATIONS.md) covers Docker with Caddy, Tailscale and backups.
2. Make a vault on the server. It prints a one-time invite as a link and a QR code.
3. Install the plugin through [BRAT](https://github.com/TfTHacker/obsidian42-brat): add `Hysterelius/yase` as a beta plugin.
4. Scan the QR code with your phone camera, or run "yase: Set up with an invite" on a computer. Choose a passphrase. Write down the recovery key it shows.
5. To add another device, use "yase: Add a device" on one that is set up.

The plugin has four settings: server URL, device token, passphrase and the auto-sync interval. See [packages/plugin/README.md](packages/plugin/README.md).

There is also a command line tool for syncing a folder, checking the vault and restoring old versions:

```sh
bun packages/cli/src/cli.ts --help
```

## Docs

- [How a sync works](docs/SYNC.md): the steps, what syncs, merging and conflicts.
- [Wire format](docs/FORMAT.md): blobs, manifests, keys.
- [Threat model](docs/THREAT-MODEL.md): what the server and an attacker can and can't see.
- [Running the server](docs/OPERATIONS.md): deploy, backups, restore, lost passphrase.
- [Moving from Self-hosted LiveSync](docs/MIGRATING.md).

## Build and test

```sh
bun install
bun test
bun run typecheck
bun run lint
cd packages/plugin && bun run build   # writes dist/main.js, manifest.json, styles.css
bun run bench                         # writes bench/results/*.json and the table below
```

## Performance

<!-- BENCH:START -->
These numbers come from `bun run bench`. The script writes them from `bench/results/*.json`. Nobody types them in. `bun run bench:check` fails when this section is out of date.

### Environment

No results yet. Run `bun run bench` to write them.

### How to read the tables

- Median and p95 use the nearest-rank method over the runs.
- Bytes and requests are counted at the throttling proxy. They cover request and response bodies, not headers.
- "vs naive" and "vs tar" divide the yase result by the baseline result. Below 1x means yase used less. The naive baseline uploads each changed file as its own encrypted object. The tar baseline uploads the whole vault as one encrypted tar.
- Network profiles: LAN has no limit. Good mobile is 20 Mbit/s each way with 60 ms round trip. Bad mobile is 3 Mbit/s each way with 200 ms round trip.
- Packet loss was not applied. A proxy in user space can't drop packets, and `tc netem` was not used.
- Mobile cold start is approximate here. Real numbers need a real device.

### LAN

| Scenario | Vault | Median | p95 | Bytes up | Bytes down | Requests | vs naive baseline | vs tar baseline |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1. Initial upload | - | not run (no result yet) | - | - | - | - | - | - |
| 2. Initial download, fresh device | - | not run (no result yet) | - | - | - | - | - | - |
| 3. No-op sync | - | not run (no result yet) | - | - | - | - | - | - |
| 4. One note edited | - | not run (no result yet) | - | - | - | - | - | - |
| 5. 100 notes edited | - | not run (no result yet) | - | - | - | - | - | - |
| 6. One 5 MB image added | - | not run (no result yet) | - | - | - | - | - | - |
| 7. Rename 500 files | - | not run (no result yet) | - | - | - | - | - | - |
| 8. Same note edited on two devices (merge time and correctness) | - | not run (no result yet) | - | - | - | - | - | - |
| 9. Cold start, mobile profile, 5,000 notes, one remote change | - | not run (no result yet) | - | - | - | - | - | - |
| 10. Interrupted sync recovery | - | not run (no result yet) | - | - | - | - | - | - |

### Good mobile

| Scenario | Vault | Median | p95 | Bytes up | Bytes down | Requests | vs naive baseline | vs tar baseline |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1. Initial upload | - | not run (no result yet) | - | - | - | - | - | - |
| 2. Initial download, fresh device | - | not run (no result yet) | - | - | - | - | - | - |
| 3. No-op sync | - | not run (no result yet) | - | - | - | - | - | - |
| 4. One note edited | - | not run (no result yet) | - | - | - | - | - | - |
| 5. 100 notes edited | - | not run (no result yet) | - | - | - | - | - | - |
| 6. One 5 MB image added | - | not run (no result yet) | - | - | - | - | - | - |
| 7. Rename 500 files | - | not run (no result yet) | - | - | - | - | - | - |
| 8. Same note edited on two devices (merge time and correctness) | - | not run (no result yet) | - | - | - | - | - | - |
| 9. Cold start, mobile profile, 5,000 notes, one remote change | - | not run (no result yet) | - | - | - | - | - | - |
| 10. Interrupted sync recovery | - | not run (no result yet) | - | - | - | - | - | - |

### Bad mobile

| Scenario | Vault | Median | p95 | Bytes up | Bytes down | Requests | vs naive baseline | vs tar baseline |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1. Initial upload | - | not run (no result yet) | - | - | - | - | - | - |
| 2. Initial download, fresh device | - | not run (no result yet) | - | - | - | - | - | - |
| 3. No-op sync | - | not run (no result yet) | - | - | - | - | - | - |
| 4. One note edited | - | not run (no result yet) | - | - | - | - | - | - |
| 5. 100 notes edited | - | not run (no result yet) | - | - | - | - | - | - |
| 6. One 5 MB image added | - | not run (no result yet) | - | - | - | - | - | - |
| 7. Rename 500 files | - | not run (no result yet) | - | - | - | - | - | - |
| 8. Same note edited on two devices (merge time and correctness) | - | not run (no result yet) | - | - | - | - | - | - |
| 9. Cold start, mobile profile, 5,000 notes, one remote change | - | not run (no result yet) | - | - | - | - | - | - |
| 10. Interrupted sync recovery | - | not run (no result yet) | - | - | - | - | - | - |

### Server storage growth over 1,000 edits

Scenario 11. Sizes after applying the edits, before and after garbage collection. The raw vault is the size of the files themselves.

Not run (no result yet).

### Crypto microbenchmarks

Scenario 12.

Not run (no result yet).

WebView: not measured.

### Third-party tools

Self-hosted LiveSync, Remotely Save and other sync tools: not measured.
<!-- BENCH:END -->

## Licence

Code: [MIT](LICENSE).

Icon: [Locked chest](https://game-icons.net/1x1/lorc/locked-chest.html) by Lorc, from [game-icons.net](https://game-icons.net), [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/).
