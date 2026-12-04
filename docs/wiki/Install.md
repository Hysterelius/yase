# Install

Pick one way to run the server. Then [put it on HTTPS](HTTPS) and [make a vault](#make-a-vault).

| Way | You need | Good for |
|---|---|---|
| [Docker](#docker) | Docker and Git | most servers |
| [Bun](#bun) | Bun 1.4.5 or later and Git | a plain Linux box with systemd |
| [Nix](#nix) | Nix | NixOS, or trying it once |

## Docker

1. Get the code:

   ```sh
   git clone https://github.com/Hysterelius/yase.git
   cd yase
   ```

2. Edit `deploy/compose.yaml`:
   - Set `YASE_PUBLIC_URL` to the address devices use, such as `https://yase.example.com`.
   - Set `TRUST_PROXY` to match what sits in front. See [HTTPS](HTTPS).
3. Make the data folder. The server runs as uid 1000:

   ```sh
   mkdir -p deploy/data && sudo chown 1000:1000 deploy/data
   ```

4. Start it:

   ```sh
   docker compose -f deploy/compose.yaml up -d
   ```

The server listens on TCP port 8787.

### Change the port

Set `YASE_PORT` in one place, either in `deploy/.env`:

```sh
YASE_PORT=9000
```

or when you start it: `YASE_PORT=9000 docker compose -f deploy/compose.yaml up -d`. The container listens on that port and Docker publishes the same one.

### UDP

Only HTTP/3 uses UDP, and only when yase does TLS itself with nothing in front. So `compose.yaml` publishes TCP only. If you use [yase's own TLS](HTTPS#yases-own-tls-and-http3), uncomment the `/udp` line.

### Without cloning

```sh
docker build -f deploy/Dockerfile -t yase-server https://github.com/Hysterelius/yase.git
docker run -d --name yase --restart unless-stopped -p 8787:8787 -v yase-data:/data \
  -e YASE_PUBLIC_URL=https://yase.example.com yase-server
```

The named volume `yase-data` needs no `chown`. Its files are in `/var/lib/docker/volumes/yase-data/_data`. Point backups there.

## Bun

```sh
git clone https://github.com/Hysterelius/yase.git /opt/yase
cd /opt/yase
bun install --frozen-lockfile --production
YASE_DATA=./data YASE_PUBLIC_URL=https://yase.example.com bun packages/server/src/cli.ts serve
```

To run it as a service, edit and install [`deploy/yase.service`](https://github.com/Hysterelius/yase/blob/main/deploy/yase.service):

```sh
sudo useradd --system --home /var/lib/yase --create-home yase
sudo cp deploy/yase.service /etc/systemd/system/
sudo systemctl enable --now yase
```

## Nix

Run it once:

```sh
YASE_DATA=./data YASE_PUBLIC_URL=https://yase.example.com nix run github:Hysterelius/yase -- serve
```

On NixOS, add the flake and turn on the module:

```nix
# flake.nix
inputs.yase.url = "github:Hysterelius/yase";

# in your NixOS configuration, with yase.nixosModules.default in modules
services.yase = {
  enable = true;
  publicUrl = "https://yase.example.com";
  trustProxy = "cloudflare";   # or "1", or leave it out
  openFirewall = true;
  # tls.certFile = "/var/lib/acme/yase.example.com/fullchain.pem";
  # tls.keyFile = "/var/lib/acme/yase.example.com/key.pem";
};
```

Data goes in `/var/lib/yase`. The module also installs `yase-admin`, which runs [admin commands](Admin-commands) as the service user.

`nix develop` gives a shell with Bun, sqlite3, restic and openssl.

## Make a vault

```sh
bun packages/server/src/cli.ts vault create notes
```

Use the prefix for your install from [Admin commands](Admin-commands#how-to-run-them). It prints an invite code, a setup link and a QR code. They work once, for 10 minutes.

- **Phone:** scan the QR code with the camera. Obsidian opens and fills in the server and invite.
- **Computer:** open the link, or run the command "yase: Set up with an invite" and type the server and code. Case and spaces in the code don't matter.

## Check it

Open `https://<your address>/status-internal`. It lists each check and says "yase is ready" when all pass. See [Troubleshooting](Troubleshooting#the-status-page).
