# Admin commands

Run these on the server. There is no admin web page.

| Command | Does |
|---|---|
| `vault create <name>` | Makes a vault and prints a first invite |
| `device add <vault> <name>` | Prints an invite, setup link and QR code |
| `device list <vault>` | Shows devices, last seen and last IP |
| `device revoke <vault> <deviceId>` | Stops a device syncing. Can't be undone. |
| `rollback <vault> <commitId>` | Makes the vault look like that commit again |
| `gc --dry-run` | Shows what pruning would delete |
| `gc --apply <report>` | Runs a paused prune |
| `audit <vault>` | Shows the audit log |
| `status <vault>` | Shows sizes and the last prune |

`<vault>` is the vault name or its ID.

## How to run them

| Install | Prefix |
|---|---|
| Docker | `docker compose -f deploy/compose.yaml exec yase bun packages/server/src/cli.ts` |
| Bare | `bun packages/server/src/cli.ts`, as the user that owns the data folder |
| `nix run` | `nix run github:Hysterelius/yase --` |
| NixOS module | `sudo yase-admin` |

For example, with Docker:

```sh
docker compose -f deploy/compose.yaml exec yase bun packages/server/src/cli.ts device add notes phone
```

Set the same `YASE_DATA` and `YASE_PUBLIC_URL` as the server, so commands find the data and print the right setup link. In Docker they are already set.

## Invites

An invite is 25 letters and digits, shown in groups of five. It works once, for 10 minutes. Case and spaces don't matter when you type it.

A set-up device can also make invites: in Obsidian, run "yase: Add a device".

## IDs

- Device IDs look like `tz4a98xxat96iws9zmbrgj3a`. Older devices keep their shorter hex IDs.
- Vault and commit IDs are hex. They are part of the [format](https://github.com/Hysterelius/yase/blob/main/docs/FORMAT.md), so they don't change.
