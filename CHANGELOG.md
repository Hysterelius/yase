# Changelog

All notable changes. The format follows [Keep a Changelog](https://keepachangelog.com) and the project uses [semantic versioning](https://semver.org).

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


