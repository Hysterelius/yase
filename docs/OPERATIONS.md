# Running the server

The code is at <https://github.com/Hysterelius/yase>. Run the server one of three ways: [Docker](#docker), [bare with Bun](#bare-with-bun) or [Nix](#nix). Then put it on HTTPS with [Cloudflare](#cloudflare), [yase's own TLS](#tls-and-http3-in-yase), [Tailscale](#tailscale) or [Caddy](#caddy). You don't need a proxy, but any of these works.

## Start it

### Docker

You need Docker and Git.

1. Get the code:

   ```sh
   git clone https://github.com/Hysterelius/yase.git
   cd yase
   ```

2. In `deploy/compose.yaml`, set `YASE_PUBLIC_URL` to your address. Set `TRUST_PROXY` to match what sits in front (see [Settings](#settings)).
3. Make the data folder. The server runs as uid 1000, and a folder Docker makes is owned by root:

   ```sh
   mkdir -p deploy/data && sudo chown 1000:1000 deploy/data
   ```

4. Start it:

   ```sh
   docker compose -f deploy/compose.yaml up -d
   ```

The server listens on port 8787, TCP and UDP. UDP is only used for HTTP/3.

To build the image without cloning:

```sh
docker build -f deploy/Dockerfile -t yase-server https://github.com/Hysterelius/yase.git
docker run -d --name yase -p 8787:8787/tcp -p 8787:8787/udp -v yase-data:/data \
  -e YASE_PUBLIC_URL=https://yase.example.com yase-server
```

The named volume `yase-data` needs no `chown`. Its files are in `/var/lib/docker/volumes/yase-data/_data`. Point backups there.

### Bare with Bun

You need Bun 1.4.5 or later and Git.

```sh
git clone https://github.com/Hysterelius/yase.git /opt/yase
cd /opt/yase
bun install --frozen-lockfile --production
YASE_DATA=./data YASE_PUBLIC_URL=https://yase.example.com bun packages/server/src/cli.ts serve
```

To run it as a service, edit and install [`deploy/yase.service`](../deploy/yase.service):

```sh
sudo useradd --system --home /var/lib/yase --create-home yase
sudo cp deploy/yase.service /etc/systemd/system/
sudo systemctl enable --now yase
```

### Nix

Run it once with nothing installed but Nix:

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

Data goes in `/var/lib/yase`. The module also installs `yase-admin`, which runs admin commands as the service user: `sudo yase-admin vault create notes`.

`nix develop` gives a shell with Bun, sqlite3, restic and openssl.

### Make a vault

Make a vault. This prints a one-time invite and a QR code:

```sh
bun packages/server/src/cli.ts vault create notes
```

See [Admin commands](#admin-commands) for how to run this with Docker or Nix. Scan the QR code with your phone, or paste the link into Obsidian on a computer. You have 10 minutes.

## Put it on HTTPS

Devices need an `https://` address. Pick one of these.

### Cloudflare

Cloudflare ends TLS and serves HTTP/3 to your devices. HTTP/3 to Cloudflare is on by default. Check it under **Speed**, **Optimization**, **Protocol optimization**. Cloudflare talks to yase over HTTP/1.1, so yase doesn't need TLS here.

Set `TRUST_PROXY=cloudflare` so the audit log shows the real device IP from `CF-Connecting-IP`. Only do this if every request comes through Cloudflare. If the server is also open to the internet, anyone can send that header. They can then fake the IP in the audit log and get round the per-IP limit on invites. A tunnel with `YASE_HOST=127.0.0.1` avoids this. With a DNS record, let only [Cloudflare's IP ranges](https://www.cloudflare.com/ips/) reach the port.

**With a tunnel (simplest).** No open ports, and yase can listen on localhost only:

1. Set `YASE_HOST=127.0.0.1`. With Docker, publish the port as `127.0.0.1:8787:8787` instead.
2. Install `cloudflared` and make a tunnel in **Zero Trust**, **Networks**, **Tunnels**.
3. Add a public hostname, such as `yase.example.com`, with the service `http://localhost:8787`.

**With a proxied DNS record.** Point an orange-cloud record at the server. Cloudflare only proxies some ports, and 8787 isn't one. Either publish yase on port 443 (with Docker, `-p 443:8787`), or add an **Origin Rule** that sends the hostname to port 8787. Set the SSL mode to **Full (strict)** and give yase a [Cloudflare origin certificate](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/) with `YASE_TLS_CERT` and `YASE_TLS_KEY`. Otherwise traffic between Cloudflare and the server is plain HTTP. The data is still end-to-end encrypted, but device tokens are not.

Things that break sync behind Cloudflare:

- **Challenges.** Bot Fight Mode, "I'm Under Attack" and managed challenges send a page the plugin can't solve. Turn them off for the yase hostname, or add a WAF skip rule for it.
- **Cache rules.** Don't add a "cache everything" rule for the hostname. yase sends `Cache-Control: no-store` on every answer, but an Edge TTL override ignores it.
- **HTTP/3 at the origin.** Cloudflare only reaches yase over TCP. When `TRUST_PROXY` is set, yase leaves its own HTTP/3 off, so it can't advertise a UDP port devices can't reach. Devices still get HTTP/3 from Cloudflare.

The free plan allows uploads up to 100 MB. The largest yase upload is 16 MiB.

### TLS and HTTP/3 in yase

yase can do TLS itself. Point it at a certificate and key in PEM form, for example from certbot:

```sh
YASE_TLS_CERT=/etc/letsencrypt/live/yase.example.com/fullchain.pem \
YASE_TLS_KEY=/etc/letsencrypt/live/yase.example.com/privkey.pem \
bun packages/server/src/cli.ts serve
```

With TLS on, yase serves HTTP/1.1, HTTP/2 and HTTP/3 on the same port. HTTP/3 uses UDP, so open the port for UDP too. Every reply advertises HTTP/3 in an `Alt-Svc` header, so clients that support it switch after the first request.

HTTP/3 in Bun is new. If you see problems, set `YASE_HTTP3=0` to turn it off and keep HTTP/2.

yase reads the certificate at start and won't start if it can't read it, or if the key doesn't match. Restart it after the certificate renews:

- certbot: `certbot renew --deploy-hook "systemctl restart yase"`.
- NixOS with `security.acme`: set `security.acme.certs."yase.example.com".reloadServices = [ "yase" ];`.

The key must be readable by the user yase runs as. certbot keeps keys readable by root only. The NixOS module handles this for you: systemd passes the files to the service. On a bare install, have the deploy hook copy them to `/etc/yase/`, owned by the `yase` group, mode 640.

### Caddy

Caddy gets a certificate by itself and serves HTTP/3 to your devices. Run yase on the same machine:

1. Start yase with `YASE_HOST=127.0.0.1` and `TRUST_PROXY=1`. With Docker, publish the port as `127.0.0.1:8787:8787` instead of setting `YASE_HOST`.
2. Add this to your Caddyfile, with your domain:

   ```caddy
   yase.example.com {
   	# The largest upload is 16 MiB.
   	request_body {
   		max_size 20MB
   	}
   	reverse_proxy 127.0.0.1:8787
   }
   ```

3. Reload Caddy: `systemctl reload caddy`. Ports 80 and 443 must be open, and UDP 443 too for HTTP/3.

Caddy replaces any `X-Forwarded-For` a client sends, so `TRUST_PROXY=1` gets the real IP. yase leaves its own HTTP/3 off, since Caddy only reaches it over TCP.

### Tailscale

Run the server on any machine in your tailnet, then let Tailscale handle HTTPS:

```sh
YASE_DATA=./data PORT=8787 YASE_HOST=127.0.0.1 bun packages/server/src/cli.ts serve
tailscale serve --bg 8787
```

Set `YASE_PUBLIC_URL` to the `https://<machine>.<tailnet>.ts.net` address Tailscale prints. Your devices must be on the tailnet to sync.

## Admin commands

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

How to run them:

| Install | Prefix |
|---|---|
| Docker | `docker compose -f deploy/compose.yaml exec yase bun packages/server/src/cli.ts` |
| Bare | `bun packages/server/src/cli.ts`, as the user that owns the data folder |
| `nix run` | `nix run github:Hysterelius/yase --` |
| NixOS module | `sudo yase-admin` |

Set the same `YASE_DATA` and `YASE_PUBLIC_URL` as the server, so commands find the data and print the right setup link.

## Settings

All optional, as environment variables.

| Variable | Default | Meaning |
|---|---|---|
| `YASE_DATA` | `./data` | Data folder |
| `PORT` | `8787` | Port, TCP and (with HTTP/3) UDP |
| `YASE_HOST` | `0.0.0.0` | Address to listen on. Use `127.0.0.1` behind a tunnel or local proxy. |
| `YASE_PUBLIC_URL` | `http://localhost:8787` | Address used in setup links |
| `TRUST_PROXY` | off | `cloudflare` reads the client IP from `CF-Connecting-IP`. Any other value reads the last `X-Forwarded-For` entry, the one your proxy added. Only set it when every request comes through that proxy. A value that isn't an IP is ignored. |
| `YASE_TLS_CERT`, `YASE_TLS_KEY` | off | PEM certificate chain and key files. Set both to serve HTTPS, HTTP/2 and HTTP/3. |
| `YASE_HTTP3` | on with TLS, off with `TRUST_PROXY` | `1` or `0` to choose. HTTP/3 needs TLS. |
| `YASE_GC_HOUR` | `3` | Hour of the nightly prune, server time |
| `YASE_RETAIN_FULL_DAYS` | `14` | Keep every commit this long |
| `YASE_RETAIN_DAILY_DAYS` | `90` | Then one a day until this age, then one a month |
| `YASE_GC_MAX_DELETE_FRACTION` | `0.25` | Pause a prune that would delete more than this share of live data |
| `YASE_MAX_BLOB_BYTES` | `16777216` | Largest upload |
| `YASE_RATE_PER_SEC`, `YASE_RATE_BURST` | `50`, `200` | Requests per device |

## Pruning

Each night the server drops old commits by the retention rules, then deletes blobs nothing kept points to. It never deletes:

- anything the newest commit uses
- any device's last synced commit
- anything uploaded in the last 24 hours

Every run writes a report to `data/gc-reports/` first. If a run would delete more than 25% of live data, it stops and waits. Check the report, then run `gc --apply <report>`. `status` shows when this happens.

## Backups

Your devices hold a full copy of the latest vault, but not the history. Back up the server too.

1. Install `sqlite3` and `restic`, and set up a restic repository.
2. Copy `deploy/backup.env.example` to `deploy/.env` and fill it in.
3. Run `deploy/backup.sh` once by hand, then add it to cron for 02:30.

The script copies the database safely while the server runs, then backs up the copy and the blob folder. Blobs never change, so the copy and the blobs always match.

## Restore the server

1. Stop the server.
2. `restic restore latest --target /tmp/yase-restore`
3. Put `yase.db` and `blobs/` back in the data folder.
4. Start the server. Run `yase fsck <folder>` from a device to check every blob.

Devices that synced after the backup see the server as behind. They push their changes on the next sync.

## Restore a vault into a plain folder

You need the server address, a device token and your passphrase or recovery key:

```sh
yase restore --server https://yase.example.com --token <token> --commit <id> --out ./restored
```

[FORMAT.md](FORMAT.md) describes the format well enough to write your own restore.

## Lost passphrase

- **A device is still set up:** it holds the master key. On it, run `yase passwd <folder>` (or use the plugin) to set a new passphrase. You don't need the old one.
- **You have the recovery key:** use it wherever yase asks for the passphrase, then set a new passphrase.
- **Neither:** the vault can't be decrypted. Not by you, and not by the server. That is the point of end-to-end encryption.

## Moving from LiveSync

1. Run a final LiveSync sync on every device and check they match.
2. Turn LiveSync off on every device.
3. Create the yase vault from one device. It uploads everything.
4. On each other device, set up yase and choose **Use server copy**. Your local files go to `.trash/yase/` for 30 days.
5. When all is well, stop CouchDB.
