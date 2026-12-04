# HTTPS

Devices need an `https://` address. Pick one of these:

| Option | Open ports | Certificate | HTTP/3 to devices |
|---|---|---|---|
| [Cloudflare Tunnel](#cloudflare-tunnel) | none | Cloudflare's | yes, from Cloudflare |
| [Cloudflare DNS record](#cloudflare-dns-record) | 443 or 8787 | Cloudflare origin certificate | yes, from Cloudflare |
| [yase's own TLS](#yases-own-tls-and-http3) | 8787 TCP and UDP | yours, such as certbot | yes, from yase |
| [Caddy](#caddy) | 80, 443 TCP and UDP | Caddy gets one | yes, from Caddy |
| [Tailscale](#tailscale) | none | Tailscale's | no |

Whichever you pick, set `YASE_PUBLIC_URL` to the `https://` address devices use. Then open `/status-internal` on it to check. See [Troubleshooting](Troubleshooting#the-status-page).

## Cloudflare

Cloudflare ends TLS and serves HTTP/3 to your devices. It talks to yase over HTTP/1.1, so yase doesn't need TLS.

Set `TRUST_PROXY=cloudflare`. yase then reads the real device IP from `CF-Connecting-IP`, for the audit log and the per-IP limits. Only do this if every request comes through Cloudflare. Otherwise anyone can send that header and fake their IP.

### Cloudflare Tunnel

The simplest. No open ports, and yase listens on this machine only.

1. Make yase listen on localhost only:
   - Bun or Nix: set `YASE_HOST=127.0.0.1`.
   - Docker: set `YASE_BIND=127.0.0.1` in `deploy/.env`. Leave `YASE_HOST` unset.
2. Install `cloudflared` and make a tunnel in **Zero Trust**, **Networks**, **Tunnels**.
3. Add a public hostname:
   - **Subdomain and domain:** the name devices use, such as `yase` and `example.com`.
   - **Service:** type `HTTP`, URL `localhost:8787`.
4. Set `YASE_PUBLIC_URL=https://yase.example.com` and `TRUST_PROXY=cloudflare` (in `deploy/.env` with Docker), then restart yase.

#### Hostname and URL mix-ups

Four settings hold an address. Each wants a different kind.

| Setting | Wants | Example |
|---|---|---|
| Public hostname in Cloudflare | a bare name, no `https://` | `yase.example.com` |
| Service in Cloudflare | where yase listens, over `http` | `http://localhost:8787` |
| `YASE_HOST` | an IP address on this machine | `127.0.0.1` |
| `YASE_PUBLIC_URL` | the full public address | `https://yase.example.com` |

What happens if you mix them up:

- **`YASE_HOST` set to a URL** such as `https://yase.example.com`: yase won't start. It says `YASE_HOST must be an address on this machine` and tells you to put the address in `YASE_PUBLIC_URL`. `YASE_HOST` only picks which local network card to listen on.
- **`YASE_HOST` set to a bare name** such as `yase.example.com`: the name points at Cloudflare, not this machine, so yase can't listen on it. It won't start and says the same thing.
- **`YASE_HOST=127.0.0.1` inside Docker:** yase listens inside the container only, and nothing outside can reach it. Leave it unset in Docker and set `YASE_BIND=127.0.0.1` instead.
- **Service set to `https://localhost:8787`:** yase speaks plain HTTP here, so the TLS handshake fails and Cloudflare shows a 502 error. Use `http://`.
- **Service set to the public URL**, such as `https://yase.example.com`: the tunnel sends requests back to Cloudflare instead of to yase. Sync fails. The service is always the local address.
- **`cloudflared` in its own container:** `localhost` there is the `cloudflared` container. Use the yase container's name on a shared Docker network, such as `http://yase:8787`.
- **`YASE_PUBLIC_URL` not set, or set to `localhost`:** the server runs, but setup links point at `localhost`, so phones can't reach it. yase warns about this at start, and the status page flags it.
- **`TRUST_PROXY` not set:** every device looks like it comes from `127.0.0.1`. They then share one per-IP limit for invites and [bot strikes](Troubleshooting#bots), so a scanner can block invite codes for everyone. Set `TRUST_PROXY=cloudflare`.

### Cloudflare DNS record

Point an orange-cloud DNS record at the server. Cloudflare only proxies some ports, and 8787 isn't one. Either publish yase on port 443 (with Docker, `YASE_PORT=443` in `deploy/.env`), or add an **Origin Rule** that sends the hostname to port 8787.

Set the SSL mode to **Full (strict)** and give yase a [Cloudflare origin certificate](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/) with `YASE_TLS_CERT` and `YASE_TLS_KEY`. Without it, traffic between Cloudflare and the server is plain HTTP. The vault data is still end-to-end encrypted, but device tokens are not.

Let only [Cloudflare's IP ranges](https://www.cloudflare.com/ips/) reach the port, so nobody can skip Cloudflare and fake `CF-Connecting-IP`.

### Settings that break sync behind Cloudflare

- **Challenges.** Bot Fight Mode, "I'm Under Attack" and managed challenges send a page the plugin can't solve. Turn them off for the yase hostname, or add a WAF skip rule for it. yase has its own [light bot protection](Troubleshooting#bots).
- **Cache rules.** Don't add a "cache everything" rule for the hostname. yase sends `Cache-Control: no-store`, but an Edge TTL override ignores it.
- **HTTP/3 at the origin.** Cloudflare reaches yase over TCP only. With `TRUST_PROXY` set, yase leaves its own HTTP/3 off. Devices still get HTTP/3 from Cloudflare.

The free plan allows uploads up to 100 MB. The largest yase upload is 16 MiB.

## yase's own TLS and HTTP/3

Point yase at a certificate and key in PEM form, for example from certbot:

```sh
YASE_TLS_CERT=/etc/letsencrypt/live/yase.example.com/fullchain.pem \
YASE_TLS_KEY=/etc/letsencrypt/live/yase.example.com/privkey.pem \
bun packages/server/src/cli.ts serve
```

yase then serves HTTP/1.1, HTTP/2 and HTTP/3 on the same port. HTTP/3 uses UDP, so open the port for UDP too. With Docker, copy `deploy/compose.override.yaml.example` to `deploy/compose.override.yaml`. It mounts the certificate and opens UDP. If HTTP/3 gives trouble, set `YASE_HTTP3=0`.

yase reads the certificate at start and won't start if it can't, or if the key doesn't match. Restart it after the certificate renews:

- certbot: `certbot renew --deploy-hook "systemctl restart yase"`.
- NixOS with `security.acme`: `security.acme.certs."yase.example.com".reloadServices = [ "yase" ];`.

The key must be readable by the user yase runs as. certbot keeps keys readable by root only. The NixOS module handles this. On a bare install, have the deploy hook copy them to `/etc/yase/`, owned by the `yase` group, mode 640.

## Caddy

Caddy gets a certificate by itself and serves HTTP/3 to your devices.

1. Start yase with `YASE_HOST=127.0.0.1` and `TRUST_PROXY=1`. With Docker, set `YASE_BIND=127.0.0.1` in `deploy/.env` instead of `YASE_HOST`.
2. Add this to your Caddyfile:

   ```caddy
   yase.example.com {
   	# The largest upload is 16 MiB.
   	request_body {
   		max_size 20MB
   	}
   	reverse_proxy 127.0.0.1:8787
   }
   ```

3. Reload Caddy: `systemctl reload caddy`. Open ports 80 and 443, and UDP 443 for HTTP/3.

Caddy replaces any `X-Forwarded-For` a client sends, so `TRUST_PROXY=1` gets the real IP.

## Tailscale

Run yase on a machine in your tailnet and let Tailscale do HTTPS:

```sh
YASE_DATA=./data YASE_HOST=127.0.0.1 bun packages/server/src/cli.ts serve
tailscale serve --bg 8787
```

Set `YASE_PUBLIC_URL` to the `https://<machine>.<tailnet>.ts.net` address Tailscale prints. Devices must be on the tailnet to sync.
