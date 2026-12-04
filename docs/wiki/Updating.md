# Updating

Releases are listed on the [releases page](https://github.com/Hysterelius/yase/releases), with notes in the [changelog](https://github.com/Hysterelius/yase/blob/main/CHANGELOG.md). Read the notes first. Some releases need the plugin updated too.

## Before you start

1. Run a [backup](Backups-and-restore#backups).
2. Pick the release tag, such as `v0.2.0`. The steps below use `main` for the newest code. Put a tag in its place to pin a version.

Updating is safe to stop and rerun. The server keeps the data folder as it is, and devices retry while it restarts.

## Docker with compose

```sh
cd yase
git pull                       # or: git fetch --tags && git checkout v0.2.0
docker compose -f deploy/compose.yaml up -d --build
docker image prune -f          # remove the old image
```

`up -d --build` builds the new image and replaces the container. The data in `deploy/data` stays.

## Docker without compose

```sh
docker build -f deploy/Dockerfile -t yase-server https://github.com/Hysterelius/yase.git#main
docker rm -f yase
docker run -d --name yase --restart unless-stopped -p 8787:8787 -v yase-data:/data \
  -e YASE_PUBLIC_URL=https://yase.example.com yase-server
docker image prune -f
```

Use the same `docker run` options as before. The `yase-data` volume keeps the data. Put a tag after `#` to pin a version, such as `#v0.2.0`.

## Bun

```sh
cd /opt/yase
git pull                       # or: git fetch --tags && git checkout v0.2.0
bun install --frozen-lockfile --production
sudo systemctl restart yase
```

## Nix

- **`nix run`:** it fetches the newest `main` each time. Pin with `nix run github:Hysterelius/yase/v0.2.0 -- serve`.
- **NixOS:** update the input, then switch:

  ```sh
  nix flake update yase
  sudo nixos-rebuild switch
  ```

  To pin, set `inputs.yase.url = "github:Hysterelius/yase/v0.2.0";`.

## Check it

1. `docker compose -f deploy/compose.yaml logs -f` or `journalctl -u yase -f`. You should see `yase-server listening on ...`.
2. Open `/status-internal`. It should say "yase is ready".
3. Run Sync now on one device.

## The plugin

The plugin installs through [BRAT](https://github.com/TfTHacker/obsidian42-brat). BRAT checks for updates when Obsidian starts. To update now, run BRAT's check for updates command, then reload Obsidian.

Update the server first, then the plugins. A new server still talks to older plugins unless the release notes say otherwise.

## Going back

Check out the older tag and run the same steps. If the release notes mention a database change, restore the backup you made first.
