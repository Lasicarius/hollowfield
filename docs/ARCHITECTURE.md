# Architecture

Written from the code of upstream Suroi at commit `0d755f36c` (v0.30.5, 1 Nov 2026), then updated for what this fork changed. Where the fork differs from upstream the text says so. Where a file is named, the function or symbol to search for is named with it, because line numbers drift.

Related documents: `docs/PROTOCOL.md` (wire protocol, HTTP API, handshake), `docs/ART.md` and `docs/ASSET_MAP.csv` (sprites and the art overlay), `docs/DEPLOY.md` (running it on a server).

## What an audit of upstream found

Checked against the code at the fork point. These common assumptions about upstream held: top-level layout (`client/`, `common/`, `server/`, `tests/`), Bun tooling, `protocolVersion` 77 (upstream, this fork is at 1002, `GameConstants.protocolVersion` in `common/src/constants.ts`), `tps` 40, the `Layer` enum with `Basement` and `Upstairs`, one input packet for desktop and touch, and the `maps` object with `onGenerate`, `places`, `spawn: { mode: "fixed" }`, the `infection` and `hunted` entries and the bot-creating plugin in `gunsTest`.

These did not hold, or need a qualifier:

1. **`bun dev` does not work with Node 20 on PATH.** The client's dev script ran `vite` under Node. The Vite config imports `common/`, which pulls in pixi.js, which reads the global `navigator` (Node 21+ only). Fixed in this fork: the dev script is `bunx --bun vite`, as the production build already was.
2. **The wiki's self-hosting page is stale.** It describes pnpm, Node and a `server/src/config.ts` that no longer exist, and its NGINX sample proxies one `/play` location to port 8000. Today every game is its own process on its own port (see "Processes and ports"), so that config cannot route a join. `docs/DEPLOY.md` has a config that matches the code.
3. **Upstream's client does not get the game server address from the API.** `/api/getGame` returned only `{ success, gameID, mode }`. The client built the WebSocket URL from a pattern in its own compiled config, and the region list was compiled in as well. Fixed in this fork: both come from the API.
4. **Upstream's protocol check runs after the whole join packet is decoded.** A client with a different join layout could fail inside the decoder, never reach the check, and be dropped five seconds later with "JoinPacket not received". Fixed in this fork: the join packet starts with a frozen version prefix that is checked first.
5. **Upstream's version mismatch has no reason code and no update screen.** The server closed the socket with code 1000 and the text `Invalid game version (expected X, was Y)`; the client matched that text, called `alert()` and reloaded. Fixed in this fork: close codes and an update screen.
6. **There are no ad or analytics scripts to remove.** `client/index.html` loads one script, the game. What does point at upstream is listed under "Upstream infrastructure".
7. **Bots have no AI.** The `gunsTest` plugin creates socketless players and parks them in a row holding guns. The only moving bots are in `tests/src/stressTest.ts`, which opens real WebSockets and sends random input. This fork adds the rules and the path finding for server-controlled players (see "Server-controlled players" and "Path finding").
8. **Keyboard and touch are not treated identically.** Movement is. Firing is not: the server repeats single-fire guns and melee attacks for a player who joined with the touch flag, and that flag is the client's own claim. See "One input contract" in `docs/PROTOCOL.md`.
9. **Some gun audio has unclear provenance.** `client/public/audio/credits.txt` credits "Other gun sound effects" and two MG36 sounds to a third-party sound pack made for another game. This project uses nothing taken from other games, so these need replacing or clearing before launch. They are still in place.
10. **Upstream ships a packet bug that team modes can trigger.** `KillPacket` writes a byte that its decoder skips when a self-downed player bleeds out, which misaligns that tick's message for every client. Solo is not affected. Details under "Hazards" in `docs/PROTOCOL.md`.

## Repository layout

| Path | What it is |
| --- | --- |
| `common/src/` | Everything both sides must agree on: constants, definitions, packets, byte stream, hitboxes, math. No DOM, no Bun APIs. |
| `server/src/` | Bun HTTP + WebSocket server, game simulation, map generation, loot tables, plugins. |
| `server/config.json` | Local server config, created from `config.example.json` on first run, validated by `config.schema.json`. Git-ignored. |
| `client/` | Vite + TypeScript + PixiJS 8 client. `index.html` is the whole menu and HUD; `src/scripts/` is the game. |
| `client/public/img/game/` | About 1,800 SVG sprites and the spritesheet manifests. |
| `client/vite/plugins/` | Build plugins: image spritesheets, audio spritesheets, translations, news posts. |
| `server/src/ai/` | Server-controlled players: creating and removing bots and zombies (`participants.ts`), bot nicknames (`names.ts`), path finding and walking (`nav/`). Added by this fork. |
| `server/src/data/tuning.ts` | Every tunable number of a village match, overridable when the server starts (see "Tuning"). Added by this fork. |
| `tests/src/` | Definition and SVG validators, math unit tests, WebSocket stress test, and this fork's network and headless game tests (see "Tests added by this fork"). |

Workspaces are `@suroi/client`, `@suroi/common`, `@suroi/server`, `@suroi/tests` (root `package.json`). `@common/*` is a path alias to `common/src/*` in every workspace.

Commands (root `package.json`): `bun dev` (client on :3000 and server on :8000 with hot reload), `bun build:client` (to `client/dist`), `bun start` (server), `bun validateDefinitions`, `bun validateSvgs`, `bun lint:check`, `bun assetMap` (regenerates `docs/ASSET_MAP.csv`). CI (`.github/workflows/ci.yml`) runs install, client build, `tsc --noEmit` for server and tests, both validators and the linter.

The tests this fork added, and how to run each, are listed under "Tests added by this fork".

## Processes and ports

`server/src/server.ts` is the entry point. It uses `node:cluster`:

- The **primary process** is the HTTP API (the "main server") on `Config.port` (8000). It owns the `GameManager` (`server/src/gameManager.ts`), which forks one worker per game slot, up to `Config.maxGames`.
- Each **worker process** is one game. The bottom of `gameManager.ts` (`if (!Cluster.isPrimary)`) creates a `Game` and a second `Bun.serve` on `Config.port + gameID + 1` (8001, 8002, ...) with a single route, `/play`, that upgrades to a WebSocket.
- Workers report `{ aliveCount, realPlayerCount, allowJoin, over, startedTime }` (`GameData` in `gameManager.ts`) to the primary with `process.send` (`Game.updateGameData`). The primary sends `WorkerMessages` (new game, map change, team mode change, map scale) back.

A finished game's worker is reused: `GameManager.newGame(id)` sends `WorkerMessages.NewGame` and the worker builds a fresh `Game`.

### HTTP API (primary process)

| Route | Returns |
| --- | --- |
| `GET /api/serverInfo` | The protocol version and client build the server accepts, its region and the region list, plus `playerCount` (real players only, `GameManager.playerCount`), team mode and game mode with their switch times. |
| `GET /api/getGame` | A joinable game: `gameID`, `mode`, the game's WebSocket `address`, `region`. `GameManager.findGame` (`server/src/gameManager.ts`) picks a random game with `allowJoin` true and an alive count (participants: real players and bots, never zombies) below `Config.maxPlayersPerGame`, otherwise it creates a new one. Refuses a client that states an incompatible protocol or build with `reason: "update_required"`. |
| `POST /api/identity` | A signed anonymous player token. |
| `GET /team` (WebSocket) | Custom team lobby for duos and squads. JSON messages (`CustomTeamMessage` in `common/src/typings.ts`), handled by `CustomTeam` in `server/src/team.ts`. Refused in solo mode. |

Fields and semantics are specified in `docs/PROTOCOL.md`. Every route goes through one wrapper (`api` in `server.ts`) that applies the origin allow-list and CORS headers. Upstream answered every origin with `Access-Control-Allow-Origin: *` and checked no `Origin` header anywhere; this fork checks it on the API and on both WebSocket upgrades when `allowedOrigins` is set.

### Network settings

`Config` itself is built in `server/src/utils/config.ts` (from `config.json`, `SERVER_CONFIG`, `SERVER_HOSTNAME`, `SERVER_PORT` and `SERVER_MAP`), and its keys are typed in `server/src/utils/config.d.ts`. `server/src/utils/net.ts` resolves the rest of how clients reach the server. Each value comes from an environment variable, then `config.json`, then a local default.

| Setting | Environment | Config key | Purpose |
| --- | --- | --- | --- |
| Public API URL | `PUBLIC_URL` | `publicUrl` | Listed as this region's `apiUrl`. |
| Game address template | `GAME_ADDRESS` | `gameAddress` | What `getGame` returns; `<port>`, `<gameID>` or `<slot>` is filled in. |
| Region | `REGION_ID`, `REGION_NAME` | `region`, `regions` | This server's region and the others clients may pick. |
| Allowed origins | `ALLOWED_ORIGINS` | `allowedOrigins` | Allow-list with `*` wildcards; may hold native-shell origins. |
| Expected client build | `CLIENT_BUILD_ID`, `ENFORCE_CLIENT_BUILD` | `clientBuild` | Normally read from `client/dist/build.json`, re-read when it changes. |
| Identity secret | `IDENTITY_SECRET` | `identitySecret` | Signs player tokens; auto-generated into `server/identity.secret` if unset. |
| Match log | `MATCH_LOG` | `matchLog` | JSON-lines file of results. |
| Listen address | `SERVER_HOSTNAME`, `SERVER_PORT` | `hostname`, `port` | Where the processes bind. Read in `config.ts`. |
| Config file | `SERVER_CONFIG` | | Load another file instead of `server/config.json`. Read in `config.ts`. |
| Map | `SERVER_MAP` | `map` | Which map runs, for example `normal` or `singleBuilding:barn` (see "Modes and maps"). Read in `config.ts`. |
| Tuning | `TUNING` | `tuning` | Overrides for `server/src/data/tuning.ts`, as JSON. Read in `tuning.ts` (see "Tuning"). |

The origin check is `isOriginAllowed` in `net.ts`. It is called by the `api` wrapper and the `/team` route in `server/src/server.ts` and by the `/play` upgrade in `server/src/gameManager.ts`. Player tokens are issued by `issuePlayerToken` (served by `POST /api/identity`) and checked by `verifyPlayerToken` (called in `Game.activatePlayer`), both in `net.ts`.

## How a match starts

1. The primary creates game 0 at boot (`gameManager.newGame(0)`); its worker sets `allowJoin: true`.
2. A player connects and sends a join packet (next section). `Game.activatePlayer` adds them to `livingPlayers`. Bots and zombies join the same way without a socket (see "Server-controlled players").
3. The start countdown begins when `Game.canStart` is true: the participants alive (`Game.aliveCount`: real players and bots, never zombies, or teams in team modes) reach `Config.minTeamsToStart` (default 2), and at least one real player is alive (`Game.hasLivingRealPlayer`). Bots alone therefore never start a match. The countdown lasts 3 seconds. When it runs out the match starts only if a real player is still alive: `_started = true`, `startedTime` is set, and the gas leaves its inactive stage (`Gas.advanceGasStage` in `server/src/gas.ts`, stages from the map's `gas.stages` or from `server/src/data/gasStages.ts`). If no real player is alive then, the countdown simply ends, and the next join that finds `canStart` true begins a new one. Participants dying during the countdown do not stop it. A player leaving or removed before the start cancels it when `canStart` becomes false (in team modes, when fewer than two participants are alive).
4. Joining closes `spawnWindow` seconds after the game starts, minus 3. `spawnWindow` is 84 by default (the constant `GAME_SPAWN_WINDOW` in `server/src/data/gasStages.ts`), a map's `gameSpawnWindow` overrides it, and the village's `onGenerate` sets it to `Tuning.village.joinWindow` (25). `GameManager.findGame` then routes new players to another slot.
5. Each tick checks the win condition: one participant (or one team) left and at least 5 seconds since the start. Zombies still walking about are skipped and win nothing. Winners get a `GameOver` packet, the game reports `over: true`, and one second later every socket is closed with "Game ended".
6. A started match in which no real player has been connected, playing or watching, for `Tuning.match.closeWhenEmptyAfter` seconds (15) is closed instead (`Game.tick`): it logs `No real player left: closing the match`, emits `game_end`, reports `over: true` and stops ticking. A match that has not started is never closed this way.

A full gas schedule is 6 minutes 30 seconds with the default stages, and 4 minutes 54 seconds on the village (`Tuning.village.gas`).

## How the client finds a game server

The client is built once and runs in several shells (browser, Telegram webview, later native wrappers), so it never derives an address from `window.location`. `client/src/scripts/config.ts` resolves one URL, the API base: `window.__GAME_CONFIG__.apiUrl` (set by `config.js`, an uncached file beside `index.html` that a deployment can replace, or by a native shell), else the build-time `VITE_API_URL`, else `http://127.0.0.1:8000` in development builds.

1. On load, `fetchServerData` (`client/src/scripts/ui.ts`) calls `GET {apiUrl}/api/serverInfo`. The answer carries the versions the server accepts and the region list. If the client's protocol or build is not acceptable, the update screen is shown and nothing else happens.
2. It then asks each other region's API for its player count and mode.
3. Pressing Play runs `joinGame`: `GET {region.apiUrl}/api/getGame` with the client's protocol, build and platform. The answer contains the game's WebSocket address, or `update_required`.
4. `Game.connect("{address}/play?{params}")` (`client/src/scripts/game.ts`) opens the WebSocket and sends the `JoinPacket` from its open handler in the same file. Close codes are handled in its close handler. Query parameters are `teamID`, `autoFill`, `role`, `password`, `nameColor`, `lobbyClearing`, `weaponPreset`.
5. If the mode in the reply differs from the mode the page loaded with, the client alerts and reloads, because sprites are loaded per mode.

Upstream compiled the region table, each region's API address and a WebSocket address pattern into the client.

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
- A refused or finished connection is closed with a code from `DisconnectCode` (`common/src/handshake.ts`): 4001 protocol mismatch, 4002 outdated build, 4003 join timeout, 4004 rejected by a plugin, 4010 game ended, 4011 game killed. The client acts on the code; the text is for people.
- The server logs each join with the platform tag, input type, build id and anonymous id, and `MatchLogPlugin` (`server/src/plugins/matchLogPlugin.ts`, always loaded) appends each real player's result to the match log.
- New players are invulnerable for 5 seconds.

The compatibility rule is `checkVersion` in `common/src/handshake.ts`. It is called from `Game.activatePlayer` (join), from the `/api/getGame` handler in `server/src/server.ts` and from the client's update screen. The server's own versions come from `versionInfo` in `server/src/utils/net.ts`.

Client-side pieces: `utils/updateScreen.ts` (what an outdated client does), `utils/identity.ts` (fetches and keeps the player token), `vite/plugins/build-info-plugin.ts` (build id, `build.json`, loading `config.js`). The full sequence and every field are in `docs/PROTOCOL.md`.

## Update loop

`Game.tick` (`server/src/game.ts`) runs every `1000 / tps` ms, 25 ms at the default 40 TPS, rescheduling itself with `setTimeout` and subtracting the time the tick took. Order within a tick: timeouts, airdrops, loot, parachutes, projectiles, synced particles, bullets, deferred bullet damage, explosions, gas, `player.update()` for every living player (zombies included), serialization of dirty objects, `player.secondUpdate()` for every connected player (visibility plus the update packet, skipped for players without a socket), cleanup, the empty-match check, win check, and last the `game_tick` plugin event, which is timed on its own. The tick rate is `GameConstants.tps` in `common/src/constants.ts` (40), and the `tps` key in `config.json` overrides it (`Game.idealDt` in `game.ts`).

- **Dirty tracking.** Objects mark themselves fully or partially dirty. Each dirty object is serialized once per tick and the bytes are reused for every player that can see it.
- **Visibility.** Each player has a square "screen" hitbox sized by scope zoom. The set of visible objects is recomputed every ninth tick, or sooner when something is created or destroyed (`ticksSinceLastUpdate > 8`, `game.updateObjects`, `player.updateObjects`).
- **Send rate.** One WebSocket message per player per tick: the update packet, plus any queued packets (kills, pickups, game over) in the same message.
- **Tick timing.** Every 200 ticks (5 seconds) the game logs `ms/tick: <average> ± <deviation> | max <worst> | ai <average> max <worst> | over 25 ms budget: <n>/200 | Load: <percent>% | players: <n>` to stdout. The first figures are the tick proper. `ai` is the time spent after it in `game_tick` plugin handlers (`Game._pluginTimes`), which is where server-controlled players are driven. A tick counts as over budget when the two together exceed `idealDt`, and Load is the sum of both averages over `idealDt`. `players` is `connectedPlayers.size`, bots and zombies included. These are times to compute a tick, not the gap between ticks.

Client side, `Game.render` (`client/src/scripts/game.ts`) runs on the Pixi ticker and interpolates between the last two server updates. Input is not sampled there: `InputManager.update()` runs from `Game.tick`, once after each update packet is processed, and sends an input packet when the input changed or about 100 ms have passed. An input held for less than one server tick (25 ms) can therefore be missed, which matters to automated tests: a scripted click that presses and releases in the same instant does not fire.

### Disconnects

`Game.removePlayer` handles every socket close. Unless the map's spawn mode is `fixed` (the test `mapDef.spawn?.mode !== "fixed"`, true for maps with no spawn rule and for the village's `edge` rule), a living player who disconnects dies at once. If another player damaged them within `combatLogTimeoutMs` (12 seconds), that player gets the kill; otherwise the death is attributed to "Disconnect". There is no grace period and no way back into the match. Bots and zombies have no socket to close. They are taken out by `Game.removeAiPlayer` (see "Server-controlled players").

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
- **Loading.** `loadSpritesheets` (`client/src/scripts/utils/pixi.ts`) imports the sheet for the server's current mode, low-res when the GPU's max texture size is under 4096. `SuroiSprite.getTexture` falls back to `_missing_texture` and logs a warning.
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
  - `spawn: { mode: "edge", inner, outer, spacing }` (`EdgeSpawnOptions`). Read in `Game.addPlayer` (`case "edge"`), which calls `GameMap.getEdgeSpawnPosition`: a random point in a band from `inner` to `outer` units in from the land's edge (where the beach ends), on dry land (`GameMap.isInWater`), outside the gas, clear of every building and obstacle, and at least `spacing` from every living player, zombies included. The spacing is lowered by a tenth every 40 tries, and after 400 tries the first clear point found is used. A map's `spawn` applies when `Config.spawn` is absent or `{ mode: "default" }`. Any other `Config.spawn` wins.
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

Shipped plugins: `juggernautPlugin`, `placeObjectPlugin`, `speedTogglePlugin`, `teleportPlugin`, `weaponSwapPlugin`, loaded when named in `Config.plugins`, and this fork's `matchLogPlugin`, which every game loads. `Navigation` (see "Path finding") loads a small plugin of its own in code to follow obstacle changes.

`game_tick` handlers run at the end of every tick, after the win check. Their time is measured apart from the tick and logged as `ai` (see "Update loop").

## Server-controlled players

Bots and zombies are `Player` objects without a socket. They move, collide, fight, open doors and are drawn exactly like real players. They are driven by a server-side controller through `player.processInputs()`, the same path a network input takes. Nothing in the server creates them on its own yet: today only the tests call the functions below. Both are for solo mode only. In team modes the functions refuse, with one warning per game, and team modes are otherwise unchanged.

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

Both spawn functions return `undefined` in a team mode, when the game is over, or when a plugin or the join refuses the player. Both join with `isMobile` set, so the player walks with `mobile: { moving, angle }` in any direction and a held attack repeats (see "One input contract" in `docs/PROTOCOL.md`), with the server's own client build id (or `bot` when it knows none), no emotes and invulnerability switched off at once. The join is logged with `[bot]` or `[zombie]` in place of the platform.

`Game.removeAiPlayer` takes a player without a socket out of the game for good: out of every player set and the grid, its id sent in the deleted players list. Nobody is credited, whoever hit it last. A living zombie, or a bot nothing has happened to yet (`Player.canDespawn`), disappears at once. Any other living bot dies as a `Disconnect` (a kill-feed line, no attacker) and is removed on the next tick. `player_disconnect` fires once for each. Whoever was watching a removed bot moves on to its killer if that is still in play, otherwise to a random participant. Dead bots and zombies need no call: `Player.die` schedules their removal for the tick after the death, after that tick's kill packet has named them. The socketless dummies of the `gunsTest` and debug maps are removed the same way.

### The rules, and where each is enforced

| Rule | Where |
| --- | --- |
| Players alive counts participants only. The alive count on the wire, the start and win checks, placement and `findGame`'s capacity check all use it. | `Game.aliveCount` (`livingPlayers` minus `livingZombies`) |
| `/api/serverInfo`'s `playerCount`, and the player count that picks a map scale, count real players connected, playing or watching. | `Game.realPlayerCount`, reported as `GameData.realPlayerCount`, summed by `GameManager.playerCount` |
| The countdown starts only with enough participants and a living real player, and the match starts only if a real player is still alive when it runs out. | `Game.canStart`, `Game.hasLivingRealPlayer`, the start timer in `Game.activatePlayer` |
| The last participant standing wins. Zombies are left out of the check and are not stopped or told anything. | win check in `Game.tick` |
| A started match with no real player connected for `Tuning.match.closeWhenEmptyAfter` seconds is closed. | `Game.tick` |
| Killing a zombie adds to the killer's `zombieKills`, never to `kills`, the weapon's kill count (its streak) or on-kill effects. | `Player.die`, `Player.piercingDamage` |
| A zombie's kills give it no credit. The victim's death is announced with the zombie as attacker, and `killedBy` stays unset, so the victim never spectates it. | `Player.die` |
| A zombie's death sends no kill packet, drops no loot and leaves no death marker. | `Player.die` |
| A zombie is never kill leader. | `Game.updateKillLeader`, `Game.findNewKillLeader` |
| Zombies are never spectated. | `Game.activatePlayer` keeps them out of `Game.spectatablePlayers` |
| Zombies take no damage from other zombies, and none from the gas while `Tuning.zombies.gasImmune` is on (this covers synced-particle health drain, which uses the gas source too). | `Player.piercingDamage` |
| Zombies never pick up loot. Doors still answer them, to melee hits and to Interact. | the Loot and Interact actions in `Player.processInputs` |
| A zombie's maximum health is `Player.baseMaxHealth`, which `updateAndApplyModifiers` scales like the default health. | `Player.updateAndApplyModifiers` |
| The GameOver packet sends rank 1 only to a winner, and a non-winner gets at least 2. The match log's `rank` is not raised, so it can be 1 for a player who died or left. | `Player.sendGameOverPacket`, `MatchLogPlugin` |
| Players without a socket build no update packet. Their `visibleObjects` and `screenHitbox` are therefore not kept up to date, so nothing should read them for a bot's or zombie's view. `Player.buildUpdatesWithoutSocket` turns the skip off for tests. | `Player.secondUpdate` |
| Bots and zombies write no match log lines. A real player's line records zombie kills, how many real players and bots had joined, and whether a `zombie`, `bot` or `player` killed them. | `MatchLogPlugin.record` |
| Zombies never write a `"Zombie" left` log line. | `Game.removePlayer`, `Game.removeAiPlayer` |

The client shows `zombieKills` in a counter beside the kill counter (`#zombie-kill-counter` in `client/index.html`, `UIManager.updateUI` in `client/src/scripts/managers/uiManager.ts`), hidden until the first value arrives, and as a `Zombies:` line on the game-over card.

A spawn or removal of more than 255 players in one tick is cut off on the wire (the new and deleted player lists have a one-byte length), so many spawns should be spread over ticks.

### Stress clients

`tests/src/stressTest.ts` connects WebSocket clients (70 by default) that wander, shoot, swap weapons and emote. Address, count, duration and the share of touch clients come from environment variables listed at the top of the file. To the server these are real players, not bots.

## Path finding

`server/src/ai/nav/` finds paths for server-controlled players and walks them along. It reads the engine's world and changes nothing in it. One `Navigation` is built per game, after the map exists. Nothing in the server builds one yet, only the tests do. Each file explains itself in a comment at the top.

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
- **Changes.** By default `Navigation` loads a plugin (`NavigationUpdates`) on `obstacle_did_destroy`, `obstacle_did_damage`, `obstacle_did_interact` and `obstacle_did_generate`, and redraws only the cells under that obstacle, again after a door's opening delay. With `{ subscribe: false }` the caller calls `obstacleChanged` itself.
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
| `match` | How a match fills with bots and when an empty one closes (`closeWhenEmptyAfter`). |
| `zombies` | Their numbers, health, speeds, claw damage and cooldown, senses, gas immunity and how they trickle in. |
| `bots` | Their sight, reaction time, aim error, firing range, healing, looting and zone keeping. |
| `ai` | How often the controller decides, and every path finding value (`pathCellSize` to `seeThroughWindows`). |
| `village` | The village's join window, edge spawn band, gas table, gas start radius, final gas point, filler counts and tree-line spacing. |

Today the code reads `match.closeWhenEmptyAfter`, the zombie values that `spawnZombie` and damage use (`health`, `chaseSpeed`, `hitDamage`, `hitCooldown`, `gasImmune`), the path finding values in `ai`, and all of `village`. The rest are for the controller that will drive bots and zombies.

**Overrides.** `Tuning` is built once per process at start: a copy of `DefaultTuning`, then the server config's `tuning` key, then the `TUNING` environment variable (JSON), each a partial copy of the object, for example `TUNING='{"zombies":{"initialCount":50}}'`. Only the values named change, and a list (such as the gas table) is replaced whole. A name that does not exist, a value whose type differs from the default (a list for a list, a number for a number) or invalid JSON is ignored. The entries of a list are not checked, so a malformed gas table is applied as given. The main server logs `Tuning overrides: ...` for what was applied and one `Tuning override ignored (...)` warning per problem when it starts (`TuningOverrides` and `TuningProblems`, logged in `server/src/server.ts`). Values are read when the code that uses them runs or is loaded. The village map definition reads its spawn and gas values when `server/src/data/maps.ts` is loaded, so all of them come from the start-up overrides.

## Tests added by this fork

All run from `tests/`. The headless ones build games in-process, without sockets or ports. `aiRulesTest`, `navTest`, `villageMatch` and `villageBunker` run on a virtual clock, and `villageCheck` stops each game's tick loop instead. `aiRulesTest`, `villageCheck`, `villageMatch` and `villageBunker` always seed `Math.random`. `navTest` seeds it for some checks and for `pairs` with seeds, and for a whole run with `NAV_SEED`.

| Command | What it checks |
| --- | --- |
| `bun src/networkTest.ts` | Starts its own servers and checks the handshake, reason codes, origin allow-list, identity, match log and input parity. |
| `bun src/aiRulesTest.ts` | The rules for bots and zombies, in 39 checks in ten numbered groups: who counts and when a match starts, killing and being killed by zombies, winning and placement, loot, damage and the gas, the zombie's health, skin, claws and speed, the `zombieKills` field on the wire, update packets for socketless players, tick times, and the countdown, kill streak, spectating, removal, empty-match and rank cases. Check 9 measures real tick times in a child process: `TIMING_SECONDS` sets the length of each of its two runs (default 8), and `0` skips it. |
| `bun src/navTest.ts [mode]` | Path finding through the real engine. With no argument, the buildings and the scenario checks. `buildings [ids...]` walks into every room of each building on its own map, `map <map> [ids...]` every building of a map (for example `map village`), `pairs [map] [count] [seeds...]` random walks across a map, `checks` the scenario checks (doors, crates, stairs, labels, budget, give-up cases) and the timings, `all` all of these with pairs on four seeds. `NAV_SEED` makes a run repeatable. |
| `bun src/villageCheck.ts [parts]` | The village map: `generation` (five seeds, no overlaps, all on land, nothing in a doorway, the same fixed layout every time), `loot` (each role holds in every match, `--loot-seeds <n>` for more than ten matches), `gas` (100 seeds, nested circles, a final point in the core on open ground), `reach` (a flood fill of the ground floor reaches both sides of every door), `art` (every frame the village asks for is in the normal sheets), `spawns` (210 edge spawns in the band, clear and spaced), `picture` (a top-down SVG, and PNG when `qlmanage` exists, written to `--out <dir>`). No part named runs them all. |
| `bun src/villageMatch.ts [players] [seed]` | Plays a whole village match (default 30 players, seed 1) with simple stand-in players: the match starts, every gas circle lies inside the one before, the zone closes in the core, one player wins. The same seed gives the same match. |
| `bun src/villageBunker.ts` | The church's bunker lies under the church, and a player walks down the stairs into it and back up. |
| `bun src/stressTest.ts` | Load test over real WebSockets, configured by the environment variables at the top of the file. |
| `bun src/protocolExamples.ts` | Prints, decodes and checks the byte dumps used in `docs/PROTOCOL.md`. |
| `bun src/deployCheck.ts <url>` | Checks a running deployment from the outside (see `docs/DEPLOY.md`). |

## Mobile controls

- `InputManager.isMobile` (`client/src/scripts/managers/inputManager.ts`) is true when Pixi's `isMobile.any` detects a touch device and the `mb_controls_enabled` setting is on. `FORCE_MOBILE` in `utils/constants.ts` forces it for testing.
- Two `nipplejs` joysticks: movement and aim. Pushing the aim stick past a third of its radius attacks. Options exist for swapped sticks, locked position, size, colour, transparency, gyro aiming and shake to reload (`mb_*` settings in `console/variables.ts`).
- The HUD has touch buttons for interact, reload, weapon slots, healing items, scope, emotes and the map. They are HTML in `client/index.html`, with their listeners in `client/src/scripts/ui.ts`. The two joysticks are created in `InputManager` (`inputManager.ts`) from the `#left-joystick-container` and `#right-joystick-container` elements. Pointer events on the canvas are ignored in mobile mode.
- On the wire a touch player sets `isMobile` and sends `mobile.moving` and `mobile.angle` instead of the four direction flags. The server reads whichever is present (`Player.update`), so both produce the same movement code path apart from the direction being analogue.
- The manifest asks for landscape. In portrait the splash shows a "rotate your device" notice.

## Client settings and the console

All settings are console variables (`client/src/scripts/console/`), saved as one JSON blob. Persistent storage goes through one wrapper, `client/src/scripts/utils/storage.ts`: keys are namespaced with the brand slug, a failed write falls back to memory, and a shell can swap the backend. Nothing else in the client touches `localStorage`. Keys in use are listed in `StoreKeys`: the settings blob and the anonymous player token.

The in-game console can also drive the player: `+up`, `-up`, `+attack`, `-attack` and so on hold or release an input. `handleInputEvent` ignores untrusted (scripted) DOM events, so automated tests have to use real input events or the console (`GameConsole.handleQuery`).

## Branding

`common/src/brand.ts` is the only place the game's name, description, repository URL, colours and community links are defined. `client/vite/plugins/brand-plugin.ts` substitutes `%BRAND_…%` placeholders in every HTML entry and generates `manifest.json`; TypeScript imports `Brand` directly; `translations-plugin.ts` replaces the upstream name in translation strings as they are loaded, so the 27 language files stay mergeable with upstream. To rename the game, edit `brand.ts`.

## Upstream infrastructure

Everything in upstream's client or server that pointed at upstream's servers, apps or community, and what became of it:

**Removed or repointed**

- Region table with `*.suroi.io` hosts and WebSocket patterns: gone. Regions and game addresses come from the API.
- `POST https://api.suroi.io/acknowledgeWarning`: now `VITE_MODERATION_API_URL` if set, otherwise the dialog just closes.
- Native app links (`assetlinks.json`, `apple-app-site-association.json`, both Smart App Banner tags): deleted. They would have made our domain vouch for upstream's apps.
- Title, meta tags, manifest, logos, favicons, menu backgrounds, splash text: from `Brand`.
- Wiki, donation, Discord, QQ, Reddit, Bluesky, Instagram, YouTube and GitHub buttons, the partner portal list, the featured creators: removed. A social button is rendered only for a non-empty entry in `Brand.links`.
- News posts, changelog page, rules and privacy pages: replaced with our own (the privacy page describes the current test build). The building editor is not shipped in production builds.
- Source maps: off unless `SOURCEMAP=true`.

**Still present, by decision**

- The in-game credits entry (splash, bottom right) names Suroi and links to upstream and to our repository, as GPL-3.0 requires. `LICENSE.txt` and both `credits.txt` files ship with the client.
- Sprite and definition ids `suroi_logo`, `suroi_general_chat`, `bdg_suroi_logo` (and the role skin `hasanger`): kept, because an id is a sprite frame name and its position in a list is what goes on the wire. Their images and display names are ours.
- Class and file names `SuroiSprite`, `SuroiByteStream`, `suroiByteStream.ts` and the `@suroi/*` workspace names: renaming them would make every upstream merge conflict. They are minified out of production bundles.
- The moderation hooks to an external API (`Config.apiServer`: IP check, punishments, access log, reports): off unless configured.

## Licence

The repository is GPL-3.0 (`LICENSE`). Art and audio credits are in the two `credits.txt` files. This fork keeps all of them, stays public, and shows an in-game credits entry naming Suroi and linking to this repository.
