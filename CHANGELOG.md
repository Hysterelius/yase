# Changelog

All notable changes. The format follows [Keep a Changelog](https://keepachangelog.com) and the project uses [semantic versioning](https://semver.org).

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


