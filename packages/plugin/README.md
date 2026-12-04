# yase for Obsidian

The Obsidian plugin for yase. It syncs your vault through your own yase server. Files are encrypted on the device before they leave it.

You need a running yase server first. See the [wiki](https://github.com/Hysterelius/yase/wiki).

## Install through BRAT

The plugin is not in the community list yet. Install it with BRAT.

1. In Obsidian, install the community plugin "BRAT" and turn it on.
2. Open the command palette and run "BRAT: Add a beta plugin for testing".
3. Enter `Hysterelius/yase` and pick the latest version.
4. Turn on "yase" in Settings, Community plugins.

You need Obsidian 1.13.0 or later. Do this on every device.

## Set up the first device

1. On the server, create a vault:

   ```sh
   yase-server vault create notes
   ```

   It prints a first invite as a link and a QR code. `yase-server device add notes laptop` makes another one.

2. Open the link on the device, or scan the QR code with its camera. Obsidian opens and fills in the server and the device token.
3. Choose a passphrase. yase creates the vault and shows the recovery key once. Save it somewhere safe. With the passphrase lost, it is the only way back in.

No camera and no link handler? Run the command "yase: Set up with an invite" and type the server URL and the invite code.

## Add more devices

1. On a device that is set up, run "yase: Add a device" and give the new device a name, like "ipad".
2. Scan the QR code with the new device's camera. The invite works once and lasts 10 minutes.
3. Type the vault passphrase on the new device.
4. If the new device already has files, choose how to start:
   - **Merge** keeps its files and adds the server's. Files that differ get a conflict copy.
   - **Use the server copy** makes it match the server. Local files that differ go to `.trash/yase`.

## Settings

There are four.

| Setting | What it does |
| --- | --- |
| Server URL | The address of your yase server. |
| Device token | This device's key to the server. Filled in by the invite. |
| Passphrase | Unlocks the vault. yase keeps the unlocked key in Obsidian's secret storage, not in the plugin's settings file. Without secret storage it asks each launch. |
| Auto-sync interval | Minutes between syncs. Default 5. 0 turns it off. |

## When it syncs

- When Obsidian opens. It pulls first.
- About 5 seconds after you stop typing.
- Every few minutes, as set above.
- When the app goes to the background. This is best effort only.
- When you run "yase: Sync now" or tap the ribbon icon.

A sync that is cut off, for example when a phone kills the app, is finished on the next run. Nothing is half done.

## The status bar

On desktop the status bar shows one of these:

| Text | Meaning |
| --- | --- |
| yase: synced 2 min ago | All good. |
| yase: uploading 3 of 10 | A sync is running. |
| yase: offline | The server can't be reached. yase tries again later. |
| yase: locked | It needs the passphrase. Run "Sync now". |
| yase: paused | A sync stopped to ask you something, like a large change. |
| yase: error | Something needs you. Hover for the reason. |
| · 2 conflicts | There are conflict copies to look at. Click to see them. |

## Conflicts

When two devices change the same note, yase merges the changes line by line, then word by word. Most edits merge cleanly.

When they can't merge, yase keeps both. The other version is saved next to the note as `Note (conflict 2026-11-24 1530 ipad).md`. It never writes conflict markers into a note.

Run "yase: Show conflicts" and pick one. The Resolve view shows the two versions side by side. Then choose:

- **Keep this** keeps your version and drops the copy.
- **Keep other** replaces your version with the copy.
- **Keep both** keeps both files and renames the copy so it no longer counts as a conflict.
- **Edit merged** opens both versions in one box, with markers where they differ. Edit it, then save.

Nothing is lost either way. Replaced text goes to `.trash/yase/<date>/` for 30 days and stays in the server's history.

## Large changes

If a sync would delete or overwrite more than 50 files, or at least 5 files that are more than a tenth of the vault, yase stops and asks. Nothing changes until you say yes.

## Settings, themes and plugins

All of `.obsidian` syncs, so every device looks and works the same. When a sync changes something there, yase says "Settings changed. Reload Obsidian to apply." with a Reload button. It never reloads by itself.

These stay on each device: the yase plugin folder, `workspace.json`, `workspace-mobile.json`, `.git/` and `.trash/`.

## Other commands

- "Show devices" lists the vault's devices and the last 20 events. To revoke a lost device, run `yase-server device revoke` on the server.
- "Change the passphrase" changes it for all devices. Devices that are set up keep working.
- "Make a new recovery key" replaces the old one.
- "Forget the key on this device" removes the key from secret storage. The next sync asks for the passphrase.

## Troubleshooting

**"The server refused this device."** The token is wrong or the device was revoked. Make a new invite and set the device up again.

**"Can't reach the server."** Check that the server URL opens in a browser on the same device. On a phone, a server on your home network is only reachable at home or through something like Tailscale.

**It asks for the passphrase every launch.** Secret storage is not available. Update Obsidian to 1.11.4 or later.

**A file does not sync.** Files over 1 GiB are skipped with a warning. So are names this device can't store, like `CON.md` on Windows or two names that differ only in case. They stay on the server and on the devices that can hold them.

**Something looks wrong.** Your history is on the server. Run `yase log <folder>` and `yase restore` from the CLI, or ask the server admin to roll back with `yase-server rollback`.
