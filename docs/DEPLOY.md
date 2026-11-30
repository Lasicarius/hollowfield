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
railway volume add --mount-path /data                  # keeps the identity secret and the match log
```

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

Nothing else has to be configured on Railway: the container takes its public address from `RAILWAY_PUBLIC_DOMAIN`, which Railway sets, and derives the game socket address and the origin allow-list from it. Set `PUBLIC_URL` yourself only when a custom domain is in front.

Railway's edge terminates TLS, redirects plain http to https, carries WebSockets, and overwrites the `X-Real-IP` header with the player's address (a value sent by the client does not survive), which is why `TRUST_PROXY` defaults to `x-real-ip` there. Changing a variable restarts the service with the same image and the same client build, so players are not asked to update; a `railway up` builds a new image and a new client build.

**Region.** A new service starts in the workspace's default region. This is a real-time game and every 100 ms of round trip is felt, so put the service near its players:

```sh
railway status --json | grep -o '"multiRegionConfig":{[^}]*}}'    # where it runs now, by region id
railway scale southeast-asia=1 <current region id>=0 --service <service>
```

Run exactly **one** replica. With two, in one region or in two, matchmaking and the game socket land on different containers and nobody can join. Name the region being left by the id the first command prints (for example `sfo`): a short name such as `us-west` can resolve to a different id and leave the old replica running. Check the result in the command's output. The volume moves with the service. Set `REGION_ID` and `REGION_NAME` to what the client's server list should show.

### Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PUBLIC_URL` | required | The https address players use. |
| `PORT` | `8080` | Port NGINX listens on. |
| `ALLOWED_ORIGINS` | `PUBLIC_URL` | Comma-separated origins allowed to call the API and open sockets. `*` inside an entry is a wildcard. Add native-shell origins when those exist, for example `capacitor://localhost,https://localhost`. A Telegram mini app loads your own URL, so it needs no extra entry. |
| `GAME_ADDRESS` | `PUBLIC_URL` as `wss` plus `/game/<port>` | Template for game sockets. |
| `REGION_ID`, `REGION_NAME` | `local`, `Local server` | Shown in the client's server list. |
| `IDENTITY_SECRET` | generated into `/data/identity.secret` | Signs anonymous player tokens. Keep it stable: changing it turns every existing player into a new one. Servers that should recognise the same players must share it. |
| `CLIENT_BUILD_ID` | read from `client/dist/build.json` | The client build the server requires. |
| `ENFORCE_CLIENT_BUILD` | `true` | Set to `false` to report a newer build without refusing older ones. |
| `MATCH_LOG` | `/data/matches.jsonl` | Where match results are appended. `off` disables it. |
| `TRUST_PROXY` | `0`, or `x-real-ip` on Railway | Whose word to take for a player's address, which the per-address limits use. `0`: the socket address, for NGINX facing the internet directly. `x-real-ip`: the `X-Real-IP` header, for platforms whose edge sets it. `xff-last`: the last entry of `X-Forwarded-For`, for exactly one trusted proxy in front. Never trust a header that the proxy in front does not overwrite: a client can send its own. |
| `SERVER_CONFIG` | `/app/server/config.json` | Path of a different server config file (map, team mode, limits). |
| `SERVER_MAP` | the config file's `map`, `village` in the image | Runs another map without editing the config file, for example `normal` or `singleBuilding:barn`. Read in `server/src/utils/config.ts`. The mode follows from the map, and the client loads that mode's sprites. |
| `TUNING` | unset | JSON with a partial copy of `DefaultTuning` (`server/src/data/tuning.ts`): match filling, zombies, bots, path finding, the village's gas and spawns. It wins over the config file's `tuning` key, value by value. For example `TUNING='{"village":{"joinWindow":40}}'`. At start the server logs `Tuning overrides: ...` for what it applied and one `Tuning override ignored (...)` warning for each unknown name, value whose type differs from the default, or invalid JSON. The entries of a list are not checked, so a malformed gas table is applied as given. |

The game rules live in the server config file. The image uses `deploy/server.config.json`: the `village` map, solo, the map's own spawn rule (`"spawn": { "mode": "default" }`, so the village's edge spawns apply), a cap on participants per game (`maxPlayersPerGame`: real players and bots count, zombies do not), 5 games, and **no roles**. The numbers of a village match (gas, join window, spawn band, zombies, bots) are in `server/src/data/tuning.ts` and can be changed without a rebuild through `TUNING`, or through a config file mounted at the path in `SERVER_CONFIG`. A `tuning` key in `deploy/server.config.json` is copied into the image at build time, so changing it needs a rebuild. `server/config.example.json` defines developer roles with well-known passwords; never deploy it as it is.

## Option B: a server you manage (no container)

Requirements: Bun 1.3 or newer, NGINX, a domain with a certificate (for example from Let's Encrypt).

```sh
git clone https://github.com/Lasicarius/hollowfield.git /opt/game && cd /opt/game
bun install --frozen-lockfile
ART_OVERLAY_DIR=/path/to/private/art-overlay SPRITESHEET_MODES=normal bun build:client
cp deploy/server.config.json server/config.json      # then edit it if needed
echo 'window.__GAME_CONFIG__ = Object.assign({ apiUrl: "https://play.example.com", webUrl: "https://play.example.com" }, window.__GAME_CONFIG__);' > client/dist/config.js
```

The build needs an x86-64 Linux machine (or macOS); see the note on the sprite packer above. Rewrite `client/dist/config.js` after every client build, because a build replaces it.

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
ExecStart=/usr/local/bin/bun src/server.ts
Restart=always
User=game

[Install]
WantedBy=multi-user.target
```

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
2. Put the new `client/dist` in place (and rewrite `config.js` outside the container).
3. If the server code or the protocol changed, restart the server. If only the client changed, no restart is needed: the server re-reads `build.json` within five seconds.

From then on the server requires the new build. A player who still has the old client open is told to update the next time they press Play, or at their next page load, and the page reloads itself onto the new build. A player in a match is not interrupted.

If the server is updated before the static files are reachable (a slow CDN, a rolling deploy), players see "Update on its way" and a retry button instead of a reload loop. Deploying the static files first avoids that.

A protocol change (`GameConstants.protocolVersion`) needs both sides: deploy the client and restart the server together.

## Checks after a deploy

Run these from a checkout of the commit that was deployed:

```sh
# From the outside, the way a client reaches it: https redirect, static files and
# their cache headers, the API, the origin allow-list, the update answers for an
# outdated build and a wrong protocol, and one real join over a game socket
cd tests && bun src/deployCheck.ts https://staging.example.com

# 40 simulated clients for two minutes; read tick times from the server log
cd tests && API_URL=https://staging.example.com ORIGIN=https://staging.example.com \
  BUILD_ID="$(curl -s https://staging.example.com/build.json | sed -n 's/.*"buildId": *"\([^"]*\)".*/\1/p')" \
  BOT_COUNT=40 DURATION=120 TOUCH_SHARE=0.5 PASSIVE=true bun src/stressTest.ts
```

When the image's participant cap (`maxPlayersPerGame`) is below 40, the clients fill more than one game, and each game logs its own tick line. On the `village` map each game also adds bots until real players plus bots reach `match.targetParticipants`, and bots count toward the cap, so a game can take fewer simulated clients than the cap. The load test needs the server's per-address limits to admit that many connections from one machine; `deploy/server.config.json` allows 64.

The server logs one line per game every five seconds:

```
ms/tick: <average> ± <deviation> | max <worst> | ai <average> max <worst> | over 25 ms budget: <n>/200 | Load: <percent>% | players: <n>
```

The first figures are the tick itself (average, deviation, worst). `ai` is the average and worst time spent after it in `game_tick` plugin handlers, which is where the controller for zombies and bots (`AiPlugin` in `server/src/ai/brain.ts`) does all of its work. In a game no real player has joined yet, and in a lobby it has emptied, the controller holds nothing and `ai` stays close to 0. With a match running it is the real cost of the zombies' and bots' decisions, and it grows with their number. The `cost` check of `tests/src/aiTest.ts` measures tick plus `ai` with 30 participants and 40 zombies on the machine it runs on. No figures have been measured on the staging host yet. The budget is 25 ms at 40 ticks a second, and both `over ... budget` and `Load` count the tick and the `ai` time together. `players` counts connections, bots and zombies included (`Game.connectedPlayers`).

Then play: open the URL on a desktop browser and on a phone on mobile data, and finish a match against each other. A single visitor needs nobody else: on the `village` map the first real player's join makes the server place zombies and fill the match with bots up to `match.targetParticipants` (20 by default, real players included), and the match starts within seconds.

To check which address the server takes a player to come from (after changing anything about the proxies in front), set `DEBUG_CLIENT_IP=1`, call `/api/serverInfo` once with a forged `X-Real-IP` header, read the `DEBUG_CLIENT_IP` line in the server log, and remove the variable again. The line must show your own public address, not the forged one and not a proxy's.

## Capacity notes

- One game worker is one process and one CPU core. `maxGames` in the server config is how many matches run at once; NGINX's pattern above allows up to 99.
- Each player costs about 1 to 6 kB/s down and 0.3 kB/s up in payload, plus framing.
- Everything a player has to download before a first match is about 11 to 15 MB in the `normal` mode. `SPRITESHEET_MODES` keeps unused modes out of the build but does not shrink that; the audio atlas is the largest part.
- Regions are separate deployments of this whole stack. List the others in `regions` in each server's config so clients can switch.
