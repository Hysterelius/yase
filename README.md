<p align="center"><img src="assets/icon.svg" width="96" alt="yase icon: a locked chest"></p>

# yase

Yet another sync engine. It syncs an Obsidian vault across your devices through a small server you run. Everything is encrypted before it leaves the device.

It is not live sync. It syncs a few seconds after you stop typing, when you open the app and when you press sync. In return it stays correct when an app is killed mid-sync, and the server stays small.

**Status:** planning. Nothing works yet. See [PLAN.md](PLAN.md).

## How it works

- Files are encrypted and uploaded as blobs that never change.
- A sync uploads everything first, then moves one pointer. If it stops halfway, nothing is broken.
- If two devices edit the same note, yase merges the changes. If it can't, it keeps both copies.
- Deleted files go to trash and stay in history.
- Settings, themes, snippets and plugins sync too, so every device looks and works the same.
- The server only sees encrypted data. Old history is pruned each night.

## Performance

<!-- BENCH:START -->
Not measured yet. The bench suite comes in phase 4.
<!-- BENCH:END -->

## Licence

Code: [MIT](LICENSE).

Icon: [Locked chest](https://game-icons.net/1x1/lorc/locked-chest.html) by Lorc, from [game-icons.net](https://game-icons.net), [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/).
