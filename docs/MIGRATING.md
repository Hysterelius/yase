# Moving from Self-hosted LiveSync

There is no import tool. You move the files, not the LiveSync database.

1. On every device, run a final LiveSync sync. Check that each device has the latest notes.
2. Turn LiveSync off on every device. Two sync tools on one vault will fight.
3. Pick one device with the full vault. Set up yase there with an invite (see [Install](https://github.com/Hysterelius/yase/wiki/Install#make-a-vault)). This creates the vault and shows the recovery key once. Write it down.
4. Run the first sync on that device. It uploads everything.
5. On each other device, set up yase with a new invite. When it asks how to do the first sync, pick "Use server copy". Local files go to `.trash/yase/`, and the server copy is written in their place.
6. When all devices agree, remove the LiveSync plugin and its settings from `.obsidian/plugins/`.

If a device has edits that never reached LiveSync, pick "Merge" instead in step 5. Files that match are left alone. Files that differ become conflict copies, so nothing is lost.
