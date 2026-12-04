# Settings

All optional, set as environment variables. With Docker, put `YASE_PUBLIC_URL`, `TRUST_PROXY`, `YASE_PORT` and `YASE_BIND` in `deploy/.env`. Put any other variable under `environment:` in `deploy/compose.override.yaml`. See [Install](Install#your-files-and-the-repos).

## Where it listens

| Variable | Default | Meaning |
|---|---|---|
| `YASE_DATA` | `./data` (`/data` in Docker) | Data folder |
| `PORT` | `8787` | Port, TCP and (with HTTP/3) UDP. With Docker, set `YASE_PORT` in `deploy/.env` instead. |
| `YASE_BIND` | `0.0.0.0` | Docker only: the host address the port is published on. `127.0.0.1` behind a tunnel or local proxy. |
| `YASE_HOST` | `0.0.0.0` | IP address to listen on. `127.0.0.1` behind a tunnel or local proxy. Never a URL or domain. |
| `YASE_PUBLIC_URL` | `http://localhost:8787` | The full address devices use, such as `https://yase.example.com`. Goes into setup links. |

## Proxies and TLS

| Variable | Default | Meaning |
|---|---|---|
| `TRUST_PROXY` | off | `cloudflare` reads the client IP from `CF-Connecting-IP`. Any other value reads the last `X-Forwarded-For` entry, the one your proxy added. Only set it when every request comes through that proxy. |
| `YASE_TLS_CERT`, `YASE_TLS_KEY` | off | PEM certificate chain and key files. Set both to serve HTTPS, HTTP/2 and HTTP/3. |
| `YASE_HTTP3` | on with TLS, off with `TRUST_PROXY` | `1` or `0` to choose. HTTP/3 needs TLS. |

## Pruning

| Variable | Default | Meaning |
|---|---|---|
| `YASE_GC_HOUR` | `3` | Hour of the nightly prune, server time |
| `YASE_RETAIN_FULL_DAYS` | `14` | Keep every commit this long |
| `YASE_RETAIN_DAILY_DAYS` | `90` | Then one a day until this age, then one a month |
| `YASE_GC_MAX_DELETE_FRACTION` | `0.25` | Pause a prune that would delete more than this share of live data |

## Limits

| Variable | Default | Meaning |
|---|---|---|
| `YASE_MAX_BLOB_BYTES` | `16777216` | Largest upload |
| `YASE_RATE_PER_SEC`, `YASE_RATE_BURST` | `50`, `200` | Requests per device |

Bot protection has no settings. See [Troubleshooting](Troubleshooting#bots).
