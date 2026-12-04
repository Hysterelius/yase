# Troubleshooting

## The status page

Open `https://<your address>/status-internal` in a browser. It is a plain page that checks:

- the data folder and database can be written
- `YASE_PUBLIC_URL` is set to an http or https address
- you reached the page at the address in `YASE_PUBLIC_URL`
- the page came over HTTPS
- `TRUST_PROXY` matches the proxy in front, if there is one
- a vault has been made

It says "yase is ready" when all pass. For each failed check it says what to fix.

Anyone can open the page, so it shows only pass or fail. It never shows paths, IPs, names, versions, or how many vaults or devices there are. It does tell a visitor that yase runs there. It asks search engines not to index it.

## Bots

The server tries to look like nothing is there:

- Every request without a device token gets an empty `404`. That includes `/`, any other path, and API paths. A scanner sees a bare web server.
- Each failed request without a valid token costs that IP a strike. After 20 strikes, failed requests from it get an empty `404` and are not logged. One strike comes back every 30 seconds.
- Requests with a valid token always work, even from a struck-out IP. So devices that share an address with a scanner keep syncing.

This is light protection, not a firewall. For more, put [Cloudflare](HTTPS#cloudflare) in front, but don't turn on its challenges for the yase hostname.

Behind a tunnel or proxy, set `TRUST_PROXY`. Otherwise every request looks like it comes from the proxy, and one scanner uses up the strikes for everyone. Devices still sync, but new invites can fail until the strikes come back.

## Common problems

| You see | Likely cause | Fix |
|---|---|---|
| yase won't start: `YASE_HOST must be an address on this machine` | `YASE_HOST` holds a URL or domain | Set it to `127.0.0.1` or `0.0.0.0`. Put the address in `YASE_PUBLIC_URL`. See [hostname mix-ups](HTTPS#hostname-and-url-mix-ups). |
| yase won't start: `can't open the data folder` | Wrong owner | With Docker: `sudo chown 1000:1000 deploy/data` |
| Phone opens the link but can't connect | `YASE_PUBLIC_URL` points at `localhost` or the wrong place | Set it, restart, make a new invite |
| Cloudflare 502 | Tunnel service uses `https://`, or the wrong host | Use `http://localhost:8787`, or the container name |
| Sync shows "The server refused this device" | Token revoked or the device was removed | Add the device again with a new invite |
| Old plugin says an invite is not valid | Plugin older than 0.2.0 expects the old 32-character invites | Update the plugin. See [Updating](Updating#the-plugin). |
| Prune paused | It would delete more than 25% | Read the report, then `gc --apply <report>`. See [Backups and restore](Backups-and-restore#pruning). |
