# Architecture

Written from the code of upstream Suroi at commit `0d755f36c` (v0.30.5, 1 Nov 2026), then updated for what this fork changed. Where the fork differs from upstream the text says so. Where a file is named, the function or symbol to search for is named with it, because line numbers drift.

Related documents: `docs/PROTOCOL.md` (wire protocol, HTTP API, handshake), `docs/ART.md` and `docs/ASSET_MAP.csv` (sprites and the art overlay), `docs/DEPLOY.md` (running it on a server).

## What an audit of upstream found

Checked against the code at the fork point. These common assumptions about upstream held: top-level layout (`client/`, `common/`, `server/`, `tests/`), Bun tooling, `protocolVersion` 77 (upstream, this fork is at 1003, `GameConstants.protocolVersion` in `common/src/constants.ts`), `tps` 40, the `Layer` enum with `Basement` and `Upstairs`, one input packet for desktop and touch, and the `maps` object with `onGenerate`, `places`, `spawn: { mode: "fixed" }`, the `infection` and `hunted` entries and the bot-creating plugin in `gunsTest`.

These did not hold, or need a qualifier:

1. **`bun dev` does not work with Node 20 on PATH.** The client's dev script ran `vite` under Node. The Vite config imports `common/`, which pulls in pixi.js, which reads the global `navigator` (Node 21+ only). Fixed in this fork: the dev script is `bunx --bun vite`, as the production build already was.
2. **The wiki's self-hosting page is stale.** It describes pnpm, Node and a `server/src/config.ts` that no longer exist, and its NGINX sample proxies one `/play` location to port 8000. Today every game is its own process on its own port (see "Processes and ports"), so that config cannot route a join. `docs/DEPLOY.md` has a config that matches the code.
3. **Upstream's client does not get the game server address from the API.** `/api/getGame` returned only `{ success, gameID, mode }`. The client built the WebSocket URL from a pattern in its own compiled config, and the region list was compiled in as well. Fixed in this fork: both come from the API.
4. **Upstream's protocol check runs after the whole join packet is decoded.** A client with a different join layout could fail inside the decoder, never reach the check, and be dropped five seconds later with "JoinPacket not received". Fixed in this fork: the join packet starts with a frozen version prefix that is checked first.
5. **Upstream's version mismatch has no reason code and no update screen.** The server closed the socket with code 1000 and the text `Invalid game version (expected X, was Y)`; the client matched that text, called `alert()` and reloaded. Fixed in this fork: close codes and an update screen.
6. **There are no ad or analytics scripts to remove.** `client/index.html` loads one script, the game. What does point at upstream is listed under "Upstream infrastructure".
7. **Bots have no AI.** The `gunsTest` plugin creates socketless players and parks them in a row holding guns. The only moving bots are in `tests/src/stressTest.ts`, which opens real WebSockets and sends random input. This fork adds the rules, the path finding and a controller that drives zombies and bots (see "Server-controlled players", "The controller for zombies and bots" and "Path finding").
8. **Keyboard and touch are not treated identically.** Movement is. Firing is not: the server repeats single-fire guns and melee attacks for a player who joined with the touch flag, and that flag is the client's own claim. See "One input contract" in `docs/PROTOCOL.md`.
9. **Some gun audio has unclear provenance.** `client/public/audio/credits.txt` credits "Other gun sound effects" and two MG36 sounds to a third-party sound pack made for another game. This project uses nothing taken from other games, so these need replacing or clearing before launch. They are still in place.
10. **Upstream ships a packet bug that team modes can trigger.** `KillPacket` writes a byte that its decoder skips when a self-downed player bleeds out, which misaligns that tick's message for every client. Solo is not affected. Details under "Hazards" in `docs/PROTOCOL.md`.

## Repository layout

| Path | What it is |
| --- | --- |
| `common/src/` | Everything both sides must agree on: constants, definitions, packets, byte stream, hitboxes, math. No DOM, no Bun APIs. |
| `server/src/` | Bun HTTP + WebSocket server, game simulation, map generation, loot tables, plugins. |
| `server/config.json` | Local server config, created from `config.example.json` on first run, validated by `config.schema.json`. Git-ignored. |
| `client/` | Vite + TypeScript + PixiJS 8 client. `index.html` is the whole menu and HUD; `src/scripts/` is the game. `news/`, `rules/`, `privacy/`, `terms/` and `credits/` are pages of their own (see "Branding"). |
| `client/public/img/game/` | About 1,800 SVG sprites and the spritesheet manifests. |
| `client/vite/plugins/` | Build plugins: image spritesheets, audio spritesheets, translations, news posts, the brand and page metadata (`brand-plugin.ts`), the build id (`build-info-plugin.ts`). `generate-brand-icons.ts` and `generate-page-images.ts` are scripts run by hand, not by the build. |
| `server/src/ai/` | Server-controlled players: the controller that fills a match and decides what each zombie and bot does (`brain.ts`, `agent.ts`, `zombie.ts`, `bot.ts`, `placement.ts`), creating and removing bots and zombies (`participants.ts`), bot nicknames (`names.ts`), path finding and walking (`nav/`). Added by this fork. |
| `server/src/data/tuning.ts` | Every tunable number of a village match, overridable when the server starts (see "Tuning"). Added by this fork. |
| `tests/src/` | Definition and SVG validators, math unit tests, WebSocket stress test, and this fork's network and headless game tests (see "Tests added by this fork"). |

Workspaces are `@suroi/client`, `@suroi/common`, `@suroi/server`, `@suroi/tests` (root `package.json`). `@common/*` is a path alias to `common/src/*` in every workspace.

Commands (root `package.json`): `bun dev` (client on :3000 and server on :8000 with hot reload), `bun build:client` (to `client/dist`), `bun start` (server), `bun validateDefinitions`, `bun validateSvgs`, `bun lint:check`, `bun assetMap` (regenerates `docs/ASSET_MAP.csv`). CI (`.github/workflows/ci.yml`) runs install, client build, `tsc --noEmit` for server and tests, both validators and the linter.

The tests this fork added, and how to run each, are listed under "Tests added by this fork".

## Processes and ports

`server/src/server.ts` is the entry point. It uses `node:cluster`:

- The **primary process** is the HTTP API (the "main server") on `Config.port` (8000). It owns the `GameManager` (`server/src/gameManager.ts`), which forks one worker per game slot, up to `Config.maxGames`.
- Each **worker process** is one game. The bottom of `gameManager.ts` (`if (!Cluster.isPrimary)`) creates a `Game` and a second `Bun.serve` on `Config.port + gameID + 1` (8001, 8002, ...) with a single route, `/play`, that upgrades to a WebSocket.
- Workers report `{ aliveCount, realPlayerCount, allowJoin, over, startedTime, reserved, accepted }` (`GameData` in `gameManager.ts`) to the primary with `process.send` (`Game.updateGameData`), plus the team mode of each game they build (`{ teamMode }`), a heartbeat, analytics events (`{ type: "analytics", event, at }`, `sendWorkerEvent` in `server/src/utils/serverHelpers.ts`), the use of a party key (`{ type: "keyUse", key, open }`, sent when a socket let in with a key opens and again when it closes) and, when asked to shut down, a "stopped" answer. `reserved` is the places the game holds besides the participants alive (joins in flight plus party keys nobody has used, `Game.joinsInFlight` and `Game.reservedPlaces`), `accepted` the sockets it has accepted with a place since it was built. The primary tells these apart by their shape before it merges a status report; it keeps the key reports in `GameContainer.spentKeys` and `GameContainer.keysInUse`, emptied when the slot is rebuilt. It sends `WorkerMessages` (new game with its team mode, map change, map scale, the keys of a party, shut down) back. `WorkerMessages.PartyPlaces` carries `teamID`, `keys` (keys to let in, each once) and `revoke` (unused keys to take back), and still `places`, the number of keys, for older game processes.

A finished game's worker is reused: `GameManager.newGame(teamMode, id)` sends `WorkerMessages.NewGame` and the worker builds a fresh `Game` in that mode. Each slot has its own team mode (`GameContainer.teamMode`): plain Play only ever gets a game of the matchmaking mode, a party only one of the party mode. An unstarted game nobody has connected to or been handed in the last 15 seconds (`idleSlotReuseMs`) is idle and its slot may be rebuilt in the other mode; hand-outs to parties count only within 30 seconds of a game's first one (`partyHoldMs`), and asking for a party's game does not count, so nobody can hold an empty game.

**Supervision** (`GameManager.supervise`, `GameContainer` in `gameManager.ts`; limits in `Supervision`, `server/src/utils/config.ts`). Every game process sends a heartbeat from a timer of its own. One silent for 30 seconds, or whose game is not joinable within 30 seconds of being asked for, is killed with `SIGKILL`; a process that exits for any reason frees its slot (`GameManager.workerExited`) and answers anyone waiting for its game with "no game" (`NoGame` in a party lobby, `no_game_available` for plain Play). When the primary itself was paused, it logs `Game supervision ran <n> s late` and counts silence from then, so game processes are not killed for its own pause. The limits come from `GAME_HEARTBEAT_MS`, `GAME_SILENCE_MS` and `GAME_CREATION_TIMEOUT_MS`. Well before the kill, a process not heard from for three heartbeats (`staleAfterMs`, 15 seconds with the default 5-second heartbeat, or the silence limit if shorter) is skipped by `findGame` (`GameContainer.fresh`); a party's `getGame?teamID=` goes through `CustomTeam.gameID`, which does not check this, so party members can still be sent to it until it is killed. `GameManager.health` says whether matchmaking can hand out a game, for `GET /api/health`; while no slot can be used and some process is silent, being killed or late with its game, the reason is `stalled`. On `SIGTERM`, `SIGINT` or `SIGUSR2` the primary asks every game to end its match (`GameContainer.stop`, `WorkerMessages.Shutdown`), so every player gets a result, waits at most 1.5 seconds (`shutdownGraceMs`), then stops the workers and closes the analytics database. A game process that gets the signal itself (systemd stopping a unit, Ctrl+C in a terminal) waits for that, for at most 5 seconds. In the container, `deploy/watchdog.ts` polls `/api/health` and ends a main server that stops answering, and `deploy/entrypoint.sh` exits when the server or NGINX does, so the platform restarts it (see `docs/DEPLOY.md`, "When something fails").

### HTTP API (primary process)

| Route | Returns |
| --- | --- |
| `GET /api/serverInfo` | The protocol version and client build the server accepts, its region and the region list, plus `playerCount` (real players only, `GameManager.playerCount`), team mode and game mode with their switch times, and `parties: { maxSize }` when party lobbies are on. |
| `GET /api/getGame` | A joinable game: `gameID`, `mode`, the game's WebSocket `address`, `region`. `GameManager.findGame` (`server/src/gameManager.ts`) picks a random game of the matchmaking mode with `allowJoin` true and room for one more under `Config.maxPlayersPerGame`, otherwise it creates a new one. Room counts the participants alive (real players and bots, never zombies), the places the game reported as `reserved` and the places handed out in the last `Tuning.match.handOutHold` seconds that have not arrived yet (`GameContainer.holdPlaces`, `GameContainer.heldPlaces`). With `teamID`, the game that party's leader started (`CustomTeam.gameID`). Refuses a client that states an incompatible protocol or build with `reason: "update_required"`. |
| `GET /api/ping` | 204 with no body, `Cache-Control: no-store` and `Timing-Allow-Origin` for the caller's origin (`Net.timingAllowOrigin`). No work and no log line: a client measures its distance to the region with it (see "Regions in the client"). |
| `POST /api/identity` | A signed anonymous player token. |
| `POST /api/session` | Counts a page load for analytics (see "Analytics"). |
| `GET /api/health` | Whether matchmaking can hand out a game (200, or 503 with `reason` `full`, `stalled` or `error`), with the expected client build, the protocol version, the region id, an 8-digit fingerprint of the identity secret (`Net.identityFingerprint`, never the secret), the uptime, game counts and the main server's unhandled rejections. No player data. |
| `GET /api/stats`, `/api/stats.json` | The analytics report, behind the stats password (`STATS_SECRET`). |
| `GET /team` (WebSocket) | The party lobby, when the server config has `parties`. JSON messages (`CustomTeamMessage` in `common/src/typings.ts`), handled by `CustomTeam` in `server/src/team.ts` (see "Party lobbies"). |

Fields and semantics are specified in `docs/PROTOCOL.md`. `serverInfo`, `getGame`, `ping`, `identity` and `session` go through one wrapper (`api` in `server.ts`) that applies the origin allow-list and CORS headers; a refused origin gets 403 `origin_not_allowed`. `/team` makes the same check itself. `/api/health`, `/api/stats` and `/api/stats.json` are plain handlers: they check no origin and send no CORS headers, so any client may call them but a page on another origin cannot read the answer. Upstream answered every origin with `Access-Control-Allow-Origin: *` and checked no `Origin` header anywhere; this fork checks it on the wrapped routes and on both WebSocket upgrades when `allowedOrigins` is set.

### Network settings

`Config` itself is built in `server/src/utils/config.ts` (from `config.json`, `SERVER_CONFIG`, `SERVER_HOSTNAME`, `SERVER_PORT` and `SERVER_MAP`), and its keys are typed in `server/src/utils/config.d.ts`. `server/src/utils/net.ts` resolves the rest of how clients reach the server. Each value comes from an environment variable, then `config.json`, then a local default.

| Setting | Environment | Config key | Purpose |
| --- | --- | --- | --- |
| Public API URL | `PUBLIC_URL` | `publicUrl` | Listed as this region's `apiUrl`. |
| Game address template | `GAME_ADDRESS` | `gameAddress` | What `getGame` returns; `<port>`, `<gameID>` or `<slot>` is filled in. |
| Region | `REGION_ID`, `REGION_NAME`, `REGION_FLAG`, `REGIONS` | `region`, `regions` | This server's region and the others clients may pick. Each value is checked (`server/src/utils/regionList.ts`, shared with the container's start script) and a bad one is ignored with a warning; `REGIONS` is all or nothing. See "Regions" in `docs/DEPLOY.md`. |
| Allowed origins | `ALLOWED_ORIGINS` | `allowedOrigins` | Allow-list with `*` wildcards; may hold native-shell origins. |
| Expected client build | `CLIENT_BUILD_ID`, `ENFORCE_CLIENT_BUILD` | `clientBuild` | Normally read from `client/dist/build.json`, re-read when it changes. |
| Identity secret | `IDENTITY_SECRET`, `IDENTITY_SECRET_FILE` | `identitySecret` | Signs player tokens; auto-generated into `IDENTITY_SECRET_FILE` (default `identity.secret` in the server's folder) if unset. Regions that share players must share it. |
| Match log | `MATCH_LOG` | `matchLog` | JSON-lines results, one file per UTC day next to this path (`server/src/utils/datedLog.ts`), deleted after `LOG_RETENTION_DAYS`. |
| Analytics | `ANALYTICS_DB`, `STATS_SECRET`, `LOG_RETENTION_DAYS` | | The analytics database (unset: off), the stats page's password (unset or under 20 characters: no page), and the days kept. Read in `server.ts` and `datedLog.ts`. |
| Party lobbies | | `parties`, `maxCustomTeams`, `maxLobbyRequests` | The lobbies' team mode and size; lobbies open at once and lobby sockets in a window per address. |
| Capacity and per-address limits | `MAX_GAMES`, `MAX_PLAYERS_PER_GAME`, `MAX_SOCKETS_PER_ADDRESS`, `MAX_JOINS_PER_ADDRESS`, `JOIN_WINDOW_MS` | `maxGames`, `maxPlayersPerGame`, `maxSimultaneousConnections`, `maxJoinAttempts` | Games at once, participants per game, game sockets and joins per address and game. A value outside its range is ignored with a warning. Read in `config.ts`. |
| Supervision | `GAME_CREATION_TIMEOUT_MS`, `GAME_HEARTBEAT_MS`, `GAME_SILENCE_MS` | | How the primary watches its game processes (`Supervision` in `config.ts`, see "Processes and ports"). |
| Listen address | `SERVER_HOSTNAME`, `SERVER_PORT` | `hostname`, `port` | Where the processes bind. Read in `config.ts`. |
| Config file | `SERVER_CONFIG` | | Load another file instead of `server/config.json`. Read in `config.ts`. |
| Map | `SERVER_MAP` | `map` | Which map runs, for example `normal` or `singleBuilding:barn` (see "Modes and maps"). Read in `config.ts`. |
| Tuning | `TUNING` | `tuning` | Overrides for `server/src/data/tuning.ts`, as JSON. Read in `tuning.ts` (see "Tuning"). |
| Address diagnostics | `DEBUG_CLIENT_IP` | | `1` logs which address a request to `/api/serverInfo` is taken to come from. Read in `server.ts`. |

Every variable the server, the container's start script and the deploy script read is listed with its default in `docs/DEPLOY.md`, "Settings".

The origin check is `isOriginAllowed` in `net.ts`. It is called by the `api` wrapper and the `/team` route in `server/src/server.ts` and by the `/play` upgrade in `server/src/gameManager.ts`. Player tokens are issued by `issuePlayerToken` (served by `POST /api/identity`) and checked by `verifyPlayerToken` (called in `Game.activatePlayer`), both in `net.ts`.

## How a match starts

1. The primary creates game 0 at boot (`gameManager.newGame(gameManager.teamMode.current, 0)`); its worker sets `allowJoin: true`.
2. A player connects and sends a join packet (next section). `Game.activatePlayer` adds them to `livingPlayers`. Bots and zombies join the same way without a socket (see "Server-controlled players"). On a map with an `ai` entry, such as the village, the first real player's join makes the controller place zombies and start filling the match with bots (see "The controller for zombies and bots").
3. The start countdown begins when `Game.canStart` is true: the participants alive (`Game.aliveCount`: real players and bots, downed players included, never zombies), or in team modes the teams in the game (`Game.teams`), reach `Config.minTeamsToStart` (default 2), and at least one real player is alive (`Game.hasLivingRealPlayer`). Bots alone therefore never start a match. The countdown lasts 3 seconds. When it runs out the match starts only if a real player is still alive: `_started = true`, `startedTime` is set, and the gas leaves its inactive stage (`Gas.advanceGasStage` in `server/src/gas.ts`, stages from the map's `gas.stages` or from `server/src/data/gasStages.ts`). If no real player is alive then, the countdown simply ends, and the next join that finds `canStart` true begins a new one. Participants dying during the countdown do not stop it. A player leaving or removed before the start cancels it when `canStart` becomes false: fewer than `Config.minTeamsToStart` participants alive (in team modes, teams in the game), or no real player alive.
4. Joining closes `spawnWindow` seconds after the game starts, minus 3. `spawnWindow` is 84 by default (the constant `GAME_SPAWN_WINDOW` in `server/src/data/gasStages.ts`), a map's `gameSpawnWindow` overrides it, and the village's `onGenerate` sets it to `Tuning.village.joinWindow` (25). `GameManager.findGame` then routes new players to another slot.
5. Each tick checks the win condition: one participant left (in team modes, at most one team with a participant alive, `Game.livingTeamCount`) and at least 5 seconds since the start. Zombies still walking about are skipped and win nothing. Winners get a `GameOver` packet, the game reports `over: true`, and one second later every socket is closed with "Game ended". In team modes a dead member of the winning team who is still connected and watches nobody is sent the winning `GameOver` too. In every mode two rules make sure the last participants (in team modes, the last teams) never die together, under the same conditions as the win check (started, not over, at least 5 seconds since the start). They count living teams (`Game.livingTeamCount`, which is `aliveCount` in solo). When this tick's gas hit would be lethal to every standing participant alive and all of them are in the gas, the one with the most health is not hurt by it (ties go to more kills, then to the one who joined first; `Game.gasSpared`, chosen by `Game._pickGasSpared` before anyone moves). A downed player is never the one spared. `Player.update` holds that player's hit back (`Game.holdGasHit`), and after every player has moved `Game._settleHeldGasHit` drops it only if that player's side is now the one left; if anyone else left the gas or survived the hit, it lands as usual and the match ends as it would have. A death that would leave no participant (in team modes, no team) alive does not happen: the player keeps 1 health (`Game.sparesLastParticipant`, asked by `Player.piercingDamage` and `Player.die`). Either way the win check in the same tick names that side the winner, and the others keep their ranks. A winner takes no damage for the second until the game ends (`Game.hasWon`, read by `Player.damage` and `Player.piercingDamage`), and is not finished off with its team (`Player.teamWipe`), so shrapnel, a zombie or the next gas hit cannot kill it and send it a second, losing `GameOver`. Neither rule applies to zombies, to a downed player's bleed-out or finishing blow, to a `Disconnect` death or to a player who has left or is being removed (`Game.removePlayer`, `Game.removeAiPlayer`).
6. A started match in which no real player has been connected, playing or watching, for `Tuning.match.closeWhenEmptyAfter` seconds (15) is closed instead (`Game.tick`): it logs `No real player left: closing the match`, emits `game_end`, reports `over: true` and stops ticking. A match that has not started is never closed this way.

A full gas schedule is 6 minutes 30 seconds with the default stages, and 4 minutes 54 seconds on the village (`Tuning.village.gas`).

## How the client finds a game server

The client is built once and runs in several shells (browser, Telegram webview, the iOS app), so it never derives an address from `window.location`. `client/src/scripts/config.ts` resolves one URL, the API base: `window.__GAME_CONFIG__.apiUrl` (set by `config.js`, an uncached file beside `index.html` that a deployment can replace, or by a native shell), else the build-time `VITE_API_URL`, else `http://127.0.0.1:8000` in development builds. The same configuration may carry `regions`, a list of `{ id, apiUrl }` to start from when `apiUrl` does not answer (`ClientConfig.regions`, only http and https addresses kept), and `shellUpdate` (see "The iOS app").

1. On load, `fetchServerData` (`client/src/scripts/ui.ts`) calls `GET /api/serverInfo` on `apiUrl` and on every address in `regions` at the same time (`bootstrapAddresses` in `utils/regionChoice.ts`), and goes on with the first good answer. It tries three times, waiting 4, 8 and 10 seconds. The answer carries the versions the server accepts and the region list. If the configured server says the client's protocol or build is not acceptable, the update screen is shown and nothing else happens.
2. It then asks each other listed region's API for its details (player count, mode, parties) and measures every region in the background (see "Regions in the client").
3. Pressing Play runs `joinGame`: `GET {region.apiUrl}/api/getGame` with the client's protocol, build and platform, for the region in use. The answer contains the game's WebSocket address, or `update_required`. A region that gives no game moves the player on to the next one (see "Regions in the client").
4. `Game.connect("{address}/play?{params}")` (`client/src/scripts/game.ts`) opens the WebSocket and sends the `JoinPacket` from its open handler in the same file. Close codes are handled in its close handler. Query parameters are `teamID`, `key` (a party member's key, see "Party lobbies"), `autoFill`, `role`, `password`, `nameColor`, `lobbyClearing`, `weaponPreset`.
5. If the mode in the reply differs from the mode the page loaded with, the client alerts and reloads, because sprites are loaded per mode.

Upstream compiled the region table, each region's API address and a WebSocket address pattern into the client.

### Regions in the client

A region is a separate deployment of the whole game (see "Regions" in `docs/DEPLOY.md` for what a server lists and how it is set up). The client chooses one by itself, shows which, lets the player pick another and moves on when one fails. The rules are plain functions in `client/src/scripts/utils/regionChoice.ts`; `ui.ts` (`fetchServerData`, `measureRegions`, `applyRegionChoice`, `setUpRegionLine`, `joinGame`) drives them. With one region nothing is measured, nothing is shown and the menu is as before.

- **The list.** The first good `/api/serverInfo` answer (step 1 above) gives it. `cleanRegionList` keeps only entries with a valid id (`[A-Za-z0-9_-]{1,32}`, `isRegionId`) and a plain `http` or `https` origin (`plainOrigin`: no path, query or user), each id and each address once, at most 13 (`MAX_REGIONS`: a server lists itself and at most 12 others), with the answering server's own region first. A name over 32 characters is replaced by the id, a flag over 16 is dropped; names are always set as text. Each other region is then asked for its own details (two tries, 4 and 8 seconds). A region that does not answer, or does not accept this client's protocol or build, is not offered (`versionUse`); only the configured server, the one that serves this page's build, can send the page to the update screen, and a party's own region can too, because a party cannot move.
- **Measuring.** Every listed region at the same time, in the background, never holding the menu up (`measureRegion`): one request to `GET <apiUrl>/api/ping?w=1` that sets up the connection and is not counted (4 seconds at most, `PING_WARMUP_TIMEOUT_MS`), then 4 timed requests one after another (`PING_SAMPLES`, `?n=1` to `?n=4`, 2 seconds each at most, `PING_TIMEOUT_MS`), without cookies, without the cache and refusing redirects. Only a 204 counts. The time is the browser's network time from Resource Timing (`responseStart - requestStart`, read in `watchPingTimes`) when the region sends `Timing-Allow-Origin`, otherwise the wall clock. A region is ranked by its smallest time and shown with its median (`summarizePings`).
- **Choosing.** Automatic is the nearest region, unless one with more players is at most 20 ms slower (`CROWD_MARGIN_MS`) and still under 80 ms (`CROWD_LIMIT_MS`) (`chooseAutomatic`). The region in use is, in this order (`resolveRegion`), among the regions that answered: the region of the invite link of this visit, the player's own pick (`cv_region`, empty for automatic), this visit's measurement, the one remembered from an earlier visit, the region of the server the list came from. The region never changes while the player is in a party, joining or in a match (`regionLocked`); a choice made meanwhile applies at the next Play. The menu waits at most 300 ms (`REGION_DETAILS_WAIT` in `ui.ts`) for the details of a region it would start in (an invite's, a pick by hand, the remembered one) and otherwise starts on the region that gave the list and moves when the other answers.
- **Remembering.** The automatic choice and its median time are stored for 24 hours (`CHOICE_MEMORY_MS`) under the storage key `region-choice` (`REGION_MEMORY_KEY` in `ui.ts`, namespaced like every key, see "Client settings and the console") as `{ region, ping, measuredAt }`; a time in the future counts as stale. A pick by hand is `cv_region`, written only by a tap in the region list and checked when set: only an empty value or a valid id is accepted. A `cv_region` written by an older client from an invite link looks like a pick by hand and stays until the player picks Automatic.
- **Showing.** `#region-line` in the play panel (shown only when more than one region answered): a button `#region-line-btn` with a three-bar signal (`.region-signal`, `data-level` `good` under 60 ms, `fair` under 120 ms, else `poor`, or `none`; `signalLevel`) and `#region-line-text`, for example "Auto · Gulf · 4 ms". The source reads Auto, Manual or Party. A tap opens `#region-list`, created under `<body>` with its backdrop `#region-list-backdrop` (a sheet on touch devices): Automatic first with the region it would pick, then every region that answered with its time (`–` when nothing came back, `…` while measuring) and its player count.
- **Moving on.** When the region in use gives no game for plain Play (after the usual retries for full matches, or no answer within 10 seconds, `GAME_REQUEST_TIMEOUT_MS`, or a refusal), the next nearest region of the same mode under 100 ms (`FAILOVER_LIMIT_MS`, `failoverRegions`) is tried, then the next. The button says it is moving (`region_moving_full`, `region_moving_down`) and a notice names the move once the match is up. A party never moves: its region not answering ends the try with `region_party_unreachable`.
- **Invite links.** `?region=<id>` in an invite link holds for that visit only: it is kept in the tab's `sessionStorage` (`INVITE_REGION_KEY`, `invite_region`, in `utils/partyLink.ts`) so a reload in that party's lobby finds the lobby again, and forgotten when the party is left; the plain address returns to the player's own choice. It is never written to `cv_region`. An invite whose region is listed but does not answer says so (`region_invite_unreachable`). Invites the iOS app passes in are handled the same way, without a page load (`useInviteRegion`, see "The iOS app").
- **The session report.** `POST /api/session` goes to the region of the player's first successful `getGame` or lobby join, so each region's statistics count their own sessions; a player who has done neither 10 seconds after the list arrived (`SESSION_REPORT_DEADLINE`) is reported to the region in use then, and with one region it is sent at once. The anonymous identity is asked for at the address that answered first; tokens work across regions only when they share `IDENTITY_SECRET`.
- **What a region must do for this.** Answer `/api/ping` with CORS and `Timing-Allow-Origin` for every page origin (each region's `ALLOWED_ORIGINS` must list them; the container's default does), and not sit behind a CDN proxy on its API, which would hide its distance. Otherwise its pings fail and it shows `–`.

## Join handshake

```
client                                   game worker
  | -- WebSocket upgrade /play?... -------> |  origin allow-list, rate limits, punishment check, role lookup
  |                                         |  open: Game.addPlayer(socket) picks team and spawn point
  | -- Join packet -----------------------> |  Game.activatePlayer: versions first, then name, skin, badge, emotes
  | <--------------------------- Map packet |  (sent at once)
  | <------- Joined + first Update packet   |  (one message, next tick)
  | <------------- Update packet every tick |
  | -- Input packet on change / 100 ms ---> |
```

- `Player`'s constructor arms a 5 second timer that disconnects a socket that has not joined.
- The join packet (`common/src/packets/joinPacket.ts`) starts with a frozen prefix: `protocolVersion`, platform tag, build id. Then `isMobile`, the anonymous player token, `name`, `skin`, optional `badge` and up to eight emotes. If the version differs, only the prefix is decoded.
- A refused or finished connection is closed with a code from `DisconnectCode` (`common/src/handshake.ts`): 4001 protocol mismatch, 4002 outdated build, 4003 join timeout, 4004 rejected by a plugin, 4005 too many sockets or joins from the player's address, 4006 the match is full, 4010 game ended, 4011 game killed, 4020 too much traffic (a socket over the frame limits). 4005 and 4006 are sent by accepting the socket and closing it at once, before any packet, because a browser cannot read the status of a refused upgrade; the client then shows its own sentence for each (`refusalMessage` in `game.ts`: `msg_too_many_from_network`, `msg_match_full`) and goes back to the menu or to the party's lobby. The client acts on the code; the text is for people.
- The server logs each join with the platform tag, input type, build id and anonymous id, and `MatchLogPlugin` (`server/src/plugins/matchLogPlugin.ts`, always loaded) appends each real player's result to the match log and sends `match_start` and `match_end` analytics events to the primary.
- The name in a Join packet, a lobby name and a bot's name go through `cleanUsername` (`server/src/utils/misc.ts`). A lobby name (`lobbyName` in `server.ts`) and a bot's name are first cut to 16 characters, and a lobby name loses markup, so a long one is shortened rather than replaced. `cleanUsername` gives the default name to a name that is empty, longer than 16 characters, not printable ASCII, caught by the config's `usernameFilters`, or that contains a slur (`containsSlur` in `server/src/utils/nameFilter.ts`, also on the name's other readings), and otherwise passes it through `cleanName` there, which strips markup characters and blank-looking characters. The slur check reads a name twice. By shape: case, accents, look-alike digits, symbols and letters of other scripts, repeated letters, separators and trailing digits are undone. By sound: Cyrillic and Greek letters become the Latin letters they sound like, `ph` is read as `f`, `y` as `i`, `q` as `g`, `v` counts for `w`, and the usual phonetic spellings of the listed roots (`kh` for `ch`, the Cyrillic vowels of some roots) are caught, alone with an optional plural ending or run together with a word such as `boy`, `hunter` or `killer` (`compoundTails`). Spellings that are also ordinary names or words count only in the plural or run together: `Nikka`, `Spick` and `Spick and Span` pass, `Nikkas` and `Spick Boy` do not; `Nighar`, `Koon` and a single-g `Niger` pass. Caught on purpose although they are also words or names: the Spanish name `Kike` and the English word `nigher`. Kana, Arabic, Hebrew and Devanagari spellings are not read by sound. Nothing else a player types reaches another player.
- New players are invulnerable for 5 seconds.

The compatibility rule is `checkVersion` in `common/src/handshake.ts`: the protocol must be equal; when the server enforces a build, a client build is refused only when it is older (`isOlderBuild`: ids of the form `<commit>-<unix seconds>` are ordered by their time, any other id must be equal). It is called from `Game.activatePlayer` (join), from the `/api/getGame` handler in `server/src/server.ts` and from the client's update screen. The server's own versions come from `versionInfo` in `server/src/utils/net.ts`.

Client-side pieces: `utils/updateScreen.ts` (what an outdated client does), `utils/identity.ts` (fetches and keeps the player token), `vite/plugins/build-info-plugin.ts` (build id, `build.json`, loading `config.js`). The full sequence and every field are in `docs/PROTOCOL.md`.

## Update loop

`Game.tick` (`server/src/game.ts`) runs every `1000 / tps` ms, 25 ms at the default 40 TPS, rescheduling itself with `setTimeout` and subtracting the time the tick took. Order within a tick: timeouts, airdrops, loot, parachutes, projectiles, synced particles, bullets, deferred bullet damage, explosions, gas, `player.update()` for every living player (zombies included), serialization of dirty objects, `player.secondUpdate()` for every connected player (visibility plus the update packet, skipped for players without a socket), cleanup, the empty-match check, win check, and last the `game_tick` plugin event, which is timed on its own. The tick rate is `GameConstants.tps` in `common/src/constants.ts` (40), and the `tps` key in `config.json` overrides it (`Game.idealDt` in `game.ts`).

- **Dirty tracking.** Objects mark themselves fully or partially dirty. Each dirty object is serialized once per tick and the bytes are reused for every player that can see it.
- **Visibility.** Each player has a square "screen" hitbox sized by scope zoom. The set of visible objects is recomputed every ninth tick, or sooner when something is created or destroyed (`ticksSinceLastUpdate > 8`, `game.updateObjects`, `player.updateObjects`).
- **Send rate.** One WebSocket message per player per tick: the update packet, plus any queued packets (kills, pickups, game over) in the same message.
- **Tick timing.** Every 200 ticks (5 seconds) the game logs (a game with no real player in it only once a minute, unless a tick ran over budget) `ms/tick: <average> ± <deviation> | max <worst> | ai <average> max <worst> | over 25 ms budget: <n>/200 | Load: <percent>% | players: <n>` to stdout. The first figures are the tick proper. `ai` is the time spent after it in `game_tick` plugin handlers (`Game._pluginTimes`), which is where server-controlled players are driven. A tick counts as over budget when the two together exceed `idealDt`, and Load is the sum of both averages over `idealDt`. `players` is `connectedPlayers.size`, bots and zombies included. These are times to compute a tick, not the gap between ticks.

Client side, `Game.render` (`client/src/scripts/game.ts`) runs on the Pixi ticker and interpolates between the last two server updates, over `Game.drawDt` (see "Rendering on phones"). Input is not sampled there: `InputManager.update()` runs from `Game.tick`, once after each update packet is processed, and sends an input packet when the input changed or about 100 ms have passed. An input held for less than one server tick (25 ms) can therefore be missed, which matters to automated tests: a scripted click that presses and releases in the same instant does not fire.

### Disconnects

`Game.removePlayer` handles every socket close. Unless the map's spawn mode is `fixed` (the test `mapDef.spawn?.mode !== "fixed"`, true for maps with no spawn rule and for the village's `edge` rule), a living player who disconnects dies at once. If another player damaged them within `combatLogTimeoutMs` (12 seconds), that player gets the kill; otherwise the death is attributed to "Disconnect". There is no grace period and no way back into the match, with one exception: a party member whose page reloads rejoins the party's lobby, is given a new key to the party's match there (`CustomTeam._offerKey`), and while the match takes joins joins the party's team as a new player, even when the party is full, because a member who left no longer holds a place (`Game.addPlayer`). The earlier body stays dead. Bots and zombies have no socket to close. They are taken out by `Game.removeAiPlayer` (see "Server-controlled players").

## Server objects and where common things happen

`server/src/objects/` holds one class per world object: `player`, `obstacle`, `building`, `loot`, `bullet`, `projectile`, `explosion`, `parachute`, `decal`, `deathMarker`, `emote`, `mapIndicator` and `syncedParticle`, all extending `GameObject` in `gameObject.ts`.

- **Serialization.** Per-object serialization, partial and full, lives in `common/src/utils/objectsSerializations.ts` (`ObjectSerializations`). The `Player` entry there defines what is sent about a player. `Player.secondUpdate` in `server/src/objects/player.ts` assembles each player's `UpdatePacket` (`common/src/packets/updatePacket.ts`).
- **Loot rolls.** `getLootFromTable` (`server/src/utils/lootHelpers.ts`) rolls a table from `server/src/data/lootTables.ts`. An `Obstacle` with `definition.hasLoot` rolls its drops in its constructor, using `definition.lootTable ?? definition.idString`, and spawns them with `Game.addLoot` when it dies. One with `spawnWithLoot` spawns a roll immediately (`server/src/objects/obstacle.ts`). The village replaces these rolls for its buildings (see "The village map").
- **Kill leader.** `Game.updateKillLeader` (`server/src/game.ts`) tracks the leader once a player reaches `GameConstants.player.killLeaderMinKills`. `Game.findNewKillLeader` recomputes it when the leader leaves. Both skip zombies. `Player.secondUpdate` sends it in a player's first update packet and in any tick where `killLeaderDirty` is set.
- **Doors.** A door is an `Obstacle` whose definition has `isDoor`. `Obstacle.interact` calls `Obstacle.toggleDoor`. Doors with `automatic` set are opened from `Player.update`, which scans the doors within 10 units of the player.

## Definitions

Everything spawnable or equippable is a plain object in `common/src/definitions/`: `buildings.ts`, `obstacles.ts`, `items/guns.ts`, `items/melees.ts`, `items/skins.ts`, `emotes.ts`, `modes.ts` and so on. Each list is wrapped in `ObjectDefinitions` (`common/src/utils/objectDefinitions.ts`), which maps `idString` to an index.

**On the wire a definition is its index** in its list: one byte, or two when the list has more than 255 entries. `Loots` is the concatenation of all item lists. Adding, removing or reordering any entry therefore changes what bytes mean, which is why upstream bumps `protocolVersion` for every new item.

Hitboxes live in the definitions (`hitbox`, `spawnHitbox`) and are used by both sides. Sprites are looked up by frame name, normally the `idString`, so a sprite can be redrawn without touching a definition.

Loot tables and maps are server-only: `server/src/data/lootTables.ts`, `server/src/data/maps.ts`.

What this fork changed in the definitions so far:

- Two skins appended to `Skins`: `survivor`, the default, and `zombie`, which is hidden from the loadout and also has `noDrop`, `noSwap`, `hideEquipment` and the fork's own field `zombie: true` (`SkinDefinition` in `items/skins.ts`), by which the server finds it.
- `zombie_claws` appended to `Melees` (`items/melees.ts`): a zombie's two-handed strike, `noDrop`, `noSwap` and `devItem`, with no image of its own (it is drawn as the fists, and `killfeedFrame` is `fists`). Its `damage` and `cooldown` are defaults: the server gives zombies a frozen copy with the tuned values. `Emotes` has one emote per gun, melee weapon and throwable, so this also added a `zombie_claws` emote before the throwable emotes.
- Five wrecked vehicles appended to `Obstacles`: `wreck_car_1`, `wreck_car_2`, `wreck_car_burnt`, `wreck_van`, `wreck_helicopter`. They are indestructible, reflect bullets, turn in quarter turns, and their hitboxes are the bodies without the wheels.
- Three buildings appended to `Buildings` (`buildings.ts`): `village_church` (walls, two doors, windows, and the bunker as its sub-buildings `small_bunker_entrance` on layer -1 and `small_bunker_main` on layer -2), and `village_streets` and `village_fields`, which only draw ground colour and block nothing. `VillageStreetLayout` and `VillageFields` in the same file give their rectangles.
- Two emotes and two badges kept their ids but got new display names. The `normal` mode got new terrain colours. The `hunted` mode's play-button image points at our emblem sprite.

Existing ids and every existing hitbox are as upstream has them, and every new entry is at the end of its list, except the `zombie_claws` emote, which moved the nine throwable emotes up by one. The wire effects are listed under "Changes by version" in `docs/PROTOCOL.md`.

## Sprites

- **Source.** One SVG per frame under `client/public/img/game/<category>/...`. The frame name is the file name without extension, so names must be unique across folders.
- **Manifests.** `client/public/img/game/manifests/<sheet>.txt` lists the folders and files of each sheet. `shared.txt` is included by every mode manifest. The `normal` mode's sheet is `manifests/normal.txt` plus `shared.txt`. Frame names must be unique within a sheet: nothing overrides anything by position. The `winter`, `nye` and `birthday` manifests are empty upstream, so those modes load no sprites.
- **Packing.** `client/vite/plugins/image-spritesheet-plugin.ts` resolves each mode's manifest into an explicit file list (`art-overlay.ts`), applies the art overlay, and calls `spritesheetc` at 0.5x and 1x. The result is exposed as virtual modules (`virtual:image-spritesheets-{low,high}-res-<mode>`). The dev server packs lazily into `client/.spritesheet-cache` and repacks when a file under `public/img/game` or the overlay changes. The build packs into `client/dist/img/atlases`. `SPRITESHEET_MODES=normal` limits a build to the modes named.
- **Art overlay.** A private directory (`ART_OVERLAY_DIR`, or `art-overlay/` at the repository root, git-ignored) whose SVGs replace repository sprites with the same frame name before packing, or add new frames. The public repository builds and runs without it. This is how purchased art is kept out of the public repository. See `docs/ART.md`.
- **Loading.** `loadSpritesheets` (`client/src/scripts/utils/pixi.ts`) imports the sheet for the server's current mode, low-res when the high-resolution setting is off (`mb_high_res_textures` with touch controls, off by default, or `cv_high_res_textures` otherwise) or the GPU's max texture size is under 4096. `SuroiSprite.getTexture` falls back to `_missing_texture` and logs a warning.
- **Terrain is not sprites.** Grass, water, beach, trail and gas colours are HSL strings in `Modes[mode].colors` (`common/src/definitions/modes.ts`), drawn as polygons.
- **The player** is drawn from parts at runtime (`client/src/scripts/objects/player.ts`): body, two fists, backpack, helmet, vest, held weapon. A skin is either tints over `plain_base` / `plain_fist` or its own `<id>_base` / `<id>_fist` frames (`items/skins.ts`).
- **Audio** is packed the same way by `audio-spritesheet-plugin.ts` from `client/public/audio/game/`.
- **Art credits** are in `client/public/img/game/credits.txt` and `client/public/audio/credits.txt`. Some entries require attribution, so both files stay.

## Modes and maps

- The server's map comes from `Config.map`: a name from `maps` in `server/src/data/maps.ts`, optionally with colon-separated parameters (`singleObstacle:rock`), or a `{ rotation, cron }` schedule. The `SERVER_MAP` environment variable replaces the config file's value (`server/src/utils/config.ts`). `server/config.example.json` runs `normal`, and `deploy/server.config.json` runs `village`. Team mode works the same way through `Config.teamMode`.
- `modeFromMap` (`server/src/utils/misc.ts`) derives the mode: a trailing parameter that names a mode wins, then the map's own `mode`, then a map named like a mode, then `normal`.
- A mode (`ModeDefinition`) sets terrain colours, sprite sheets, ambience, particles, canvas filters and a few gameplay switches. Modes today: `normal`, `fall`, `halloween`, `infection`, `hunted`, `birthday`, `winter`, `nye`.
- A map (`MapDefinition`) sets size, ocean and beach width, rivers, trails, clearings, building and obstacle counts, loot counts, named `places`, an optional `spawn` rule and an optional `onGenerate(map, params)` hook.
- This fork added four optional fields to `MapDefinition`. None needs a client change.
  - `spawn: { mode: "edge", inner, outer, spacing }` (`EdgeSpawnOptions`). Read in `Game.addPlayer` (`case "edge"`), which calls `GameMap.getEdgeSpawnPosition`: a random point in a band from `inner` to `outer` units in from the land's edge (where the beach ends), on dry land (`GameMap.isInWater`), outside the gas, clear of every building and obstacle, and at least `spacing` from every living player, zombies included, team-mates excepted. A player whose team-mate is already alive in the game starts 6 to 12 units from that team-mate instead (`GameMap.getSpawnPositionNear`, on the ground layer), or on top of them when no clear point is found. The spacing is lowered by a tenth every 40 tries, and after 400 tries the first clear point found is used. A map's `spawn` applies when `Config.spawn` is absent or `{ mode: "default" }`. Any other `Config.spawn` wins.
  - `gas: { stages, finalArea, finalClearance, finalAttempts }`. Read in the `Gas` constructor (`server/src/gas.ts`). `stages` replaces the default `GasStages` (`Gas.stages`). `gasStagesFromTable` (`server/src/data/gasStages.ts`) builds such a list from rows of `{ wait, shrink, radius, dps }` and keeps every stage within `MAX_GAS_STAGE_DURATION` (255 seconds), because the Update packet carries a stage's duration in one byte. With `finalArea`, the point where the zone finally closes (`Gas.finalPosition`) is drawn when the game is created, at random in that rectangle, until a circle of `finalClearance` units around it (default 10) is open ground (`Gas._isOpenGround`: no water, no ground-floor building wall or roofed inside, no blocking obstacle). After `finalAttempts` tries (default 50) the last point is kept. Each later circle is then drawn inside the one before it and around that point (`Gas._nestedPosition`), and the last one closes on it. `Config.gas.forcePosition` still overrides all of this.
  - `fixedRivers`: rivers or trails with exact points, added after the random ones in the `GameMap` constructor and sent in the Map packet like them.
  - `exactPlaces`: place labels are drawn at their positions, without the random offset of up to 4% of the map size that `places` normally get.
- Exact placement inside `onGenerate`: `map.generateBuilding(def, position, orientation?, layer?)` and `map.generateObstacle(def, position, { rotation, layer, scale, ... })` in `server/src/map.ts`. `arena`, `debug`, `nye` and `gallery` are hand-placed maps to copy from.
- Layers (`Layer` in `common/src/constants.ts`): `Basement -2`, `ToBasement -1`, `Ground 0`, `ToUpstairs 1`, `Upstairs 2`. The odd values are stairs. Collision rules per layer are in `common/src/utils/layer.ts`.
- The client learns the mode from `/api/serverInfo` and reloads the page when the mode changes.

### The village map

`village` (`Village` in `server/src/data/villageMap.ts`, registered in `maps`) is one fixed, hand-placed map for short matches, in the `normal` mode. It is 1024 by 1024 units with an ocean of 72 and a beach of 20. The same buildings, streets and wrecks are in the same places every match. The loot, the trees and other filler, the spawn points and the final gas point change.

- **Layout.** `VillageLayout` in the same file is the fixed layout for the generator and for anything else that needs to know where things are: the `core` rectangle (x 340 to 840, y 340 to 700), the `streets` (main street, farm track, square, west and east lanes), the `fields`, the `buildings` with role, label, position and orientation, the `wrecks`, the fixed `dressing` (silo, hay bales, sandbags), and the `creek` with its `bridge`. The creek is a `fixedRivers` entry at x 257, north to south, crossed by one `small_bridge` on the main street.
- **Buildings and roles.** The church (`village_church`, role `church`, its basement is the `bunker` role), the police station (`port_main_office`), the school (`headquarters`), the clinic (`medical_camp_office`), the general store (`warehouse`), the garage (`carport`), the farm (`barn`, across the creek) and five houses (`red_house`, `red_house_v2`, `mobile_home`, `green_house`, `blue_house`). The labelled ones are the map's `places`, drawn with `exactPlaces`. The church's bunker is reached by the stairs in the middle of the nave, walking north.
- **Generation.** `generateVillage`, the map's `onGenerate`, sets `game.spawnWindow`, places every building with `placeBuilding`, then the wrecks and the dressing, fences along the fields, a tree line around the land every `Tuning.village.treeLineStep` units, and the random filler counted in `Tuning.village.filler`. Filler keeps clear of the streets and of everything placed before it.
- **Loot by role.** `placeBuilding` rolls the loot of each building again from its role's table: every container with loot in the building and its sub-buildings rolls `VillageRoleTables[role]`, except small containers (bins, sinks, plants and similar), which roll `village_scraps`, and gun mounts, which keep their own. Every floor loot spot is rolled again from the role's table, or from `VillageFloorTables` where a role has one (the bunker floor rolls `village_bunker_cache`). The tables are the `village_*` entries of `LootTables.normal` in `server/src/data/lootTables.ts`. They are server-only. `VillageRecords` keeps what was placed and rolled for each generated map, for the checks in `tests/src/villageCheck.ts`.
- **Spawns and gas.** `spawn` is the edge rule from `Tuning.village.edgeSpawn`. `gas.stages` is `gasStagesFromTable(Tuning.village.gas, Tuning.village.gasStartRadius)`, five rows that close 4 minutes 54 seconds after the start, and the final area is the core, with `Tuning.village.gasFinal` as clearance and attempts.

## Plugins

`server/src/pluginManager.ts`. A plugin extends `GamePlugin`, registers handlers with `this.on(event, handler)`, and is loaded per game either from `Config.plugins` (file names in `server/src/plugins/`) or in code with `game.pluginManager.loadPlugin(Class)`, as the `gunsTest` map does.

Events cover the player life cycle (`player_will_connect`, `player_did_connect`, `player_will_join`, `player_did_join`, `player_disconnect`, `player_update`, `player_input`, `player_damage`, `player_will_die`, `player_did_die`, `player_did_win`, attack and emote events), inventory, obstacles, loot, buildings, airdrops, and the game itself (`game_created`, `game_tick`, `game_end`). Events named `will` can be cancelled. Handlers get full access to the `Game`, so a plugin can spawn objects, move players and change inventories.

The full event list is the `Events` object at the top of `server/src/pluginManager.ts`, with a comment per event. `PluginManager.loadPlugins` imports the names in `Config.plugins`.

Shipped plugins: `juggernautPlugin`, `placeObjectPlugin`, `speedTogglePlugin`, `teleportPlugin`, `weaponSwapPlugin`, loaded when named in `Config.plugins`, and this fork's `matchLogPlugin`, which every game loads. This fork's `AiPlugin` (`server/src/ai/brain.ts`) is loaded by the `Game` constructor on maps that ask for it (see "The controller for zombies and bots"). `Navigation` (see "Path finding") loads a small plugin of its own in code to follow obstacle changes, unless it is built with `{ subscribe: false }`, as the controller builds it.

`game_tick` handlers run at the end of every tick, after the win check. Their time is measured apart from the tick and logged as `ai` (see "Update loop").

## Server-controlled players

Bots and zombies are `Player` objects without a socket. They move, collide, fight, open doors and are drawn exactly like real players. They are driven by a server-side controller through `player.processInputs()`, the same path a network input takes (see "The controller for zombies and bots"). The controller creates and removes them with the functions below, and the tests call them directly too. They play in every mode. In team modes each bot is a team of one (`Game.giveOwnTeam`), removed with it, and a zombie has no team (team id 0 on the wire, which no team has), so zombies and every team can hurt each other.

Teams themselves (`Game.addPlayer`): a socket that carries a team code joins the team of that code, and a socket without one gets a team of its own; nobody is filled into someone else's team. Team ids are 1 to 255, the lowest one free (`Game.nextTeamID`), so the ids of teams that are gone are reused within a game.

- A **bot** (`Player.isBot`: no socket and not a zombie) is a participant. It counts wherever a real player counts: players alive, the start, placement, the kill leader, the win.
- A **zombie** (`Player.isZombie`, set once before the zombie is activated) is never a participant. It stays in `Game.livingPlayers`, so it is updated every tick, and is also kept in `Game.livingZombies`.
- A **real player** is one that joined with a socket.

### Creating and removing them

`server/src/ai/participants.ts` is the whole API:

| Function | What it does |
| --- | --- |
| `spawnZombie(game, at)` | `at` is `{ position, layer? }`. Creates the player with `Game.addPlayer(undefined, at)`, whose exact-position path skips the team logic and the spawn search and is only taken without a socket. Joins it as `Zombie` through `Game.activatePlayer`, then gives it the zombie skin (the one with `zombie: true`), `zombie_claws` in slot 2 as a frozen copy with `Tuning.zombies.hitDamage` and `hitCooldown`, `baseMaxHealth` and health `Tuning.zombies.health`, and `Tuning.zombies.chaseSpeed`. The first zombie of a game sets `Game.hadZombies` and marks every connected player's `zombieKills` dirty, so everyone is sent 0 and the HUD shows the counter. |
| `spawnBot(game, name, at?)` | Without `at` the map's spawn rule places it. The name loses every character outside printable ASCII, is cut to 16 characters and goes through `cleanUsername`. The skin is a random one a real player could choose (not hidden, not role-locked, not the zombie's). `BotNames` in `server/src/ai/names.ts` is a list of nicknames for them. |
| `removeAiPlayer(game, player)` | `Game.removeAiPlayer`, see below. Does nothing for a real player. |
| `setZombieSpeed(player, fraction)` | Sets `baseSpeed` to `GameConstants.player.baseSpeed` times `fraction` (for example `Tuning.zombies.idleSpeed`). Perks and items still apply on top. |

Both spawn functions return `undefined` when the game is over, or when a plugin or the join refuses the player. Both join with `isMobile` set, so the player walks with `mobile: { moving, angle }` in any direction and a held attack repeats (see "One input contract" in `docs/PROTOCOL.md`), with the server's own client build id (or `bot` when it knows none), no emotes and invulnerability switched off at once. The join is logged with `[bot]` or `[zombie]` in place of the platform.

`Game.removeAiPlayer` takes a player without a socket out of the game for good: out of every player set and the grid, its id sent in the deleted players list. Nobody is credited, whoever hit it last. A living zombie, or a bot nothing has happened to yet (`Player.canDespawn`), disappears at once. Any other living bot dies as a `Disconnect` (a kill-feed line, no attacker) and is removed on the next tick. `player_disconnect` fires once for each. Whoever was watching a removed bot moves on to their own nearest living team-mate in team modes, otherwise to its killer if that is still in play, otherwise to a random participant. A watcher keeps its own team throughout. Dead bots and zombies need no call: `Player.die` schedules their removal for the tick after the death, after that tick's kill packet has named them. The socketless dummies of the `gunsTest` and debug maps are removed the same way.

### The rules, and where each is enforced

| Rule | Where |
| --- | --- |
| Players alive counts participants only. The alive count on the wire, the start and win checks, placement and `findGame`'s capacity check all use it. | `Game.aliveCount` (`livingPlayers` minus `livingZombies`) |
| `/api/serverInfo`'s `playerCount`, and the player count that picks a map scale, count real players connected, playing or watching. | `Game.realPlayerCount`, reported as `GameData.realPlayerCount`, summed by `GameManager.playerCount` |
| The countdown starts only with enough participants and a living real player, and the match starts only if a real player is still alive when it runs out. | `Game.canStart`, `Game.hasLivingRealPlayer`, the start timer in `Game.activatePlayer` |
| The last participant standing wins. Zombies are left out of the check and are not stopped or told anything. | win check in `Game.tick` |
| A started match always names a winner: a gas hit that would be lethal to every standing participant alive spares the one with the most health, unless someone else lives through the tick after all, and the death that would leave no participant (in team modes, no team) alive is called off at 1 health. Never for zombies, a downed player, a `Disconnect` death or a player being removed. A winner takes no damage until the game ends. | `Game._pickGasSpared`, `Game.holdGasHit` (called by `Player.update`), `Game._settleHeldGasHit`, `Game.sparesLastParticipant` (asked by `Player.piercingDamage` and `Player.die`), `Game.hasWon` (read by `Player.damage` and `Player.piercingDamage`) |
| A started match with no real player connected for `Tuning.match.closeWhenEmptyAfter` seconds is closed. | `Game.tick` |
| Killing a zombie adds to the killer's `zombieKills`, never to `kills`, the weapon's kill count (its streak) or on-kill effects. | `Player.die`, `Player.piercingDamage` |
| A zombie's kills give it no credit. The victim's death is announced with the zombie as attacker, and `killedBy` stays unset, so the victim never spectates it. A zombie that finishes a downed player leaves the credit to whoever downed them, and a zombie is never recorded as the one who downed a player. | `Player.die`, `Player.down` (`downedBy`) |
| In team modes zombies leave downed players alone: a downed player is never chosen as a target, and a chase whose target goes down ends. | `ZombieAgent` (`zombie.ts`) |
| A zombie's death sends no kill packet, drops no loot and leaves no death marker. | `Player.die` |
| A zombie is never kill leader. | `Game.updateKillLeader`, `Game.findNewKillLeader` |
| Zombies are never spectated. | `Game.activatePlayer` keeps them out of `Game.spectatablePlayers` |
| Zombies take no damage from other zombies, and none from the gas while `Tuning.zombies.gasImmune` is on (this covers synced-particle health drain, which uses the gas source too). | `Player.piercingDamage` |
| Zombies never pick up loot. Doors still answer them, to melee hits and to Interact. | the Loot and Interact actions in `Player.processInputs` |
| A zombie's maximum health is `Player.baseMaxHealth`, which `updateAndApplyModifiers` scales like the default health. | `Player.updateAndApplyModifiers` |
| The GameOver packet sends rank 1 only to a winner, and a non-winner gets at least 2. The match log's `rank` is not raised, so it can be 1 for a player who died or left. In team modes a team's place is the rank its last member was given (`Player.placement`), and a watcher from another team gets its own team's losing card, with that place, when the player it watches wins. | `Player.sendGameOverPacket`, `MatchLogPlugin` |
| Players without a socket build no update packet. Their `visibleObjects` and `screenHitbox` are therefore not kept up to date, so nothing should read them for a bot's or zombie's view. `Player.buildUpdatesWithoutSocket` turns the skip off for tests. | `Player.secondUpdate` |
| Bots and zombies write no match log lines. A real player's line records zombie kills, how many real players and bots had joined, and whether a `zombie`, `bot` or `player` killed them. | `MatchLogPlugin.record` |
| Zombies never write a `"Zombie" left` log line. | `Game.removePlayer`, `Game.removeAiPlayer` |

The client shows `zombieKills` in a counter beside the kill counter (`#zombie-kill-counter` in `client/index.html`, `UIManager.updateUI` in `client/src/scripts/managers/uiManager.ts`), hidden until the first value arrives, and as a `Zombies:` line on the game-over card.

A spawn or removal of more than 255 players in one tick is cut off on the wire (the new and deleted player lists have a one-byte length), so many spawns should be spread over ticks. The controller spreads its own (`Tuning.ai.spawnsPerTick` and `Tuning.ai.removalsPerTick`).

### Stress clients

`tests/src/stressTest.ts` connects WebSocket clients (70 by default) that wander, shoot, swap weapons and emote. Address, count, duration and the share of touch clients come from environment variables listed at the top of the file. To the server these are real players, not bots.

## The controller for zombies and bots

`AiPlugin` (`server/src/ai/brain.ts`) decides what every zombie and bot in one game does. It hands each decision to `player.processInputs`, the path a network input takes, so a bot or a zombie can do nothing a real player could not. It never touches the tick loop, physics or the network code. All of its work runs in its `game_tick` handler, which the tick log reports as `ai` (see "Update loop"). An **agent** is the controller's object for one zombie or bot (`Agent`, with the subclasses `ZombieAgent` and `BotAgent`).

### Loading

A map asks for the controller with the optional `ai` field of `MapDefinition` (`server/src/data/maps.ts`): `{ zombies, bots }`, two flags. `village` sets both. The `Game` constructor loads `AiPlugin` with `pluginManager.loadPlugin` when the map definition has an `ai` entry, after the map and the gas are built and before `game_created` is emitted. This is synchronous on purpose: the plugins named in `Config.plugins` are imported asynchronously (`PluginManager.loadPlugins`), and a controller loaded that way could miss the first player's join. On a map without `ai` nothing is loaded. With one flag off the controller creates no zombies or no bots (`AiPlugin.populate`). `AiPlugin.of(game)` returns a game's controller, and `adoptZombie` and `adoptBot` hand it players created elsewhere, which the tests use.

### The life of a game

1. Until a real player joins, the controller does nothing and holds nothing: no path finder, no agents.
2. The first real player's join (`player_did_join` for a player with a socket, `AiPlugin._onRealPlayer`) wakes it. It builds the path finder (`AiPlugin.navigation`, a `Navigation` with `{ subscribe: false }`, which the plugin keeps up to date by passing on the four obstacle events itself), plans the spots of `zombies.initialCount` zombies (`planZombieSpots`) and queues them, and schedules the first bot `match.botFillDelay` seconds after the join.
3. Each tick creates at most `ai.spawnsPerTick` queued zombies and bots together. Queued zombies come first. Once `zombies.maxAlive` are alive the rest of the queue is dropped, not kept for later, so a game whose `initialCount` is above `maxAlive` starts with `maxAlive` zombies. A spot whose spawn is refused is lost but still uses its slot. The spots were planned once, against the positions at the first join, and a zombie created from the queue in a later tick is not checked again against `zombies.placement.playerClearance`. Then comes at most one bot (see "Filling and closing"), and after that a trickle wave if a slot is left (step 5).
4. The first bot makes two participants with a living real player, so the start countdown begins (see "How a match starts"). With the default values a lone real player's match starts about five seconds after the join, and its last bot arrives a moment later.
5. Once the match has started, zombies walk in from the edge of the map (`zombies.trickle`): the first wave `startAfter` seconds after the start, then one wave every `interval` seconds, `perWave` zombies each, while fewer than `zombies.maxAlive` are alive. Each is created at a walkable point on open ground along the inner edge of the band where players start (`AiPlugin._edgeSpot`), at least `trickle.minDistance` units from every real player and out of their line of sight. It walks from there to a point within 0.6 of the next zone's radius from its centre (`AiPlugin.pointInZone(0.6)`), which becomes its anchor. If no such point is found, it keeps the spot it was created on as its anchor and idles there, until following the zone moves it (see "Zombies").
6. The match ends by the game's own rules: the win check, or the empty-match close in `Game.tick`. The worker then builds a new `Game`, with a new controller.

If every real player leaves before the match starts, the controller waits `match.closeWhenEmptyAfter` seconds (counted in `AiPlugin._population`), then empties the lobby (`AiPlugin._clearLobby`): it removes the bots and zombies with `removeAiPlayer`, `ai.removalsPerTick` per tick. After the last one it is as new: the path finder, the list of places and containers, the container claims, the names used and the bot count are dropped, and the next real player gets a fresh fill. A real player who joins while the lobby is being emptied does not stop it: `AiPlugin._onRealPlayer` returns at once while `_clearing` is set, so the bots and zombies already there are removed anyway, and the player gets the fresh fill as soon as the lobby is empty. The game itself stays open to joins throughout.

### Filling and closing

Three tuning values make the fill rule: `match.targetParticipants` (20), `match.botFillDelay` (2 seconds) and `match.botFillInterval` (0.25 seconds). Starting `botFillDelay` seconds after the first real player joins, the controller adds one bot every `botFillInterval` seconds, as long as all of these hold:

- the game takes joins (`Game.allowJoin`) and is not over,
- at least one real player is connected, playing or watching (`Game.realPlayerCount`),
- real players connected plus bots added so far is below `targetParticipants`.

A bot also needs a spawn slot left in that tick (`ai.spawnsPerTick`). While the queue of first zombies drains, it can use them all, and a bot that is due then waits a tick.

A bot never takes a place past `Config.maxPlayersPerGame`: `spawnBot` returns `undefined` while `Game.hasRoom` is false, which counts the participants alive, the real players whose socket is open but whose join packet has not been handled yet (`Game.joinsInFlight`, held from the upgrade by `Game.holdJoin` until `Game.releaseJoin`) and the places promised to party members who have not connected yet (`Game.reservedPlaces`, the party keys nobody has used). The game socket applies the same count (`Game.placesTaken`): a join that would pass the limit is accepted and closed at once with 4006 (`GameFull`). Matchmaking counts these places too (see `GET /api/getGame` above), so it rarely sends a player into a full match; the game's own count is what keeps the limit, and a player who meets that edge is told the match is full.

Only a bot that `spawnBot` returned counts as added. A join the game refused does not, and the next interval tries again. The next fill time is set before `spawnBot` is called, so a spawn that throws is retried once per interval, not every tick, and the rest of the population work (the zombie trickle) still runs on the ticks in between.

The count is of bots added, not of bots alive. Real players who arrive during the fill take the places of bots not yet added: five real players get 15 bots. Bots already in the match stay when more real players arrive. A bot that dies is not replaced. Filling stops for good only when joins close, which on the village is `Tuning.village.joinWindow` seconds after the start, minus 3 (see "How a match starts"). Until then a real player who leaves frees a place, even after the count was reached, and the next interval fills it.

Bots are placed by the map's spawn rule (the edge band on the village). Their names come from `BotNames` (`AiPlugin._botName`): never one name twice in a game, and once every name is in use a name with a number added.

Two rules close a game that real players have left:

| Case | What happens | Enforced by |
| --- | --- | --- |
| A started match with no real player connected (playing or watching) for `match.closeWhenEmptyAfter` seconds | The match is closed: `game_end`, `over: true`, the tick loop stops. The controller removes nothing: its bots and zombies stop with the loop. `game_tick` is still emitted for that last tick. | `Game.tick` |
| A lobby that has not started, with no real player connected for `match.closeWhenEmptyAfter` seconds | Bots and zombies are removed and the controller is reset. The game stays open. | `AiPlugin._clearLobby`, started from `AiPlugin._population` |

### Scheduling and what bounds the cost

- **Decision rates.** Each agent decides `ai.decisionsPerSecond` times a second (10) while it is within `ai.farFromHumans` units (110) of a real player, otherwise `ai.slowDecisionsPerSecond` times (2). A dead real player counts at the position of the participant they watch (`AiPlugin._updateHumans` collects these each tick).
- **Staggering.** Each agent has its own next decision time (`Agent.nextDecision`), drawn at random within one fast interval when it is adopted. Each decision moves it one interval on from the planned time, or to half an interval from now if it fell behind, so each tick handles a slice of the agents.
- **Decisions brought forward.** A heard shot (at once), a bot's reaction time running out (exactly then), a walker that will reach a corner or the end of its stage before its next decision (`Agent.send`), and a path plan waiting for the budget (within one fast interval, `Agent.step`).
- **Between decisions** the engine keeps the last input: movement, aim and a held attack.
- **Bounds.** At most `ai.spawnsPerTick` creations (3) per tick for the first zombies and the bot fill. A trickle wave still runs if a slot is left, and then creates all of its `zombies.trickle.perWave` zombies (1 by default) in that tick. At most `ai.removalsPerTick` removals (10) per tick. At most `ai.sightChecks` line of sight checks (4) per look for a participant or for loot, plus one for the current target when a look for a participant has one (see "Perception"). Path searches share `ai.pathsPerTick` slots per tick (see "The budget" under "Path finding"), and a far goal is walked to in stages of about `ai.travelLeg` units, each a short search. The input packet, the points for line of sight and the straight-walk checks are filled in place, and the back-away turns are a constant list, so these allocate nothing per decision.
- **Exceptions.** Each agent's decision, the population step and the hearing step are each wrapped in a `try`. An uncaught exception in `game_tick` would stop the game's tick loop. An agent whose decision throws gets a neutral input (`Agent.standStill`: no walking, no attack, no actions) and the others carry on. Each one is counted in `AiPlugin.stats.errors`. The first is logged with its stack, then one line per hundred. The match goes on.
- **Totals.** `AiPlugin.stats` (`AiStats`) holds the decisions made, the time spent in the controller's own `game_tick` handler in all and in its worst tick, the ticks and the errors. The `ai` figure of the tick log covers every `game_tick` handler, so it can be higher.

### Perception

The engine's own visibility is not used. Players without a socket build no update packet, so their `visibleObjects` and `screenHitbox` are not kept up to date (see the rules table above), and a screen-sized square says nothing about walls. The controller looks for itself: squared distances over `Game.livingPlayers` first, then line of sight (`AiPlugin.canSee`, which calls `Navigation.hasLineOfSight`, the bullet rules with see-through windows) for candidates in range only, nearest first.

`AiPlugin.nearestVisibleParticipant(viewer, range, current?, ratio?, notice?, botRange?, exempt?)` returns the nearest participant (a real player or a bot, never a zombie) within `range` that `viewer` can see. `current` is kept unless another visible one is closer than `ratio` times its distance. `notice`, when given, can rule out a candidate before its line of sight is checked (it gets the squared distance). Bots farther than `botRange` are not candidates at all, except `exempt` (bots pass their current attacker), so a crowd of far bots never uses up the capped checks before a real player is reached. It makes at most `ai.sightChecks` line of sight checks besides the one for `current`, and rules out at most twice that many candidates with `notice`.

**Gunshots.** Every gun use (`inv_item_use` for a gun) is recorded with the shooter's position and layer, and `AiPlugin._hearShots` hands the tick's shots to the zombies (see "Zombies" below). Several shots by one shooter in one tick count once.

**Container claims.** One bot per loot container: `claimContainer`, `releaseContainer` and `claimedByOther` keep a map from container to bot. A claim is released when the bot gives the container up, dies or is removed, a claim by a bot that is dead or gone counts for nothing, and the map is emptied when a lobby is cleared.

### Files

| File | Contents |
| --- | --- |
| `brain.ts` | `AiPlugin`: loading, population (first zombies, bot fill, trickle, emptying a lobby), scheduling, perception, hearing gunshots, container claims, catching exceptions, `AiStats`. |
| `agent.ts` | `Agent`, what zombies and bots share: one player, one `PathFollower`, one input packet filled in place at every decision, the frozen data-less actions in `Actions`, goals (`setGoal` makes a new goal object only when the goal moved by more than a tolerance or changed layer, because the follower tells goals apart by identity), travel in stages of `ai.travelLeg` (`_planLeg`, `step`), `standStill` and `send`. |
| `zombie.ts` | `ZombieAgent` and `ZombieState`. |
| `bot.ts` | `BotAgent` and `BotTask`. |
| `placement.ts` | `MapPlaces`: the buildings bots explore (`places`), `church`, `bunker`, `streets`, `edgeBand`, `placeAt`, `pointInside`. `openGround` (a walkable cell with a floor, no water and no stair). `planZombieSpots`. On the village the buildings come from `VillageRecords`. On any other map with `ai`, every ground-floor building with a roof (a scope hitbox) counts. |
| `names.ts` | `BotNames`. |
| `participants.ts`, `nav/` | Creating and removing players, path finding (see "Server-controlled players" and "Path finding"). |

### Zombies

`ZombieAgent` is in one of four states (`ZombieState`):

| State | What it does | Speed |
| --- | --- | --- |
| `Idle` | Shambles between random walkable points within `zombies.wanderRadius` (12) of its **anchor**, less two grid cells, pausing `zombies.idlePause` (1 to 4 seconds) between them. | `idleSpeed` |
| `Chase` | Walks to where it last saw its target and claws once the target is within `zombies.attackRange` (5, centre to centre) and in sight, facing it. | `chaseSpeed` |
| `Search` | After a chase, walks to where it last saw the target, for at most `zombies.searchTime` seconds (8), then idles where it stands (at that point if it got there). | `idleSpeed` |
| `Investigate` | Walks to where a shot was fired, for at most `zombies.noiseMemory` seconds (10) after the latest shot it heard, then idles where it stands (at the shot's position if it got there). | `chaseSpeed` |

Speeds are fractions of a player's walking speed set with `setZombieSpeed`: `zombies.idleSpeed` (0.3) and `zombies.chaseSpeed` (0.75). Health, claw damage and cooldown come from `spawnZombie` (see "Creating and removing them").

- **Anchor.** The spot it was placed on, or for a zombie that walked in from the edge, the point in the zone it was sent to. A zombie that idles after a chase, a search or an investigation takes the place where it stands as its new anchor (`ZombieAgent.idleHere`).
- **Sight.** At every decision, from any state, `nearestVisibleParticipant` within `zombies.sightRange` (20). A participant seen starts or continues a chase. The target is kept unless another is closer than `zombies.switchTargetRatio` (0.6) times its distance. A target that dies or leaves ends the chase at once. Not seeing the target for `zombies.loseSightAfter` seconds (6) turns the chase into a search. Zombies chase bots as well as real players, and never other zombies.
- **Following the zone.** With `zombies.followZone` on, once the gas is active, an idle zombie whose anchor is outside the next safe zone takes a new anchor at a point within 0.7 of the next zone's radius from its centre (`AiPlugin.pointInZone`) and walks there at idle speed.
- **Gunshots.** Only `Idle` and `Investigate` zombies hear. A zombie hears a shot fired within `zombies.noiseRange` units (60) of it. With `zombies.noiseReachesBunker` off (the default), every layer below the ground (the bunker and its stairs) is "below": a zombie below hears only shots fired below, and a zombie on the ground or above only shots fired there. Hearing (`ZombieAgent.hear`) turns the zombie toward the shot at once and sends it running there. An idle zombie that hears a shot enters `Investigate` and shows the `zombie_face` emote once. Another shot heard while it investigates moves its goal and renews its time, with no emote (`ZombieAgent.alerts` counts the alerts).
- **Doors.** A closed door the follower reports in reach is hit: the zombie holds the attack facing it, and a melee hit opens a door. Zombies never send Interact and never break obstacles to get through.
- **Giving up.** A goal the follower cannot reach is dropped and the zombie idles where it stands. An idle zombie whose wander point cannot be reached pauses for `idlePause.max` seconds and picks another.

### Bots

`BotAgent.decide` does the first of these that applies, and records it in `BotAgent.task` (`BotTask`):

1. **Zone** (`_zoneGoal`). Once the gas is active: in the gas, farther from the next zone's centre than its radius, or, while the gas is advancing, farther than `bots.zoneMargin` (0.85) times that radius. The bot walks to a point toward the centre and a little to one side, between half of and all of `bots.zoneInner` (0.45) times the radius from the centre, chosen again at each gas stage. The radius used is at least `bots.zoneFloor` (0.5) times the current circle's radius: with the village's gas table this matters in the last circle, which closes to nothing, and the bots then spread over what is left of it instead of all heading for one point. On the way it first punches a breakable obstacle in its way (`_hitBlocker`, below). When it is not punching, it shoots at an enemy it has reacted to and would fight, reloading an empty gun to do so, and otherwise only holds its best weapon, without reloading.
2. **Fight** (`_fight`). An enemy (see "What a bot notices" below) whose reaction time is over and that it fights: every enemy, with a gun that can fire, and with none only those `_gunlessFights` picks.
3. **Heal** (`_heal`). Health below `bots.healBelow` (55), no enemy it would fight, and a healing item to use.
4. **Loot** (`_goLoot`). The wanted loot the last look around chose.
5. **Break** (`_goBreak`). The loot container it has claimed.
6. **Explore** (`_explore`).

Then, in a Zone, Loot, Break or Explore decision (not in Fight or Heal), a breakable obstacle in its way is punched (`_hitBlocker`) before the weapon upkeep (`_upkeep`: hold the best gun, reload an empty gun it holds, fists when no gun can fire), so only one weapon is asked for. Upkeep is skipped while breaking a container, and on the way into the zone it runs only when the bot is not shooting. Every weapon request goes through `_equip`, and the first in a decision wins: two would both be sent, each restarting the switch delay. A door the follower reports in reach is opened with Interact, at most once every 0.8 seconds and not while attacking, and not while loot the bot can take lies nearer within the pick-up reach, because Interact takes the nearest thing it can and would pick that up instead (`_lootNearerThan`). The swing rule and the progress watch come last (below).

The comment at the top of `bot.ts` gives the same order.

The comments in `server/src/data/tuning.ts` differ from the code on three bot values. `bots.giveUpAfter` says "has not got closer to its goal", where the code checks for not moving 3 units. `bots.healBelow` says "when nobody is shooting at it", where the code checks for no enemy it would fight. `bots.enterBunkerChance` says "passing the church", where the bot decides on entering it. The tables under "Tuning" follow the code.

`BotTask` is a `const enum` (`None` 0, `Zone` 1, `Fight` 2, `Heal` 3, `Loot` 4, `Break` 5, `Explore` 6). `tests/src/aiTest.ts` compares tasks with these numbers, for example `endgame` with 1 and several checks with 2, and the `match` check names them by position in its "bot time by task" line. Reordering the enum changes what those checks measure.

**What a bot notices** (`_perceive`, `_noticed`):

- Participants: `nearestVisibleParticipant` within `bots.sightRange` (50), keeping its current enemy unless another is closer than 0.7 times its distance. A participant within `bots.sightIntoBuildings` (10) is always noticed, and so is whoever hit it within `bots.hitMemory` seconds (3). Beyond that, another bot is noticed only within `bots.botSightRange` (22), and a participant inside a roofed building the bot is not in (`MapPlaces.placeAt`) not at all. Real players are noticed at the full `sightRange`.
- Zombies within `bots.zombieRange` (14) and in sight. A nearer one replaces the choice.
- Whoever hit it within `hitMemory`, at any distance, as long as there is line of sight: `sightRange` does not cap this. The attacker replaces the choice when its squared distance is under 1.5 times the chosen one's, or always for a bot without a gun whose choice is one it would not act on.
- A new enemy restarts the reaction time, and the bot decides again exactly when it runs out.
- What counts as being hit (`BotAgent.hitBy`, from `player_did_piercing_damaged`): every hit by a real player, a gunshot or a zombie's claws. A punch from another bot counts only if that bot is fighting this one (its `enemy` is this bot and its task is `Fight`), so a bot swinging at a crate or a zombie starts no fight.

**Without a gun that can fire** (`_gunlessFights`), a bot acts on: a zombie closer than `bots.fistRange` (8), an unarmed participant that close if the bot is a brawler or that participant hit it, a participant holding a gun closer than `bots.fleeRange` (30), and anyone who hit it. Each bot is a brawler with the chance `bots.brawlChance` (0.1), drawn once. It picks its enemy only among those it would act on (`_noticeGunless`), and a zombie or attacker it acts on wins over one it does not, whatever the distance, so someone it leaves alone standing nearer hides nobody. If there is none, it keeps the nearest one it leaves alone in mind, so the reaction time does not start over each time that one comes and goes. Anyone else it ignores and goes on healing, looting and exploring. In a fight it takes out its fists, walks at a zombie or unarmed enemy closer than `fistRange` and swings while within 5 units, and backs away from anyone else: straight away when 4 units that way are clear, else at a turn of 0.8 or 1.6 radians either way, else it explores.

**With a gun** (`_fight`, `_shoot`, `_aim`, `_burst`):

- The best gun (`_bestGun`) is the one that can fire now or after a reload, loaded ones first, then by a rough score (`gunScore`: tier first, then damage per second).
- Each bot draws its own reaction time from `bots.reactionTime` (0.2 to 0.5 seconds) and its own aim factor from 1 minus to 1 plus `bots.aimErrorSpread` (0.3). It aims at where the enemy is, without leading, with a normally distributed error of `bots.aimError.standing` (5 degrees) or, against a target moving faster than 3 units a second, `aimError.moving` (11 degrees), times its factor.
- It fires only when loaded and within `bots.maxFiringRange` (45) and the gun's range. Bursts: it holds the trigger for `bots.burst.fire` (0.7 to 1.4 seconds), then pauses for `burst.pause` (0.2 to 0.4 seconds). It stands still while the trigger is held. Between bursts it steps sideways now and then: each `bots.strafeTime` period (0.6 to 1.6 seconds) it strafes with the chance `bots.strafeChance` (0.6), never into a wall. It backs off from a zombie closer than 7 units while shooting.
- Out of range it walks toward a participant. A zombie out of range it leaves alone and explores.
- An empty gun in a fight is reloaded. With the enemy closer than `bots.reloadSafeDistance` (15) the bot backs away meanwhile, otherwise it strafes.

**Healing** (`_heal`): items in the order medikit, gauze, tablets, cola. An adrenaline item is skipped while adrenaline is at 90% of its maximum or more, and a medikit while less than 50 health is missing and the bot has gauze. The bot stands still while the item works.

**Loot** (`_scan`, `_want`): every `bots.lootScanInterval` seconds (0.5) the bot looks for the nearest loot it wants on its own layer within `bots.lootRange` (35), in line of sight or within 3 units, with at most `ai.sightChecks` line of sight checks. What it wants (`_want`, 0 means not at all):

| Loot | Wanted when |
| --- | --- |
| Gun | A gun slot is empty, or the gun scores more than 500 above the worse of the two it has, and the engine would let it take the gun. With both slots holding guns that cannot fire, any gun of another kind than the two it holds and than one it dropped in the last 60 seconds, most of all one it has ammunition for. |
| Ammunition | It fits a gun the bot holds. |
| Healing item | Any but the special ones. |
| Helmet, vest, backpack | A higher level than the one worn. |
| Scope | One it does not have. |

It sends the Loot action within 2.6 units of the loot, or 4 when its path ends short of it, and gives the loot up for 30 seconds after three tries. The engine takes a gun with both slots full only while a gun is held, and the gun held is the one dropped. So the bot first holds the gun it will drop and sends the Loot action in a later decision, once the engine would take the gun it wants (`_lootTaken`). Other loot it can take lying nearer, such as that gun's own ammunition, is picked up out of the way, at most 4 pieces. The kind of gun dropped is not wanted back for 60 seconds while both guns it holds cannot fire (in other cases only the score rule applies).

**Breaking containers** (`_goBreak`): with no loot wanted, the bot claims the nearest loot container on its layer within `lootRange` that no other living bot has claimed: one inside the building the bot is in, or any within 20 units. Containers (`AiPlugin.containers`) are obstacles with loot inside, at most `bots.containerMaxHealth` (250) health, not explosive, not indestructible and not doors. The bot walks to the container and punches only once the engine's melee hitbox for its fists, turned to the nearest point of the container's hitbox, reaches it (`_fistReaches`, `getMeleeHitbox`). It gives the container up for 60 seconds when the container stops losing health for `bots.hitGiveUp` seconds (2) of punching, when it has not lost health for three times `ai.breakWaitTime` seconds at all, or when it cannot be reached. When the container breaks the bot looks for loot at once.

**Obstacles in the way** (`_hitBlocker`): bots plan paths without breaking through, so a breakable obstacle the follower reports in reach is one the bot is pressed against. It is punched, facing its nearest point, unless it is explosive. One that does not lose health for `hitGiveUp` seconds of punching is left alone for 10 seconds.

**The swing rule** (`_swingClear`): a bot never swings its fists while another participant is inside the swing, which is the engine's melee hitbox widened by `bots.swingClearance` (1.5 units), unless that participant is the enemy it is fist fighting. Zombies in the swing do not stop it. This covers containers, obstacles in the way, zombies and fist fights. `BotAgent.swingsHeld` counts the swings held back. A swing lands the fists' `hitDelay` after it starts (50 ms when the definition sets none), toward wherever the bot faces then, so while a swing it started is landing the bot keeps facing the way it faced and does not turn.

**Exploring** (`_explore`, `_pickPlace`): the bot heads for the nearest building it has not been in (the second nearest with a chance of 0.35), walks to random points inside it and looks around for `bots.lookAroundTime` (2 to 5 seconds), then picks the next. After every building it starts again. Entering the church, it decides with the chance `bots.enterBunkerChance` (0.15) to make the bunker its next place, and walks down the stairs and later back up. On a map without places it wanders to random points within 40 units.

**Giving up** (`_watchProgress`): a bot that has not moved 3 units in `bots.giveUpAfter` seconds (5) while not fighting, healing or punching a container drops what it was going for: loot for 30 seconds, a container or a building for 60, and its zone point, wander point and goal. A goal the follower reports unreachable is dropped at once.

## Path finding

`server/src/ai/nav/` finds paths for server-controlled players and walks them along. It reads the engine's world and changes nothing in it. One `Navigation` is built per game, after the map exists. The controller builds it on first use (`AiPlugin.navigation`), and the tests build their own. Each file explains itself in a comment at the top.

| File | Contents |
| --- | --- |
| `navigation.ts` | `Navigation`, the entry point: it builds the grid, the search and the reachability labels, and offers `findPath`, `planPath`, `requestPlan` and `cancelPlan` (the planning budget), `canWalkStraight`, `hasLineOfSight`, `nearestWalkable`, `randomWalkableNear`, `bodyClear` and `obstacleChanged`. Also the types `NavPoint` (`{ x, y, layer }`), `NavPath` (points with the layer at each, the goal, the doors and breakables on the way, the length) and `PathOptions` (`doors`, default true, `breaking`, default false, and `avoidDoors`). |
| `navGrid.ts` | `NavGrid` and one `LayerGrid` per layer: per cell a `Blocker` byte (`Hard`, `Door`, `Break`), a `Ground` byte (`Water`, `Outside`, `Void` for a basement or upper-floor cell with no floor) and a `stairTo` byte, plus maps from cells to their doors and breakables. `obstacleBlocker` decides what an obstacle is to a walker. |
| `pathSearch.ts` | `PathSearch`, weighted A* across layers that can stop and be resumed. |
| `components.ts` | `Components`, the reachability labels that answer "no path" at once. |
| `pathFollower.ts` | `PathFollower`, which walks one player along a path. |
| `lineOfSight.ts` | `hasLineOfSight` with the rules bullets follow. |
| `geometry.ts` | Segment tests against hitboxes that allocate nothing and handle polygons. |

**The grid and the engine's collision.** Cells are `Tuning.ai.pathCellSize` units (2) square. A cell is in the way on a layer when something `Player.update` would collide with touches a circle of the player's radius, plus `Tuning.ai.pathClearance`, at the cell's centre: obstacles and buildings that are `collidable`, on a layer `adjacentOrEquivLayer` (`common/src/utils/layer.ts`) accepts for the walker's layer. For walking, an obstacle with no `collideWithLayers` counts on its own and the neighbouring layers (bullets use `equivLayer` instead). Broken windows stay solid for walking, as in the engine. The grid has the ground layer, every even layer an obstacle or building is on, and the odd stair layers where stairs are. An odd layer exists only on its stairs' cells and is `Outside` elsewhere, because a player who leaves a stair sideways stays on the stair layer.

- **Doors** are passable at `Tuning.ai.doorCost` extra per cell and reported to the walker, who must open them. Locked doors, `automatic` doors (which `Obstacle.canInteract` refuses to a player) and doors that open from one side only are walls. An open leaf standing across the way also counts as a door.
- **Breakables** are obstacles with at most `Tuning.ai.breakableMaxHealth` health that are not indestructible, impenetrable, walls or trees: crates, barrels, fences. They are walls unless a search allows breaking, and then cost `Tuning.ai.breakableCost` per cell.
- **Water** never blocks. Each unit walked in it counts as `Tuning.ai.waterCost` units, so paths prefer bridges.
- **Stairs** are walked as the engine walks them. Stepping onto a stair cell moves the walker to the layer the stair puts it on (`stairTo`). The engine switches layer only once the body touches the stair's hitbox, and the old layer's walls block until then, so a step onto a stair cell that is not free on the current layer is allowed only after an exact check that the body reaches the stair (cached until an obstacle changes).
- **Changes.** By default `Navigation` loads a plugin (`NavigationUpdates`) on `obstacle_did_destroy`, `obstacle_did_damage`, `obstacle_did_interact` and `obstacle_did_generate`, and redraws only the cells under that obstacle, again after a door's opening delay. With `{ subscribe: false }` the caller calls `obstacleChanged` itself, as `AiPlugin` does from the same four events.
- **Line of sight** (`hasLineOfSight`) follows the bullet rules of `BaseBullet.updateAndGetCollisions` and `Bullet.update`: what a bullet would stop on blocks sight, and `noCollisions` obstacles (bushes, tables) do not. Intact windows are see-through while `Tuning.ai.seeThroughWindows` is on, although they stop bullets. A stair carries the line to another layer where it crosses it, as it carries a bullet. Players never block sight.
- Players do not collide with each other, so two walkers never block each other's way.

**The search.** A node is one cell on one layer. A step goes to one of the eight neighbours, and a diagonal step needs both cells beside it free, so a path never cuts a corner. A* is weighted by `Tuning.ai.pathHeuristicWeight` (1.3), or by `pathHeuristicWeightFar` (2) for goals farther than `pathFarDistance` units. The comment on `pathHeuristicWeight` puts the cost at paths about 4% longer in total, and 30% longer at worst, than the shortest ones on the normal map. The cells found are smoothed into a few straight legs that keep clear of breakables. A goal inside a wall or a crate is moved to the nearest walkable point within `Tuning.ai.goalSnapRadius`.

- Before searching, the reachability labels (`components`, and `componentsBreaking` for searches that may break through) are compared. They are the two-way closure of the step graph, so "not connected" is always true, and "connected" can be wrong only for a region a one-way stair step enters. Cells that become passable merge labels. Cells that become blocked are left as they were, which errs the same safe way.
- A single search stops after `Tuning.ai.pathMaxExpansions` cells (8000). `findPath` then returns `undefined` with `lastNoPath` set to `"tooLong"`, which is not remembered. A certain "no path" is `"unreachable"`, remembered for `Tuning.ai.unreachableMemory` seconds per start cell and goal and forgotten when any obstacle changes.
- `planPath(who, from, to)`, which the follower uses, carries a long search on over the same requester's next calls, `pathMaxExpansions` cells at a time, up to `Tuning.ai.pathLongMaxExpansions` (200,000) in all, and answers `"pending"` meanwhile. One long search runs per `Navigation` at a time, in a second set of scratch arrays made the first time one is needed.

**The budget.** Each tick has `Tuning.ai.pathsPerTick` planning slots (2). A search, or one part of a long search, costs its expanded cells divided by `pathMaxExpansions` of a slot, and at least `Tuning.ai.pathMinSlot` (0.25). `requestPlan(who)` hands the slots out to the requester that has waited longest first. Direct `findPath` calls are charged too, and at most one tick's worth of overspending is carried over to the next tick. A requester that stops asking drops out of the queue after `2 / Tuning.ai.slowDecisionsPerSecond` seconds.

**The follower.** `PathFollower(nav, player)`: the caller sets a goal with `setGoal` (as often as it likes) and calls `step(game.now)` once per decision. The result (`FollowStep`) holds `angle` (the direction to walk now, or undefined to stand still), `arrived`, `unreachable` (the goal was dropped, `lastGiveUp` says why: `no path`, `too long`, `stuck`, `no progress` or `door does not open`), `waiting` (a plan is deferred by the budget or a long search is under way), and `door`, `doorInReach`, `blocker` and `blockerInReach` for a door to open with Interact or a breakable to hit. The follower plans within the budget, skips ahead when a later corner is in straight reach, walks straight at a moving goal it can reach and otherwise re-plans at most every `Tuning.ai.pathRefresh` seconds, and drops its path after a jump such as a teleport. Moving less than `stuckDistance` in `stuckTime` counts as stuck, and it recovers by planning again, then stepping aside for `sidestepTime`. It gives up after `maxRecoveries` recoveries without progress (progress is the remaining path getting shorter, a fresh plan alone does not count), or after `noProgressTime` seconds without getting closer to a goal that does not move. Standing at a reported door or breakable is not counted as stuck, for at most `doorWaitTime` seconds at one door (it then plans around that door) and `breakWaitTime` seconds at one breakable whose health is not going down.

**Memory and build time**, from `bun src/navTest.ts checks` on the development machine: on the `normal` map at 1024 units the grid takes 8.3 MB, the search's scratch arrays 6.3 MB and the reachability labels 10.0 MB, 24.6 MB in all, built in about 70 ms. At the `normal` map's full 1632 units that is 20.1, 15.9 and 25.4 MB, 61.4 MB in all, in about 180 ms. A long search adds a second set of scratch arrays (6.3 or 15.9 MB) the first time one runs. In the same run a path within 80 units took a median of under 20 microseconds and at worst about 1.5 ms (a search that hit the 8000-cell limit), and a line-of-sight or straight-walk check a few microseconds. `Navigation.memoryBytes` and `buildTime` report the figures for a given game.

**Limits.** Automatic doors and doors that open from one side only are always walls to it, even where a player could pass. Paths ignore other players. A "connected" label can be wrong across a one-way stair step, and then only a full search finds out. A crowd given new goals in the same tick is served over the following decisions: in `navTest.ts checks`, 75 followers given goals in one tick were all moving within 10 decisions.

## Tuning

`server/src/data/tuning.ts` holds every number that shapes a village match, with a comment on each giving its meaning and unit. Code reads them from `Tuning`, never from `DefaultTuning` and never as literals. Units: distances in game units (a player is 4.5 across), times in seconds, speeds as fractions of a player's walking speed, health out of a player's 100.

| Section | What it holds |
| --- | --- |
| `match` | How a match fills with bots, when an empty one closes, the scope a touch player starts on and how long matchmaking holds a handed-out place. |
| `parties` | How long a leader's Start waits for members still loading, and how long a lost member's place is kept. |
| `zombies` | Their numbers, health, speeds, claws, senses, placement, gas immunity, following the zone and how they trickle in. |
| `bots` | Their sight, reaction time, aim, bursts, fist fights, fleeing, healing, looting, breaking, exploring and zone keeping. |
| `ai` | How often the controller decides and what bounds its work, and every path finding value (`pathCellSize` to `seeThroughWindows`). |
| `village` | The village's join window, edge spawn band, gas table, gas start radius, final gas point, filler counts and tree-line spacing. |

Every value in these sections is read by the code. `village` is described under "The village map", the path finding values of `ai` under "Path finding", and what the controller does with the rest under "The controller for zombies and bots". The defaults:

**`match`**

| Name | Default | Unit | What it does |
| --- | --- | --- | --- |
| `targetParticipants` | 20 | players | Real players plus bots added that a match is filled up to. Zombies do not count. |
| `botFillDelay` | 2 | seconds | Wait after the first real player joins before the first bot. |
| `botFillInterval` | 0.25 | seconds | Time between two bots while a match fills. |
| `closeWhenEmptyAfter` | 15 | seconds | A started match, or a lobby, with no real player connected for this long is closed, or emptied. |
| `touchStartScope` | `1x_scope` | scope id | The scope a player whose Join packet sets `isMobile` has selected when the match starts (applied in `Game.activatePlayer`). Everyone holds the 1x and the 2x scope from the start; others begin on the 2x. An id the player does not hold is ignored. A tap on the other scope slot switches as usual. |
| `handOutHold` | 3 | seconds | After matchmaking hands a game to a player, that place counts as taken until the game has accepted that many more sockets, or for at most this long. |

**`parties`**

| Name | Default | Unit | What it does |
| --- | --- | --- | --- |
| `readyWait` | 20 | seconds | The leader's Start waits this long at most for members whose pages are still loading what a match needs. Start again starts at once. |
| `keepPlaceFor` | 15 | seconds | A place kept for a member whose page went (see "Party lobbies") is given up after this long. |

**`zombies`**

| Name | Default | Unit | What it does |
| --- | --- | --- | --- |
| `initialCount` | 35 | zombies | Placed when the first real player joins. Spots beyond `maxAlive` are dropped. |
| `maxAlive` | 45 | zombies | No more alive at once. |
| `health` | 40 | health | A zombie's maximum health. |
| `chaseSpeed` | 0.75 | walking speed | Chasing and running to a shot. |
| `idleSpeed` | 0.3 | walking speed | Idle, searching and walking to a new anchor. |
| `hitDamage` | 8 | health | One claw hit, before armour. |
| `hitCooldown` | 0.9 | seconds | Time between two hits by one zombie. |
| `sightRange` | 20 | units | A participant this close and in sight is chased. |
| `loseSightAfter` | 6 | seconds | A chase ends after this long without sight of the target. |
| `noiseRange` | 60 | units | An idle or investigating zombie this close to a shot hears it. |
| `noiseMemory` | 10 | seconds | How long a zombie heads for the latest shot it heard. |
| `wanderRadius` | 12 | units | How far an idle zombie strays from its anchor. |
| `idlePause` | 1 to 4 | seconds | Pause between two shambles, drawn from the range. |
| `attackRange` | 5 | units | Clawing starts this close, centre to centre. |
| `switchTargetRatio` | 0.6 | fraction | Another participant replaces the target only when closer than this times the target's distance. |
| `searchTime` | 8 | seconds | Longest walk to where the target was last seen. |
| `noiseReachesBunker` | false | | Whether a shot carries between the layers below the ground and the rest. |
| `placement.bunker` | 2 | zombies | Placed in the bunker under the church. |
| `placement.insideShare` | 0.25 | fraction | Of the others, placed inside the larger buildings. |
| `placement.streetShare` | 0.35 | fraction | Of the others, placed on a street. The rest go just outside a building. |
| `placement.nearBuilding` | 14 | units | "Just outside" means at most this far from a building's footprint. |
| `placement.spacing` | 9 | units | Kept between two placed zombies. |
| `placement.edgeClearance` | 24 | units | Kept between a placed zombie and the inner edge of the band where players start. |
| `placement.playerClearance` | 40 | units | Kept between a placed zombie and every living player, at the first real player's join, when the spots are planned. |
| `gasImmune` | true | | Zombies take no gas damage. |
| `followZone` | true | | Idle zombies outside the next safe zone move into it. |
| `trickle.startAfter` | 45 | seconds | After the start, before the first zombie walks in. |
| `trickle.interval` | 10 | seconds | Between two waves. |
| `trickle.perWave` | 1 | zombies | Per wave. |
| `trickle.minDistance` | 90 | units | A zombie walking in is created at least this far from every real player. |

**`bots`**

| Name | Default | Unit | What it does |
| --- | --- | --- | --- |
| `sightRange` | 50 | units | How far a bot notices participants (loot uses `lootRange`). |
| `botSightRange` | 22 | units | How far a bot notices another bot that has not hit it. |
| `reactionTime` | 0.2 to 0.5 | seconds | Delay between noticing an enemy and acting, drawn once per bot. |
| `aimError.standing`, `aimError.moving` | 5, 11 | degrees | Standard deviation of the aiming error against a standing and a moving target. |
| `aimErrorSpread` | 0.3 | fraction | Each bot's aiming error is the one above times a factor from 1 minus to 1 plus this. |
| `burst.fire`, `burst.pause` | 0.7 to 1.4, 0.2 to 0.4 | seconds | Holding the trigger, then pausing. |
| `strafeTime` | 0.6 to 1.6 | seconds | How long one sideways choice lasts in a fight. |
| `strafeChance` | 0.6 | chance | That a strafe period moves sideways rather than standing. |
| `zombieRange` | 14 | units | Zombies closer than this are noticed as enemies. |
| `fistRange` | 8 | units | Without a gun, zombies and unarmed participants closer than this may be punched. |
| `fleeRange` | 30 | units | Without a gun, an armed participant closer than this is backed away from. |
| `brawlChance` | 0.1 | chance | That a bot, without a gun, starts fist fights with unarmed participants. Drawn once per bot. |
| `sightIntoBuildings` | 10 | units | A participant inside a roofed building the bot is not in is noticed only this close. |
| `swingClearance` | 1.5 | units | Added to the fist's reach when checking that nobody else is in the swing. |
| `hitGiveUp` | 2 | seconds | Punching something whose health does not go down for this long is given up. |
| `reloadSafeDistance` | 15 | units | A bot reloading in a fight backs away while the enemy is closer than this. |
| `hitMemory` | 3 | seconds | How long whoever hit the bot stays noticed and answered. |
| `containerMaxHealth` | 250 | health | Containers sturdier than this are not broken open. |
| `lootScanInterval` | 0.5 | seconds | Between two looks around for loot. |
| `lookAroundTime` | 2 to 5 | seconds | Time spent inside a building. |
| `giveUpAfter` | 5 | seconds | Without moving 3 units for this long, the bot drops what it was going for. |
| `zoneInner` | 0.45 | fraction | A bot going into the zone heads for a point at most this fraction of the zone's radius from its centre. |
| `zoneFloor` | 0.5 | fraction | The next zone's radius is taken as at least this fraction of the current circle's radius. |
| `maxFiringRange` | 45 | units | No firing beyond this. |
| `healBelow` | 55 | health | Heals below this when no enemy it would fight is about. |
| `lootRange` | 35 | units | How far a bot goes for loot and containers. |
| `zoneMargin` | 0.85 | fraction | While the gas advances, a bot farther than this fraction of the next zone's radius from its centre heads in. |
| `enterBunkerChance` | 0.15 | chance | That a bot entering the church goes down into the bunker next. |

**`ai`**, the controller's values (the path finding values are described under "Path finding"):

| Name | Default | Unit | What it does |
| --- | --- | --- | --- |
| `decisionsPerSecond` | 10 | per second | Decisions of each agent near a real player. |
| `slowDecisionsPerSecond` | 2 | per second | Decisions of each agent far from every real player. |
| `farFromHumans` | 110 | units | Beyond this from every real player an agent decides at the slow rate. |
| `spawnsPerTick` | 3 | players | Zombies and bots created in one tick at most. |
| `removalsPerTick` | 10 | players | Zombies and bots removed in one tick at most when a lobby is emptied. |
| `sightChecks` | 4 | checks | Line of sight checks one look for a participant or for loot may make. |
| `travelLeg` | 90 | units | A goal on the same layer farther than 1.25 times this is walked to in stages of about this length. |

**Overrides.** `Tuning` is built once per process at start: a copy of `DefaultTuning`, then the server config's `tuning` key, then the `TUNING` environment variable (JSON), each a partial copy of the object, for example `TUNING='{"zombies":{"initialCount":50}}'`. Only the values named change, and a list (such as the gas table) is replaced whole. A name that does not exist, a value whose type differs from the default (a list for a list, a number for a number) or invalid JSON is ignored. The entries of a list are not checked, so a malformed gas table is applied as given. The main server logs `Tuning overrides: ...` for what was applied and one `Tuning override ignored (...)` warning per problem when it starts (`TuningOverrides` and `TuningProblems`, logged in `server/src/server.ts`). Values are read when the code that uses them runs or is loaded. The village map definition reads its spawn and gas values when `server/src/data/maps.ts` is loaded, so all of them come from the start-up overrides.

## Tests added by this fork

All run from `tests/`. The headless ones build games in-process, without sockets or ports. `aiRulesTest`, `aiTest`, `navTest`, `villageMatch` and `villageBunker` run on a virtual clock (except `aiTest`'s `cost` check), and `villageCheck` stops each game's tick loop instead. `aiRulesTest`, `aiTest`, `villageCheck`, `villageMatch` and `villageBunker` always seed `Math.random`. `navTest` seeds it for some checks and for `pairs` with seeds, and for a whole run with `NAV_SEED`.

| Command | What it checks |
| --- | --- |
| `bun src/networkTest.ts` | Starts its own servers and checks the handshake, reason codes, origin allow-list, identity, match log and input parity. |
| `bun src/aiRulesTest.ts` | The rules for bots and zombies, in 59 checks in twelve numbered groups: who counts and when a match starts, killing and being killed by zombies, winning and placement, loot, damage and the gas, the zombie's health, skin, claws and speed, the `zombieKills` field on the wire, update packets for socketless players, tick times, the countdown, kill streak, spectating, removal, empty-match and rank cases, a winner for every solo match whose last participants would die in the same tick (to the gas, one explosion or lethal hits), who then stays alive until the game ends, while a zombie is never spared and a removed bot or a lone player in a lobby still dies, and that `aiTest.ts` refuses an unknown check name (group 12 runs it as a child process). Check 9 measures real tick times in a child process: `TIMING_SECONDS` sets the length of each of its two runs (default 8), and `0` skips it. |
| `bun src/aiTest.ts [checks...]` | The controller for zombies and bots, in 23 checks, listed below. With no names it runs them all. |
| `bun src/navTest.ts [mode]` | Path finding through the real engine. With no argument, the buildings and the scenario checks. `buildings [ids...]` walks into every room of each building on its own map, `map <map> [ids...]` every building of a map (for example `map village`), `pairs [map] [count] [seeds...]` random walks across a map, `checks` the scenario checks (doors, crates, stairs, labels, budget, give-up cases) and the timings, `all` all of these with pairs on four seeds. `NAV_SEED` makes a run repeatable. |
| `bun src/villageCheck.ts [parts]` | The village map: `generation` (five seeds, no overlaps, all on land, nothing in a doorway, the same fixed layout every time), `loot` (each role holds in every match, `--loot-seeds <n>` for more than ten matches), `gas` (100 seeds, nested circles, a final point in the core on open ground), `reach` (a flood fill of the ground floor reaches both sides of every door), `art` (every frame the village asks for is in the normal sheets), `spawns` (210 edge spawns in the band, clear and spaced), `picture` (a top-down SVG, and PNG when `qlmanage` exists, written to `--out <dir>`). No part named runs them all. |
| `bun src/villageMatch.ts [players] [seed]` | Plays a whole village match (default 30 players, seed 1) with simple stand-in players: the match starts, every gas circle lies inside the one before, the zone closes in the core, one player wins. The same seed gives the same match. |
| `bun src/villageBunker.ts` | The church's bunker lies under the church, and a player walks down the stairs into it and back up. |
| `bun src/stressTest.ts` | Load test over real WebSockets, configured by the environment variables at the top of the file. |
| `bun src/protocolExamples.ts` | Prints, decodes and checks the byte dumps used in `docs/PROTOCOL.md`. |
| `bun src/teamsTest.ts` | Headless team games in squad mode: a party sharing a code is one team, every bot a team of one, zombies teamless; starting, spawning beside a team-mate, downed players and zombies, winning and placement, spectating, rejoining after a reload, and a whole village match (`TEAMS_MATCH_SEEDS`). Its last check runs `aiRulesTest.ts` to show solo is unchanged (`TEAMS_SKIP_SOLO=1` leaves it out). |
| `bun src/partyTest.ts [sections...]` | Starts its own servers: the `/team` route and its refusals, codes, the party hooks, the lobby socket's limits, the per-address limits on lobbies and on guessing codes, a party started into a squad game of its own, matchmaking by team mode, who may enter a party's game, lobby names, an idle unstarted game, and a game process that dies or hangs while its game is built. Then the sections `ready` (the leader's Start waits for members still loading, Start again starts at once, a member who reloads during the wait keeps the place), `kept` (the kept places of a leader and of a last member: the same player gets them back, nobody else can take them, and they are given up after the time), `keys` (one key per member, used once; a stranger with the code is refused, a removed member's key no longer works, a member back after a reload gets a new one), `restart` (a Start while the party's match has not begun starts nothing new), `keptlimit` (a lobby with only kept places does not count against `maxCustomTeams`), `size` (no update ever shows more than `maxPlayersPerGame` participants, with bots filling, slow joins and forty players asking at once) and `address` (the per-address limits close the game socket with 4005). With section names it runs only those, for example `bun src/partyTest.ts ready kept`; the names are the first entries of the list in its `main` (`off`, `lobbies`, `nogame`, `reuse`, `limit`, `addresses`, `pinned`, `guards`, `idle`, `dead` and the seven above). |
| `bun src/wiringTest.ts` | Starts its own servers: analytics events from where they happen, the stats page and its password, cleaned names, the limits on the game socket (close code 4020), the per-address limits, and a stop by a signal sent to every process. |
| `bun src/supervisionTest.ts [part]` | Starts its own servers with short limits and kills, stops or starves their game processes: a crash with players in it or while a game is built, a silent process, a slow build, a paused main server, `/api/health`, unhandled rejections, and the capacity variables. |
| `bun src/analyticsTest.ts` | The analytics store and the dated logs, without a server: the figures of a known stream of events, reopening, pruning, malformed events, the HTML page, 5,000 random events against a separate computation, two processes writing to one log file. |
| `bun src/nameFilterTest.ts` | The name filter: slurs caught through the usual dodges and by sound (phonetic spellings, Cyrillic and Greek, run-together words), ordinary names unchanged (also a set of at least 2,000 names and words in many languages and scripts in `tests/src/ordinaryNames.ts`, of which only the Spanish name Kike is caught), markup and invisible characters removed, the length kept. |
| `bun src/regionsTest.ts` | Starts its own servers (ports 19100 to 19199): the region list from `REGIONS`, pages of one region using another's API and game sockets, tokens shared through `IDENTITY_SECRET`, the build check that lets a newer client in, `GET /api/ping`, invalid region settings, and `rttMs` in the match log. |
| `bun src/cacheRulesCheck.ts [dir]` | Places every file of a built client (default `client/dist`) under the cache rules of `deploy/nginx.conf.template`: a file cached for a year must have a hash in its name (see `docs/DEPLOY.md`, "Caching"). |
| `bun test src/partyLink.test.ts` | The client's party helpers: codes, invite links, the rejoin rule, the matchmaking retries, reading a refused lobby. |
| `bun test src/frameStats.test.ts` | The client's frame-rate summary and its frame-rate cap. |
| `bun test src/smoothness.test.ts` | The averaged update gap (`UpdateGapAverage`), the automatic render resolution and its frame budget, the render-quality resolutions, the decoded-sound limit and the release of sounds a match did not use, and the sums of the `?perf=1` readout. |
| `bun test src/particlePool.test.ts` | Pooled effect sprites (a reused sprite keeps no mask, blend mode or skew), and which particles a hidden page does not start and which it drops when shown again. Replaces the camera and sprite modules with `mock.module`. |
| `bun test src/stickMath.test.ts` | The touch sticks' arithmetic: sizes, dead zones, the fire ring and the three fire modes, the facing hold, sides and roles, the resting ring, locked sticks. |
| `bun test src/throwPreview.test.ts` | The landing marker for throwables against a separate copy of the server's projectile step. |
| `bun test src/touchLayout.test.ts` | The phone HUD table resolved at common phone and tablet sizes, with insets, HUD sizes and swapped sides: nothing that takes touches overlaps, leaves the HUD box, is under 44 design pixels or reaches into a stick's free circle; then the phone rules of the compiled stylesheet (rotate prompt, no text selection in play, end screen, lobby, menu footer). |
| `bun test src/boot.test.ts` | Start-up progress by bytes, the boot manifest and its helpers from the build, retries and missing files, and the plain parts of the app bridge (`painted`, `boot`, `ready`). |
| `bun test src/appShell.test.ts` | The page's side of the iOS app: the `match` state, haptics and their limits, invites the app opens, the share address, the low-power frame cap, links that leave the game. |
| `bun test src/regionChoice.test.ts` | Choosing a region: measuring, ranking, the preference for a region with players, failover, the 24-hour memory, a pick by hand, an invite's region, the list rules and the order of the addresses asked for the server list. |
| `bun src/deployCheck.ts <url>` | Checks a running deployment from the outside, the pages' metadata and `/api/health` included (see `docs/DEPLOY.md`). |
| `bun src/uptimeCheck.ts <url>` | `/api/health` answers 200 and `/build.json` has a build id; run on a schedule (see `docs/DEPLOY.md`, "Uptime check"). |
| `bun src/tickLog.ts [--min-players N] [log]` | Not a test: sums up the tick lines of a saved server log, or of standard input without a file, per game and in total. |

`bun test src` runs every `*.test.ts` file at once. They load the client's modules without a browser; `particlePool.test.ts` is the only one that replaces modules (`mock.module`).

`networkTest` picks free ports. The other tests that start servers bind fixed ports on 127.0.0.1, each server its API port and the ports after it for its games: `partyTest` 18420 to about 18460 and, for its later sections, 19210 to about 19300, `wiringTest` 18500 to 18539, `supervisionTest` 18540 to 18579, `regionsTest` 19100 to 19199. They do not collide with a dev server on 8000 and 3000, but two copies of the same test, or another program on those ports, make them fail.

### The controller checks

`tests/src/aiTest.ts` checks the controller headless. Most checks play on the `village` map. Checks that stage one situation play on the small `lootTest` map (256 units square), which has no `ai` entry, and load `AiPlugin` themselves: `gunless`, `brawl`, `blocker`, `crowd`, `shadow`, `answer`, `botsight`, `duels` and parts of `loot` and `limits`. Each check runs in a child process of its own (`--check <name>`), so each gets a fresh server module with its own tuning, passed in the `TUNING` environment variable, and its own seeds. Game time runs on a virtual clock, so minutes of play take seconds. The `cost` check alone runs in real time, because the virtual clock under-reports the work. A "real player" in these checks is a player created with a stand-in socket object, so the game counts it as real. Bots and zombies are the controller's own. The run prints one line per result (and tables for some checks) and exits non-zero if any fails.

```
cd tests && bun src/aiTest.ts                 # every check
cd tests && bun src/aiTest.ts noise duels     # some of them
```

A name the file does not know is an error: `bun src/aiTest.ts nosuch` runs nothing, prints the unknown names and the list of valid ones, and exits with code 2.

Besides the players themselves, the checks read a few fields kept for them: `BotAgent.task`, `BotAgent.enemy`, `BotAgent.hitting` (the obstacle it is punching at this decision), `BotAgent.swingsHeld`, `ZombieAgent.state`, `ZombieAgent.anchor`, `AiPlugin.claimCount` (containers claimed) and `AiPlugin.stats`. Some checks also read, call or replace private members by name, for example `BotAgent._equip`, `AiPlugin._agents`, `AiPlugin._population` and `AiPlugin._hearShots`, so renaming one breaks the check that uses it.

| Check | What it proves |
| --- | --- |
| `start` | A lone real player gets a full match that starts within 15 seconds, and five real players get five fewer bots, with no name twice. |
| `idle` | Zombies are placed as planned and idle within their wander radius. |
| `chase` | A zombie chases and hits a player in sight, and gives up after losing it. |
| `noise` | A shot pulls in idle zombies within earshot, with the emote, and nobody beyond. |
| `doors` | A zombie inside a building hits a closed door open to get to a shot outside. |
| `zone` | Zombies trickle in from the edge out of sight, and idle ones follow the zone. |
| `buildings` | Bots enter and leave every building and nobody stays stuck. It runs with `enterBunkerChance` 1, so every bot that visits the church wants the bunker. |
| `match` | One idle real player plus bots and zombies play to a winner. It passes when the match is over with exactly one winner, alive and not a zombie, and players alive never counted a zombie. Everything else it only prints: the bot deaths by cause (bots, zombies, the gas, the real player), the participants alive every 30 seconds, the fist kills in the first 60 seconds, when the last bot died, whether the real player won, and bot time by task. |
| `gunless` | A bot without a gun ignores a far armed enemy and loots and heals, and backs off a near one. Hit by that enemy from beyond `fleeRange`, it backs away from them, starting while they are still beyond `fleeRange`. |
| `brawl` | Unarmed bots start fist fights only when they are brawlers. |
| `shadow` | A bot without a gun is not blinded by someone it leaves alone standing nearer, a hit is answered from beyond its sight range, and while still being shot it keeps backing away. |
| `answer` | A punch from a bot that was hitting something else is not answered. One from a real player, or from a bot fighting this one, is. |
| `botsight` | A bot notices another bot only at close range unless hit by it, and a real player at its full sight range. Once the hit is forgotten, a far bot it was fighting is left alone again. |
| `endgame` | In the last circle the bots spread over what is left of it instead of gathering on one point. |
| `crowd` | Bots do not crowd one crate: one bot at a time goes for it or punches it. The same four bots with the claims switched off, punching one crate side by side, still hurt nobody with their fists. A bot that dies on its way to a crate releases its claim. A bot never swings its fists while someone else is in reach of them. |
| `blocker` | A bot holding a loaded gun punches through a crate in its way without flipping weapons. Two weapon requests in one decision send only the first. A crate in its way that takes no damage is given up after at most `hitGiveUp` seconds plus one of punching, and an explosive barrel in its way is never punched. |
| `sight` | A bot outside a building notices someone inside only up close, or after being hit by them. With both in the open, the bot notices the same person farther away than `sightIntoBuildings`, and a zombie outside a building notices someone inside beyond the bots' limit: the rule is about roofs, and for bots only. |
| `loot` | Opening a door never picks up loot instead. A gun swap takes the gun meant and never holds a worse gun lying nearer, even for a moment. A bot with two empty guns takes another and does not go back for the gun it dropped, even once it has ammunition for that gun. |
| `errors` | An exception in one agent's decision, in the population step or in the hearing step is caught and counted, and the first is logged with its stack. The failing agent stands still, and every other agent due in the same pass still decides. The match still ends with a living winner. |
| `limits` | Sight checks per look for a participant and per look for loot are capped, and far bots do not use them up. A bot join the game refuses is made up for, and one that throws is tried at most once per fill interval while zombies still trickle in. The sight and walk checks reuse their points. |
| `duels` | Duels at 20 units with the same gun on both sides: an average human wins at least 60%, and the bot wins at least 4% and leaves the human at least 40 health down on average in the duels the human wins. The check plays the human: it reacts 0.25 seconds after the duel begins, aims at the bot's current position with a normally distributed error of 4 degrees, holds the trigger, reloads when empty, and stands still. |
| `closing` | An empty started match ends `closeWhenEmptyAfter` seconds after the last real player left, and an empty lobby is cleared and refills. |
| `cost` | Real time, 30 participants and 40 zombies (both reached): after the first five-second window of the game's own tick log (the start-up), the average of tick plus `ai` stays under a third of 25 ms, the worst tick plus the worst `ai` under 25 ms, and no tick goes over budget. It also checks that enough log windows were read. |

Environment variables it reads:

| Variable | Default | Effect |
| --- | --- | --- |
| `TUNING_EXTRA` | none | JSON tuning merged over each check's own, for trying other values, for example `TUNING_EXTRA='{"bots":{"healBelow":40}}'`. |
| `COST_SECONDS` | 120 | Length of the `cost` run in real seconds. |
| `DUELS` | 200 | Number of duels in `duels`. |
| `DUEL_GUN` | `ak47` | The gun both sides hold in `duels`. |
| `BUILDING_SEEDS` | `51,52,53,54` | Seeds of the matches in `buildings`. |
| `MATCH_SEEDS` | `61` | Seeds of the matches in `match`. |
| `MATCH_DEATHS` | unset | When set, `match` lists every death of a participant: when, who, by whom and with what. |
| `AI_DEBUG` | unset | When set, `zone` prints each idle zombie whose anchor is outside the zone, and `match` prints the zombie and bot counts and every bot's task, health and guns every 30 seconds of play. |

Each child writes a server config of its own to a temporary folder and points `SERVER_CONFIG` at it (the `village` map, solo, no match log), sets `NODE_ENV` to `production` and clears `MATCH_LOG`. `TUNING` set in the parent's environment is replaced by each check's own.

## Start-up

**The loading screen.** `client/index.html` begins with a loading screen written as inline HTML, CSS and one inline script (`#boot-screen`: the game's name, the bar `#boot-bar` and `#boot-fill`, `#boot-label`, a note line `#boot-note`, `#boot-retry`, the tip line `#boot-tip`, and the studio mark in `#boot-mark` and `#boot-intro`). It is black, in the system font, and is the first thing painted: the page's stylesheets load as preloads that turn into stylesheets when they arrive (`deferStylesheets` in `client/vite/plugins/boot-html.ts`, marked `data-boot-style`), so they do not hold the first paint, and the page waits for them before it shows the menu (`Boot.stylesReady`). `<html>` has the class `booting` until then. The inline script offers `window.__boot` (`set(fraction, label)`, `painted()`, `done()`, and `alive`, `fail`, `recover`, `onRetry`, `texts`, `paintedSent`, `postsBoot`, `taken`). Until the game's script takes over the bar (`taken`) it estimates progress itself while the entry scripts stream in. It shows the menu's tips (the build copies `marqueeTexts` from `ui.ts`, `readTips` in `boot-html.ts`), a slow note once the screen has been up 8 seconds and the bar has not moved for 4 (kept at least 3 seconds once shown), a stalled note with Retry when nothing has arrived for 20 seconds (60 until the game's scripts have run), and an offline note; it tries again by itself when the browser comes back online. The screen stays at least 0.6 seconds, its 250 ms fade included, and the menu takes taps from the start of the fade. It never gives way to a menu without a server: a server list that cannot be had shows a sentence and Retry (`Boot.waitForRetry` in `Game.start`).

**The studio mark** comes only from the private art overlay: `brand/studio-mark.svg` there (see `docs/ART.md`) is inlined into the built `index.html` by the build (`readStudioMark` and `fillLoader` in `boot-html.ts`); it is never a file of the build or of the repository, and a build without the overlay has no mark. On the web, on the very first visit (`boot-studio-mark-shown` in `localStorage`) and not inside an app shell (`platform` set in the run-time configuration), it plays as a 1.2-second intro before the bar shows (a tap shortens it; with reduced motion, a plain fade); otherwise a small mark sits at the bottom of the screen while it loads.

**Progress.** `client/src/scripts/utils/boot.ts` (`Boot`) is the one place that knows how far the start-up is. The build writes a boot manifest into the built `index.html` (`window.__BOOT_MANIFEST__`, `bootLoader` in `client/vite/plugins/boot-plugin.ts`): the size of every start-up file, that is the entry scripts and styles, the translation modules every visitor loads (the language list and English), the web fonts the menu draws with, each sprite sheet's frame-data module and images per mode and resolution, each sound file, and the content-hashed names of the menu music. Text files (`.js`, `.css`, `.json`, `.svg`, `.txt`, `.html`) are counted at their gzip size at level 1, what NGINX sends when it compresses on the fly, everything else at its size on disk. The page adds up what this device will fetch (its mode, its sound set, low or high resolution) and counts bytes as they stream in. Two steps that are not files, the server list and the graphics set-up, count 24,000 bytes each (`NOMINAL_BYTES`). A file the manifest does not list weighs nothing, and without a manifest (the development server) every file counts as one unit. Progress is kept in two groups: `menu` (page, styles, text, servers, graphics, fonts), which the loading screen shows, and `match` (`map`: the sprite sheets; `sounds`), which the Play button shows. A fraction shown never goes down. Each step is recorded as a performance mark (`boot:<name>`) and in `window.__bootTimes` (times and bytes); with `?perf=1` the page also prints them as a table.

**The order** (`Game.start` in `client/src/scripts/game.ts`): `Boot.init`, `startShellBoot`, the console, then the downloads a match needs start at once, for the default mode as a guess (`prefetchSpritesheets` in `utils/pixi.ts`, `SoundManager.prefetch`; two at a time and at low priority, `BACKGROUND_DOWNLOADS`), in parallel with everything after: translations, `InputManager`, `setUpUI`, the server list (repeated through the loading screen until it answers), the managers, then the renderer (`initPixi`), `finalizeUI` and the stylesheets together, the Play buttons unlocked, `Boot.menuReady` (the loading screen fades) and the app shell's `ready`. A wrong guess of the mode is corrected once the server has answered and its downloads are cancelled. The menu music (`MenuMusic` in `soundManager.ts`) is an audio element that streams `audio/atlases/menu_music-<hash>.mp3` and starts only once the match files are in.

**Ready** means the menu is usable: a server answered, the translations, the renderer and the styles are in. The sprite sheets and the sound file may still be arriving; only a match waits for them. A Play tap meanwhile, a leader's Start or a member's join in a party lobby shows "Getting ready N%" on the button (or "No connection · N%" offline, "Slow connection · N%" after 20 seconds without progress) and joins by itself when they are in. A download that keeps answering a permanent 4xx stops after 2 tries (`PERMANENT_ATTEMPTS`), a script module after 3 (`IMPORT_ATTEMPTS`); a match that cannot start in this page then says the game's files could not be loaded, and Play becomes Reload (`Boot.failMatch`). The downloaded image and sound bytes are let go once used (`Boot.take`).

## Mobile controls

- `InputManager.isMobile` (`client/src/scripts/managers/inputManager.ts`) is true when Pixi's `isMobile.any` detects a touch device and the `mb_controls_enabled` setting is on. `FORCE_MOBILE` in `utils/constants.ts` forces it for testing.
- Two floating sticks: the left one moves, the right one aims and attacks past a ring. The game's own code draws and reads them; there is no stick library (below). HUD buttons cover interact, reload, weapon slots, healing items, scopes, emotes, map pings, C4, the game menu and the map.
- On the wire a touch player sets `isMobile` and sends `mobile.moving` and `mobile.angle` instead of the four direction flags. The server reads whichever is present (`Player.update`), so both produce the same movement code path apart from the direction being analogue.
- A touch player (one whose Join packet sets `isMobile`) starts a match on the closer of the two views everyone holds, the 1x scope instead of the 2x (`Tuning.match.touchStartScope`, applied in `Game.activatePlayer`); a tap on the other scope slot switches.

**The sticks.** `client/src/scripts/utils/stickMath.ts` is their arithmetic, with no DOM and no game state: the base diameter from `mb_joystick_size` (90 to 180 CSS pixels, never more than 44% of the viewport height, `stickBaseSize`), the knob 0.47 and the travel 0.42 of it, a dead zone of 0.1 of the travel for walking and 0.08 for aiming, and the fire ring at `mb_fire_distance` of the travel (`STICK_LIMITS`). Firing (`AimFire`) has three modes: `ring` fires while the knob is at or beyond the ring; `release`, for guns that fire on release, shoots when the finger lifts with the knob beyond the ring; `throwable` starts the cook at the ring and throws when the finger lifts. A touch the system takes away fires nothing, except a cook already running, which is thrown because the wire cannot stop one. After the aim stick is let go the player keeps its aim for 0.5 seconds before facing the way it walks (`FacingHold`). While a throwable is held on the aim stick a marker shows where it lands on open ground (`utils/throwPreview.ts`, which follows the server's projectile step; walls, water and the thrower's own speed are not modelled). `client/src/scripts/utils/touchSticks.ts` (`TouchSticks`) handles the touches and draws: a touch that begins in the left half of the screen drives the left stick, in the right half the right one, and each stick follows its finger by touch identifier until it lifts. The touch zone `#touch-sticks` is a full-screen layer under the HUD, a child of `#game` outside `#game-ui`, so a touch that begins on a HUD control lands on the control and never starts a stick; the drawing is a second layer, `#touch-sticks-view`, above the HUD, that takes no touches. The base appears under the finger, or at its rest position with locked sticks (`mb_joystick_lock`, which then start only within one base diameter of it), and a faint ring marks each rest position while that stick is not held, never wider than the circle the HUD keeps free there. Positions are written as direct style values. `InputManager` wires the sticks to the input packet (`_initTouchSticks`, `_onStick`); an open emote or ping wheel takes a touch before a stick does. Leaving play cancels held sticks (`setInPlay(false)`), and out of play the zone is hidden, so canvas clicks work as before. Gyro aiming (`mb_gyro_angle`) and shake to reload stay, and their settings are hidden where the browser gives motion events only after asking (iOS, `motionWithoutPermission`).

**The phone HUD** is one table: `PHONE_HUD` in `client/src/scripts/utils/hudLayout.ts`, one row per element with the corner or edge it hangs from, its offsets and size in design pixels, whether it takes touches, its shape, and whether it changes sides with the left-handed setting. It is drawn for a HUD box of 750 by 357 design pixels (an 844 by 390 phone less its insets) and scaled by the viewport height. `resolveHud`, a pure function with no DOM, turns the table into rectangles for a viewport, its safe-area insets (each raised to at least 12 pixels, `MIN_INSET`), the HUD size and the left-handed setting. The scale (`hudScale`) is the viewport height over 390, kept within 0.68 and 1.3, times `mb_hud_size`, and never so large that the box gets smaller than the smallest box the table fits (`MIN_DESIGN_BOX`). The sticks are not in the scaled box and keep their physical size; only their rest positions come from the table, and a circle of 70 design pixels (`THUMB_RADIUS`) around each stays free of controls. `SPECTATING_HUD` places the spectate bar, and `HIDDEN_WHILE_SPECTATING` lists what hides then. `client/src/scripts/utils/touchHud.ts` (`TouchHud`) applies the result: inline `left`, `top`, `width`, `height` and `transform` on `#game-ui` and a rectangle on every element, plus the custom properties `--hud-scope`, `--hud-scope-gap`, `--hud-icon`, `--hud-icon-gap`, `--hud-chip` and `--hud-scale`. It lays the HUD out again on resize, on a turn of the phone, when the browser's bars show or hide, and when the safe-area insets change (a `ResizeObserver` on `#touch-inset-probe`: inside the iOS app the web view gets its insets after the page has loaded, with no resize event). A new phone HUD element is a row in the table and a placer in `touchHud.ts`, not a CSS position; `tests/src/touchLayout.test.ts` then checks it. A press adds the class `pressed` and announces a document event `game:haptic` with `tap`, or `select` for a weapon slot and a completed hold-to-drop (`bindPress`); holding a slot 0.7 seconds drops the item, with a ring filling round it (`startHold`). `updateUiScale` in `ui.ts` does nothing with touch controls, and the minimap uses `TouchHud.scale`.

**Classes on `<html>`.** Set by the client: `touch-device` (a phone or tablet) and `touch-controls` (the touch controls are in use) in `setUpMobile`; `in-play` while the player controls a character (`setInPlay`); `touch-swapped` (left-handed), `touch-spectating` and `touch-game-over` in `touchHud.ts`; `touch-big-map` while the big map is open on a phone (`mapManager.ts`); `booting` until the loading screen fades. Set by the iOS app before the page loads: `ios-app`. HUD elements under an open emote or ping wheel get `under-wheel`.

**The Mobile settings** (the Mobile tab, `mb_*` in `console/variables.ts`):

| Name | Default | Range | What it does |
| --- | --- | --- | --- |
| `mb_joystick_size` | 120 | 90 to 180, step 10 | Stick base diameter in CSS pixels, never above 44% of the viewport height (a stored value outside is clamped). |
| `mb_joystick_transparency` | 0.8 | 0.1 to 1 | How strongly the sticks and their resting rings are drawn. |
| `mb_fire_distance` | 0.5 | 0.35 to 0.8, step 0.05 | "Fire ring": where firing starts, as a share of the knob's travel. |
| `mb_hud_size` | 1 | 0.8 to 1.2, step 0.05 | "HUD size", on top of the scale that follows the screen height. |
| `mb_joystick_lock` | off | | Sticks start at their rest positions, on both sides. |
| `mb_switch_joysticks` | off | | "Left-handed: swap sides": the sticks change roles and the thumb clusters (consumables, weapons, C4, reload, interact) change sides. |
| `mb_left_joystick_color`, `mb_right_joystick_color` | `#FFFFFF` | | Stick colours. |
| `mb_haptics` | on | | Feedback the player feels (see "The iOS app"). |
| `mb_gyro_angle` | 0 | 0 to 45 | Tilt aiming; 0 is off. |
| `mb_shake_to_reload` | off | | With `mb_shake_count` (3), `mb_shake_force` (10) and `mb_shake_delay` (100). |
| `mb_high_res_textures`, `mb_antialias` | off | | Applied after a reload. |
| `mb_max_fps` | 60 | 0 for none | Frame-rate cap (see "Rendering on phones"). |
| `mb_render_quality` | `auto` | `auto`, `sharp`, `balanced`, `fast` | "Picture quality" (see "Rendering on phones"). |

The rest apply at once.

**The touch layer.** `setUpMobile` (`client/src/scripts/utils/mobile.ts`) runs only on a touch device. It puts `touch-device` and `touch-controls` on `<html>`, blocks pinch zoom, resumes the audio context when the page comes back (`visibilitychange`, `pageshow`, `focus`) and on the next tap, because the sound manager turns off the sound library's own pausing (`disableAutoPause`) and nothing else would resume it after a call or an app switch, and sets up haptics, the page going away and coming back, Low Power Mode, the match state for an app and invites an app opens (see "The iOS app"). The touch rules are in `client/src/scss/pages/client/touch.scss`, under `@media (any-pointer: coarse)` and one of those two classes, so a desktop browser matches none of them; the `ios-app` rules are keyed on that class alone. Small-screen layout outside the match (the menu footer in `splash.scss`, the party lobby's cards in `dialog.scss`) uses ordinary width and height queries, which a narrow desktop window matches too. The touch rules:

- The page is drawn edge to edge (`viewport-fit=cover` in `index.html`). The HUD (`#game-ui`) and the menu (`#splash-ui`) are kept inside the safe area through `--inset-top`, `--inset-right`, `--inset-bottom` and `--inset-left`, each `max(env(safe-area-inset-*, 0px), 12px)`; the HUD table reads the same values from `#touch-inset-probe`.
- Tap targets are at least 44 pixels (44 design pixels in the HUD table).
- In a match on a phone held upright, `#rotate-overlay` covers the game. It shows only while `<html>` has `in-play` (`setInPlay`: from joining until the end screen or leaving), so it never covers the end screen or spectating. The menu's own rotate notice uses the width-less-than-height test.
- A back gesture during a match does not leave the page: one extra history entry for the same address is kept while a match runs (`client/src/scripts/utils/backGuard.ts`).

**The page away and back** (`setUpPageLife` in `mobile.ts`). The page counts as away while it is hidden or the app is in the background (`lifecycle("background")`). Away, all sound pauses (`pauseAll`, so on a phone nothing is heard from a hidden page), the menu music stops and nothing is felt. Back, sound resumes; a match whose connection closed meanwhile, or that stays silent for 3 seconds (`SILENT_MATCH_MS`), is given up at once through the game's own "Connection lost" path (its socket counts as closed and the game's close handler runs with 1006); and a party lobby whose connection closed meanwhile is joined again the way a reload does. For the match, `Game.appAway` (set from the app's lifecycle call) feeds the same code as `visibilitychange` (see "Rendering on phones").

**Rendering on phones.** All of this is client-only; nothing on the wire changed.

- **Resolution.** With touch controls and `cv_renderer_res` on `auto`, the render resolution comes from `mb_render_quality` (`Game._touchResolution`, `qualityResolution` in `utils/frameStats.ts`), never above the screen's pixel ratio: `sharp` 2, `balanced` 1.5, `fast` 1. `auto` starts at 2 and steps down to 1.5, then 1.25 (`AutoResolution`) after 3 seconds in a row whose frames averaged more than 1.2 times the frame budget, with 2 seconds not judged after a step; it never steps back up while the page is open. The budget is a frame at 60 fps (`TARGET_FPS`), or at the frame-rate cap if that is lower, or the refreshes the cap lets through on a faster display (`frameBudgetMs`): at 60 fps a second averaging under about 50 fps is slow. A `cv_renderer_res` other than `auto` wins, and a new choice applies without a reload. `mb_max_fps` (default 60, `0` for none) caps the frame rate: `FrameGate` and `gateTicker` measure the display's refresh interval and let only every n-th refresh render, so a 120 Hz phone renders at 60. Pixi's own `maxFPS` is not used, because it drops refreshes on 60 Hz screens. Low-resolution sprite sheets are used whenever `mb_high_res_textures` is off, which is its default (see "Sprites").
- **Movement** is drawn over `Game.drawDt`, a running average of the gaps between update messages (`UpdateGapAverage`: each new gap weighs 0.1, a gap counts for at most 150 ms, the result is kept between 20 and 75 ms), starting from where the object is drawn, so one late message does not show as a stutter. Every object, the gas ring and parachutes included, uses it. `Game.serverDt`, the last gap itself, still drives the 100 ms input timer.
- **Culling.** Objects that stay in place (obstacles, buildings, loot, decals and death markers) are not drawn outside the view: each frame their containers' `culled` is set from their position and how far their drawing reaches (their bounds, measured again every 5 seconds, times √2, plus a quarter and 2 units) (`Game._cullOffScreen`). Nothing else should set `culled` on those containers. Things that move all the time are not culled: each change of state makes the renderer rebuild its list of what to draw.
- **Pooled sprites.** Particle and bullet-trail sprites are reused (`SpritePool` in `managers/particleManager.ts`, at most 256 kept per container); a sprite taken from the pool keeps no mask, blend mode or skew from its last use.
- **A hidden page.** While the page is hidden (or the app is away) updates still arrive but nothing is drawn, so no bullets, explosions, short particles (a lifetime of 5 seconds or less, `LASTING_PARTICLE_MS`) or one-off sounds are started (`Game._onVisibilityChange`, `ParticleManager.paused`, `SoundManager.quiet`). When it is shown again the bullets and short particles still under way are dropped (blood pools and ambient particles stay), and one-off sounds stay off until the first frame, so nothing plays out at once. The "match started" sound (`join_notification`, `SoundManager.heardWhileQuiet`) is the exception and plays on a hidden desktop tab; on a phone the page itself pauses all sound while away (above).
- **Decoded sound.** A sound is decoded the first time it plays. At the end of a match the decoded sounds it did not use are let go, and at any time the total is kept at or under 48 MB (`SoundManager.DECODED_SOUND_LIMIT`), letting go of the sounds used longest ago first and never one that is playing (`soundsOverLimit`, `soundsUnusedSince`). A sound let go is decoded again when it next plays, a moment late.
- **Without per-frame layout.** The minimap reads no computed style per frame, the HUD's bars scale with a transform, its pulses fade opacity layers, and values are written only when they change (`setStyle` and `setText` in `uiManager.ts` remember what they wrote, so other code must not write those properties of the health or adrenaline bar, item counts or slot outlines).

**Measuring.** With `pf_frame_stats` on, or the page opened with `?perf=1`, the client records a match (`PerfRecorder` in `utils/frameStats.ts`) and writes two lines at the bottom of the end screen and to the console. The first is as before: average fps, 1% low, worst frame, frame count, pauses left out, pixel ratio, render resolution, atlas and canvas size (`formatFrameSummary`). The second (`formatPerfDetails`) gives the time spent per update message and per rendered frame (average, 95th percentile and worst), the display objects and those drawn, particles and bullets (average and largest, sampled once a second), the decoded sound held (seconds and MB) and the JavaScript heap where the browser reports it. Leaving early writes them to the console only. With these on, `window.__perf` holds `{ summary(), recorder, game, ui, sound(), resolution() }` for measuring scripts. `pf_show_fps` remains the live counter. The work above was measured only in a desktop browser (headless Chrome) with its processor slowed four times and software graphics: there the frame rate did not change (the scene never fell below 60 fps, before or after), and what fell was the count of drawn objects and of decoded sound held. Culling cost a little processor time there. Nothing was measured on an iPhone, and what a phone's graphics chip gains from culling and a lower resolution is not known.

### The iOS app

The iOS app is a thin native shell around one web view that loads the game page from the server; no game code is in the app, and the shell is a separate private project, not in this repository. The page's side is `client/src/scripts/utils/nativeShell.ts` (the bridge, with the message table in its header comment), with `utils/mobile.ts` and `utils/haptics.ts`. Outside a shell `post` does nothing, so every call is safe in a browser.

Page to app, `window.webkit.messageHandlers.shell.postMessage(message)`:

| `type` | Fields | When |
| --- | --- | --- |
| `painted` | none | Two animation frames after the loading screen became visible. Sent by the inline script in `index.html`, before any module runs, and on every load of the document. |
| `boot` | `progress` (0 to 1), `label` | What the loading screen shows, from the first paint on, at most 10 a second, never repeated, never going down; the last one (1) at least 100 ms after the one before and before `ready`. Sent by the inline script (`window.__boot.postsBoot`); `startShellBoot` sends none of its own then. |
| `ready` | none | Two animation frames after the menu is usable. |
| `match` | `state`: `menu`, `lobby`, `playing`, `spectating`, `over` | Once right after `ready`, then on every change, never the same twice in a row (`MatchStateReporter`, `MatchStates`). Out of a match an open party lobby is `lobby`. While spectating, the end of the player watched gives `over`, and `spectating` comes back when the view moves on to another player. |
| `haptic` | `kind`: `tap`, `select`, `hit`, `hurt`, `kill`, `explosion`, `win` | See "Haptics" below. |
| `share` | `url`, `text` (`Brand.name`) | The party lobby's Share button. The invite on the page's own origin (`shellShareAddress`): path `/`, `?region=<id>` when there is one, `#<code>`. |
| `openExternal` | `url` (https) | A link that leaves the game. |

App to page, functions on `window.__shell`, each safe to call at any time (the inline script queues calls in `__shell.q` until `installShellApi` takes over; the last lifecycle and power state are replayed to a new listener, invites wait for one): `lifecycle("background" | "foreground")`, `openInvite({ region, code })` (`region` may be missing) and `power({ lowPower })`. What the page does:

- **Lifecycle**: the page away and back (see "The touch layer" above).
- **Power**: while Low Power Mode is on, `mb_max_fps` is set to 30 (`LOW_POWER_FPS`, `LowPowerCap`) without saving it; the player's own value waits in `localStorage` under `low_power_saved_fps` and comes back afterwards, also at the next start if the page closed meanwhile. A value the player changed meanwhile stays.
- **Invites** (`openInvite` in `mobile.ts`, registered once the page is ready): the values are checked as an invite link in the address is (`readInvite`: a code of 4 to 8 letters and digits, a region id or none). In a match or another party the page first asks in a dialog of its own (`#app-invite-question`) and leaves only if the player agrees; for the party the player is already in it does nothing. The invite's region is kept for the visit (`useInviteRegion`, no page load) and the code goes into the address fragment, which joins the lobby as a link does.

Run-time configuration a shell sets before the page loads (`window.__GAME_CONFIG__`, merged with `config.js`, the shell's values winning): `platform` (`ios`), `shellUpdate` (`reload`, the default: an outdated page reloads itself as on the web; `store`: the update screen asks the player to update the app and opens `updateUrl`) and, optionally, `regions`. A shell that loads the page from the server therefore gets a new client the same way a browser does.

Under `html.ios-app` (`touch.scss`, `setUpAppPage` in `mobile.ts`): nothing is selectable and nothing calls out outside text fields; the rotate prompts and the Fullscreen button never show; the footer row (build line, credits and legal links) moves into Settings, Mobile, About (`#app-about`); any https link out of the current document is sent as `openExternal` instead of replacing the game in the web view, and the Rules button opens through `openOutside`.

**Haptics** (`client/src/scripts/utils/haptics.ts`): HUD presses (`game:haptic`: `tap`, `select`), a hit landed by the player's bullet or melee swing on a player (`hit`), a hit taken (`hurt`), the player's own kill counters rising (`kill`, read from `#ui-kills` and `#ui-zombie-kills`), an explosion within twice its largest radius on the same layer (`explosion`), and the end screen of the player's own match (`win`, or `hurt` for a death; never for the end of a player watched). The moments of play are felt only in play. In the app each becomes a `haptic` message; in a browser that can vibrate (Android) a short vibration pattern (`VIBRATION_PATTERNS`); on a desktop nothing. Never with `mb_haptics` off and never while the page is away; at most 10 a second, 60 ms apart and 120 ms for the same kind (`HAPTICS_PER_SECOND`, `HAPTIC_GAP_MS`, `SAME_KIND_GAP_MS`).

**WebKit.** At load `soundManager.ts` asks for the `ambient` audio session (`navigator.audioSession.type`) where the browser has it, so the player's own music keeps playing and the silent switch is obeyed. The Fullscreen row of the game menu is removed where the page cannot go full screen (every iPhone and the app's web view; `canRequestFullscreen` in `utils/misc.ts`). The hidden password input beside the nickname field (it keeps password managers away from it) is out of the tab order. The page still uses the browser's own `alert`, `confirm` and `prompt` in a few places (settings import and reset, typing a party code, a mode mismatch); a web view shows these only when its app implements them, and the iOS app shows them as native alerts. The invite question above is a dialog of the page itself.

**The manifest** (`manifest.json`, written by `brand-plugin.ts`): `id` and `scope` `./`, `display` `fullscreen` with `display_override` `fullscreen`, `standalone`, `orientation` `landscape`, and a maskable 512-pixel icon. `apple-touch-icon.png` (180 pixels, opaque) and `icon-maskable-512.png` come from `client/vite/plugins/generate-brand-icons.ts`, run by hand; the outputs are committed. The Apple and mobile web-app meta tags are in `index.html`. There is no service worker.

## Party lobbies

A player opens a lobby on `GET /team` (a WebSocket on the main server, `server/src/server.ts`) and gets a 6-character code (`CustomTeam.newCode`, `server/src/team.ts`); friends join with the code from an invite link. When the leader starts, `CustomTeam` asks `GameManager.findGame(parties.teamMode, { unstarted: true, room })` for an unstarted game of the party mode with room for everyone (or a new one), makes one random key per member (128 bits, `newPartyKey`), sends the keys to the game (`GameContainer.admitParty`, `WorkerMessages.PartyPlaces`), and sends each member `Started` with that member's own `key`; each member then asks `/api/getGame?teamID=<code>` and connects to `/play?teamID=<code>&key=<key>`, and the game puts everyone with that code on one team. Every bot is a team of one and zombies have no team. Without a free slot the lobby gets `NoGame` and stays open. `PartyHooks` (`team.ts`) are called when a lobby is created and when a member joins by code; the primary turns them into analytics events.

**A party game** is an ordinary game of the party mode (`parties.teamMode`, squad on the shipped server) in a slot of its own: plain Play never gets one, and a party never gets a matchmaking game, so a party meets only bots, zombies and other parties. In a team game a socket with the party's code is let in only with an unused key that party's lobby issued, and each key once (the game process keeps them per code, `partyKeys` at the bottom of `gameManager.ts`); anything else gets HTTP 403 at the upgrade, so a stranger holding the code cannot enter through it, nor a member who was removed. In a solo game the code is ignored. Unused keys hold their places in the match (`Game.reservedPlaces`, see "Filling and closing"). A key a member was given is taken back when that member is removed from the lobby, and all unused keys are taken back when the lobby forgets its game (the game went idle, the party moved on, the lobby closed) while that game is still in its slot (`CustomTeam._forgetGame`). `/api/getGame?teamID=<code>` returns the party's game only while that game takes joins. A member whose page reloads in a match rejoins the lobby, gets a new key in `Started` (the old one is revoked) and is put back into the match on the party's team (see "Disconnects"); the page does this by itself.

**Readiness.** A page tells its lobby whether it has everything a match needs (`Loaded`, `{ loaded }`, sent by `reportLoaded` in `ui.ts` when that changes); a page that never says so counts as ready. When the leader starts (with force start on) and a member is still loading or away, the Start waits until all are ready, or `Tuning.parties.readyWait` seconds (20), whichever comes first, and the lobby's `Update` carries `waitMs`, the time left; members' cards show "Loading" or "Reconnecting" (`players[].loaded` false, `players[].away` true). The leader pressing Start again starts at once. A Start while the party's match has been started but has not begun starts nothing new (`CustomTeam._topUp`): only members here with no key (who joined the lobby after the start) get one, and the sender gets a new one if theirs was used and its socket has closed since; nobody else is sent `Started` again. For this the game processes report each key's socket opening and closing (`keyUse`, see "Processes and ports").

**Kept places.** A page that leaves a lobby on purpose closes its socket with 4100 (`LOBBY_LEAVE_CODE` in `common/src/typings.ts`; Bun gives the server no close reason, so the code carries it). Any other close counts as a lost page (`LeaveKind` `lost`). A lost leader, a lost last member, or any member lost while the leader's Start waits keeps the place for `Tuning.parties.keepPlaceFor` seconds (15), when the member has a verified anonymous id (`CustomTeam.memberLeft`); others are removed. The same player coming back with the same verified id gets the same place back, first in the list for a leader, even when the lobby is locked or full (`CustomTeam.awayMember`, `CustomTeam.reclaim`, in the `/team` route). A lobby with only kept places does not count against `maxCustomTeams` for its creator's address until someone is back (`lobbyPresence` in `server.ts`, from `CustomTeam.onPresence`). While a place is kept the server holds that player's anonymous id in memory only. Keys are random, held only in memory and never logged.

The route's limits, all per address (IPv4 whole, IPv6 by its /64, `addressKey` in `server/src/utils/serverHelpers.ts`): lobbies open at once (`maxCustomTeams`), lobby sockets in a window (`maxLobbyRequests`), and unknown codes asked for (20 a minute, with a cap over all addresses, shared with `/api/getGame?teamID=`, which answers 429 `rate_limited` past it), so codes cannot be guessed. A lobby holds at most `parties.maxSize` members (never more than the party mode's team size; `Parties` in `server/src/utils/config.ts`). On the socket: frames of at most 1 kB, more than 10 messages a second closes it with 1008, a malformed message is ignored. A page that rejoins its own lobby after a reload adds `rejoin=1` to the request; the route reads it into `LobbyRequest.rejoin` and does not call the `joined` hook for it, so a reload is not counted as an invite joined. Only the client's own `invited` flag on `/api/session` leaves them out. The full contract is in `docs/PROTOCOL.md`.

**Trying it locally.** `server/config.example.json`, which the server copies to `server/config.json` on its first start, has no `parties` key, so lobbies are off: `/team` answers 404 and the menu has no Play with friends. Add `"parties": { "teamMode": "squad", "maxSize": 4 }` to `server/config.json` (as in `deploy/server.config.json`) and restart the server.

**The client** (`client/src/scripts/ui.ts`, helpers in `client/src/scripts/utils/partyLink.ts`). The menu shows Play, then Play with friends (only when the region in use has `serverInfo.parties`), then the region line (only with more than one region, see "Regions in the client"), then Rules. Play with friends opens a lobby and copies the invite link, `<web address>/?region=<region id>#<code>` (`inviteLink`; the web address is `webUrl` in `config.js`). A page opened with a code in the fragment joins that lobby; the client accepts codes of 4 to 8 letters and digits (`PARTY_CODE_PATTERN`) in the fragment or typed in, and ignores any other fragment, such as launch data from Telegram. Once in a lobby it drops `?region` from the address and writes `#<code>` with `history.replaceState`, and remembers in `sessionStorage` that this tab wrote it (`rememberAddressParty`), so a reload rejoins with `rejoin=1` and is reported to `/api/session` as not invited (`addressParty`); the server does not count such a join as an invite joined (`LobbyRequest.rejoin`). A page whose own match files are still arriving shows "Getting ready N%" on the lobby's Start or Join button and reports `Loaded` once they are in (see "Start-up"); while the leader's Start waits, the lobby's status line counts the friends still loading and the seconds left (`showLobbyWait`), and the leader's button reads Start now. Leave closes the lobby socket with 4100. The leader's Start, or Play again, starts a match: a member not in play joins at once, a member still alive in a match is told and joins with Play again or with "Join the match" in the lobby, and a refused join (a `getGame` failure or a refused `/play`) returns to the lobby with a message. When the lobby route refuses, the client sends a plain GET to the same address and reads the status to choose its message (`lobbyRefusal`); without the same origin or the route's CORS headers it can only show a general one. Plain Play retries `getGame` three times, after 2, 4 and 6 seconds, while the answer is `no_game_available` (`MATCHMAKING_RETRY_DELAYS`), then says that all matches are full. The duo, squad and team buttons and the report button inherited from upstream are hidden but kept in the page.

## Analytics

First-party and anonymous: `server/src/analytics.ts`, SQLite through `bun:sqlite`, written only by the primary. Events are `session_start` (from `POST /api/session`, one per page load), `match_start` and `match_end` (sent by each game process, `MatchLogPlugin`), and `invite_created` and `invite_joined` (from `PartyHooks`). They carry the anonymous player id, the platform tag and numbers (`AnalyticsEvent`: build, invited, match id, rank, participants, length, won, party), never an address, a name or anything a player typed; `Analytics.record` drops anything else. Other code only calls `Analytics.record`; the queue is written in one transaction about once a second, so a crash can lose about a second of events. Every database call is guarded: an error is logged once and the server carries on. The tables are `events` (match and invite events, and a session start only when it is that id's first on that date), `players` (when and on which platform each id was first seen), `player_days` (the dates each id was seen on) and `daily` (the counters). A player who leaves a match and comes back to it within 10 seconds counts as one match with the result of the return (`rejoinGraceMs`, `MatchLogPlugin`), and a party member who died and stayed connected counts as a win (rank 1) when the team wins, while the match log line still says `died`, with the rank at death. Players, new players and day-1 returns are kept as daily counters as events are written, so the stats page (`/api/stats`, rendered by `Analytics.renderStatsPage`) reads counters only. What one day can add is bounded (`defaultAnalyticsLimits`, the session, identity and invite budgets in `server.ts`), and `Analytics.prune` deletes events, the per-date rows and the ids first seen before the retention period (`LOG_RETENTION_DAYS`, 90 by default) at start and every 24 hours, keeping only the daily counters; an id seen again after that counts as new. The stats page answers only to the stats password (`STATS_SECRET`, at least 20 characters, HTTP Basic), with a limit on wrong passwords per address and over all addresses (see `docs/PROTOCOL.md`). `ANALYTICS_DB` unset means nothing is recorded. An `invite_joined` is recorded for every join by code except a page rejoining its own lobby after a reload (`rejoin=1`).

**Adding an event.** Add its shape to the `AnalyticsEvent` union and a case to `validate` (the cleaning) and to `writeEvent` in `server/src/analytics.ts`, and to the stats report if it should show there. A game process sends it with `sendWorkerEvent` (`server/src/utils/serverHelpers.ts`); the primary records its own with `recordEvent` in `server/src/server.ts`, which is also where worker events arrive (`gameManager.onEvent`). Keep a daily budget for any event a client can cause, as the session and invite events have.

**Seeing it locally.** `ANALYTICS_DB=/tmp/analytics.db STATS_SECRET=<20 or more characters> bun dev`, then open `http://127.0.0.1:8000/api/stats` and sign in with any user name and that password (`/api/stats.json` for the JSON).

## Client settings and the console

All settings are console variables (`client/src/scripts/console/`), saved as one JSON blob. Persistent storage goes through one wrapper, `client/src/scripts/utils/storage.ts`: keys are namespaced with the brand slug, a failed write falls back to memory, and a shell can swap the backend. Keys listed in `StoreKeys` are the settings blob and the anonymous player token; the region choice (`region-choice`, see "Regions in the client") goes through the same wrapper. Two keys bypass it and use `localStorage` directly, without the brand prefix: `boot-studio-mark-shown` (the inline loading screen, before any script, see "Start-up") and `low_power_saved_fps` (the player's own frame cap while Low Power Mode lowers it, see "The iOS app"). The tab's own `sessionStorage` holds the party code the tab wrote into its address and an invite's region (`utils/partyLink.ts`).

The in-game console can also drive the player: `+up`, `-up`, `+attack`, `-attack` and so on hold or release an input. `handleInputEvent` ignores untrusted (scripted) DOM events, so automated tests have to use real input events or the console (`GameConsole.handleQuery`).

## Branding

`common/src/brand.ts` is the only place the game's name, description, repository URL, colours and community links are defined. TypeScript imports `Brand` directly; `translations-plugin.ts` replaces the upstream name in translation strings as they are loaded, so the 27 language files stay mergeable with upstream. To rename the game, edit `brand.ts`.

Four settings are not decided yet and are empty there, each with a comment naming it; `unfilledBrandSettings` lists them and every build prints them:

| Setting | Field | Used for | While empty |
| --- | --- | --- | --- |
| `POSITIONING_LINE` | `positioningLine` | The description of every page and of the share preview, and the opening line of the credits page's "About". | `description` is used (`pageDescription`), and the credits page has no such line. |
| `DOMAIN` | `domain` | The canonical link of every page, and the one host whose pages may be indexed. | No canonical link, and no deployment can be indexed. |
| `DISCORD_URL` | `links.discord` | The Discord button on the main menu. | The button is hidden, unless `config.js` sets `discordUrl` (an `https` address), which wins when it is set. |
| `CONTACT` | `contact` | The contact sentence of the privacy and terms pages. | Those pages say a contact address will be published before the public launch. |

The other entries of `Brand.links` work the same way: a link left empty is not rendered.

**The pages.** `client/index.html` is the game; `news/`, `rules/`, `privacy/`, `terms/` and `credits/` are Vite entries of their own (`client/vite/vite.common.ts`). `brand-plugin.ts` fills them at build time:

- It replaces the `%BRAND_…%` and `%UPSTREAM_…%` placeholders in every page, HTML-escaped, plus two built from escaped parts, `%BRAND_CONTACT_SENTENCE%` and `%BRAND_POSITIONING_PARAGRAPH%`. An unknown placeholder fails the build.
- It writes each page's description and share-preview tags (`og:*`, `twitter:*`, a large image card with `img/brand/share.png`, 1200 by 630). Their addresses start with the token `__PUBLIC_URL__` (`PUBLIC_URL_TOKEN`), which the deployment replaces with its public address when it starts, so one build serves any host. The canonical link is written only when `DOMAIN` is set.
- Every page carries `<meta name="robots" content="noindex">` (`ROBOTS_NOINDEX_TAG`). The build writes `release-host.txt` at the root of the client (`RELEASE_HOST_FILE`, `releaseHostFile`): `DOMAIN` as a bare lower-case host (`releaseHost` in `brand.ts`: no scheme, port, path or trailing dot) and a newline, or nothing while it is empty. At start, `deploy/prepare-client.sh` removes the tag only when the host of `PUBLIC_URL` equals that line, so test deployments and forks are never indexed.
- It generates `manifest.json` (see "Mobile controls").

`build-info-plugin.ts` loads `config.js` in every page by a path relative to the page, so `/privacy/` loads the one file at the root, and replaces `%BUILD_SOURCE_SENTENCE%` with a link to the source at the commit the build was made from (or, when the commit is not known, to the repository). `client/vite/plugins/generate-page-images.ts`, run by hand from `client/`, writes `public/img/brand/share.png` (the share picture, from the repository's own sprites and with no text), `public/favicon.ico` and `public/img/backgrounds/menu.jpg` (the menu's picture, for now a plain fill of the menu's background colour); the outputs are committed.

## Upstream infrastructure

Everything in upstream's client or server that pointed at upstream's servers, apps or community, and what became of it:

**Removed or repointed**

- Region table with `*.suroi.io` hosts and WebSocket patterns: gone. Regions and game addresses come from the API.
- `POST https://api.suroi.io/acknowledgeWarning`: now `VITE_MODERATION_API_URL` if set, otherwise the dialog just closes.
- Native app links (`assetlinks.json`, `apple-app-site-association.json`, both Smart App Banner tags): deleted. They would have made our domain vouch for upstream's apps.
- Title, meta tags, manifest, logos, favicons, menu backgrounds, splash text: from `Brand`.
- Wiki, donation, Discord, QQ, Reddit, Bluesky, Instagram, YouTube and GitHub buttons, the partner portal list, the featured creators: removed. A social button is rendered only for a non-empty entry in `Brand.links`.
- News posts, changelog page, rules and privacy pages: replaced with our own text, and terms and credits pages added (see "Branding"). The building editor is not shipped in production builds.
- Source maps: off unless `SOURCEMAP=true`.

**Still present, by decision**

- The in-game credits entry (splash, bottom right) names Suroi and links to upstream and to our repository, as GPL-3.0 requires. `LICENSE.txt` and both `credits.txt` files ship with the client.
- Sprite and definition ids `suroi_logo`, `suroi_general_chat`, `bdg_suroi_logo` (and the role skin `hasanger`): kept, because an id is a sprite frame name and its position in a list is what goes on the wire. Their images and display names are ours.
- Class and file names `SuroiSprite`, `SuroiByteStream`, `suroiByteStream.ts` and the `@suroi/*` workspace names: renaming them would make every upstream merge conflict. They are minified out of production bundles.
- The moderation hooks to an external API (`Config.apiServer`: IP check, punishments, access log, reports): off unless configured.

## Licence

The repository is GPL-3.0 (`LICENSE`). Art and audio credits are in the two `credits.txt` files. This fork keeps all of them, stays public, and shows an in-game credits entry naming Suroi and linking to this repository.
