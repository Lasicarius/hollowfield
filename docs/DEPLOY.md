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

The client is told where the API is by its run-time configuration: `config.js`, a tiny file beside `index.html`, which the container's start script also writes into every page in place of the page's `config.js` tag (one request less before the page starts; the file stays served). The API tells it everything else, including each game's WebSocket address, which the server builds from its `GAME_ADDRESS` template. The client never derives an address from the page it was loaded from, so the same build works in a browser, in the Telegram webview and in a native shell.

**The iOS app.** The app is a thin shell around a web view that loads the page from a deployed server; its code is a separate project that is not in this repository, and nothing here builds or signs it. The page it loads gets `config.js` like any other, and the app adds its own run-time configuration before the page loads (`window.__GAME_CONFIG__`, its values winning): `platform: "ios"`, `shellUpdate` (`reload`, the default, or `store` with `updateUrl`) and, if it wants, `regions`. `deploy/prepare-client.ts` writes none of these three. Which server the app opens, and so which region a player starts from, is set in the app itself. See "The iOS app" in `docs/ARCHITECTURE.md` for the bridge and `docs/PROTOCOL.md` for `shellUpdate`.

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

`PUBLIC_URL` is the only required setting. From it the entrypoint derives the client's API address, the game socket template (`wss://staging.example.com/game/<port>`) and the origin allow-list. Running more than one region is described in "Regions" below.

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

Then put the project id and service name in `deploy/railway.local.env` (git-ignored; values given on the command line win over it):

```sh
RAILWAY_PROJECT_ID=<id from `railway status --json`>
RAILWAY_SERVICE=<service>
```

Every deploy after that:

```sh
ART_OVERLAY_DIR=/path/to/private/overlay sh deploy/railway-up.sh
```

The script exports the committed `HEAD` into a clean folder, adds the overlay and a `.build-id` file, and runs `railway up` from there, so nothing untracked is uploaded and the working tree must be clean. It refuses a commit that is not on a remote branch yet: the client it deploys is distributed to every visitor, and under the GPL the source of what is distributed has to be available, so push first. Leave `ART_OVERLAY_DIR` unset to deploy with the repository's art only.

Nothing else has to be configured on Railway for one region: the container takes its public address from `RAILWAY_PUBLIC_DOMAIN`, which Railway sets, and derives the game socket address and the origin allow-list from it. Set `PUBLIC_URL` yourself only when a custom domain is in front. Set `STATS_SECRET` to turn the stats page on. Several regions need a few more variables and one deploy command for all of them (see "Regions").

Railway's edge terminates TLS, redirects plain http to https, carries WebSockets, and overwrites the `X-Real-IP` header with the player's address (a value sent by the client does not survive), which is why `TRUST_PROXY` defaults to `x-real-ip` there. Changing a variable restarts the service with the same image and the same client build, so players are not asked to update; a `railway up` builds a new image and a new client build.

**Region.** A new service starts in the workspace's default region. This is a real-time game and every 100 ms of round trip is felt, so put the service near its players:

```sh
railway status --json | grep -o '"multiRegionConfig":{[^}]*}}'    # where it runs now, by region id
railway scale southeast-asia=1 <current region id>=0 --service <service>
```

Run exactly **one** replica. With two, in one region or in two, matchmaking and the game socket land on different containers and nobody can join. Name the region being left by the id the first command prints (for example `sfo`): a short name such as `us-west` can resolve to a different id and leave the old replica running. Check the result in the command's output. The volume moves with the service. Set `REGION_ID` and `REGION_NAME` to what the client's server list should show. To serve players in several parts of the world, run one service per region instead (see "Regions").

### Settings

Every environment variable the container's start script (`deploy/entrypoint.sh`, with `deploy/prepare-client.sh`), the server and the deploy script (`deploy/railway-up.sh`) read. The entrypoint passes the server's on to it.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PUBLIC_URL` | required, or `https://` plus `RAILWAY_PUBLIC_DOMAIN` | This server's https address: a scheme, a host and an optional port, nothing else. It becomes the client's `apiUrl` in its configuration, this region's `apiUrl` in the region list, and replaces the `__PUBLIC_URL__` token in the built pages. |
| `WEB_URL` | `PUBLIC_URL` | The canonical web address players use (one domain for every region), written into the client's configuration as `webUrl`; invite links name it. Same form as `PUBLIC_URL`; https unless `ALLOW_INSECURE=1`. A value of another form is left out with a warning and `PUBLIC_URL` is used. |
| `RAILWAY_PUBLIC_DOMAIN` | set by Railway | Used for `PUBLIC_URL` when that is unset, and makes `TRUST_PROXY` default to `x-real-ip`. |
| `ALLOW_INSECURE` | `0` | `1` accepts an `http://` `PUBLIC_URL`, for a local test only. |
| `PORT` | `8080` | Port NGINX listens on. |
| `ALLOWED_ORIGINS` | in the container: `PUBLIC_URL`, `WEB_URL` and the `apiUrl` of every region in `REGIONS`; a server run directly (Option B): the config file's `allowedOrigins`, else **every origin** | Comma-separated origins allowed to call the API and open sockets. `*` inside an entry is a wildcard. The container's start script works out the default; the server itself does not, so outside the container set it yourself (`bun deploy/prepare-client.ts --origins` prints the value the container would use). When set, it replaces the default entirely: with several regions it must then hold every region's address and the web address (see "Regions"). Add native-shell origins when those exist, for example `capacitor://localhost,https://localhost`. A Telegram mini app loads your own URL, so it needs no extra entry. |
| `GAME_ADDRESS` | `PUBLIC_URL` as `wss` plus `/game/<port>` | Template for game sockets. |
| `REGION_ID`, `REGION_NAME` | the config file's `region.id` and `region.name`, else `local`, `Local server` | This server's entry in the client's server list. The id must be 1 to 16 of `a-z`, `0-9` and `-`, the name 1 to 32 characters without markup or control characters (the same rules as an entry of `REGIONS`). Another value is ignored with a warning in the server's start log and the config file's value or the default is used; the start script also leaves a bad id out of the client's fallback list, with a warning. |
| `REGION_FLAG` | the config file's `region.flag`, else none | A flag shown before this region's name (usually an emoji flag), 1 to 16 characters without markup. Another value is ignored with a warning. |
| `REGIONS` | the config file's `regions`, else none | The other regions this server lists in `/api/serverInfo`, after itself: a JSON array of at most 12 `{ "id", "name", "apiUrl", "flag"? }`, with `id` 1 to 16 of `a-z`, `0-9` and `-` and distinct, `name` 1 to 32 characters and `flag` 1 to 16 characters (neither with markup or control characters), and `apiUrl` an http or https address with no path. A value with any problem is ignored as a whole, with one warning (`REGIONS ignored: ...`), and the config file's list is used. An entry with this server's own id or address is left out. The start script also writes the list (this server first, `id` and `apiUrl` only) into the client's configuration as `regions`, the addresses a client tries when its first one does not answer. |
| `IDENTITY_SECRET` | generated into `/data/identity.secret` | Signs anonymous player tokens. Keep it stable: changing it turns every existing player into a new one. Servers that should recognise the same players must share it: with other regions listed and no `IDENTITY_SECRET`, the server warns at start. Its fingerprint (8 hexadecimal digits, never the secret) is in the start log and in `/api/health`. |
| `IDENTITY_SECRET_FILE` | `identity.secret` in the server's folder; `/data/identity.secret` in the container | Where the server keeps a secret of its own when `IDENTITY_SECRET` is not set. The entrypoint points it at the volume. |
| `CLIENT_BUILD_ID` | read from `client/dist/build.json` | The client build the server requires. |
| `ENFORCE_CLIENT_BUILD` | `true` | Whether a client build older than the server's is told to update (see "Releasing a new version" for how builds are compared). `false` reports the server's build without refusing any. The protocol version is checked either way. |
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
| `MAX_PLAY_REQUESTS_PER_ADDRESS`, `PLAY_REQUEST_WINDOW_MS` | the config file's `maxGameRequests` (5 per 10000 ms in the image, `deploy/server.config.json`; absent, so no limit, in a local config) | Plain Play requests (`/api/getGame` without a party code) one address may send within the window (milliseconds, at least 1000); the ones past it are answered 429 `rate_limited` and never reach matchmaking. An IPv4 address counts whole, an IPv6 address by its /64. Either can be set alone when the config file has the key; see "Plain Play requests per address" below. Keep the window at or under 12000 ms: a refused page asks again only for 12 seconds, so with a longer window every page past the count ends on the menu. |
| `SERVER_MAP` | the config file's `map`, `village` in the image | Runs another map without editing the config file, for example `normal` or `singleBuilding:barn`. Read in `server/src/utils/config.ts`. The mode follows from the map, and the client loads that mode's sprites. |
| `WATCHDOG` | on | `off` runs the container without the watchdog. Its timing (`WATCHDOG_GRACE_MS` 60000, `WATCHDOG_INTERVAL_MS` 15000, `WATCHDOG_TIMEOUT_MS` 10000, `WATCHDOG_FAILURES` 4, `WATCHDOG_KILL_AFTER_MS` 10000) is described in `deploy/watchdog.ts`; leave it alone unless a restart is needed sooner. |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | Railway's own default, 0 | Railway only, read by Railway: seconds between `SIGTERM` and `SIGKILL` when it stops the service. Set it to 10 (see "Railway"), or a stop records no result for the matches in progress. |
| `GAME_CREATION_TIMEOUT_MS`, `GAME_HEARTBEAT_MS`, `GAME_SILENCE_MS` | `30000`, `5000`, `30000` | How the main server watches its game processes (see "When something fails"). For tests; production keeps the defaults. |
| `DEBUG_CLIENT_IP` | unset | `1` logs, for each `/api/serverInfo` request, the address the server takes it to come from (see "Checks after a deploy"). Remove it afterwards: the line holds addresses. |
| `NODE_ENV` | unset | `development` makes the server ignore `client/dist/build.json` (so it requires no client build unless `CLIENT_BUILD_ID` is set) and act on the Debug packet. Never set it on a deployment. |
| `SERVER_HOSTNAME`, `SERVER_PORT` | set by the entrypoint: `127.0.0.1`, `8000` | Where the main server listens, and the game processes from the next port up. Outside the container they default to the config file's `hostname` and `port`. |
| `WATCHDOG_URL` | `http://127.0.0.1:8000/api/health` | What the watchdog polls. `SERVER_PID`, the process it ends, is set by the entrypoint. |
| `APP_DIR`, `DATA_DIR`, `NGINX_TEMPLATE`, `NGINX_CONF` | `/app`, `/data`, `deploy/nginx.conf.template`, `/etc/nginx/nginx.conf` | Entrypoint only: where it finds the application, keeps its data and reads and writes the NGINX config, so the script can be tried outside the image. |
| `TUNING` | unset | JSON with a partial copy of `DefaultTuning` (`server/src/data/tuning.ts`): match filling, zombies, bots, path finding, the village's gas and spawns, and party lobbies (`parties.readyWait`, `parties.keepPlaceFor`). It wins over the config file's `tuning` key, value by value. For example `TUNING='{"village":{"joinWindow":40}}'` or `TUNING='{"parties":{"readyWait":30}}'`. At start the server logs `Tuning overrides: ...` for what it applied and one `Tuning override ignored (...)` warning for each unknown name, value whose type differs from the default, or invalid JSON. The entries of a list are not checked, so a malformed gas table is applied as given. |
| `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE` | required, or from `deploy/railway.local.env` | Deploy script only (`deploy/railway-up.sh`, on the machine that deploys): the Railway project and service to upload to. A value in the environment wins over the file. |
| `RAILWAY_SERVICES` | required by `deploy/railway-regions.sh` | The services of every region, separated by spaces, the one players load the game from first (see "Regions"). |
| `BUILD_ID` | a new `<commit>-<unix seconds>` per deploy | Deploy scripts only: reuse a build id, so several services serve one client build. It must be this commit's 8-character short id, a dash and ten digits. A reused id must come with the same `ART_OVERLAY_DIR` as its first upload: when `deploy/deploys.log` records earlier uploads of the id with other art (or with an overlay where none is given now), the deploy is refused. |
| `ALLOW_OVERLAY_CHANGE` | `0` | Deploy script only: `1` deploys a reused `BUILD_ID` even though its earlier uploads had another art overlay. |
| `DEPLOY_SKIP_EXPORT` | `0` | Deploy script only: `1` uploads the export already in `DEPLOY_DIR` (it must hold the same `BUILD_ID`) instead of exporting again; `deploy/railway-regions.sh` uses it. |
| `RAILWAY_ENVIRONMENT` | `production` | Deploy script only: the Railway environment. |
| `ART_OVERLAY_DIR` | unset | Deploy script and client build: the private art overlay to pack in. Unset, the repository's art is used. |
| `DEPLOY_REF` | `HEAD` | Deploy script only: the commit, tag or branch to deploy (see "Rolling back"). With `HEAD` the working tree must be clean. |
| `ALLOW_UNPUSHED` | `0` | Deploy script only: `1` deploys a commit that is on no remote branch, for a private test deployment nobody else can reach. |
| `DEPLOY_DIR` | `../.deploy-export` beside the repository | Deploy script only: the folder the commit is exported to before the upload; it is emptied first. |
| `DEPLOY_RECORD` | `deploy/deploys.log` | Deploy script only: the file each deploy appends its line to. |

A value of `MAX_GAMES`, `MAX_PLAYERS_PER_GAME`, `MAX_SOCKETS_PER_ADDRESS`, `MAX_JOINS_PER_ADDRESS`, `JOIN_WINDOW_MS`, `MAX_PLAY_REQUESTS_PER_ADDRESS` or `PLAY_REQUEST_WINDOW_MS` that is not a whole number in its range is ignored: the server logs `Setting ignored (...)` and keeps the config file's value. At start it logs `Settings from the environment: ...` for the ones it applied and `Capacity: <n> games of up to <n> participants`, so a loose setting left behind after a measurement shows in the log.

**How large the analytics database can grow.** The main server keeps it small whatever clients send. A session start is stored as a row only when it is that player id's first of the day; sessions without an id and repeats only raise a daily counter. At most 20,000 ids count as seen on one day and at most 10,000 of them as new (`defaultAnalyticsLimits` in `server/src/analytics.ts`); further ids still count as sessions and matches and show on the stats page as "Ids over the daily limit". Invite events are recorded within a budget of a burst of 300 then one every 5 s, sessions within 20 a second, and new anonymous ids within a burst of 600 then one a second. The worst case, every limit reached every day for the 90 days kept, is in the order of 1 GB, most of it match and invite events; normal use is a small fraction of that. The stats page reads daily counters, so its cost does not grow with the number of players.

The game rules live in the server config file. The image uses `deploy/server.config.json`: the `village` map, solo, the map's own spawn rule (`"spawn": { "mode": "default" }`, so the village's edge spawns apply), a cap on participants per game (`maxPlayersPerGame`: real players and bots count, zombies do not), 5 games, party lobbies (squad, up to 4), per-address limits of 32 game sockets and 60 joins a minute per game, at most 3 lobbies open at once and 20 lobby sockets (new lobbies and joins) a minute per address (`maxCustomTeams`, `maxLobbyRequests`), 5 plain Play requests in 10 seconds per address (`maxGameRequests`), and **no roles**. The numbers of a village match (gas, join window, spawn band, zombies, bots) and of party lobbies (`parties.readyWait`, 20 seconds a leader's Start waits for members still loading; `parties.keepPlaceFor`, 15 seconds a lost member's place is kept) are in `server/src/data/tuning.ts` and can be changed without a rebuild through `TUNING`, or through a config file mounted at the path in `SERVER_CONFIG`. A `tuning` key in `deploy/server.config.json` is copied into the image at build time, so changing it needs a rebuild. `server/config.example.json` defines developer roles with well-known passwords; never deploy it as it is.

**Party lobbies** are set only in the config file; no environment variable turns them on. `"parties": { "teamMode": "squad", "maxSize": 4 }` turns them on (remove the key to turn them off: `/team` then answers 404 and the menu has no Play with friends), `maxSize` is the most members a lobby holds (at most the team size of `teamMode`), `maxCustomTeams` the lobbies one address may have open at once (a lobby whose only members are places kept for players whose page reloaded does not count until someone is back) and `maxLobbyRequests` (`{ "count", "duration" }` in milliseconds) the lobby sockets one address may open in that window. In the container, change them by mounting a config file at the path in `SERVER_CONFIG`. `server/config.example.json`, the file a local run starts from, has no `parties` key, so lobbies are off there until it is added.

**Plain Play requests per address** (`maxGameRequests`, `{ "count", "duration" }` in milliseconds; 5 in 10000 in the image). Every plain Play request that reaches matchmaking holds a place in a game for 3 seconds and keeps that game marked in use for 15 seconds, whether or not a game socket follows. Without a limit, one address could send a burst that makes every game look full, so that the server builds a game in every free slot, and then a request every few seconds to keep them all in use: every party pressing Start would be told no match is free for as long as that went on. Why 5 in 10 seconds:

- The window is a fixed one: the count starts again every 10 seconds. So one address can be served 5 requests just before the count starts again and 5 just after, 10 within a moment, but never more than 10 within the 3 seconds a hand-out is held. A game with more than 10 free places, as the image's games are (30 participants), cannot be filled that way, so one address can no longer make the server build a game in every slot. With small games (10 places or fewer) it still can, for about 15 seconds at a time; only another kind of limit (a sliding window, or a bucket that refills) would close that.
- A household or a small group behind one address does not send more than five Play requests in ten seconds.
- A refused page waits and asks again by itself, after 2, 4 and 6 seconds (12 seconds in all, longer than the window), showing "Too many tries. Trying again (1 of 3)..."; only if the last try is refused too is the player sent back to the menu ("Too many tries from this network. Try again in a moment."). It is not moved to another region for a refusal alone. Up to about 10 players behind one address who press Play within a few seconds all get in, the ones past the fifth a few seconds later. More than that, within a few seconds, can use up two windows in a row, and some of them are sent back to the menu and have to press Play again. For a game played on phones the likely case is many players behind one mobile carrier's shared address. After a deploy, watch for the `Refused <n> matchmaking requests` line: if it shows up in normal play, raise `count`.
- The page's own retries while a region is full (`no_game_available`) count too. When three or more players behind one address press Play together on a region whose matches are all full, the last try of one of them can be refused for the limit. The page still moves that player to the next region, because the region had said it was full; only a player who got nothing but refusals for the limit stays and is sent back to the menu.

Raise it for a server whose players share few addresses, for example many players behind one school, office or mobile carrier address: those players' Play presses all count together. It can be changed on a running service without a new image: set `MAX_PLAY_REQUESTS_PER_ADDRESS` (and `PLAY_REQUEST_WINDOW_MS` for the window, which should stay at or under 12000 ms, the time a refused page keeps asking) on the service, which restarts it; the start-up line `Settings from the environment:` then lists them. While they differ from `deploy/server.config.json`, the last check of `deployCheck.ts` reads the file and no longer matches the server. A `count` below 1 (which would refuse every plain Play) or a `duration` not above 0 is ignored with a `Setting ignored (maxGameRequests ...)` warning at start-up, and plain Play is then not limited. Requests with a party code are not counted (a party's lookups have their own limit on unknown codes), nor are requests the version check refuses. Refusals are logged at most once a minute, as a count, without the address (`Refused <n> matchmaking requests over the per-address limit`).

A request whose address is unknown is not counted and not limited. That happens when the config file names an `ipHeader` (the image's names `X-Real-IP`) and the request arrives without it: all such requests would share one count, so a missing header would throttle every player together. In the container NGINX always sets the header, so every request has an address; outside it, a proxy that does not send the configured header leaves this limit (and only this one) without effect. Check the address with `DEBUG_CLIENT_IP` (see "Checks after a deploy").

## Option B: a server you manage (no container)

Requirements: Bun 1.3 or newer, NGINX, a domain with a certificate (for example from Let's Encrypt).

```sh
git clone https://github.com/Lasicarius/hollowfield.git /opt/game && cd /opt/game
bun install --frozen-lockfile
ART_OVERLAY_DIR=/path/to/private/art-overlay SPRITESHEET_MODES=normal bun build:client
bun deploy/precompress.ts client/dist                # gzip and Brotli copies of the text files
cp deploy/server.config.json server/config.json      # then edit it if needed
PUBLIC_URL=https://play.example.com bash deploy/prepare-client.sh client/dist
```

The build needs an x86-64 Linux machine (or macOS); see the note on the sprite packer above. Run `deploy/precompress.ts` and then `deploy/prepare-client.sh` again after every client build, because a build replaces its output. The script (which runs `deploy/prepare-client.ts` with Bun) writes `client/dist/config.js` (where the API is, `webUrl`, the fallback `regions`, and `discordUrl` when `DISCORD_URL` is set; set `WEB_URL`, `REGION_ID` and `REGIONS` for it as for the server), writes the same configuration into every page in place of its `config.js` tag, puts the public address in for the `__PUBLIC_URL__` token in the built pages (canonical links and share cards, which are broken without it), removes the noindex robots tag when the build's `release-host.txt` names this host, and writes gzip and Brotli copies of each page. It keeps the pages as built in `client/.html-templates` with the build id they came from, writes every page from that copy on every run (so a second run with other settings starts from the built page, not from the last result), and notices a new build by itself: another build id in `build.json`, or a page that still has its token or its `config.js` tag. It is the same step the container runs at start. (`client/.html-templates` is not covered by the repository's ignore rules: on a server that deploys from a checkout, leave it untracked.)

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
# For several regions, also REGION_ID, REGION_NAME, REGIONS and WEB_URL (see "Regions"),
# and the same IDENTITY_SECRET on every one of them. ALLOWED_ORIGINS must then list
# every region's address and WEB_URL as well: outside the container nothing adds
# them (with the same variables set, `bun deploy/prepare-client.ts --origins` prints
# the list), and without ALLOWED_ORIGINS every origin is allowed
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

    # The .gz copies made by deploy/precompress.ts and deploy/prepare-client.ts.
    # (For the .br copies, install your distribution's static Brotli module and
    # add brotli_static on; as the container does.)
    gzip on;
    gzip_static on;
    gzip_vary on;
    gzip_min_length 1024;
    gzip_types text/css application/javascript text/javascript application/json image/svg+xml text/plain;

    root /opt/game/client/dist;

    # A location that sets a header of its own does not inherit the server's,
    # so the HSTS line is repeated in each of these three.
    location ~ ^/(scripts|styles|fonts|assets|img/atlases|audio/atlases)/ {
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
| `scripts/`, `styles/`, `fonts/`, `assets/`, `img/atlases/`, `audio/atlases/` | `immutable`, one year | Every name contains a content hash, so a changed file has a new name. `assets/` is where the build puts any other file it hashes (an imported sound or image). |
| `config.js`, `build.json` | `no-store` | They change without the client being rebuilt. |
| Everything else: `index.html`, the other pages, the unhashed images under `img/` (those the HUD shows, and the menu's pictures under `img/backgrounds/`), loose audio | `no-cache` (always revalidate) | `index.html` names the hashed files; if it is cached, nothing updates. The unhashed images are small and revalidation is cheap. |

Do not put a CDN or proxy in front that overrides these headers for `index.html`, `config.js` or `build.json`. `tests/src/cacheRulesCheck.ts` places every file of a build under these rules and fails when a file cached for a year has no hash in its name.

**Compression.** The image compresses the client's text files (scripts, styles, JSON, SVG, text of 1 KB or more) once when it is built, with gzip at level 9 and Brotli at quality 11 (`deploy/precompress.ts`), and the start script compresses the pages and `config.js` it writes. NGINX sends the Brotli copy to a browser that accepts it (`brotli_static`, Debian's `libnginx-mod-http-brotli-static`), else the gzip copy (`gzip_static`), else compresses on the fly at its default level (the API's JSON). Images, fonts and sounds are already compressed. `deployCheck.ts` reports which encoding a hashed script is sent with.

## Releasing a new version

1. Build the client. Each build gets a new build id and writes `client/dist/build.json`.
2. Put the new `client/dist` in place. Outside the container, run `deploy/precompress.ts` and `deploy/prepare-client.sh` on it (see Option B); the container does both itself.
3. If the server code or the protocol changed, restart the server. If only the client changed, no restart is needed: the server re-reads `build.json` within five seconds.

From then on the server requires the new build or a newer one. A player who still has the old client open is told to update the next time they press Play, or at their next page load, and the page reloads itself onto the new build. A player in a match is not interrupted.

**How builds are compared.** A deployed build id is `<commit>-<unix seconds>` (the deploy scripts write it). When both the client's and the server's ids have that form, only a client **older** than the server is told to update; a newer client is let in, because the server it talks to is about to be replaced (a region that has not been updated yet). Ids of any other form (a local build's `1a2b3c4d-<base 36 time>`, `dev`, a name of your own, an uppercase commit) are compared for equality, as before, so a newer client of that kind is not let in. A build id has at most 32 characters. The protocol version must always match exactly. The rule is `checkVersion` in `common/src/handshake.ts`, which the server (matchmaking and the game socket) and the client (its update screen) share.

If the server is updated before the static files are reachable (a slow CDN, a rolling deploy), players see "Update on its way" and a retry button instead of a reload loop. Deploying the static files first avoids that.

A protocol change (`GameConstants.protocolVersion`) needs both sides: deploy the client and restart the server together. With several regions, every region at once (see "One client build everywhere, and the order of a rollout"). The versions and what changed in each are in the table at the top of `docs/PROTOCOL.md`; 1004, which appended the village's new obstacles and buildings, is such a change, so a 1003 server and a 1004 client do not play together.

## Checks after a deploy

Run these from a checkout of the commit that was deployed:

```sh
# Up, and matchmaking can hand out a game: /api/health and /build.json
cd tests && bun src/uptimeCheck.ts https://staging.example.com

# From the outside, the way a client reaches it: https redirect, static files and
# their cache headers, the pages (title, share preview, favicon,
# release-host.txt and the noindex rule), the API and /api/health, the origin
# allow-list, the update answers for an outdated build and a wrong protocol,
# one real join over a game socket and, last, the plain Play limit per address
# (it uses up this network's count: Play from here is refused for up to 10 s
# after it; someone playing from here just before makes it wait 11 s once)
cd tests && bun src/deployCheck.ts https://staging.example.com

# 40 simulated clients for two minutes; read tick times from the server log
cd tests && API_URL=https://staging.example.com ORIGIN=https://staging.example.com \
  BUILD_ID="$(curl -s https://staging.example.com/build.json | sed -n 's/.*"buildId": *"\([^"]*\)".*/\1/p')" \
  BOT_COUNT=40 DURATION=120 TOUCH_SHARE=0.5 PASSIVE=true bun src/stressTest.ts
```

`GET /api/health` answers 200 with a small JSON body (`ok`, the client build the server expects, the protocol, this server's region id, the fingerprint of its identity secret, the main server's uptime in seconds, the number of game slots, games running, joinable and being built, and the count of unhandled promise rejections since start) while matchmaking can hand out or create a game, and 503 when it cannot, with `reason` `full` (every slot holds a live game nobody can join) or `stalled` (a game process is silent, being killed or overdue). It carries no player data and is never cached.

All simulated clients come from one address, so the load test needs the per-address limits loosened while it runs: the image allows 32 game sockets and 60 joins a minute per address and game, and 5 plain Play requests in 10 seconds per address (`maxGameRequests`), past which the load test's clients are refused with `rate_limited`. Set `MAX_SOCKETS_PER_ADDRESS=40`, `MAX_JOINS_PER_ADDRESS=200`, `JOIN_WINDOW_MS=60000` and `MAX_PLAY_REQUESTS_PER_ADDRESS` above the number of clients (for example `100000`) on the service for the test and remove them afterwards (each change restarts the service). Check that the start-up line `Settings from the environment:` lists all four and that no `Setting ignored (...)` line follows it: a mistyped value is ignored and the image's limit stays, and a mistyped name is not read at all, so it is missing from that line. When the participant cap is below 40, the clients fill more than one game, and each game logs its own tick line. On the `village` map each game also adds bots until real players plus bots reach `match.targetParticipants`, and bots count toward the cap, so a game can take fewer simulated clients than the cap. A client that matchmaking cannot place is counted as refused and the test goes on, and so is one whose game socket the server refuses or closes before the client is in the match (for example with 4005 from the per-address limits, or 4006 when the match is full). Every five seconds it prints how many clients each game got, how many are connected now, and how many were refused and why. A run in which the per-address limits turned clients away also logs `Refused connections from one address over its limit` on the server.

The server logs one line per game every five seconds while a real player is in it, and once a minute otherwise (or at once when a tick ran over budget):

```
ms/tick: <average> ± <deviation> | max <worst> | ai <average> max <worst> | over 25 ms budget: <n>/200 | Load: <percent>% | players: <n> | sends queued <n> dropped <n>
```

The first figures are the tick itself (average, deviation, worst). `ai` is the average and worst time spent after it in `game_tick` plugin handlers, which is where the controller for zombies and bots (`AiPlugin` in `server/src/ai/brain.ts`) does all of its work. In a game no real player has joined yet, and in a lobby it has emptied, the controller holds nothing and `ai` stays close to 0. With a match running it is the real cost of the zombies' and bots' decisions, and it grows with their number. The `cost` check of `tests/src/aiTest.ts` measures tick plus `ai` with 30 participants and 40 zombies on the machine it runs on. On the staging host, one match with 40 to 70 players (simulated clients, bots and zombies) measured a tick of 1.75 ms on average and 12.07 ms at worst, `ai` 0.26 ms on average, and no tick over budget; two matches side by side, 12.73 ms at worst. The budget is 25 ms at 40 ticks a second, and both `over ... budget` and `Load` count the tick and the `ai` time together. `players` counts connections, bots and zombies included (`Game.connectedPlayers`). `sends queued` and `dropped` count the updates, since the previous tick line, that a player's socket could not pass on at once (the player's connection reads slower than the game sends: backpressure) or dropped; the line a game writes when its match ends gives the totals for the match (`Ended (sends over the match: <n> queued, <n> dropped)`). Both stay at 0 on a healthy connection; a phone that stalls for a few seconds shows up here.

**Round-trip time.** Each game process pings every player's socket with a WebSocket control frame every 5 seconds (browsers answer by themselves; control frames are not part of the game's byte stream) and keeps the times of the answers. The median, in whole milliseconds, is the `rttMs` field of the player's match log line (null when the player left before the first answer) and is shown at the end of the `Result:` line in the server log (`rtt 38 ms`). No address is logged with it. Warnings and errors (`[WARNING]`, `[ERROR]`) go to standard error, everything else to standard output.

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

Each deploy from `deploy/railway-up.sh` appends a line to `deploy/deploys.log` on the machine it ran from (git-ignored): UTC time, commit, build id, service and environment, whether the upload succeeded, and which art overlay rode along (`overlay none`, or `overlay` and a 12-digit fingerprint of the overlay's files). The build id the live service serves is in `/build.json` and in the start-up log (`Client build:`), so this file says which commit it came from.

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

**What players see.** Either way the service restarts, so every match in progress ends and players see the connection close, as in any deploy; with `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` set (see "Railway"), each of them still gets a result recorded. Build ids are compared by their time (see "Releasing a new version"), so the two ways back differ. **A dashboard rollback** brings back the earlier build with its earlier id: a player whose open page has the newer client is still let in (a newer client always is), and only pages loaded after the rollback get the restored client. If the newer client itself is what is broken, use a redeploy instead. **A redeploy** of an earlier commit gets a new, later id, so every open page with the newer client is told to update when it next presses Play (or at its next page load) and reloads itself onto the restored build. The reload fetches `index.html`, which is never cached; the reload's `?v=<build id>` stops it from reloading in a loop if the old build is not reachable yet. With several regions, roll back every region to the same build (`deploy/railway-regions.sh` with `DEPLOY_REF`). Data in `/data` (identity secret, match logs, analytics) is not rolled back. A protocol change rolls back together with the client, because both are in the image.

## Capacity

- Each match runs in its own process; nothing pins a process to a core. `maxGames` (or `MAX_GAMES`) is how many matches run at once; NGINX's pattern above allows up to 99. A slot is held for a whole match but takes new players only during the join window (about 25 seconds on the village), so the slots run out long before the hardware does if `maxGames` is low.
- A busy village match costs about 0.1 to 0.2 of a CPU and about 130 to 230 MB for its process (measured on staging). The container on staging saw a limit of 8 vCPU and 8 GB; Railway's price page (https://railway.com/pricing) states the current limit per service for each plan, which is higher on the Hobby plan today. Check it there before relying on more than 8.
- Each player costs about 1 to 6 kB/s down and 0.3 kB/s up in payload, plus framing.
- Everything a player has to download before a first match is about 11 to 15 MB in the `normal` mode. `SPRITESHEET_MODES` keeps unused modes out of the build but does not shrink that; the audio atlas is the largest part. A phone or tablet also fetches the menu's picture, `img/backgrounds/menu-wide.jpg` (about 76 KB), while its loading screen shows.
- Regions are separate deployments of this whole stack, each listing the others in `REGIONS` (see "Regions").

**How many full matches one instance holds.** Measure it on staging, from one machine, with no rebuild. Tell anyone playing there first: every variable change restarts the service and ends their match.

1. Pick the counts to try, for example K = 2, 4, 8, 12, 16 matches.
2. For each K, set on the service: `MAX_GAMES=K`, `MAX_SOCKETS_PER_ADDRESS=40`, `MAX_JOINS_PER_ADDRESS=200`, `JOIN_WINDOW_MS=60000`, `MAX_PLAY_REQUESTS_PER_ADDRESS=100000`. The start-up log line `Settings from the environment: ...` must list all five, with no `Setting ignored (...)` line after it. Without the last one nearly every client is refused with `rate_limited`: the image allows 5 plain Play requests in 10 seconds per address.
3. Fill K matches at once. Every client has to join inside one join window, so spread 30·K clients over about 20 seconds:

   ```sh
   cd tests && API_URL=https://staging.example.com ORIGIN=https://staging.example.com \
     BUILD_ID=<from /build.json> BOT_COUNT=$((30*K)) JOIN_DELAY=$((20000/(30*K))) \
     DURATION=240 PASSIVE=true bun src/stressTest.ts
   ```

   Its last lines say how many clients each game got, how many are connected now, and how many were refused and why; K games should each have close to 30, with few refused and none for `game socket refused`.
4. Save the service's log for the run (after it, `railway logs --lines 5000 > run.log`; a range given with `--since` alone returns only the last 500 lines, and without `--since` or `--lines` the command follows the log and never ends), or a copy from the dashboard. The command reads the latest deployment, and every variable change starts a new one: for a run that ended before the last restart, name its deployment (`railway deployment list`, then `railway logs <id> --lines 5000`). Read it: `bun src/tickLog.ts --min-players 30 run.log`. Note the CPU and memory of the service over the run from its Metrics tab.
5. A K passes when the games really held about the intended number of clients (the load test's summary and the `players` figure of each game's tick line), no game has a tick over budget (`over 25 ms budget: 0/...` in every game's line), memory stays under 70% of the limit, and the log has no `worker exited`, `killing its process` or `Refused connections from one address` line.
6. Take the largest K that passes. Set `MAX_GAMES` to it (as a variable, or in `deploy/server.config.json` at the next deploy), remove `MAX_SOCKETS_PER_ADDRESS`, `MAX_JOINS_PER_ADDRESS`, `JOIN_WINDOW_MS` and `MAX_PLAY_REQUESTS_PER_ADDRESS` again, and replace the paragraph "What one instance holds today" below with the result: matches and players at once.

**What one instance holds today.** The image runs at most 5 matches at once (`maxGames`) of up to 30 participants each (`maxPlayersPerGame`). Measured on staging on 30 November 2026 with the procedure above: 5 matches with 134 simulated players, then 10 matches with 287. Each match held 31 to 33 participants with its bots (the limit of 30 was passed by a few while bots were still being added; the server now counts joins in flight and promised party places and keeps to the limit, which `tests/src/partyTest.ts size` checks, but the runs were not repeated) and started with 35 zombies. In the windows with 30 or more players the tick averaged 1.74 ms and 1.88 ms of the 25 ms budget, the tick line's load figure ran from 4 to 13%, each game process used 205 to 236 MB, and no process exited or was killed. Ticks over the budget: 2 of 37,400 in the first run and 4 of 74,600 in the second (worst 36 ms), plus one of 66 ms in a match that was emptying. By rule 5 neither run passes cleanly, though one late tick in ten thousand is not something a player notices. Over the hour of both runs the service peaked at 5.4 of the 8 vCPU and 2.0 of the 8 GB the container saw; the peak in processor time is the moment ten matches are created at once. Ten matches at once are therefore within what that instance holds, and staging runs with `MAX_GAMES=10`. More than ten has not been measured.

The simulated clients count as real players, so the zombies and bots around them work at full rate, which is the right load. They never attack, so a real match with combat costs somewhat more. Party games use slots too.

**When it is exceeded.** Every slot holds a match nobody can join: matchmaking answers `no_game_available`, `/api/health` answers 503 with `reason: "full"` (the uptime check fails with "every game slot is taken"), and the client tries three more times, after 2, 4 and 6 seconds, then tells the player that all matches are full and to try again in a moment. Then, in this order: raise `MAX_GAMES` if the last measurement allows it; otherwise give the service more (on Railway, up to the plan's limit on the price page, or a larger plan); otherwise add a region (see "Regions"). Never run a second replica of the same service (see "Region" above).

## Regions

A **region** is one complete deployment of everything on this page (NGINX, the API, the game processes, the volume) in one place in the world, with its own address. Players far from every server feel the distance in every move, so the game can run as several regions, for example Europe, the United States and the Gulf. Every region lists the others, a client can play in any of them, and a player keeps the same anonymous identity in all of them. Regions share nothing at run time: each has its own matches, match logs and analytics database (each region's stats page shows its own players). Never make two replicas of one service instead (see "Region" under Railway).

Adding a region is setting variables and running a deploy; nothing is committed. The region lists live in variables, never in a file in the repository.

### What each region is given

Set these on every region (on Railway with `railway variable set --service <service> NAME=value`; on a virtual machine in `region.env`, see below):

| Variable | Example | Same on every region? | Without it |
| --- | --- | --- | --- |
| `PUBLIC_URL` | `https://hollowfield-eu.up.railway.app` | no: this region's own address | On Railway, the service's Railway domain. Elsewhere the container does not start. |
| `REGION_ID` | `eu` | no: 1 to 16 of `a-z`, `0-9`, `-`, unique | `local`: every region would claim the same id and the client's list breaks. |
| `REGION_NAME` | `Europe` | no | `Local server` in the server list. |
| `REGION_FLAG` | `🇪🇺` | no | No flag before the name. |
| `REGIONS` | `[{"id":"us","name":"United States","apiUrl":"https://hollowfield-us.up.railway.app","flag":"🇺🇸"},{"id":"gulf","name":"Gulf","apiUrl":"https://gulf.example.com"}]` | the same list of all regions; each region may leave itself out (it is removed anyway) | This region lists only itself: its players never see the others. |
| `WEB_URL` | `https://play.example.com` | yes | Each region's own address goes into invite links and is the only web address allowed by default, so a friend's page starts from the host's region. That works; one canonical address keeps links the same everywhere. |
| `IDENTITY_SECRET` | 64 hexadecimal digits | **yes** | Each region signs tokens with a secret of its own: a player from another region is an anonymous stranger there. The server warns at start. |
| `ALLOWED_ORIGINS` | leave unset in the container | | In the container the default is this region's address, `WEB_URL` and every address in `REGIONS`, which is what several regions need. A server run without the container (Option B) has no such default: unset, it allows every origin, so set it there to that list (`bun deploy/prepare-client.ts --origins` prints it). If you set it (for a native app's origin, say), it **replaces** the default and must then hold every region's address and the web address as well, or a page from one region cannot use another (the browser reports a failed request; the region shows no players and Play there fails). |
| `ENFORCE_CLIENT_BUILD` | leave unset (`true`) | yes | |
| `STATS_SECRET` | `openssl rand -hex 24` | may differ | No stats page in that region. |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | `10` | yes (Railway) | A stop records no result for the matches in progress. |

The container writes `REGIONS` and this region (as `{ id, apiUrl }` only) into the client's configuration as `regions`, so a client whose first address does not answer can start from another region. It checks every value before it writes it: a `REGIONS` with any problem is ignored as a whole with one warning, in the start log of both the start script and the server, and the region then lists only itself.

### The shared identity secret

A player's anonymous token is signed with `IDENTITY_SECRET`, and every region must hold the same value, or a player who moves between regions becomes a stranger (no player id in the match log or the analytics) and gets a new id when that region issues one.

1. Take the secret the existing deployment already uses, so its players keep their ids. A deployment started without `IDENTITY_SECRET` generated one into its volume: `railway ssh --service <existing service> -- cat /data/identity.secret` prints it.
2. Set exactly that value as `IDENTITY_SECRET` on the existing service and on every new one. Set it through the platform's variables only: never in the repository, a chat or a ticket. Use `railway variable set --service <service> --stdin IDENTITY_SECRET` and paste it, so it stays out of the shell history.
3. Compare the regions by eye: each start log has `Identity secret: fingerprint <8 digits> (IDENTITY_SECRET)` and `/api/health` has `"identity": "<8 digits>"`. All regions must show the same 8 digits. The fingerprint is part of an HMAC of a fixed text, not the secret; with a long random secret it gives nothing away.

A region that lists others but has no `IDENTITY_SECRET` logs one warning at start that says what goes wrong.

### One client build everywhere, and the order of a rollout

Every region must serve the same client build. A build id is `<commit>-<unix seconds>`, and a server tells a client to update only when the client's build is older than its own; a newer client is let in. During a rollout regions differ for a few minutes, so the order matters:

1. **The region players load the game from goes first**: the one `WEB_URL` points at (if `WEB_URL` is a separate address, the region serving it). Its pages then carry the new build.
2. **Then every other region**, one after the other.

Why: while a region still runs the old build, a page with the new build is newer than it and is let in. A page with the old build that reaches an updated region is told to update and reloads, and that reload must find the new build, which it does only if the web-facing region was updated first. In the other order such a page reloads into the old build again and shows "Update on its way" until the web-facing region catches up.

`deploy/railway-regions.sh` does this in one command: it exports the commit once, stamps one build id and uploads that export to each service in the order given, recording each upload in `deploy/deploys.log`:

```sh
RAILWAY_SERVICES="hollowfield-eu hollowfield-us" ART_OVERLAY_DIR=/path/to/private/overlay sh deploy/railway-regions.sh
```

If the first service fails nothing else is deployed. If a later one fails, the others still go out, and the script ends by naming the failed services and printing the whole command that deploys them again: the same commit, the same build id and the same art overlay, `DEPLOY_REF=<commit> BUILD_ID=<that id> ART_OVERLAY_DIR=<the same folder> RAILWAY_SERVICES="<failed service>" sh deploy/railway-regions.sh`. Run it from the repository's folder. Leaving `ART_OVERLAY_DIR` out would put the repository's art under the same build id, which no check could notice; the deploy script therefore refuses a reused id whose earlier uploads (in `deploy/deploys.log` on this machine) had other art. A region on a virtual machine gets the image built from the same commit with the same `BUILD_ID` (see below).

**A protocol change** (`GameConstants.protocolVersion`) is different: clients and servers of different protocols never play together, so every region has to be updated within the same few minutes, and players in a region not yet updated cannot play until it is.

### Adding a region on Railway

Railway runs a service in one of its regions (California, Virginia, Amsterdam, Singapore; https://docs.railway.com/reference/deployment-regions lists them with their ids). Each region of the game is one more service in the same project, with the CLI logged in to the owner's account:

```sh
railway add --service hollowfield-us                                   # an empty service
railway service link hollowfield-us                                    # the commands below without --service act on it
railway variable set --service hollowfield-us PORT=8080 RAILWAY_DEPLOYMENT_DRAINING_SECONDS=10
railway domain --service hollowfield-us --port 8080                    # its public https address
railway volume add --mount-path /data                                  # identity file, match logs, analytics
railway scale --service hollowfield-us us-east=1                       # exactly one replica, in Virginia
railway status --json | grep -o '"multiRegionConfig":{[^}]*}}'         # check: one region, one replica
```

If the service started in another region, `railway scale` also needs `<that region's id>=0` (see "Region" above). Then, with every region's address known:

```sh
REGIONS='[{"id":"eu","name":"Europe","apiUrl":"https://hollowfield-eu.up.railway.app","flag":"🇪🇺"},{"id":"us","name":"United States","apiUrl":"https://hollowfield-us.up.railway.app","flag":"🇺🇸"}]'
for service in hollowfield-eu hollowfield-us; do
    railway variable set --service "$service" --skip-deploys "REGIONS=$REGIONS" WEB_URL=https://play.example.com
done
railway variable set --service hollowfield-eu --skip-deploys REGION_ID=eu REGION_NAME=Europe REGION_FLAG=🇪🇺
railway variable set --service hollowfield-us --skip-deploys REGION_ID=us REGION_NAME="United States" REGION_FLAG=🇺🇸
railway variable set --service hollowfield-eu --skip-deploys --stdin IDENTITY_SECRET     # paste the shared secret
railway variable set --service hollowfield-us --skip-deploys --stdin IDENTITY_SECRET     # the same value
RAILWAY_SERVICES="hollowfield-eu hollowfield-us" ART_OVERLAY_DIR=/path/to/private/overlay sh deploy/railway-regions.sh
```

`--skip-deploys` keeps each variable change from restarting the service on its own; the deploy at the end starts every region once, with every variable in place. Every region's list must be updated when a region is added, which is why the loop sets `REGIONS` on all of them. The existing service needs its own `REGION_ID` and `REGION_NAME` too: without them it calls itself `local` / "Local server" while the others list it as `eu` / "Europe", and a player's saved region choice does not match between the two lists. Set `IDENTITY_SECRET` on it only if it is not set there yet, to the value it already uses (see "The shared identity secret"), or its players get new ids.

If a region on a virtual machine already exists, the deploy above gives every Railway region a new build id and leaves the machine on the old one: rebuild and pull its image with the new id straight after (see "A region on a virtual machine", step 1), or pages loaded from the machine's address are told to update by the other regions and reload into the same old build ("Update on its way") until it is. To change only variables, as when a new region is added to the lists, a deploy is not needed at all: a variable change without `--skip-deploys` restarts each service with the same image and the same build (see "Railway").

### A region on a virtual machine

Railway has no region in the Gulf, India and many other places. A host that rents virtual machines can run the same image (**not rehearsed**: the files below were written from the documentation of Docker Compose and Caddy and have never run). `deploy/vm/` holds:

- `compose.yaml`: the game image and Caddy in front of it. Caddy gets and renews the certificate for the region's domain by itself (the machine's ports 80 and 443 must be open, and the domain's DNS record must point at the machine first), proxies WebSockets, overwrites `X-Real-IP` with the player's address (the container trusts that header: `TRUST_PROXY=x-real-ip`) and writes **no access log**. Caddy also logs a failed request (every 502 while the game container restarts) and a panic with the player's address in the line; the `Caddyfile` excludes those two loggers (`http.log.error`, `http.stdlib`), so no player address reaches Caddy's log, which Docker keeps on the machine's disk. Do not add a `log` directive to the site or take those exclusions out. The NGINX error log inside the image names the address of the connection it came from, which on the machine is Caddy's, not the player's.
- `Caddyfile`: that configuration.
- `region.env.example`: the variables, the same as the table above plus `GAME_IMAGE` and `DOMAIN`. The filled-in `region.env` holds the shared secret; `deploy/vm/.gitignore` keeps it out of git, but keep it on the machine rather than in a checkout, and never build the image from a folder that holds it.

Steps:

1. Build the image from the commit the other regions run, with their build id (from `deploy/deploys.log` or their `/build.json`), for the machine's processor (`linux/amd64`, or `linux/arm64` for an Arm machine): `docker buildx build --platform linux/amd64 --build-arg BUILD_ID=<the id> -t <private registry>/game:<the id> --push .` from an export that holds the art overlay (as `deploy/railway-up.sh` makes it). The image holds the purchased art: push it only to a **private** registry.
2. On the machine: install Docker, copy `deploy/vm/` there, `cp region.env.example region.env`, fill it in (the shared `IDENTITY_SECRET`, `REGIONS` and `WEB_URL` like the other regions), log in to the registry, then `docker compose --env-file region.env up -d`.
3. Add the new region's entry to `REGIONS` on every other region with `railway variable set --service <service> "REGIONS=..."`, **without** `--skip-deploys`: the variable change restarts each service with the same image and the same build id, which is all this step needs. Do not run `deploy/railway-regions.sh` for it: that stamps a new build id and leaves the machine behind. From then on every rollout to the other regions must be followed by rebuilding the machine's image with the new build id and `docker compose --env-file region.env pull && docker compose --env-file region.env up -d` on it.
4. Check it from outside with `deployCheck.ts` (below) and compare its identity fingerprint with the others.

Do not put a CDN proxy in front of a region's API or game sockets: it hides the server's real distance from the client's measurement and adds a hop.

### What the client does with the regions

A page asks its own address and the `regions` of its configuration for `/api/serverInfo` at once and takes the first good answer, measures every listed region with `GET /api/ping` (one uncounted request, then four timed ones), picks the nearest unless another has more players than it, is at most 20 ms slower and is under 80 ms (with equal players, more than none, the faster wins; nothing is measured with fewer than two regions), remembers that for 24 hours, shows the choice on a line in the play panel (only with more than one region), and moves a player on to the next region under 100 ms when the chosen one gives no game. A pick by hand, an invite link's region (for that visit only) and a party (which never moves) come first. The session report goes to the region of the first match or lobby if that comes within 10 seconds of the region list arriving, otherwise to the region in use at 10 seconds (`SESSION_REPORT_DEADLINE`), and at once with a single region; so each region's stats page counts the sessions that started there, and a player who waits in the menu is counted where they were at 10 seconds, which may not be where they play. The details are under "Regions in the client" in `docs/ARCHITECTURE.md`. For a region to be measured well it must answer `/api/ping` for every page origin (its `ALLOWED_ORIGINS`) and sit behind no CDN proxy.

### What breaks when a step is skipped

| Skipped | What players see |
| --- | --- |
| `REGIONS` not set (or not updated) on a region | Players who load that region see only it, or not the new one. |
| `REGIONS` invalid (bad JSON, an address with a path, 13 entries) | The same; one `REGIONS ignored: ...` warning in the start log says why. |
| `ALLOWED_ORIGINS` set by hand without every region | A page from a missing region's address cannot use this region: `/api/serverInfo` answers 403 without CORS headers, so the region does not appear in that page's region list at all (`–` is only for a region that answered but whose pings failed), it is not offered, and its game socket is refused. |
| Different `IDENTITY_SECRET`, or none | Players moving between regions arrive as strangers; a start-up warning says so; fingerprints differ. |
| Regions deployed separately with `railway-up.sh` | Each gets its own build id. Pages from the region deployed last are newer and are let in everywhere, but the others' pages cannot use it: it is not offered at page load and is passed over before a match. Only a party whose lobby is in that region (or a page whose own server does not answer while the newer one does) sends them to the update screen, and reloading cannot help them there: "Update on its way". Deploy all with `railway-regions.sh`, or reuse the id with `BUILD_ID`. |
| A region on a virtual machine not rebuilt after a rollout of the others (or the others redeployed just to change `REGIONS`) | Its build is older than every other region's: pages loaded from its address are told to update when they use another region, and reload into the same old build ("Update on its way") until its image is rebuilt with the new id. |
| The web-facing region deployed last | For the minutes in between, players with an old page who press Play in an updated region see "Update on its way". |
| A protocol change not deployed to every region at once | Players cannot play in the regions that differ from their page until they match. |
| No `/data` volume | A secret of its own on every restart (if `IDENTITY_SECRET` is unset), and match logs and analytics are lost on each deploy. |
| Two replicas of one service | Nobody can join (see "Region" under Railway). |

### What each region costs

Each region is billed on its own: on Railway by the memory, CPU, volume and outgoing traffic the service uses (https://railway.com/pricing); on a virtual machine by the machine, its address, its disk and its traffic on the host's own price page. A region with no players still runs one idle match process and costs a little. Outgoing traffic grows with play: about 1 to 6 kB per second per player (see "Capacity"). A private registry for the image (needed for a virtual machine) may have a cost of its own on its provider's price page. Read the prices there when deciding; none are copied here because they change.

### Checking several regions

```sh
cd tests
for url in https://hollowfield-eu.up.railway.app https://hollowfield-us.up.railway.app; do bun src/deployCheck.ts "$url"; done
```

For each region it checks, among the rest, that `/api/serverInfo` lists the region first at its own address, that every other listed region answers this region's page origin, the identity fingerprint (compare the printed fingerprints), and the build. `tests/src/regionsTest.ts` runs the same rules against servers on one machine.

## Uptime check

`.github/workflows/uptime.yml` runs `tests/src/uptimeCheck.ts` every 10 minutes on GitHub Actions. It fails when `/api/health` is not 200 or `/build.json` has no build id, after one retry 20 seconds later, and prints one line saying which and why. It needs no account beyond the repository.

To turn it on: in the repository on GitHub, **Settings → Secrets and variables → Actions → Variables → New repository variable**, name `UPTIME_URL`, value the public address (for example `https://staging.example.com`). Without the variable the workflow starts on schedule and does nothing. To try it at once, run it from the **Actions** tab (**Uptime → Run workflow**).

Who hears about a failure: GitHub e-mails a failed scheduled run to the account that last changed the workflow's schedule (by default, whoever committed `uptime.yml` or last changed its `cron` line), if that account's notification settings allow e-mail for Actions. Nobody else is told.

Its limits: scheduled runs are best effort, often several minutes late and sometimes skipped when GitHub is busy, so it can take 10 to 30 minutes to notice an outage. GitHub switches schedules off in a public repository after 60 days without activity in it; a commit, or re-enabling the workflow in the Actions tab, turns it back on. It checks from GitHub's network, not from the players' side of the world.

A dedicated monitoring service (UptimeRobot, Better Stack, Healthchecks.io and similar) checks every minute or so from several places and alerts by e-mail, push or chat; it needs an account of its own. Point it at `https://<address>/api/health`, expecting status 200. Railway can also e-mail when a deployment crashes; that is a setting of the Railway account.
