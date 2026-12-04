# Admin commands

Run these on the server. There is no admin web page.

| Command | Does |
|---|---|
| `check` | Checks the data folder, address, TLS files and vaults |
| `vault create <name>` | Makes a vault and prints a first invite |
| `vault list` | Lists vaults with their device counts |
| `vault rename <vault> <name>` | Gives a vault a new name |
| `vault delete <vault> --confirm <name>` | Deletes a vault, its devices, history and data at once. Only a backup brings it back. |
| `device add <vault> <name>` | Prints an invite, setup link and QR code |
| `device list <vault>` | Shows devices, last seen and last IP |
| `device rename <vault> <deviceId> <name>` | Gives a device a new name |
| `device revoke <vault> <deviceId>` | Stops a device syncing. Can't be undone. |
| `log <vault>` | Shows recent commits, for `rollback` |
| `rollback <vault> <commitId>` | Makes the vault look like that commit again |
| `gc --dry-run` | Shows what pruning would delete |
| `gc --apply <report>` | Runs a paused prune |
| `audit <vault>` | Shows the audit log |
| `status <vault>` | Shows sizes and the last prune |
| `verify [vault]` | Checks every blob file against the database, for example after a restore |

Add `--help` to any command for its options.

`<vault>` is the vault name or its ID.

## How to run them

### Docker: a shell in the container

For more than one command, open a shell in the running container and stay in it:

```sh
docker compose -f deploy/compose.yaml exec yase sh
```

Inside, `yase-server` is on the path, and `YASE_DATA` and `YASE_PUBLIC_URL` are already set:

```sh
yase-server vault list
yase-server device add notes phone
yase-server log notes
exit
```

The shell ends when you type `exit`. The server keeps running. For a single command, skip the shell:

```sh
docker compose -f deploy/compose.yaml exec yase yase-server device list notes
```

### Other installs

| Install | Prefix |
|---|---|
| Bare | `bun packages/server/src/cli.ts`, as the user that owns the data folder |
| `nix run` | `nix run github:Hysterelius/yase --` |
| NixOS module | `sudo yase-admin` |

Outside Docker, set the same `YASE_DATA` and `YASE_PUBLIC_URL` as the server, or pass `--data <folder>`, so commands find the data and print the right setup link.

## Invites

An invite is 25 letters and digits, shown in groups of five. It works once, for 10 minutes. Case and spaces don't matter when you type it.

A set-up device can also make invites: in Obsidian, run "yase: Add a device".

## IDs

- Device IDs look like `tz4a98xxat96iws9zmbrgj3a`. Older devices keep their shorter hex IDs.
- Vault and commit IDs are hex. They are part of the [format](https://github.com/Hysterelius/yase/blob/main/docs/FORMAT.md), so they don't change.
