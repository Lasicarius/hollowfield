# syntax=docker/dockerfile:1
#
# One image that runs the whole game: NGINX (static client, TLS-terminated
# traffic in, WebSocket routing) in front of the API and the game workers.
# See docs/DEPLOY.md for how to build, configure and run it.

# ---- Build the client --------------------------------------------------------
# The sprite packer ships a prebuilt binary for linux/amd64 only, so this stage
# is pinned to that platform even when the final image is built for arm64. It
# produces static files, which run anywhere.
FROM --platform=linux/amd64 oven/bun:1.3 AS client
WORKDIR /app

COPY package.json bun.lock bunfig.toml ./
COPY client/package.json client/
COPY common/package.json common/
COPY server/package.json server/
COPY tests/package.json tests/
RUN bun install --frozen-lockfile

# The whole build context. If it contains an art-overlay/ folder (git-ignored, so
# only a private deploy context has one), the client build packs it over the
# repository's art. Without it the repository's art is used.
COPY . .

# BUILD_ID names this client build; the server refuses older ones. It comes from
# the build argument, else from a .build-id file in the build context (written by
# deploy/railway-up.sh), else the build stamps one itself. SPRITESHEET_MODES limits
# which game modes' sprites are packed; it must include the mode of the map the
# server runs.
ARG BUILD_ID=
ARG SPRITESHEET_MODES=normal
ARG SOURCEMAP=false
RUN BUILD_ID="${BUILD_ID:-$(cat .build-id 2>/dev/null || true)}" \
    SPRITESHEET_MODES="$SPRITESHEET_MODES" SOURCEMAP="$SOURCEMAP" \
    bun build:client
# Text files compressed once (gzip level 9 and Brotli quality 11), served by
# NGINX's gzip_static and brotli_static
RUN bun deploy/precompress.ts client/dist

# ---- Runtime -----------------------------------------------------------------
FROM oven/bun:1.3-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends nginx libnginx-mod-http-brotli-static ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Server dependencies only (the client's are not needed at run time)
COPY package.json bun.lock bunfig.toml ./
COPY client/package.json client/
COPY common/package.json common/
COPY server/package.json server/
COPY tests/package.json tests/
RUN bun install --production --frozen-lockfile --filter '@suroi/server'

COPY LICENSE ./
COPY common common
COPY server server
COPY deploy deploy
COPY --from=client /app/client/dist client/dist

# The production config: no developer roles, real client IPs from NGINX.
# Mount your own file over it, or point SERVER_CONFIG at one, to change the map,
# team mode or limits.
RUN cp deploy/server.config.json server/config.json && chmod +x deploy/entrypoint.sh

# Match results and the identity secret are written to /data. Mount a volume there
# to keep them across deploys (no VOLUME instruction here: some platforms, Railway
# among them, refuse images that declare one and attach volumes themselves).

ENV PORT=8080
EXPOSE 8080

ENTRYPOINT ["/app/deploy/entrypoint.sh"]
