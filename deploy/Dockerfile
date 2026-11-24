# yase server. Build from the repo root:
#   docker build -f deploy/Dockerfile -t yase-server .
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
VOLUME /data
EXPOSE 8787
USER bun
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:8787/v1/head >/dev/null 2>&1 || [ $? -eq 8 ]
ENTRYPOINT ["bun", "packages/server/src/cli.ts"]
CMD ["serve"]
