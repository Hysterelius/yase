# Comparison

How yase compares with other ways to sync an Obsidian vault. Facts about other tools were checked against their own docs on 4 December 2026, with sources at the end of each section. Tools change, so check the source before you decide. "Unknown" means their docs didn't say.

yase is new and has one developer. The others have years of use. Weigh that too.

## At a glance

| | yase | Obsidian Sync | Self-hosted LiveSync | Remotely Save | Obsidian Git | Syncthing | Cloud drive folder |
|---|---|---|---|---|---|---|---|
| Cost | free | from $4 a month | free | free, paid tier | free | free | from free |
| You run a server | yes | no | yes (CouchDB, or S3) | no (your storage) | no (a git host) | no (peer to peer) | no |
| End-to-end encryption | always | on by default | optional | optional | no | optional, for untrusted devices | iCloud with Advanced Data Protection only |
| Server sees file names | no | no | unknown | unknown | yes | no, on untrusted devices | yes, unless iCloud ADP |
| Live sync | no, about 5 s after you stop typing | near live | yes, in LiveSync mode | no | no | near live on desktop and Android | yes |
| Merges text edits | yes, three-way | yes, diff-match-patch | simple conflicts | paid tier only | git merge, with markers | no, conflict copies | no, conflict copies |
| Conflict markers in notes | never | no | unknown | no | yes | no | no |
| History | 14 days of every commit, then daily to 90 days, then monthly | 1 or 12 months | CouchDB revisions | unknown | full git history | optional versioning | depends on the provider |
| iOS | yes | yes | yes, needs HTTPS | yes | unstable | third-party apps only | iCloud only |
| Syncs `.obsidian` | yes, always | yes, by toggle | yes, by option | experimental | if you commit it | yes | yes |
| Largest file | 1 GiB | 5 MB or 200 MB by plan | unknown | trouble from 50 MB on mobile | no limit stated | no limit stated | provider limit |

## yase

- **Cost and hosting:** free, MIT. You run one small server: Bun, SQLite and a blob folder. Docker, Bun or Nix. It needs an HTTPS address.
- **Encryption:** always on. AES-256-GCM, with keys from your passphrase through Argon2id. The server sees blob sizes and counts, upload and commit times, and which device committed. It never sees names, paths or contents. See the [threat model](https://github.com/Hysterelius/yase/blob/main/docs/THREAT-MODEL.md).
- **Speed:** not live. An edit uploads about 5 seconds after you stop typing, and devices pull every 5 minutes and on open. A small sync aims to finish in under 5 seconds on a good mobile connection. The README's bench table has measured numbers.
- **Conflicts:** a three-way merge for text: by line, then by word, then Markdown rules for frontmatter and lists. JSON merges by key. When a merge isn't clean, both versions are kept as a conflict copy. Notes never get conflict markers. A deleted file that was edited elsewhere keeps the edit.
- **History:** linear, with rollback. Every commit is kept for 14 days, then one a day to 90 days, then one a month. Deletes go to trash.
- **What syncs:** every file, dotfiles and `.obsidian` included, apart from a short fixed skip list. Files up to 1 GiB.
- **Recovery:** a recovery key is shown once when the vault is made. Any set-up device can set a new passphrase without the old one. If you lose the server, the devices still hold the latest vault, and backups hold the history.
- **Weak points:** new, with little real-world use. You run and back up a server. Not live. One person per vault, with no shared vaults or selective sync. The plugin installs through BRAT, not the community list.

## Obsidian Sync

- **Cost:** Standard is $4 a month billed yearly: 1 vault, 1 GB, 5 MB files, 1 month of history. Plus is $8 a month billed yearly: 10 vaults, 10 GB, 200 MB files, 12 months of history. Hosted by Obsidian, so no server to run.
- **Encryption:** new remote vaults are end-to-end encrypted by default (AES-256-GCM). Paths are encrypted. The server sees which device changed what, and when.
- **Conflicts:** Markdown is merged with diff-match-patch. Other files go by last modified. Since 1.9.7 a device can choose to make conflict files instead.
- **Good for:** the least setup. Shared vaults. Official support.
- **Watch for:** file size and storage caps by plan. Last write wins for files that aren't Markdown.

Sources: [obsidian.md/sync](https://obsidian.md/sync), [security](https://obsidian.md/help/sync/security), [troubleshooting](https://obsidian.md/help/sync/troubleshoot).

## Self-hosted LiveSync

- **Cost and hosting:** free and open source. You run CouchDB, or use S3-compatible storage with periodic sync, or peer to peer over WebRTC with a relay.
- **Encryption:** end-to-end encryption with a passphrase is available. What the server sees isn't stated in the README.
- **Speed:** continuous through CouchDB replication in LiveSync mode. The closest thing to real time here.
- **Conflicts:** merges simple conflicts automatically, on top of CouchDB revisions.
- **Good for:** near real-time sync on your own server. A large user base.
- **Watch for:** more setup: CouchDB with HTTPS. The docs advise backups before you install or upgrade, and not running it alongside another sync tool.

Sources: [GitHub README](https://github.com/vrtmrz/obsidian-livesync), [quick setup](https://github.com/vrtmrz/obsidian-livesync/blob/main/docs/quick_setup.md).

## Remotely Save

- **Cost and hosting:** free plugin with a paid tier. Syncs to storage you already have: S3 and compatible stores, Dropbox, OneDrive and WebDAV. The paid tier adds more services and a merge for small Markdown files.
- **Encryption:** optional, with a password (rclone crypt format). The vault name is not encrypted.
- **Speed:** batch. By hand, on a timer, or on save, only while Obsidian is open.
- **Conflicts:** the free tier keeps the newer or the larger file.
- **Good for:** no server, just a bucket or a drive you already pay for.
- **Watch for:** `.obsidian` sync is off by default and experimental. Other dotfiles don't sync. Large files cause trouble on mobile. Storage credentials sit in the plugin's `data.json`.

Source: [GitHub README](https://github.com/remotely-save/remotely-save).

## Obsidian Git

- **Cost and hosting:** free. Needs a git remote, such as GitHub or your own.
- **Encryption:** none built in. The git host sees everything.
- **Conflicts:** real git merges. Conflicts show as markers in the note, with buttons to pick a side.
- **Good for:** full history, and people who already use git.
- **Watch for:** the README calls mobile support "highly unstable". Binary files make the repo grow forever.

Sources: [GitHub README](https://github.com/Vinzent03/obsidian-git), [docs](https://publish.obsidian.md/git-doc/Start+here).

## Syncthing

- **Cost and hosting:** free and open source, peer to peer. No server, but devices only sync while two are online together.
- **Encryption:** traffic is encrypted. Untrusted devices store data, names and folder layout encrypted, but can work out file sizes.
- **Conflicts:** whole files only. No merge.
- **Good for:** desktops and Android that are often online together.
- **Watch for:** no official iOS app. Third-party iOS apps sync when iOS lets them, which can be slow. Deletes reach every device.

Sources: [FAQ](https://docs.syncthing.net/users/faq.html), [untrusted devices](https://docs.syncthing.net/users/untrusted.html).

## Cloud drive folders

Keeping the vault in iCloud Drive, Dropbox, Google Drive or OneDrive.

- **iCloud Drive:** works between macOS and iOS. Obsidian warns it can duplicate or corrupt files on Windows, and doesn't document Android. End-to-end encrypted only with Advanced Data Protection turned on.
- **Dropbox, Google Drive, OneDrive:** fine as a desktop folder. Obsidian says none is officially supported on iOS, and OneDrive has limits on Android. Concurrent edits become conflicted copies, with no merge.
- **All of them:** files moved to the cloud to save space look missing to Obsidian, so keep the vault downloaded. Don't sync one vault through two services.

Sources: [Obsidian on syncing notes](https://obsidian.md/help/sync-notes), [Apple Advanced Data Protection](https://support.apple.com/en-us/102651).

## Which to pick

- **Least effort, money is fine:** Obsidian Sync.
- **Real-time on your own server:** Self-hosted LiveSync.
- **No server, storage you already have:** Remotely Save.
- **Git history, desktop only:** Obsidian Git.
- **Desktops and Android, no server, no iOS:** Syncthing.
- **Your own server, the server sees nothing, edits merge without markers, and everything syncs, including `.obsidian`:** yase.
