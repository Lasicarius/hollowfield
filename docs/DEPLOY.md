# Deploying

How to run the game on a server: the API, the game workers, the static client and NGINX in front, with TLS and WebSocket routing.

**Status.** Option A runs as the staging deployment on Railway described below, and the checks at the end of this page pass there. Option B (a server you manage) has not been exercised yet; expect to adjust details the first time.

## What runs

| Piece | What it is | Listens on |
| --- | --- | --- |
| Static client | Files in `client/dist` | served by NGINX |
| Main server (API) | `bun src/server.ts` in `server/`, the primary process | `127.0.0.1:8000` |
| Game workers | One process per game, forked by the main server | `127.0.0.1:8001` for game 0, `8002` for game 1, up to `8000 + maxGames` |
| NGINX | Serves the client, proxies `/api/` and `/team` to the main server and `/game/<port>/play` to that game's worker | the public port |
| Watchdog | `deploy/watchdog.ts`, started by the entrypoint in the container: ends the main server when its health check keeps failing | nothing (it polls `127.0.0.1:8000/api/health`) |

A player's browser talks to one origin over `https` and `wss` only. iOS and Telegram refuse plain `http` and `ws`, so there is no supported non-TLS deployment.

The client is told where the API is by `config.js`, a tiny file beside `index.html`. The API tells it everything else, including each game's WebSocket address, which the server builds from its `GAME_ADDRESS` template. The client never derives an address from the page it was loaded from, so the same build works in a browser, in the Telegram webview and in a native shell.

## Option A: one container

The image runs NGINX, the main server and the game workers. TLS is terminated in front of it by the hosting platform or a load balancer.

Build (the build stage must run as `linux/amd64`, because the sprite packer has no arm64 Linux binary; the `Dockerfile` pins it):

```sh
docker build -t game --build-arg BUILD_ID="$(git rev-parse --short=8 HEAD)-$(date +%s)" .
```

`BUILD_ID` is optional; without it the build gets a timestamp id. To pack the private art overlay into the client, copy it to `art-overlay/` at the repository root before building (the folder is git-ignored, so it never reaches the public repository). Without it the repository's art is used.

Run:

```sh
docker run -d --name game \
  -e PUBLIC_URL=https://staging.example.com \
  -e PORT=8080 -p 8080:8080 \
  -v game-data:/data \
  game
```

`PUBLIC_URL` is the only required setting. From it the entrypoint derives the client's API address, the game socket template (`wss://staging.example.com/game/<port>`) and the origin allow-list.

On a platform that builds from a `Dockerfile` (Fly.io, Render and similar): create one service from the repository, set `PUBLIC_URL` to the service's public https address, let the platform set `PORT`, and attach a volume at `/data`. The platform must allow WebSocket connections and should not buffer responses. Such a platform's proxy sits in front of the container, so also set `TRUST_PROXY` (see the table below) to the header that proxy writes; left at `0`, every player appears to come from the proxy's address and they share one set of per-address limits. Run once with `DEBUG_CLIENT_IP=1` and call `/api/serverInfo` to see in the server log which address the server takes a request to come from.

### Railway (how staging is deployed)

Staging runs on Railway as one service built from the `Dockerfile`. Deploys are uploads from the command line, not builds from GitHub, so pushing to GitHub does not deploy.

One-time setup, with the Railway CLI logged in:

```sh
railway init --name <project>                          # creates the project
railway add --service <service>                        # an empty service
railway variable set PORT=8080 --service <service>     # the port NGINX listens on
railway domain --service <service> --port 8080         # a public https address on up.railway.app, routed to that port
railway volume add --mount-path /data                  # keeps the identity secret, the match logs and the analytics database
railway variable set RAILWAY_DEPLOYMENT_DRAINING_SECONDS=10 --service <service>   # time to end the matches on a stop
```

The last line matters. When Railway stops a deployment (a `railway up`, a variable change, a restart or a rollback) it sends `SIGTERM` and, by default, `SIGKILL` at once after it. The main server needs a moment between the two: it asks every game to end its match, so each player in it gets a result (a match log line and a `match_end` event), waits for at most `shutdownGraceMs` (1.5 s, in `server/src/server.ts`), then writes the analytics events still queued. Without the setting none of that happens. Keep it at a few times that grace (10 s) and raise it with the grace; the container exits as soon as the server is done, so the wait is only as long as the stop needs.

Then put the project id and service name in `deploy/railway.local.env` (git-ignored):

```sh
RAILWAY_PROJECT_ID=<id from `railway status --json`>
RAILWAY_SERVICE=<service>
```

Every deploy after that:

```sh
ART_OVERLAY_DIR=/path/to/private/overlay sh deploy/railway-up.sh
```

The script exports the committed `HEAD` into a clean folder, adds the overlay and a `.build-id` file, and runs `railway up` from there, so nothing untracked is uploaded and the working tree must be clean. It refuses a commit that is not on a remote branch yet: the client it deploys is distributed to every visitor, and under the GPL the source of what is distributed has to be available, so push first. Leave `ART_OVERLAY_DIR` unset to deploy with the repository's art only.

Nothing else has to be configured on Railway: the container takes its public address from `RAILWAY_PUBLIC_DOMAIN`, which Railway sets, and derives the game socket address and the origin allow-list from it. Set `PUBLIC_URL` yourself only when a custom domain is in front. Set `STATS_SECRET` to turn the stats page on.

Railway's edge terminates TLS, redirects plain http to https, carries WebSockets, and overwrites the `X-Real-IP` header with the player's address (a value sent by the client does not survive), which is why `TRUST_PROXY` defaults to `x-real-ip` there. Changing a variable restarts the service with the same image and the same client build, so players are not asked to update; a `railway up` builds a new image and a new client build.

**Region.** A new service starts in the workspace's default region. This is a real-time game and every 100 ms of round trip is felt, so put the service near its players:

```sh
railway status --json | grep -o '"multiRegionConfig":{[^}]*}}'    # where it runs now, by region id
railway scale southeast-asia=1 <current region id>=0 --service <service>
```

Run exactly **one** replica. With two, in one region or in two, matchmaking and the game socket land on different containers and nobody can join. Name the region being left by the id the first command prints (for example `sfo`): a short name such as `us-west` can resolve to a different id and leave the old replica running. Check the result in the command's output. The volume moves with the service. Set `REGION_ID` and `REGION_NAME` to what the client's server list should show.

### Settings

Every environment variable the container's start script (`deploy/entrypoint.sh`, with `deploy/prepare-client.sh`), the server and the deploy script (`deploy/railway-up.sh`) read. The entrypoint passes the server's on to it.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PUBLIC_URL` | required, or `https://` plus `RAILWAY_PUBLIC_DOMAIN` | The https address players use: a scheme, a host and an optional port, nothing else. It becomes the client's `apiUrl` and `webUrl` in `config.js` (the invite links use `webUrl`) and replaces the `__PUBLIC_URL__` token in the built pages. |
| `RAILWAY_PUBLIC_DOMAIN` | set by Railway | Used for `PUBLIC_URL` when that is unset, and makes `TRUST_PROXY` default to `x-real-ip`. |
| `ALLOW_INSECURE` | `0` | `1` accepts an `http://` `PUBLIC_URL`, for a local test only. |
| `PORT` | `8080` | Port NGINX listens on. |
| `ALLOWED_ORIGINS` | `PUBLIC_URL` | Comma-separated origins allowed to call the API and open sockets. `*` inside an entry is a wildcard. Add native-shell origins when those exist, for example `capacitor://localhost,https://localhost`. A Telegram mini app loads your own URL, so it needs no extra entry. |
| `GAME_ADDRESS` | `PUBLIC_URL` as `wss` plus `/game/<port>` | Template for game sockets. |
| `REGION_ID`, `REGION_NAME` | `local`, `Local server` | Shown in the client's server list. |
| `IDENTITY_SECRET` | generated into `/data/identity.secret` | Signs anonymous player tokens. Keep it stable: changing it turns every existing player into a new one. Servers that should recognise the same players must share it. |
| `CLIENT_BUILD_ID` | read from `client/dist/build.json` | The client build the server requires. |
| `ENFORCE_CLIENT_BUILD` | `true` | Set to `false` to report a newer build without refusing older ones. |
| `MATCH_LOG` | `/data/matches.jsonl` | Where match results are appended, one file per UTC day: `/data/matches.jsonl` means `/data/matches-2026-11-30.jsonl` and so on. A file at the undated path itself, from before logs were dated, is deleted once nothing has been written to it for the retention period. `off` disables it. |
| `LOG_RETENTION_DAYS` | `90` | Days the dated match logs and the analytics events are kept; older ones are deleted at start and once a day. A whole number from 1 to 36500. The entrypoint drops a value that is not 1 to 5 digits or is 0, with a warning; the server ignores a larger one (36501 to 99999) without a word and keeps 90. |
| `ANALYTICS_DB` | `/data/analytics.db` in the container, unset elsewhere | The analytics database (SQLite) in the main server. `off` in the container, or unset outside it, records nothing. |
| `STATS_SECRET` | unset | Password of the stats page at `/api/stats` (HTTP basic authentication, any user name). Unset, the page does not exist. Use a long random value, for example `openssl rand -hex 24`: a value shorter than 20 characters leaves the page off, with a warning at start, because the right password is always let in and only its length makes guessing from many addresses hopeless. |
| `DISCORD_URL` | unset | A community link for the client's Discord button, written into `config.js` as `discordUrl` at start. Only a plain `https://` address (host, optional port, a path of letters, digits and `. _ ~ / -`) is written; anything else is left out with a warning, and without it the button follows the build's own setting. |
| `TRUST_PROXY` | `0`, or `x-real-ip` on Railway | Whose word to take for a player's address, which the per-address limits use. `0`: the socket address, for NGINX facing the internet directly. `x-real-ip`: the `X-Real-IP` header, for platforms whose edge sets it. `xff-last`: the last entry of `X-Forwarded-For`, for exactly one trusted proxy in front. Never trust a header that the proxy in front does not overwrite: a client can send its own. |
| `SERVER_CONFIG` | `/app/server/config.json` | Path of a different server config file (map, team mode, limits). It replaces the built-in file entirely (nothing is merged), and a path that does not exist stops the server at start. For one or two values, the variables below are safer. |
| `MAX_GAMES` | the config file's `maxGames` (5 in the image) | Games (matches) at once, each in its own process. 1 to 99, the number of game ports NGINX routes. |
| `MAX_PLAYERS_PER_GAME` | the config file's `maxPlayersPerGame` (30) | Participants per game, real players and bots together (zombies do not count). 1 to 255. |
| `MAX_SOCKETS_PER_ADDRESS` | the config file's `maxSimultaneousConnections` (32) | Game sockets one address may hold open in one game. An IPv4 address counts whole, an IPv6 address by its /64. Many players can share one IPv4 address (a school, a cafe, a LAN event, a mobile carrier's shared address), and the one over the limit cannot join that match at all, so keep it well above a household; the frame limits per socket, the match size and the join rate still bound what one address can do. |
| `MAX_JOINS_PER_ADDRESS`, `JOIN_WINDOW_MS` | the config file's `maxJoinAttempts` (60 per 60000 ms) | Joins one address may try on one game within the window (milliseconds, at least 1000). Either can be set alone. |
| `SERVER_MAP` | the config file's `map`, `village` in the image | Runs another map without editing the config file, for example `normal` or `singleBuilding:barn`. Read in `server/src/utils/config.ts`. The mode follows from the map, and the client loads that mode's sprites. |
| `WATCHDOG` | on | `off` runs the container without the watchdog. Its timing (`WATCHDOG_GRACE_MS` 60000, `WATCHDOG_INTERVAL_MS` 15000, `WATCHDOG_TIMEOUT_MS` 10000, `WATCHDOG_FAILURES` 4, `WATCHDOG_KILL_AFTER_MS` 10000) is described in `deploy/watchdog.ts`; leave it alone unless a restart is needed sooner. |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | Railway's own default, 0 | Railway only, read by Railway: seconds between `SIGTERM` and `SIGKILL` when it stops the service. Set it to 10 (see "Railway"), or a stop records no result for the matches in progress. |
| `GAME_CREATION_TIMEOUT_MS`, `GAME_HEARTBEAT_MS`, `GAME_SILENCE_MS` | `30000`, `5000`, `30000` | How the main server watches its game processes (see "When something fails"). For tests; production keeps the defaults. |
| `DEBUG_CLIENT_IP` | unset | `1` logs, for each `/api/serverInfo` request, the address the server takes it to come from (see "Checks after a deploy"). Remove it afterwards: the line holds addresses. |
| `NODE_ENV` | unset | `development` makes the server ignore `client/dist/build.json` (so it requires no client build unless `CLIENT_BUILD_ID` is set) and act on the Debug packet. Never set it on a deployment. |
| `SERVER_HOSTNAME`, `SERVER_PORT` | set by the entrypoint: `127.0.0.1`, `8000` | Where the main server listens, and the game processes from the next port up. Outside the container they default to the config file's `hostname` and `port`. |
| `WATCHDOG_URL` | `http://127.0.0.1:8000/api/health` | What the watchdog polls. `SERVER_PID`, the process it ends, is set by the entrypoint. |
| `APP_DIR`, `DATA_DIR`, `NGINX_TEMPLATE`, `NGINX_CONF` | `/app`, `/data`, `deploy/nginx.conf.template`, `/etc/nginx/nginx.conf` | Entrypoint only: where it finds the application, keeps its data and reads and writes the NGINX config, so the script can be tried outside the image. |
| `TUNING` | unset | JSON with a partial copy of `DefaultTuning` (`server/src/data/tuning.ts`): match filling, zombies, bots, path finding, the village's gas and spawns. It wins over the config file's `tuning` key, value by value. For example `TUNING='{"village":{"joinWindow":40}}'`. At start the server logs `Tuning overrides: ...` for what it applied and one `Tuning override ignored (...)` warning for each unknown name, value whose type differs from the default, or invalid JSON. The entries of a list are not checked, so a malformed gas table is applied as given. |
| `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE` | required, or from `deploy/railway.local.env` | Deploy script only (`deploy/railway-up.sh`, on the machine that deploys): the Railway project and service to upload to. |
| `RAILWAY_ENVIRONMENT` | `production` | Deploy script only: the Railway environment. |
| `ART_OVERLAY_DIR` | unset | Deploy script and client build: the private art overlay to pack in. Unset, the repository's art is used. |
| `DEPLOY_REF` | `HEAD` | Deploy script only: the commit, tag or branch to deploy (see "Rolling back"). With `HEAD` the working tree must be clean. |
| `ALLOW_UNPUSHED` | `0` | Deploy script only: `1` deploys a commit that is on no remote branch, for a private test deployment nobody else can reach. |
| `DEPLOY_DIR` | `../.deploy-export` beside the repository | Deploy script only: the folder the commit is exported to before the upload; it is emptied first. |
| `DEPLOY_RECORD` | `deploy/deploys.log` | Deploy script only: the file each deploy appends its line to. |

A value of `MAX_GAMES`, `MAX_PLAYERS_PER_GAME`, `MAX_SOCKETS_PER_ADDRESS`, `MAX_JOINS_PER_ADDRESS` or `JOIN_WINDOW_MS` that is not a whole number in its range is ignored: the server logs `Setting ignored (...)` and keeps the config file's value. At start it logs `Settings from the environment: ...` for the ones it applied and `Capacity: <n> games of up to <n> participants`, so a loose setting left behind after a measurement shows in the log.

**How large the analytics database can grow.** The main server keeps it small whatever clients send. A session start is stored as a row only when it is that player id's first of the day; sessions without an id and repeats only raise a daily counter. At most 20,000 ids count as seen on one day and at most 10,000 of them as new (`defaultAnalyticsLimits` in `server/src/analytics.ts`); further ids still count as sessions and matches and show on the stats page as "Ids over the daily limit". Invite events are recorded within a budget of a burst of 300 then one every 5 s, sessions within 20 a second, and new anonymous ids within a burst of 600 then one a second. The worst case, every limit reached every day for the 90 days kept, is in the order of 1 GB, most of it match and invite events; normal use is a small fraction of that. The stats page reads daily counters, so its cost does not grow with the number of players.

The game rules live in the server config file. The image uses `deploy/server.config.json`: the `village` map, solo, the map's own spawn rule (`"spawn": { "mode": "default" }`, so the village's edge spawns apply), a cap on participants per game (`maxPlayersPerGame`: real players and bots count, zombies do not), 5 games, party lobbies (squad, up to 4), per-address limits of 32 game sockets and 60 joins a minute per game, at most 3 lobbies open at once and 20 lobby sockets (new lobbies and joins) a minute per address (`maxCustomTeams`, `maxLobbyRequests`), and **no roles**. The numbers of a village match (gas, join window, spawn band, zombies, bots) are in `server/src/data/tuning.ts` and can be changed without a rebuild through `TUNING`, or through a config file mounted at the path in `SERVER_CONFIG`. A `tuning` key in `deploy/server.config.json` is copied into the image at build time, so changing it needs a rebuild. `server/config.example.json` defines developer roles with well-known passwords; never deploy it as it is.

**Party lobbies** are set only in the config file; no environment variable turns them on. `"parties": { "teamMode": "squad", "maxSize": 4 }` turns them on (remove the key to turn them off: `/team` then answers 404 and the menu has no Play with friends), `maxSize` is the most members a lobby holds (at most the team size of `teamMode`), `maxCustomTeams` the lobbies one address may have open at once and `maxLobbyRequests` (`{ "count", "duration" }` in milliseconds) the lobby sockets one address may open in that window. In the container, change them by mounting a config file at the path in `SERVER_CONFIG`. `server/config.example.json`, the file a local run starts from, has no `parties` key, so lobbies are off there until it is added.

## Option B: a server you manage (no container)

Requirements: Bun 1.3 or newer, NGINX, a domain with a certificate (for example from Let's Encrypt).

```sh
git clone https://github.com/Lasicarius/hollowfield.git /opt/game && cd /opt/game
bun install --frozen-lockfile
ART_OVERLAY_DIR=/path/to/private/art-overlay SPRITESHEET_MODES=normal bun build:client
cp deploy/server.config.json server/config.json      # then edit it if needed
rm -rf client/.html-templates                        # the previous build's pages, if any
PUBLIC_URL=https://play.example.com bash deploy/prepare-client.sh client/dist
```

The build needs an x86-64 Linux machine (or macOS); see the note on the sprite packer above. Run `deploy/prepare-client.sh` again after every client build, because a build replaces its output, and delete `client/.html-templates` first: on its first run the script keeps a copy of the built pages there and builds every later run's pages from that copy, so without the delete it puts the old build's `index.html` back, naming scripts the new build no longer has. The script writes `client/dist/config.js` (where the API is, plus `discordUrl` when `DISCORD_URL` is set), puts the public address in for the `__PUBLIC_URL__` token in the built pages (canonical links and share cards, which are broken without it), and removes the noindex robots tag when the build's `release-host.txt` names this host. It is the same step the container runs at start.

Run the server under a process manager with these variables:

```ini
# /etc/systemd/system/game.service
[Unit]
Description=Game server
After=network.target

[Service]
WorkingDirectory=/opt/game/server
Environment=PUBLIC_URL=https://play.example.com
Environment=GAME_ADDRESS=wss://play.example.com/game/<port>
Environment=ALLOWED_ORIGINS=https://play.example.com
Environment=MATCH_LOG=/var/lib/game/matches.jsonl
Environment=ANALYTICS_DB=/var/lib/game/analytics.db
Environment=LOG_RETENTION_DAYS=90
# A long random value each; keep IDENTITY_SECRET for good (a new one makes every player a new player)
Environment=IDENTITY_SECRET=<openssl rand -hex 32>
Environment=STATS_SECRET=<openssl rand -hex 24>
ExecStart=/usr/local/bin/bun src/server.ts
Restart=always
User=game
# On a stop, signal the main server first: it ends every match, so each player
# gets a result, and then stops its game processes
KillMode=mixed
TimeoutStopSec=15

[Install]
WantedBy=multi-user.target
```

`/var/lib/game` must exist and be writable by the `game` user. Without `IDENTITY_SECRET` the server writes `identity.secret` into its working folder (`/opt/game/server`), which `game` must then be able to write, and a lost file turns every player into a new one. Without `ANALYTICS_DB` nothing is recorded; without `STATS_SECRET` the stats page does not exist. The game processes also wait for the main server when a stop signal reaches them directly, so a unit without `KillMode=mixed`, or Ctrl+C in a terminal, still records the results.

NGINX, terminating TLS itself:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ""      close;
}

server {
    listen 80;
    server_name play.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name play.example.com;

    ssl_certificate     /etc/letsencrypt/live/play.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/play.example.com/privkey.pem;
    add_header Strict-Transport-Security "max-age=31536000" always;

    # The stock nginx.conf logs every request with the client's address and the
    # whole request line; the lobby's address carries a player's name and
    # player token. The game keeps no addresses on disk, so neither does NGINX.
    access_log off;

    root /opt/game/client/dist;

    # A location that sets a header of its own does not inherit the server's,
    # so the HSTS line is repeated in each of these three.
    location ~ ^/(scripts|styles|fonts|img/atlases|audio/atlases)/ {
        add_header Strict-Transport-Security "max-age=31536000" always;
        add_header Cache-Control "public, max-age=31536000, immutable";
        try_files $uri =404;
    }
    location ~ ^/(config\.js|build\.json)$ {
        add_header Strict-Transport-Security "max-age=31536000" always;
        add_header Cache-Control "no-store";
        try_files $uri =404;
    }
    location / {
        add_header Strict-Transport-Security "max-age=31536000" always;
        add_header Cache-Control "no-cache";
        try_files $uri $uri/index.html =404;
    }

    location /api/ {
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_pass http://127.0.0.1:8000;
    }
    location = /team {
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 1h;
        proxy_pass http://127.0.0.1:8000;
    }
    # One location for every game: /game/8001/play reaches the worker on port 8001.
    # The pattern admits 8001-8099 only, so the API port cannot be reached this way.
    location ~ ^/game/(80(?:0[1-9]|[1-9][0-9]))/play$ {
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
        proxy_buffering off;
        proxy_pass http://127.0.0.1:$1/play$is_args$args;
    }
}
```

The privacy page assumes three things of a server, which the container does on its own and the unit and NGINX sample above do here: `access_log off` (no player addresses on disk), `ANALYTICS_DB` set (the page describes the event database), and `LOG_RETENTION_DAYS` at the period the page states (90 days). Change any of them and the privacy page no longer describes the server.

`deploy/nginx.conf.template` is the same routing without the TLS block, for use behind a platform's proxy.

## Caching, and why it matters here

A stale client is the failure this setup is built to avoid. The rules:

| Files | Header | Why |
| --- | --- | --- |
| `scripts/`, `styles/`, `fonts/`, `img/atlases/`, `audio/atlases/` | `immutable`, one year | Every name contains a content hash, so a changed file has a new name. |
| `config.js`, `build.json` | `no-store` | They change without the client being rebuilt. |
| Everything else: `index.html`, the other pages, the unhashed images under `img/` that the HUD shows, loose audio | `no-cache` (always revalidate) | `index.html` names the hashed files; if it is cached, nothing updates. The unhashed images are small and revalidation is cheap. |

Do not put a CDN or proxy in front that overrides these headers for `index.html`, `config.js` or `build.json`.

## Releasing a new version

1. Build the client. Each build gets a new build id and writes `client/dist/build.json`.
2. Put the new `client/dist` in place. Outside the container, delete `client/.html-templates` and then run `deploy/prepare-client.sh` on it (see Option B); the container starts from a fresh image each time and needs neither.
3. If the server code or the protocol changed, restart the server. If only the client changed, no restart is needed: the server re-reads `build.json` within five seconds.

From then on the server requires the new build. A player who still has the old client open is told to update the next time they press Play, or at their next page load, and the page reloads itself onto the new build. A player in a match is not interrupted.

If the server is updated before the static files are reachable (a slow CDN, a rolling deploy), players see "Update on its way" and a retry button instead of a reload loop. Deploying the static files first avoids that.

A protocol change (`GameConstants.protocolVersion`) needs both sides: deploy the client and restart the server together.

## Checks after a deploy

Run these from a checkout of the commit that was deployed:

```sh
# Up, and matchmaking can hand out a game: /api/health and /build.json
cd tests && bun src/uptimeCheck.ts https://staging.example.com

# From the outside, the way a client reaches it: https redirect, static files and
# their cache headers, the pages (title, share preview, favicon,
# release-host.txt and the noindex rule), the API and /api/health, the origin
# allow-list, the update answers for an outdated build and a wrong protocol, and
# one real join over a game socket
cd tests && bun src/deployCheck.ts https://staging.example.com

# 40 simulated clients for two minutes; read tick times from the server log
cd tests && API_URL=https://staging.example.com ORIGIN=https://staging.example.com \
  BUILD_ID="$(curl -s https://staging.example.com/build.json | sed -n 's/.*"buildId": *"\([^"]*\)".*/\1/p')" \
  BOT_COUNT=40 DURATION=120 TOUCH_SHARE=0.5 PASSIVE=true bun src/stressTest.ts
```

`GET /api/health` answers 200 with a small JSON body (`ok`, the client build the server expects, the protocol, the main server's uptime in seconds, the number of game slots, games running, joinable and being built, and the count of unhandled promise rejections since start) while matchmaking can hand out or create a game, and 503 when it cannot, with `reason` `full` (every slot holds a live game nobody can join) or `stalled` (a game process is silent, being killed or overdue). It carries no player data and is never cached.

All simulated clients come from one address, so the load test needs the per-address limits loosened while it runs: the image allows 32 game sockets and 60 joins a minute per address and game. Set `MAX_SOCKETS_PER_ADDRESS=40`, `MAX_JOINS_PER_ADDRESS=200` and `JOIN_WINDOW_MS=60000` on the service for the test and remove them afterwards (each change restarts the service). Check that the start-up line `Settings from the environment:` lists all three and that no `Setting ignored (...)` line follows it: a mistyped value is ignored and the image's limit stays. When the participant cap is below 40, the clients fill more than one game, and each game logs its own tick line. On the `village` map each game also adds bots until real players plus bots reach `match.targetParticipants`, and bots count toward the cap, so a game can take fewer simulated clients than the cap. A client that matchmaking cannot place is counted as refused and the test goes on, and so is one whose game socket the server refuses (for example 429 from the per-address limits) or closes before the client is in the match. Every five seconds it prints how many clients each game got, how many are connected now, and how many were refused and why. A run in which the per-address limits turned clients away also logs `Refused connections from one address over its limit` on the server.

The server logs one line per game every five seconds while a real player is in it, and once a minute otherwise (or at once when a tick ran over budget):

```
ms/tick: <average> ± <deviation> | max <worst> | ai <average> max <worst> | over 25 ms budget: <n>/200 | Load: <percent>% | players: <n>
```

The first figures are the tick itself (average, deviation, worst). `ai` is the average and worst time spent after it in `game_tick` plugin handlers, which is where the controller for zombies and bots (`AiPlugin` in `server/src/ai/brain.ts`) does all of its work. In a game no real player has joined yet, and in a lobby it has emptied, the controller holds nothing and `ai` stays close to 0. With a match running it is the real cost of the zombies' and bots' decisions, and it grows with their number. The `cost` check of `tests/src/aiTest.ts` measures tick plus `ai` with 30 participants and 40 zombies on the machine it runs on. On the staging host, one match with 40 to 70 players (simulated clients, bots and zombies) measured a tick of 1.75 ms on average and 12.07 ms at worst, `ai` 0.26 ms on average, and no tick over budget; two matches side by side, 12.73 ms at worst. The budget is 25 ms at 40 ticks a second, and both `over ... budget` and `Load` count the tick and the `ai` time together. `players` counts connections, bots and zombies included (`Game.connectedPlayers`). Warnings and errors (`[WARNING]`, `[ERROR]`) go to standard error, everything else to standard output.

`tests/src/tickLog.ts` sums these lines up from a saved log or from standard input, per game and in total: windows, average and worst tick, average and worst `ai`, ticks over budget, peak load, peak players and peak memory (from the `RAM usage` line each game process writes once a minute). `--min-players N` keeps only the windows with at least N players:

```sh
cd tests && bun src/tickLog.ts --min-players 40 saved-server.log
```

Then play: open the URL on a desktop browser and on a phone on mobile data, and finish a match against each other. A single visitor needs nobody else: on the `village` map the first real player's join makes the server place zombies and fill the match with bots up to `match.targetParticipants` (20 by default, real players included), and the match starts within seconds.

To check which address the server takes a player to come from (after changing anything about the proxies in front), set `DEBUG_CLIENT_IP=1`, call `/api/serverInfo` once with a forged `X-Real-IP` header, read the `DEBUG_CLIENT_IP` line in the server log, and remove the variable again. The line must show your own public address, not the forged one and not a proxy's.

## When something fails

The main server watches its game processes. Each one sends a heartbeat every five seconds from a timer of its own, so a process whose event loop is stuck stops sending it. What happens in each case:

| Failure | What happens |
| --- | --- |
| A game process dies (out of memory, a crash) with players in it | The main server sees it exit at once and logs `Game <n> worker exited (...)` as a warning. The players' connections close. The slot is free; the next Play forks a new process for it. |
| A game process dies while its game is being built | Same, and everyone waiting for that game gets "no game available" at once instead of waiting. |
| A game takes longer than 30 seconds to become joinable | Its process is killed (`Game <n>: the game was not ready within 30 s; killing its process`, an error) and the waiting players get "no game available". |
| A game that cannot be built (an error while building a new match in a process that already ran one) | The process exits at once, with the same result. |
| A game process stops answering | After 15 seconds of silence (three missed heartbeats) plain Play no longer hands its game out, and `/api/health` may answer 503 `stalled`; members of a party already started into it can still be sent there. after 30 seconds the process is killed (`no word from its process for 30 s`, an error) and the slot freed. Its match ends. |
| An unhandled promise rejection in a game process or in the main server | Logged as an error; the process keeps running and the match goes on. Without the handler this Bun version would end the process with status 1. `unhandledRejections` in `/api/health` counts only the main server's own; a game process's are only in the log. |
| An uncaught exception in the main server | It stops its game processes and exits with status 1; the container exits and the platform restarts it. |
| The main server stops answering (stuck, but running) | The watchdog's checks fail. Sixty seconds after start, then every 15 seconds, it calls `/api/health` with a 10-second limit; after four failures in a row it sends the main server `SIGTERM`, then `SIGKILL` 10 seconds later if it is still there. The container exits and is restarted. A 503 because every slot is full is not a failure. |
| The main server or NGINX exits for any reason | The entrypoint stops the other and exits with that process's status, or 1 if it was 0, so a restart policy that acts on failures acts. Only a stop asked for by the platform (`SIGTERM`, `SIGINT`) exits 0. |

On Railway the restart policy is Railway's default, "on failure", at most 10 times in a row; nothing in this repository sets it (there is no `railway.json` or `railway.toml`), so check or change it in the service's settings on the dashboard; after that the service stays down until someone redeploys, which the uptime check below reports. A restart ends every match in progress, like a deploy.

## Rolling back

Each deploy from `deploy/railway-up.sh` appends a line to `deploy/deploys.log` on the machine it ran from (git-ignored): UTC time, commit, build id, service and environment, and whether the upload succeeded. The build id the live service serves is in `/build.json` and in the start-up log (`Client build:`), so this file says which commit it came from.

**Back to the previous deployment on Railway** (fastest: no build, a restart):

1. In the Railway dashboard open the project, the service, then **Deployments**.
2. Find the deployment to go back to (the one before the current one, or the one whose start-up log shows the build id you want). Railway keeps earlier deployments for a limited time that depends on the plan; an older one may no longer be offered.
3. Open its menu (the three dots) and choose **Rollback**, then confirm. Railway starts that deployment's image again.
4. Check that it is back: `curl -s https://<address>/build.json` shows the old build id, and `bun src/uptimeCheck.ts https://<address>` passes.
5. Check the service's variables: whether a rollback also restores the variables of that deployment has not been tried here. If a variable was changed since, set it back by hand.

**Redeploy an earlier commit** (always possible; a full build, several minutes):

```sh
DEPLOY_REF=<commit> ART_OVERLAY_DIR=/path/to/private/overlay sh deploy/railway-up.sh
```

`DEPLOY_REF` takes any commit, tag or branch name and exports that commit without touching the working tree; it must be on a remote, as for any deploy. The result gets a new build id (`<commit>-<time>`), not the one that commit had before.

**What players see.** Either way the service restarts, so every match in progress ends and players see the connection close, as in any deploy; with `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` set (see "Railway"), each of them still gets a result recorded. The server accepts exactly one client build and compares build ids for equality, not order, so a build id that goes backwards is handled like any other change: a player whose open page has the newer client is told to update when they next press Play (or at their next page load), and the page reloads itself. The reload fetches `index.html`, which is never cached, so it gets the restored build; the reload's `?v=<build id>` stops it from reloading in a loop if the old build is not reachable yet. Data in `/data` (identity secret, match logs, analytics) is not rolled back. A protocol change rolls back together with the client, because both are in the image.

## Capacity

- Each match runs in its own process; nothing pins a process to a core. `maxGames` (or `MAX_GAMES`) is how many matches run at once; NGINX's pattern above allows up to 99. A slot is held for a whole match but takes new players only during the join window (about 25 seconds on the village), so the slots run out long before the hardware does if `maxGames` is low.
- A busy village match costs about 0.1 to 0.2 of a CPU and about 130 to 230 MB for its process (measured on staging). The Railway service is limited to 8 vCPU and 8 GB on the Hobby plan.
- Each player costs about 1 to 6 kB/s down and 0.3 kB/s up in payload, plus framing.
- Everything a player has to download before a first match is about 11 to 15 MB in the `normal` mode. `SPRITESHEET_MODES` keeps unused modes out of the build but does not shrink that; the audio atlas is the largest part.
- Regions are separate deployments of this whole stack. List the others in `regions` in each server's config so clients can switch.

**How many full matches one instance holds.** Measure it on staging, from one machine, with no rebuild. Tell anyone playing there first: every variable change restarts the service and ends their match.

1. Pick the counts to try, for example K = 2, 4, 8, 12, 16 matches.
2. For each K, set on the service: `MAX_GAMES=K`, `MAX_SOCKETS_PER_ADDRESS=40`, `MAX_JOINS_PER_ADDRESS=200`, `JOIN_WINDOW_MS=60000`. The start-up log line `Settings from the environment: ...` must list all four, with no `Setting ignored (...)` line after it.
3. Fill K matches at once. Every client has to join inside one join window, so spread 30·K clients over about 20 seconds:

   ```sh
   cd tests && API_URL=https://staging.example.com ORIGIN=https://staging.example.com \
     BUILD_ID=<from /build.json> BOT_COUNT=$((30*K)) JOIN_DELAY=$((20000/(30*K))) \
     DURATION=240 PASSIVE=true bun src/stressTest.ts
   ```

   Its last lines say how many clients each game got, how many are connected now, and how many were refused and why; K games should each have close to 30, with few refused and none for `game socket refused`.
4. Save the service's log for the run (after it, `railway logs --lines 5000 > run.log`; a range given with `--since` alone returns only the last 500 lines, and without `--since` or `--lines` the command follows the log and never ends), or a copy from the dashboard. The command reads the latest deployment, and every variable change starts a new one: for a run that ended before the last restart, name its deployment (`railway deployment list`, then `railway logs <id> --lines 5000`). Read it: `bun src/tickLog.ts --min-players 30 run.log`. Note the CPU and memory of the service over the run from its Metrics tab.
5. A K passes when the games really held about the intended number of clients (the load test's summary and the `players` figure of each game's tick line), no game has a tick over budget (`over 25 ms budget: 0/...` in every game's line), memory stays under 70% of the limit, and the log has no `worker exited`, `killing its process` or `Refused connections from one address` line.
6. Take the largest K that passes. Set `MAX_GAMES` to it (as a variable, or in `deploy/server.config.json` at the next deploy), remove `MAX_SOCKETS_PER_ADDRESS`, `MAX_JOINS_PER_ADDRESS` and `JOIN_WINDOW_MS` again, and replace the paragraph "What one instance holds today" below with the result: matches and players at once.

**What one instance holds today.** The image runs at most 5 matches at once (`maxGames`) of up to 30 participants each (`maxPlayersPerGame`). Measured on staging on 30 November 2026 with the procedure above: 5 matches with 134 simulated players, then 10 matches with 287, every match filled to 30 participants by bots and carrying about 37 zombies. The tick averaged 1.65 ms and 1.80 ms of the 25 ms budget, each game process used 8 to 13% of a core and 205 to 236 MB, and no process exited or was killed. Single ticks went over the budget 2 times in 42,800 in the first run (worst 24.9 ms) and 5 times in 82,200 in the second (worst 66 ms), so by rule 5 neither run passes cleanly, though one late tick in ten thousand is not something a player notices. Ten matches at once, about 300 participants and 2.3 GB, are therefore within what that instance holds, and staging runs with `MAX_GAMES=10`. More than ten has not been measured.

The simulated clients count as real players, so the zombies and bots around them work at full rate, which is the right load. They never attack, so a real match with combat costs somewhat more. Party games use slots too.

**When it is exceeded.** Every slot holds a match nobody can join: matchmaking answers `no_game_available`, `/api/health` answers 503 with `reason: "full"` (the uptime check fails with "every game slot is taken"), and the client tries three more times, after 2, 4 and 6 seconds, then tells the player that all matches are full and to try again in a moment. Then, in this order: raise `MAX_GAMES` if the last measurement allows it; otherwise move to a larger instance (on Railway, a plan with more than 8 vCPU and 8 GB); otherwise add a second region as a separate deployment listed in `regions`. Never run a second replica of the same service (see "Region" above).

## Uptime check

`.github/workflows/uptime.yml` runs `tests/src/uptimeCheck.ts` every 10 minutes on GitHub Actions. It fails when `/api/health` is not 200 or `/build.json` has no build id, after one retry 20 seconds later, and prints one line saying which and why. It needs no account beyond the repository.

To turn it on: in the repository on GitHub, **Settings → Secrets and variables → Actions → Variables → New repository variable**, name `UPTIME_URL`, value the public address (for example `https://staging.example.com`). Without the variable the workflow starts on schedule and does nothing. To try it at once, run it from the **Actions** tab (**Uptime → Run workflow**).

Who hears about a failure: GitHub e-mails a failed scheduled run to the account that last changed the workflow's schedule (by default, whoever committed `uptime.yml` or last changed its `cron` line), if that account's notification settings allow e-mail for Actions. Nobody else is told.

Its limits: scheduled runs are best effort, often several minutes late and sometimes skipped when GitHub is busy, so it can take 10 to 30 minutes to notice an outage. GitHub switches schedules off in a public repository after 60 days without activity in it; a commit, or re-enabling the workflow in the Actions tab, turns it back on. It checks from GitHub's network, not from the players' side of the world.

A dedicated monitoring service (UptimeRobot, Better Stack, Healthchecks.io and similar) checks every minute or so from several places and alerts by e-mail, push or chat; it needs an account of its own. Point it at `https://<address>/api/health`, expecting status 200. Railway can also e-mail when a deployment crashes; that is a setting of the Railway account.
