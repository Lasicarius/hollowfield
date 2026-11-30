# Architecture

Written from the code of upstream Suroi at commit `0d755f36c` (v0.30.5, 1 Nov 2026), then updated for what this fork changed. Where the fork differs from upstream the text says so. Where a file is named, the function or symbol to search for is named with it, because line numbers drift.

Related documents: `docs/PROTOCOL.md` (wire protocol, HTTP API, handshake), `docs/ART.md` and `docs/ASSET_MAP.csv` (sprites and the art overlay), `docs/DEPLOY.md` (running it on a server).

## What an audit of upstream found

Checked against the code at the fork point. These common assumptions about upstream held: top-level layout (`client/`, `common/`, `server/`, `tests/`), Bun tooling, `protocolVersion` 77 (upstream, this fork is at 1001, `GameConstants.protocolVersion` in `common/src/constants.ts`), `tps` 40, the `Layer` enum with `Basement` and `Upstairs`, one input packet for desktop and touch, and the `maps` object with `onGenerate`, `places`, `spawn: { mode: "fixed" }`, the `infection` and `hunted` entries and the bot-creating plugin in `gunsTest`.

These did not hold, or need a qualifier:

1. **`bun dev` does not work with Node 20 on PATH.** The client's dev script ran `vite` under Node. The Vite config imports `common/`, which pulls in pixi.js, which reads the global `navigator` (Node 21+ only). Fixed in this fork: the dev script is `bunx --bun vite`, as the production build already was.
2. **The wiki's self-hosting page is stale.** It describes pnpm, Node and a `server/src/config.ts` that no longer exist, and its NGINX sample proxies one `/play` location to port 8000. Today every game is its own process on its own port (see "Processes and ports"), so that config cannot route a join. `docs/DEPLOY.md` has a config that matches the code.
3. **Upstream's client does not get the game server address from the API.** `/api/getGame` returned only `{ success, gameID, mode }`. The client built the WebSocket URL from a pattern in its own compiled config, and the region list was compiled in as well. Fixed in this fork: both come from the API.
4. **Upstream's protocol check runs after the whole join packet is decoded.** A client with a different join layout could fail inside the decoder, never reach the check, and be dropped five seconds later with "JoinPacket not received". Fixed in this fork: the join packet starts with a frozen version prefix that is checked first.
5. **Upstream's version mismatch has no reason code and no update screen.** The server closed the socket with code 1000 and the text `Invalid game version (expected X, was Y)`; the client matched that text, called `alert()` and reloaded. Fixed in this fork: close codes and an update screen.
6. **There are no ad or analytics scripts to remove.** `client/index.html` loads one script, the game. What does point at upstream is listed under "Upstream infrastructure".
7. **Bots have no AI.** The `gunsTest` plugin creates socketless players and parks them in a row holding guns. The only moving bots are in `tests/src/stressTest.ts`, which opens real WebSockets and sends random input.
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
| `tests/src/` | Definition and SVG validators, math unit tests, WebSocket stress test. |

Workspaces are `@suroi/client`, `@suroi/common`, `@suroi/server`, `@suroi/tests` (root `package.json`). `@common/*` is a path alias to `common/src/*` in every workspace.

Commands (root `package.json`): `bun dev` (client on :3000 and server on :8000 with hot reload), `bun build:client` (to `client/dist`), `bun start` (server), `bun validateDefinitions`, `bun validateSvgs`, `bun lint:check`, `bun assetMap` (regenerates `docs/ASSET_MAP.csv`). CI (`.github/workflows/ci.yml`) runs install, client build, `tsc --noEmit` for server and tests, both validators and the linter.

Tests added by this fork, run from `tests/`: `bun src/networkTest.ts` (starts its own servers and checks the handshake, reason codes, origin allow-list, identity, match log and input parity), `bun src/stressTest.ts` (load test, configured by environment variables listed at the top of the file), `bun src/protocolExamples.ts` (prints the byte dumps used in `docs/PROTOCOL.md`), `bun src/deployCheck.ts <url>` (checks a running deployment from the outside; see `docs/DEPLOY.md`).

## Processes and ports

`server/src/server.ts` is the entry point. It uses `node:cluster`:

- The **primary process** is the HTTP API (the "main server") on `Config.port` (8000). It owns the `GameManager` (`server/src/gameManager.ts`), which forks one worker per game slot, up to `Config.maxGames`.
- Each **worker process** is one game. The bottom of `gameManager.ts` (`if (!Cluster.isPrimary)`) creates a `Game` and a second `Bun.serve` on `Config.port + gameID + 1` (8001, 8002, ...) with a single route, `/play`, that upgrades to a WebSocket.
- Workers report `{ aliveCount, allowJoin, over, startedTime }` to the primary with `process.send` (`Game.updateGameData`). The primary sends `WorkerMessages` (new game, map change, team mode change, map scale) back.

A finished game's worker is reused: `GameManager.newGame(id)` sends `WorkerMessages.NewGame` and the worker builds a fresh `Game`.

### HTTP API (primary process)

| Route | Returns |
| --- | --- |
| `GET /api/serverInfo` | The protocol version and client build the server accepts, its region and the region list, plus `playerCount`, team mode and game mode with their switch times. |
| `GET /api/getGame` | A joinable game: `gameID`, `mode`, the game's WebSocket `address`, `region`. `GameManager.findGame` (`server/src/gameManager.ts`) picks a random game with `allowJoin` true and an alive count below `Config.maxPlayersPerGame`, otherwise it creates a new one. Refuses a client that states an incompatible protocol or build with `reason: "update_required"`. |
| `POST /api/identity` | A signed anonymous player token. |
| `GET /team` (WebSocket) | Custom team lobby for duos and squads. JSON messages (`CustomTeamMessage` in `common/src/typings.ts`), handled by `CustomTeam` in `server/src/team.ts`. Refused in solo mode. |

Fields and semantics are specified in `docs/PROTOCOL.md`. Every route goes through one wrapper (`api` in `server.ts`) that applies the origin allow-list and CORS headers. Upstream answered every origin with `Access-Control-Allow-Origin: *` and checked no `Origin` header anywhere; this fork checks it on the API and on both WebSocket upgrades when `allowedOrigins` is set.

### Network settings

`Config` itself is built in `server/src/utils/config.ts` (from `config.json`, `SERVER_CONFIG`, `SERVER_HOSTNAME` and `SERVER_PORT`), and its keys are typed in `server/src/utils/config.d.ts`. `server/src/utils/net.ts` resolves the rest of how clients reach the server. Each value comes from an environment variable, then `config.json`, then a local default.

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

The origin check is `isOriginAllowed` in `net.ts`. It is called by the `api` wrapper and the `/team` route in `server/src/server.ts` and by the `/play` upgrade in `server/src/gameManager.ts`. Player tokens are issued by `issuePlayerToken` (served by `POST /api/identity`) and checked by `verifyPlayerToken` (called in `Game.activatePlayer`), both in `net.ts`.

## How a match starts

1. The primary creates game 0 at boot (`gameManager.newGame(0)`); its worker sets `allowJoin: true`.
2. A player connects and sends a join packet (next section). `Game.activatePlayer` adds them to `livingPlayers`.
3. When the number of players (teams, in team modes) reaches `Config.minTeamsToStart` (default 2), a 3 second timer starts the game: `_started = true`, `startedTime` is set, and the gas leaves its inactive stage (`Gas.advanceGasStage` in `server/src/gas.ts`, stages in `server/src/data/gasStages.ts`).
4. Joining closes `spawnWindow` seconds after the game starts, minus 3. `spawnWindow` is 84 by default (the constant `GAME_SPAWN_WINDOW` in `server/src/data/gasStages.ts`), and a map's `gameSpawnWindow` overrides it. `GameManager.findGame` then routes new players to another slot.
5. Each tick checks the win condition: one player (or one team) left and at least 5 seconds since the start. Winners get a `GameOver` packet, the game reports `over: true`, and one second later every socket is closed with "Game ended".

A full gas schedule is 6 minutes 30 seconds.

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
- The server logs each join with the platform tag, input type, build id and anonymous id, and `MatchLogPlugin` (`server/src/plugins/matchLogPlugin.ts`, always loaded) appends each player's result to the match log.
- New players are invulnerable for 5 seconds.

The compatibility rule is `checkVersion` in `common/src/handshake.ts`. It is called from `Game.activatePlayer` (join), from the `/api/getGame` handler in `server/src/server.ts` and from the client's update screen. The server's own versions come from `versionInfo` in `server/src/utils/net.ts`.

Client-side pieces: `utils/updateScreen.ts` (what an outdated client does), `utils/identity.ts` (fetches and keeps the player token), `vite/plugins/build-info-plugin.ts` (build id, `build.json`, loading `config.js`). The full sequence and every field are in `docs/PROTOCOL.md`.

## Update loop

`Game.tick` (`server/src/game.ts`) runs every `1000 / tps` ms, 25 ms at the default 40 TPS, rescheduling itself with `setTimeout` and subtracting the time the tick took. Order within a tick: timeouts, airdrops, loot, parachutes, projectiles, synced particles, bullets, deferred bullet damage, explosions, gas, `player.update()` for every living player, serialization of dirty objects, `player.secondUpdate()` for every connected player (visibility plus the update packet), cleanup, win check. The tick rate is `GameConstants.tps` in `common/src/constants.ts` (40), and the `tps` key in `config.json` overrides it (`Game.idealDt` in `game.ts`).

- **Dirty tracking.** Objects mark themselves fully or partially dirty. Each dirty object is serialized once per tick and the bytes are reused for every player that can see it.
- **Visibility.** Each player has a square "screen" hitbox sized by scope zoom. The set of visible objects is recomputed every ninth tick, or sooner when something is created or destroyed (`ticksSinceLastUpdate > 8`, `game.updateObjects`, `player.updateObjects`).
- **Send rate.** One WebSocket message per player per tick: the update packet, plus any queued packets (kills, pickups, game over) in the same message.
- **Tick timing.** Every 200 ticks (5 seconds) the game logs `ms/tick: average ± deviation | max | over 25 ms budget: n/200 | Load: % | players: n` to stdout. This is the time to compute a tick, not the gap between ticks.

Client side, `Game.render` (`client/src/scripts/game.ts`) runs on the Pixi ticker and interpolates between the last two server updates. Input is not sampled there: `InputManager.update()` runs from `Game.tick`, once after each update packet is processed, and sends an input packet when the input changed or about 100 ms have passed. An input held for less than one server tick (25 ms) can therefore be missed, which matters to automated tests: a scripted click that presses and releases in the same instant does not fire.

### Disconnects

`Game.removePlayer` handles every socket close. On a map without a fixed spawn, a living player who disconnects dies at once. If another player damaged them within `combatLogTimeoutMs` (12 seconds), that player gets the kill; otherwise the death is attributed to "Disconnect". There is no grace period and no way back into the match.

## Server objects and where common things happen

`server/src/objects/` holds one class per world object: `player`, `obstacle`, `building`, `loot`, `bullet`, `projectile`, `explosion`, `parachute`, `decal`, `deathMarker`, `emote`, `mapIndicator` and `syncedParticle`, all extending `GameObject` in `gameObject.ts`.

- **Serialization.** Per-object serialization, partial and full, lives in `common/src/utils/objectsSerializations.ts` (`ObjectSerializations`). The `Player` entry there defines what is sent about a player. `Player.secondUpdate` in `server/src/objects/player.ts` assembles each player's `UpdatePacket` (`common/src/packets/updatePacket.ts`).
- **Loot rolls.** `getLootFromTable` (`server/src/utils/lootHelpers.ts`) rolls a table from `server/src/data/lootTables.ts`. An `Obstacle` with `definition.hasLoot` rolls its drops in its constructor, using `definition.lootTable ?? definition.idString`, and spawns them with `Game.addLoot` when it dies. One with `spawnWithLoot` spawns a roll immediately (`server/src/objects/obstacle.ts`).
- **Kill leader.** `Game.updateKillLeader` (`server/src/game.ts`) tracks the leader once a player reaches `GameConstants.player.killLeaderMinKills`. `Game.findNewKillLeader` recomputes it when the leader leaves. `Player.secondUpdate` sends it in a player's first update packet and in any tick where `killLeaderDirty` is set.
- **Doors.** A door is an `Obstacle` whose definition has `isDoor`. `Obstacle.interact` calls `Obstacle.toggleDoor`. Doors with `automatic` set are opened from `Player.update`, which scans the doors within 10 units of the player.

## Definitions

Everything spawnable or equippable is a plain object in `common/src/definitions/`: `buildings.ts`, `obstacles.ts`, `items/guns.ts`, `items/melees.ts`, `items/skins.ts`, `emotes.ts`, `modes.ts` and so on. Each list is wrapped in `ObjectDefinitions` (`common/src/utils/objectDefinitions.ts`), which maps `idString` to an index.

**On the wire a definition is its index** in its list: one byte, or two when the list has more than 255 entries. `Loots` is the concatenation of all item lists. Adding, removing or reordering any entry therefore changes what bytes mean, which is why upstream bumps `protocolVersion` for every new item.

Hitboxes live in the definitions (`hitbox`, `spawnHitbox`) and are used by both sides. Sprites are looked up by frame name, normally the `idString`, so a sprite can be redrawn without touching a definition.

Loot tables and maps are server-only: `server/src/data/lootTables.ts`, `server/src/data/maps.ts`.

What this fork changed in the definitions so far: two skins (`survivor`, the default, and `zombie`, hidden from the loadout) were appended to `Skins`; two emotes and two badges kept their ids but got new display names; the `normal` mode got new terrain colours; the `hunted` mode's play-button image points at our emblem sprite. Existing ids, list order and every hitbox are as upstream has them.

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

- The server's map comes from `Config.map`: a name from `maps` in `server/src/data/maps.ts`, optionally with colon-separated parameters (`singleObstacle:rock`), or a `{ rotation, cron }` schedule. Team mode works the same way through `Config.teamMode`.
- `modeFromMap` (`server/src/utils/misc.ts`) derives the mode: a trailing parameter that names a mode wins, then the map's own `mode`, then a map named like a mode, then `normal`.
- A mode (`ModeDefinition`) sets terrain colours, sprite sheets, ambience, particles, canvas filters and a few gameplay switches. Modes today: `normal`, `fall`, `halloween`, `infection`, `hunted`, `birthday`, `winter`, `nye`.
- A map (`MapDefinition`) sets size, ocean and beach width, rivers, trails, clearings, building and obstacle counts, loot counts, named `places`, an optional `spawn` rule and an optional `onGenerate(map, params)` hook.
- Exact placement inside `onGenerate`: `map.generateBuilding(def, position, orientation?, layer?)` and `map.generateObstacle(def, position, { rotation, layer, scale, ... })` in `server/src/map.ts`. `arena`, `debug`, `nye` and `gallery` are hand-placed maps to copy from.
- Layers (`Layer` in `common/src/constants.ts`): `Basement -2`, `ToBasement -1`, `Ground 0`, `ToUpstairs 1`, `Upstairs 2`. The odd values are stairs. Collision rules per layer are in `common/src/utils/layer.ts`.
- The client learns the mode from `/api/serverInfo` and reloads the page when the mode changes.

## Plugins

`server/src/pluginManager.ts`. A plugin extends `GamePlugin`, registers handlers with `this.on(event, handler)`, and is loaded per game either from `Config.plugins` (file names in `server/src/plugins/`) or in code with `game.pluginManager.loadPlugin(Class)`, as the `gunsTest` map does.

Events cover the player life cycle (`player_will_connect`, `player_did_connect`, `player_will_join`, `player_did_join`, `player_disconnect`, `player_update`, `player_input`, `player_damage`, `player_will_die`, `player_did_die`, `player_did_win`, attack and emote events), inventory, obstacles, loot, buildings, airdrops, and the game itself (`game_created`, `game_tick`, `game_end`). Events named `will` can be cancelled. Handlers get full access to the `Game`, so a plugin can spawn objects, move players and change inventories.

The full event list is the `Events` object at the top of `server/src/pluginManager.ts`, with a comment per event. `PluginManager.loadPlugins` imports the names in `Config.plugins`.

Shipped plugins: `juggernautPlugin`, `placeObjectPlugin`, `speedTogglePlugin`, `teleportPlugin`, `weaponSwapPlugin`, loaded when named in `Config.plugins`, and this fork's `matchLogPlugin`, which every game loads.

## Bots

- **Socketless players.** `game.addPlayer()` with no socket, then `game.activatePlayer(bot, joinData)`, gives a `Player` that exists only on the server. Calling `player.processInputs(inputData)` each tick is enough to drive one. This is the hook a server-side bot AI would use.
- **Stress clients.** `tests/src/stressTest.ts` connects WebSocket clients (70 by default) that wander, shoot, swap weapons and emote. Address, count, duration and the share of touch clients come from environment variables listed at the top of the file.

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
