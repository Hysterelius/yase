# yase server. Build from the repo root:
#   docker build -f deploy/Dockerfile -t yase-server .
# Or straight from GitHub:
#   docker build -f deploy/Dockerfile -t yase-server https://github.com/Hysterelius/yase.git
FROM oven/bun:1.4.5-alpine

WORKDIR /app
COPY package.json bun.lock bunfig.toml tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/cli/package.json packages/cli/
COPY packages/plugin/package.json packages/plugin/
COPY bench/package.json bench/
RUN bun install --frozen-lockfile --production --filter @yase/server

COPY packages/core/src packages/core/src
COPY packages/server/src packages/server/src

ENV YASE_DATA=/data PORT=8787
# A named volume copies this owner. A bind mount keeps the host's, so chown it to 1000:1000.
RUN mkdir -p /data && chown bun:bun /data
VOLUME /data
# TCP for HTTP/1.1 and HTTP/2. HTTP/3 (only with TLS) also needs the same port over UDP: publish it with -p 8787:8787/udp, or see deploy/compose.override.yaml.example.
EXPOSE 8787/tcp
# `yase-server <command>` works in a shell inside the container: docker compose exec yase sh
RUN printf '#!/bin/sh\nexec bun /app/packages/server/src/cli.ts "$@"\n' > /usr/local/bin/yase-server && chmod 755 /usr/local/bin/yase-server
USER bun
# /healthz answers 204 to this container only, and isn't logged.
HEALTHCHECK --interval=60s --timeout=5s CMD ["bun", "-e", "const s = process.env.YASE_TLS_CERT ? 'https' : 'http'; const r = await fetch(`${s}://127.0.0.1:${process.env.PORT}/healthz`, { tls: { rejectUnauthorized: false } }); process.exit(r.status === 204 ? 0 : 1)"]
ENTRYPOINT ["yase-server"]
CMD ["serve"]
