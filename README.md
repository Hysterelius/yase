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

1. Run the server from <https://github.com/Hysterelius/yase> with Docker, Bun or Nix. Put it behind Cloudflare, Caddy or Tailscale, or let it do TLS and HTTP/3 itself. The [wiki](https://github.com/Hysterelius/yase/wiki) covers each, plus updates and backups.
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
- [Running the server](https://github.com/Hysterelius/yase/wiki): install, HTTPS, updates, backups, troubleshooting. Summary in [docs/OPERATIONS.md](docs/OPERATIONS.md).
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

- Tested on: 8-core AMD Ryzen, Linux
- Bun: 1.4.6
- Commit: eefd499 (dirty)
- Runs per result: 1 to 5

### How to read the results

- The charts show medians. The tables under "All numbers" have every number, including p95.
- Charts on a log scale say so under the axis. A cell that was not run says "not run" and never draws as a bar.
- Median and p95 use the nearest-rank method over the runs.
- Bytes and requests are counted at the throttling proxy. They cover request and response bodies, not headers.
- "vs naive" and "vs tar" divide the yase result by the baseline result. Below 1x means yase used less. The naive baseline uploads each changed file as its own encrypted object. The tar baseline uploads the whole vault as one encrypted tar.
- Network profiles: LAN has no limit. Good mobile is 20 Mbit/s each way with 60 ms round trip. Bad mobile is 3 Mbit/s each way with 200 ms round trip.
- Packet loss was not applied. A proxy in user space can't drop packets, and `tc netem` was not used.
- Mobile cold start is approximate here. Real numbers need a real device.

### Speed targets

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/bench/speed-targets-dark.webp">
  <img src="docs/bench/speed-targets-light.webp" alt="Grouped horizontal bars of median sync time on the medium vault for a no-op sync, one note edited, 100 notes edited and a cold start, in one panel per network profile, with the 5 second target marked. yase is compared with the naive and tar baselines where they were run, and cells that were not run say so." width="800">
</picture>

### Time against baselines

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/bench/time-vs-baselines-dark.webp">
  <img src="docs/bench/time-vs-baselines-light.webp" alt="Grouped horizontal bars of median sync time on the small vault over LAN, for each scenario, comparing yase with the naive and tar baselines on a log scale." width="800">
</picture>

### Data moved

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/bench/data-moved-dark.webp">
  <img src="docs/bench/data-moved-light.webp" alt="Grouped horizontal bars of the bytes moved on the small vault over LAN, for each scenario, comparing yase with the naive and tar baselines on a log scale." width="800">
</picture>

### Server storage growth

Not run (no result yet).

### Crypto speed

Not run (no result yet).

<details>
<summary>All numbers</summary>

#### LAN

| Scenario | Vault | Median | p95 | Bytes up | Bytes down | Requests | vs naive baseline | vs tar baseline |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1. Initial upload | small | 2.14 s | 2.26 s | 21.4 MiB | 50.5 KiB | 775 | time 4.39x, bytes 1.01x | time 6.45x, bytes 0.99x |
| 1. Initial upload | medium | 27.18 s | 27.18 s | 307.9 MiB | 359.1 KiB | 5491 | time 3.78x, bytes 1.00x | time 7.26x, bytes 0.99x |
| 1. Initial upload | large | not run (skipped: the large vault (1.5 GiB) takes too long per run for this matrix) | - | - | - | - | - | - |
| 2. Initial download, fresh device | small | 2.08 s | 2.17 s | 47 B | 21.3 MiB | 775 | time 6.22x, bytes 1.00x | time 9.54x, bytes 0.99x |
| 2. Initial download, fresh device | medium | 33.09 s | 33.09 s | 47 B | 307.5 MiB | 5489 | time 4.53x, bytes 1.00x | time 14.34x, bytes 0.99x |
| 2. Initial download, fresh device | large | not run (skipped: the large vault (1.5 GiB) takes too long per run for this matrix) | - | - | - | - | - | - |
| 3. No-op sync | small | 47 ms | 71 ms | 0 B | 123 B | 1 | time 1.33x, bytes n/a | time 0.14x, bytes 0.00x |
| 3. No-op sync | medium | 212 ms | 265 ms | 0 B | 123 B | 1 | time 0.39x, bytes n/a | time 0.03x, bytes 0.00x |
| 3. No-op sync | large | not run (skipped: the large vault (1.5 GiB) takes too long per run for this matrix) | - | - | - | - | - | - |
| 4. One note edited | small | 157 ms | 455 ms | 18.6 KiB | 384 B | 7 | time 4.41x, bytes 9.55x | time 0.42x, bytes 0.00x |
| 4. One note edited | medium | 599 ms | 661 ms | 23.2 KiB | 384 B | 7 | time 1.51x, bytes 10.01x | time 0.14x, bytes 0.00x |
| 4. One note edited | large | not run (skipped: the large vault (1.5 GiB) takes too long per run for this matrix) | - | - | - | - | - | - |
| 5. 100 notes edited | small | 507 ms | 635 ms | 608.8 KiB | 12.5 KiB | 193 | time 4.21x, bytes 1.15x | time 1.44x, bytes 0.03x |
| 5. 100 notes edited | medium | 872 ms | 878 ms | 671.4 KiB | 12.5 KiB | 192 | time 1.84x, bytes 1.56x | time 0.12x, bytes 0.00x |
| 5. 100 notes edited | large | not run (skipped: the large vault (1.5 GiB) takes too long per run for this matrix) | - | - | - | - | - | - |
| 6. One 5 MB image added | small | 316 ms | 324 ms | 5.02 MiB | 384 B | 7 | time 2.68x, bytes 1.00x | time 0.75x, bytes 0.19x |
| 6. One 5 MB image added | medium | 734 ms | 760 ms | 5.02 MiB | 384 B | 7 | time 1.48x, bytes 1.00x | time 0.16x, bytes 0.02x |
| 6. One 5 MB image added | large | not run (skipped: the large vault (1.5 GiB) takes too long per run for this matrix) | - | - | - | - | - | - |
| 7. Rename 500 files | small | 715 ms | 785 ms | 151.8 KiB | 15.0 KiB | 230 | time 1.90x, bytes 0.06x | time 2.29x, bytes 0.01x |
| 7. Rename 500 files | medium | 1.55 s | 1.60 s | 635.3 KiB | 16.7 KiB | 256 | time 1.24x, bytes 0.27x | time 0.22x, bytes 0.00x |
| 7. Rename 500 files | large | not run (skipped: the large vault (1.5 GiB) takes too long per run for this matrix) | - | - | - | - | - | - |
| 8. Same note edited on two devices (merge time and correctness) | small | 196 ms | 210 ms | 17.4 KiB | 18.1 KiB | 11 | not run | not run |
| 8. Same note edited on two devices (merge time and correctness) | medium | 634 ms | 660 ms | 21.3 KiB | 22.1 KiB | 11 | not run | not run |
| 8. Same note edited on two devices (merge time and correctness) | large | not run (skipped: the large vault (1.5 GiB) takes too long per run for this matrix) | - | - | - | - | - | - |
| 9. Cold start, mobile profile, 5,000 notes, one remote change | medium | 367 ms | 548 ms | 47 B | 25.3 KiB | 6 | not run | not run |
| 9. Cold start, mobile profile, 5,000 notes, one remote change | large | not run (skipped: the large vault (1.5 GiB) takes too long per run for this matrix) | - | - | - | - | - | - |
| 10. Interrupted sync recovery | small | 404 ms | 441 ms | 293.5 KiB | 9.39 KiB | 144 | not run | not run |
| 10. Interrupted sync recovery | medium | 1.17 s | 1.24 s | 469.3 KiB | 9.33 KiB | 143 | not run | not run |
| 10. Interrupted sync recovery | large | not run (skipped: the large vault (1.5 GiB) takes too long per run for this matrix) | - | - | - | - | - | - |

Details:

- Scenario 1, small: files 543, blobs 771
- Scenario 1, medium: files 5224, blobs 5487
- Scenario 2, small: files 543
- Scenario 2, medium: files 5224
- Scenario 3, small: filesUp 0, hashed 0
- Scenario 3, medium: filesUp 0, hashed 0
- Scenario 4, small: filesUp 1, hashed 1
- Scenario 4, medium: filesUp 1, hashed 1
- Scenario 5, small: filesUp 100, hashed 100
- Scenario 5, medium: filesUp 100, hashed 100
- Scenario 6, small: filesUp 1, hashed 1
- Scenario 6, medium: filesUp 1, hashed 1
- Scenario 7, small: filesUp 500, hashed 500
- Scenario 7, medium: filesUp 500, hashed 500
- Scenario 8, small: correct true, conflictCopies 0
- Scenario 8, medium: correct true, conflictCopies 0
- Scenario 9, medium: filesDown 1, hashed 0
- Scenario 10, small: correct true, filesUp 100, blobsUp 139
- Scenario 10, medium: correct true, filesUp 100, blobsUp 138

#### Good mobile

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

#### Bad mobile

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

#### Server storage growth over 1,000 edits

Scenario 11. Sizes after applying the edits, before and after garbage collection. The raw vault is the size of the files themselves.

Not run (no result yet).

#### Crypto microbenchmarks

Scenario 12.

Not run (no result yet).

WebView: not measured.

</details>

### Third-party tools

Self-hosted LiveSync, Remotely Save and other sync tools: not measured.
<!-- BENCH:END -->

## Licence

Code: [MIT](LICENSE).

Icon: [Locked chest](https://game-icons.net/1x1/lorc/locked-chest.html) by Lorc, from [game-icons.net](https://game-icons.net), [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/).
