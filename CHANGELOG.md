# Changelog

All notable changes. The format follows [Keep a Changelog](https://keepachangelog.com) and the project uses [semantic versioning](https://semver.org).

## [0.3.1] - 2026-12-04

### Fixes

- **sync:** A first sync on a vault that already had notes no longer joins the two copies of a note. With no shared base, a file that differs keeps this device's version and gets the server's as a conflict copy. A version that holds every line of the other wins, and files equal apart from line endings match

### Features

- **plugin:** Before a first sync, the dialog counts files that match, differ or exist on one side only, and lists the ones that differ
- **plugin:** A status section in the settings: setup, a server check with version mismatch, vault key, last sync, conflicts and plugin version
- **plugin:** A device name setting that renames this device on the server
- **plugin:** The conflict view labels each side: this device, or the device the other version came from
- **server:** `GET /v1/status` returns the server version. `PUT /v1/device` lets a device rename itself

## [0.3.0] - 2026-12-04

### Features

- **server:** The admin CLI has `--help` everywhere and new commands: `vault list`, `vault rename`, `vault delete --confirm <name>`, `device rename`, `log`, `check` and `verify`
- **server:** `yase-server` is on the path inside the Docker image, so `docker compose exec yase sh` gives an admin shell
- **server:** A settled server uses no CPU and about 34 MB of memory. It loads only what it serves, and runs one full GC 30 s after start or after the last request
- **server:** `/healthz` for the Docker health check. It answers only the container itself and isn't logged

### Changes

- **format:** Version 1 changed in place, since nobody uses yase yet. HMAC-SHA-512 and HKDF-SHA-512 throughout, in line with CNSA 2.0. File blobs use a key made from their ID, so they store no nonce. A 5-byte header with the ID in the authenticated data. Shards and roots point at blobs by index instead of repeating hex IDs. Vaults made with earlier versions can't be read
- **docs:** A comparison with other sync tools, and format security notes

## [0.2.1] - 2026-12-04

### Changes

- **deploy:** Don't edit `deploy/compose.yaml`, so `git pull` never conflicts. Settings go in `deploy/.env` (from `deploy/.env.example`), and extra ports and mounts in `deploy/compose.override.yaml` (from its `.example`). git ignores both
- **deploy:** `YASE_BIND` picks the host address for the published port, such as `127.0.0.1` behind a tunnel
- **deploy:** `backup.env.example` is now `.env.example`, shared by Docker Compose and the backup script
- **deploy:** git ignores `deploy/data/`

## [0.2.0] - 2026-12-04

### Features

- **server:** `/status-internal` is a plain page that says whether the server is set up right. It shows only pass or fail, never paths, IPs, names or counts
- **server:** Light bot protection. Requests without a device token get an empty 404, so scanners can't tell yase is there. An IP with 20 failed requests gets only empty 404s, one more try every 30 s. Valid tokens always work
- **server:** Invite codes are 25 letters and digits, shown in groups of five. Case and spaces don't matter when typed
- **server:** New device tokens are base64url and new device IDs are cuid2. Old tokens and IDs keep working
- **deploy:** Set the Docker port once with `YASE_PORT`. Compose publishes TCP only. UDP (HTTP/3) is a commented line

### Fixes

- **server:** `YASE_HOST` set to a URL or domain fails at start with a clear message, not a DNS error
- **server:** The rate limiter uses a monotonic clock. A wall clock that stepped back could refuse valid devices with 429

### Changes

- **plugin:** Accepts the new invite codes. Update the plugin before adding devices with a 0.2.0 server
- **docs:** The operations guide moved to the [wiki](https://github.com/Hysterelius/yase/wiki), with pages on updating, Cloudflare hostname mix-ups and troubleshooting

## [0.1.2] - 2026-11-28

### Features

- **server:** Run with Docker, bare with Bun, or with Nix. A flake gives a package, `nix run` and a NixOS module
- **server:** Serve HTTPS, HTTP/2 and HTTP/3 directly with `YASE_TLS_CERT` and `YASE_TLS_KEY`
- **server:** `TRUST_PROXY=cloudflare` reads the client IP from `CF-Connecting-IP`

### Fixes

- **server:** Only the last `X-Forwarded-For` entry is trusted, and only if it is an IP. Clients could fake earlier entries
- **server:** The rate limiter can't grow memory without limit under a flood of new IPs
- **server:** A streamed upload over the limit gets 413, not 500
- **server:** Every answer sends `Cache-Control: no-store`, so a proxy can't cache it
- **server:** Device labels lose control characters, and the CLI strips escape codes from what it prints
- **server:** A bad port, missing certificate or unwritable data folder gives a clear error

### Changes

- **deploy:** Caddy is gone. Put Cloudflare, a tunnel or Tailscale in front, or let yase do TLS itself
- **docs:** The operations guide covers each way to run and reach the server, with the GitHub URL

## [0.1.1] - 2026-11-27

### Fixes

- **plugin:** Opening the settings tab no longer freezes Obsidian

### Changes

- **plugin:** The settings tab uses Obsidian's own settings layout and shows up in settings search
- **plugin:** Needs Obsidian 1.13.0 or later

## [0.1.0] - 2026-11-27

### Features

- **core:** Add crypto, format, manifest, paths and merge
- **server:** Add CAS commits, reachability, GC and devices
- **bench:** Add generator, proxy and baselines
- **sync:** Add sync engine, CLI and fault injection
- **bench:** Run all scenarios against the yase server
- **plugin:** Add the Obsidian plugin
- **bench:** Draw results as Typst charts

### Fixes

- **server:** Run GC plan and delete under one write lock
- **core:** Stop word merge pairing shifted lines
- **bench:** Record only a coarse machine description

### Performance

- **server:** Overlap blob fsyncs and relax lossable writes
- **cli:** Overlap file fsyncs and write 8 files at once
- **bench:** Build setup once and clone it per run

### Docs

- Add deploy files and operations guide
- Cover what syncs, conflicts and moving from LiveSync

### Other

- Scaffold workspace and format spec
- Add git-cliff config and ignore local notes
- **bench:** Trim the medium vault matrix
- **bench:** Widen the matrix with fewer runs per cell
- **bench:** Record results


