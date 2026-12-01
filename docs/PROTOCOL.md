# Wire protocol

This is the protocol between a client and the servers: the HTTP API a client starts from, the join handshake, and the binary protocol between a client and a game worker. It is written from the code in `common/`, `server/` and `client/` (upstream Suroi v0.30.5 plus this fork's changes). Every claim names the file and function it was read from. Byte dumps in "Worked examples" are real output of `tests/src/protocolExamples.ts`. The messages between the page and the iOS app that shows it are not part of this protocol and change nothing in it; they are listed under "The iOS app" in `docs/ARCHITECTURE.md` and in the header comment of `client/src/scripts/utils/nativeShell.ts`.

Paths are relative to the repository root. "u8", "u16", "u24", "u32" are unsigned integers of 1, 2, 3, 4 bytes; "i8" is a signed byte; "f32" is an IEEE-754 single. All multi-byte values are big-endian (see "Byte order").

## Scope and versioning

This document describes **`GameConstants.protocolVersion` = 1004** (`common/src/constants.ts`).

This fork numbers its protocol from 1001. Upstream Suroi was at 77 when we forked and counts upward one at a time, so the two ranges cannot meet: an upstream client and one of ours can never look compatible by coincidence. Our versions differ from upstream 77 in the Join packet (see "Join"), in the Update packet's player data (the `zombieKills` field), in what the Kill packet's encoder writes (since 1003, see "Changes by version") and in the `Skins`, `Melees`, `Loots` (built from them), `Emotes`, `Obstacles` and `Buildings` lists (see "Changes by version"). Every other packet is byte-for-byte upstream's.

The version number covers everything a peer must agree on to decode a byte: the primitive encodings in `common/src/utils/byteStream.ts` and `suroiByteStream.ts`, the packet layouts in `common/src/packets/`, the object serializers in `common/src/utils/objectsSerializations.ts`, the bullet serializer in `common/src/utils/baseBullet.ts`, and the contents and order of every definition list that is written as an index (see "Definition references").

The rule, from the comment on `protocolVersion`: increase it for every byte stream change between the latest release and master, or when a new item is added to a definition list. The second part matters because a definition is sent as its position in a list, not as its name:

- Adding, removing or reordering an entry changes the index of every entry after it. `Loots` is the concatenation of ten lists (`common/src/definitions/loots.ts`: Guns, Ammos, Melees, Throwables, HealingItems, Armors, Backpacks, Scopes, Skins, Perks), so adding one gun renumbers every ammo, melee, throwable, healing item, armor, backpack, scope, skin and perk. `Bullets` (`common/src/definitions/bullets.ts`) is derived from Guns plus Explosions, so a new gun also renumbers bullets.
- A list that grows past 255 entries switches from 1-byte to 2-byte indices, which moves every later field in every packet that references it.
- The item-presence bitfield in the Update packet is `ceil(n / 8)` bytes for `n` inventory item kinds (`itemKeysLength` in `common/src/defaultInventory.ts`), so adding a healing item, ammo, scope or throwable can add a byte.

A peer with the right layout but a different list decodes without error and gets the wrong items. The version number is the only defence. The rule as written does not mention definition fields that change layout (for example `killstreak`, `rotationMode`, `allowRangeOverride`); see "Hazards".

The version travels as the first two bytes of the Join packet and in the JSON of `/api/serverInfo` and `/api/getGame` (see "Join" and "HTTP API").

**When to bump.** Add one to `protocolVersion` in the same commit as any of these: a change to a packet layout, a primitive encoding or an object serializer; an entry added to, removed from or moved within any definition list; a change to a definition field that a serializer reads to decide a layout; a merge from upstream that includes any of the above. Do not bump for changes that only one side can see (server logic, client rendering, sprites, sounds, translations). A bump makes every older client show its update screen, so batch protocol changes into one release where possible.

**Changes by version.** The comment on `protocolVersion` in `common/src/constants.ts` gives a shorter list. It leaves out the `Emotes` change, which follows from the `Melees` one, and the `zombie` skin's flags, which change no layout.

| Version | What changed |
| --- | --- |
| 1001 | The Join packet starts with the frozen prefix (version, platform, build id) and carries the anonymous player token. `survivor` and `zombie` appended to `Skins`. |
| 1002 | `zombie_claws` appended to `Melees` (index 26). `Loots` concatenates the item lists with Melees third, so `zombie_claws` is `Loots` index 118 and every `Loots` entry from 118 up (all throwables, healing items, armours, backpacks, scopes, skins and perks) moved up by one. `Loots` has 290 entries. `Emotes` contains one emote per gun, melee and throwable (`common/src/definitions/emotes.ts`), so it gained `zombie_claws` at index 230 and the nine throwable emotes moved up by one (240 entries). Five wrecked vehicles appended at the end of `Obstacles` (indices 491 to 495) and `village_church`, `village_streets` and `village_fields` at the end of `Buildings` (228 to 230). No existing index in those two lists moved. Player data gained the optional `zombieKills` field (see "Player data"). The `zombie` skin gained `noDrop`, `noSwap`, `hideEquipment` and a new `SkinDefinition` field `zombie`. No serializer reads these, so they change behaviour, not layout. |
| 1003 | The Kill packet encoder no longer writes the `kills` byte for credit state `01` (the credited player is the victim) without an attacker: before, it wrote a byte the decoder never read, and every packet after it in that message was misread (Hazard 1, as it was). The layout the decoder reads did not change, so a decoder written to this document reads both versions' streams; a 1002 server sent the stray byte to it. Only team modes have downed players, and party lobbies now send players into team games, so the case is reachable in normal play. Team ids, one byte on the wire, are now kept from 1 to 255 and reused, with 0 for no team (a zombie); that changes values, not the layout. No definition list changed. |
| 1004 | Six obstacles appended to `Obstacles` (`wreck_tractor`, `wreck_bus`, `wreck_rotor`, `wreck_tail`, `water_tower`, `grave_cross`; indexes 496 to 501) and three buildings appended to `Buildings` (`village_house_slate`, `village_house_ochre`, `village_scorch`; indexes 231 to 233). No earlier index moved and no packet layout changed, but a client with the shorter lists cannot decode a map that uses the new entries (`readFromStream` throws for an index past the end), so the version moved. The five wrecked vehicles of 1002 kept their indexes; their definitions changed (they can be destroyed, leave a residue and no longer reflect bullets), which both sides must agree on. |

Added at 1003 without a bump, because none of it is in the game's byte stream: the close codes 4005 and 4006 on the game socket, the `key` query parameter of `/play`, the lobby message `Loaded` (8), the optional lobby fields `waitMs`, `players[].loaded`, `players[].away` and `Started.key`, the lobby close code 4100, the route `GET /api/ping`, and the build comparison by time in `checkVersion`. An older page that sends no `key` is refused from a party's match. Both sides must therefore run a build with keys for parties to work: during a deploy, a page of the previous build is normally told to update first by the build check (`ENFORCE_CLIENT_BUILD` on, the default), so it never reaches `/play`; with that check off it can still play solo, but every join into its party's match is refused with 403, which it sees as a socket that never opened.

**What may never change, in any version.** A client that is years out of date must still be told to update, so these are frozen: the wire byte of the Join packet (3), the Join prefix (see "Join"), the meaning of the `DisconnectCode` close codes, and the `protocolVersion` and `clientBuildId` fields of the HTTP API.

## Transport and framing

- **WebSocket, binary frames only.** The client sets `binaryType = "arraybuffer"` (`Game.connect`, `client/src/scripts/game.ts`). The server sends `ArrayBuffer`s with `socket.send` (`Player.sendData`, `server/src/objects/player.ts`). No text frames are used on the game socket.
- **One message, several packets, no lengths.** A message is a sequence of packets written back to back. There is no message header, no packet length and no terminator. The receiver decodes packets in a loop until the read index reaches the end of the buffer (`PacketStream.deserialize` returns `undefined` when `buffer.byteLength <= index`; loops in `Game.onMessage`, `server/src/game.ts`, and the client's `onmessage` in `Game.connect`).
**Packet type byte.** Each packet starts with one u8. `PacketStream.serialize` (`common/src/packets/packetStream.ts`) writes `data.type - 1`, and `deserialize` uses the byte as an index into the `Packets` array. `PacketType.Disconnect` (0) has no entry in `Packets`, so it can never be sent; disconnects are WebSocket close frames. The mapping is:

| Wire byte | `PacketType` | Value | Sent by |
| --- | --- | --- | --- |
| 0 | GameOver | 1 | server |
| 1 | Input | 2 | client |
| 2 | Joined | 3 | server |
| 3 | Join | 4 | client |
| 4 | Kill | 5 | server |
| 5 | Map | 6 | server |
| 6 | Pickup | 7 | server |
| 7 | Report | 8 | server |
| 8 | Spectate | 9 | client |
| 9 | Update | 10 | server |
| 10 | Debug | 11 | client |

A byte of 11 or more makes `Packets[type]` undefined and the decoder throws a `TypeError`.

- **Who handles what.** `Game.onMessage` acts on Join, Input, Spectate and Debug (Debug only when `NODE_ENV === "development"`); it decodes and drops any other type. The client's `onPacket` acts on Joined, Map, Update, GameOver, Kill, Report and Pickup and drops the rest.
- **What a decoder must do, because there are no lengths.** It must know the exact size of every field of every packet, including fields whose presence depends on flags, on definition properties (see "Hazards") and on list lengths. A packet type it does not understand cannot be skipped: the rest of the message is lost. One wrong size misaligns every later packet in the same message, and the next misread type byte usually throws (see Hazard 1 and its worked example). On the server a frame `Game.onMessage` cannot decode closes the socket with 4020 (see "Disconnect reasons"); packets decoded and handled before the bad one have already been applied. An error thrown while handling a decoded packet is caught by the `message` handler in `server/src/gameManager.ts`: the first is logged, the rest counted, and the fifth closes the socket with 4020. The client's `onmessage` has no try/catch.
- **Buffer limits.** The server serializes each player's message into a fixed 65,536-byte buffer (`Player._packetStream`), and the map packet into another 65,536-byte buffer (`GameMap` constructor, `server/src/map.ts`); `DataView` throws `RangeError` past the end. The client serializes outgoing packets into a 1,024-byte buffer (`Game._packetStream`).
- **Message composition.** See "Cadence".

## HTTP API

Served by the main server (`server/src/server.ts`). JSON over HTTP; in production it must be HTTPS. A client is configured with exactly one base URL (see "Where a client gets its addresses") and learns everything else from these routes.

Every response carries CORS headers. If the server has an origin allow-list (`allowedOrigins`), a request whose `Origin` header is not on it gets `403 {"success": false, "reason": "origin_not_allowed"}`, and an allowed origin is echoed in `Access-Control-Allow-Origin` with `Vary: Origin`. Without a list the header is `*`. A request with no `Origin` header is always accepted (`isOriginAllowed`, `server/src/utils/net.ts`). Requests are sent without cookies or credentials; the API has no session state. Version and matchmaking answers are sent with `Cache-Control: no-store`.

### `GET /api/serverInfo`

Optional query: `checkPunishments=true`.

| Field | Type | Meaning |
| --- | --- | --- |
| `protocolVersion` | number | The protocol version this server speaks. **Frozen field.** |
| `clientBuildId` | string, optional | The client build the server expects. Absent when the server does not know one (development, or no client `build.json` present). **Frozen field.** |
| `enforceClientBuild` | boolean | True when a client with any other build id is refused. |
| `serverVersion` | string | Server package version, informational. |
| `region` | string | Id of the region this server belongs to. |
| `regions` | array | Every region a player may choose, this server's first: `{ id, name, flag?, apiUrl }`. `apiUrl` is that region's main server base URL. |
| `playerCount` | number | Real players connected to this server's games that are not over, playing or watching (`GameManager.playerCount`, summing each game's `realPlayerCount`). Server-controlled bots and zombies are not counted. |
| `teamMode` | number | Current team size (1, 2, 4). Always present. |
| `nextTeamMode`, `teamModeSwitchTime` | number, optional | Next team size and milliseconds until the switch. Present only when the server's `teamMode` setting is a rotation with a cron schedule, absent when it is a fixed value. |
| `mode` | string | Current game mode. Always present. |
| `nextMode`, `modeSwitchTime` | string, number, optional | Next game mode and milliseconds until the switch. Present only when the server's `map` setting is a rotation with a cron schedule, absent when it is a fixed map. |
| `parties` | object, optional | `{ maxSize }`: present only when party lobbies are on (the server config's `parties`), with the most players one lobby takes. See `GET /team`. |
| `punishment` | object, optional | Present only when asked for and a moderation API is configured. |

The client calls this on page load for its configured API and, at the same time, for every address in the `regions` of its run-time configuration, and goes on with the first good answer; then it calls it for every other listed region (`fetchServerData` in `client/src/scripts/ui.ts`): a region not asked yet is asked with a 4-second limit and, if that fails, once more with 8 seconds; an address already asked as a fallback reuses that answer, or is asked once more if it failed; the region the player picked by hand (`cv_region`) is always asked again, with `checkPunishments=true`. It keeps at most 13 regions, only entries with a plain `http` or `https` origin, each id and each address once.

### `GET /api/getGame`

Query: `protocol` (the client's `protocolVersion`), `build` (its build id), `platform` (a platform tag), and `teamID`, the code of a party lobby whose game the client wants. A client should always send the first three.

Without `teamID` the answer is a game of the server's matchmaking mode (`teamMode`), never a party's game. With `teamID` it is the game that party's leader started, in whatever mode the server runs, for as long as that game takes joins; before the start, after it stops taking joins, or once an unstarted game nobody is in has been idle for 15 seconds and the lobby was handed it more than 15 seconds ago, the answer is `no_game_available` and the leader must start again. Asking for an unknown code counts against the address: after 20 unknown codes in a minute (and, while the budget over all addresses, a burst of 600 refilled at 10 a second, is spent, after one), any request with a `teamID` from that address gets `429 {"success": false, "reason": "rate_limited"}` until the minute is over. A code that exists never counts.

Without `teamID`, a server configured with `maxGameRequests` (`{ "count", "duration" }`; the shipped config allows 5 in 10 seconds) answers `429 {"success": false, "reason": "rate_limited", ...}` to an address that has already sent `count` such requests in the current window (a fixed window), and does not look for a game for it. Addresses count as for every per-address limit: IPv4 whole, IPv6 by its /64. A request the version check refuses (`update_required`) is not counted, nor is a request whose address the server cannot tell (its configured address header is missing), nor any request with a `teamID`. The client waits and asks again, as for `no_game_available`, and does not move to another region for it; a region that also answered `no_game_available` during those tries is left for the next one, as a full region is.

Success:

```json
{ "success": true, "gameID": 0, "mode": "normal", "address": "wss://play.example.com/game/8001", "region": "eu", "protocolVersion": 1004, "clientBuildId": "a1b2c3d4-xyz", "enforceClientBuild": true }
```

`clientBuildId` is absent when the server knows no client build, as in `/api/serverInfo`, and `enforceClientBuild` is then false. Both come from `versionInfo` (`server/src/utils/net.ts`).

`address` is the WebSocket base address of the game. The client appends `/play` and its query (see "Connection and handshake"). The client never constructs this address itself; the server builds it from its `gameAddress` setting.

Refusal:

| `reason` | Meaning |
| --- | --- |
| `update_required` | The stated `protocol` or `build` is not acceptable. `mismatch` is `"protocol"` or `"build"`, and `protocolVersion` and `clientBuildId` say what the server accepts. The client must show its update screen and must not open a socket. |
| `no_game_available` | Every game slot is busy, or the party with that `teamID` has no game that takes joins. Try again later. |
| `rate_limited` | HTTP 429. With `teamID`: too many unknown lobby codes from this address; try again in a minute. Without `teamID`: too many plain requests from this address in the window (`maxGameRequests`); try again after a few seconds. The body also carries `protocolVersion`, `clientBuildId` and `enforceClientBuild`. |

Both sides decide with the same function, `checkVersion` in `common/src/handshake.ts`: the protocol versions must be equal, and if `enforceClientBuild` is true the client's build must not be older than the server's (`isOlderBuild`). Build ids of the form `<commit>-<unix seconds>` (a lowercase hexadecimal commit of 7 or more characters, a dash, ten digits, `buildTime`; with the 32-character limit on a build id, `BUILD_ID_MAX_LENGTH`, the commit has at most 21 characters) are ordered by their time, so a client newer than the server is let in; any other id, or two ids with the same time, must be equal. The deploy scripts make ids of that form (an 8-character commit). A local build made without `BUILD_ID` gets `<8-character commit>-<seconds in base 36>` or `b-<base 36>` (`resolveBuildId` in `client/vite/plugins/build-info-plugin.ts`), which has no time this rule can read, so it is compared for equality only and a newer such client is not let in.

### `GET /api/ping`

For a client measuring how far away a region is. Any method (GET, POST, HEAD, ...) gets `204 No Content` with no body; there is no per-address limit, only the origin check. It sends `Cache-Control: no-store`, the CORS headers of the `api` wrapper (so an origin not on the allow-list gets 403 `origin_not_allowed`) and `Timing-Allow-Origin` set to the request's `Origin` (or `*` when every origin is allowed or the request has none), so a page can read the request's network timing. The server does no work for it and logs nothing. Any query is ignored; the client adds `?w=1` to its first, uncounted request and `?n=1` to `?n=4` to the timed ones, so no cache in between can answer. Only a 204 counts as an answer (see "Regions in the client" in `docs/ARCHITECTURE.md`).

### `POST /api/identity`

No body. Returns `{ "success": true, "playerToken": "v1.<id>.<signature>" }`: 48 characters from `A-Z a-z 0-9 . _ -`. Limited to 30 requests a minute per address, and over all addresses to a burst of 600 then one a second (`429 {"success": false, "reason": "rate_limited"}` beyond either); any other method gets `405`.

The token is an anonymous identity, not an account. `id` is 16 random bytes in base64url (22 characters). `signature` is the first 16 bytes of HMAC-SHA256 over `v1.<id>` with the server's identity secret, in base64url. Any game server holding the secret can verify a token without a lookup (`verifyPlayerToken`, `server/src/utils/net.ts`). A client asks for a token once, keeps it in persistent storage, and sends it in every Join packet. The server writes match results against the `id` (see "Match log"). A missing or invalid token is never an error: the player is anonymous for that match.

This exists so progression and cross-device linking can be added without another wire change: a later account system can map accounts to these ids.

### `POST /api/session`

One per page load, for first-party analytics (`server/src/server.ts`, `server/src/analytics.ts`). Body, JSON, at most 1,024 bytes: `{ "token"?: string, "platform": string, "build"?: string, "invited"?: boolean }`. `platform` is a platform tag (see "Platform tags"); `build` the client's build id (at most 32 characters from `A-Z a-z 0-9 . _ -`, otherwise 400 `bad_build`); `invited` true when the page was opened from an invite link; `token` the anonymous player token, if the client has one. A missing, forged or malformed token is no reason to refuse: the session is counted without an id.

| Status | Body | When |
| --- | --- | --- |
| 200 | `{ "success": true }` | Counted (or nothing recorded, when the server has analytics off). |
| 400 | `{ "success": false, "reason": "not_json" \| "not_an_object" \| "bad_token" \| "bad_platform" \| "bad_build" \| "bad_invited" }` | A field of the wrong type or form. |
| 403 | `origin_not_allowed` | The `Origin` is not on the allow-list (as on every route behind the `api` wrapper: `serverInfo`, `getGame`, `identity`, `session`). |
| 405 | `method_not_allowed` | Anything but POST. |
| 413 | `too_large` | A body over 1,024 bytes. |
| 429 | `rate_limited` | Over 30 a minute from one address, or over the limit of all addresses together (a burst of 1,200, then 20 a second). |

Nothing about the request other than the body is stored: no address, no header.

### `GET /api/health`

Liveness for a watchdog or an uptime check. 200 while matchmaking can hand out or create a game, 503 when it cannot. No origin check and no CORS header, so any client may call it but a page on another origin cannot read the answer; `Cache-Control: no-store`, `X-Robots-Tag: noindex`. Body: `{ "ok", "reason"?, "build", "protocol", "region", "identity", "uptime", "games": { "max", "running", "joinable", "creating" }, "unhandledRejections" }`, where `reason` is `full` (every slot holds a live game nobody can join) or `stalled` (a game process is silent, being killed or overdue), or `error` (the check itself failed; the body is then only `{ "ok": false, "reason": "error" }`), `build` the client build the server expects (or `null`), `protocol` its `protocolVersion`, `region` its region id, `identity` an 8-digit hexadecimal fingerprint of its identity secret (never the secret; regions that share players must show the same one) and `uptime` seconds since the main server started. Counts only, never player data. See `docs/DEPLOY.md`.

### `GET /api/stats`, `GET /api/stats.json`

The operator's analytics report, as an HTML page or as JSON, behind HTTP Basic authentication with the server's stats password (any user name). The route exists only when the server has a stats password of at least 20 characters; otherwise it answers 404. Query: `days`, a whole number from 1 to 90 (default 14). Answers carry `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow, noarchive`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, a `Content-Security-Policy` of `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, and no CORS header; there is no origin check. A wrong password gets 401 with `WWW-Authenticate: Basic`; after ten wrong ones in a minute an address gets 429 for every request until the minute is over, and once a hundred wrong ones an hour over all addresses are spent (the budget refills over the hour) further wrong ones get 429; a right password from an address under its own limit is always answered. Only GET and HEAD (405 with `Allow` otherwise). Not meant for clients.

### `GET /team` (WebSocket)

The party lobby: friends gather in it, and its leader starts a game of the party's own, in which the party plays as one team. Present when the server config has `parties: { teamMode, maxSize }`; `serverInfo.parties` says so. It does not depend on the matchmaking mode, which stays as it is (solo on the shipped server).

Query, all optional: `teamID` (the code of a lobby to join; without it a new lobby is opened), `name`, `skin`, `badge`, `token` (the anonymous player token; a missing or bad one is accepted and the member has no id), `role`, `password` and `nameColor` (as on `/play`), and `rejoin=1`, sent by a page that rejoins its own lobby after a reload. A join with `rejoin=1` is let in like any other join by code, but it is not counted as an invite joined (the `joined` party hook is skipped: `LobbyRequest.rejoin` in `server/src/team.ts`, read in the `/team` route of `server/src/server.ts`), and the page reports that load to `/api/session` as not invited. Codes are 6 characters from `a-z0-9`, never two open at once; clients accept 4 to 8 characters in a link.

Before the upgrade the request can be refused with a real HTTP status and a plain-text reason. A browser's WebSocket cannot read it; a client can send a plain GET to the same address to read it. Every refusal to an allowed origin carries that origin's CORS headers, so a page served from another allowed origin can read it too.

| Status | Reason |
| --- | --- |
| 403 | The `Origin` is not on the allow-list (no CORS headers), the address is barred by the moderation API, or the lobby is locked. |
| 404 | Party lobbies are off, or there is no lobby with that code. |
| 409 | The lobby is full (`maxSize` members). |
| 426 | Not a WebSocket upgrade. |
| 429 | Too many lobbies open from this address (`maxCustomTeams`), too many lobby sockets opened from it in the window (`maxLobbyRequests`), or too many unknown codes asked for (the same limit as on `/api/getGame` with a `teamID`). Addresses count as for every per-address limit: IPv4 whole, IPv6 by its /64. |

A member coming back to a place the lobby keeps for them (see "Leaving and kept places" below), with a `token` that verifies to the same anonymous id, is let in even when the lobby is locked or full.

After the upgrade, messages are JSON text frames of at most 1,024 bytes; a larger frame makes the WebSocket layer close the socket at once, without a 1008 code (a browser reports 1006). A socket that sends more than 10 in a second is closed with 1008, and one whose lobby filled or closed between the request and the upgrade with 1008 "Lobby is full or closed". The message types are `CustomTeamMessages` (`common/src/typings.ts`), appended to and never renumbered:

| Type | Name | Direction | Body |
| --- | --- | --- | --- |
| 0 | Join | server | `teamID` (the code), `isLeader`, `autoFill`, `locked`, `forceStart`: sent once, to the member who just joined |
| 1 | Update | server | `players` (`id`, `isLeader`, `ready`, `name`, `skin`, `badge?`, `nameColor?`, `loaded?`, `away?`), `isLeader`, `ready`, `forceStart`, `waitMs?`. `players[].loaded` is `false` while that member's page is still loading what a match needs (absent otherwise), `players[].away` is `true` while the member's page is gone and their place is kept. `waitMs` is present while the leader's Start waits for members still loading: the milliseconds before the match starts anyway. |
| 2 | Settings | both | `autoFill?`, `locked?`, `forceStart?`; only the leader's are applied, then sent to everyone |
| 3 | KickPlayer | client | `playerId` (the member's index); leader only |
| 4 | Start | client | The leader starts (with force start on, the default), or a member toggles ready. While the Start waits, the leader's Start again starts at once |
| 5 | Started | server | `key?`: the party has a game: each member asks `/api/getGame?teamID=<code>` for it and connects to `/play?teamID=<code>&key=<key>` with the key sent to them. A member the lobby has no key for (one who joined after the start) gets none |
| 6 | KeepAlive | server | Every 60 s |
| 7 | NoGame | server | `reason: "no_game_available"`: no game could be had; the lobby stays open and the leader may start again |
| 8 | Loaded | client | `loaded` (boolean): whether this member's page has everything a match needs; sent when it changes. A page that never sends it counts as ready |

Member names are cleaned as in a Join packet and lose `< > & " '` and the backtick.

**Starting.** With force start on, when the leader starts and some members are still loading (`loaded` false) or away, the Start waits until all are ready or for at most `parties.readyWait` seconds (20, `server/src/data/tuning.ts`), whichever is first, and `Update` carries `waitMs`. The leader's Start again starts at once. A member with a verified anonymous id whose page is lost during the wait (any close but 4100) keeps the place, and counts as loading until back; one who closes with 4100 is removed. If the leader's own page is lost, the wait ends and nothing is started. With force start off, Start toggles the sender's ready state as before.

**Keys.** A team game admits a party's code only with an unused key the lobby issued, each key once (`Started.key`, 22 characters of base64url, random, held only in memory and never logged); any other socket with the code, a used key or no key is refused with HTTP 403 on `/play`. A member removed from the lobby loses their unused key. A member who comes back to the lobby (a reload) while the party's match takes joins is sent `Started` again with a new key, and the old one is taken back; this needs a verified anonymous id that already had a key to that match, so a member who joined without a valid token gets no new key and cannot get back in. A Start while the party's match has been started and has not begun starts nothing new: only members present in the lobby with no key (not those away), and the sender if they used theirs and its socket has closed since, are sent `Started` with a new key; nobody else is sent anything. Unused keys hold their places in the match until they are used or taken back.

**Leaving and kept places.** A page that leaves the lobby on purpose closes the socket with code 4100 (`LOBBY_LEAVE_CODE` in `common/src/typings.ts`); the code carries the meaning because the server gets no close reason. Any other close counts as a lost page. A lost leader, a lost last member, or any member lost while the leader's Start waits, who has a verified anonymous id, keeps the place for `parties.keepPlaceFor` seconds (15): `away` in `Update`, and the leader leads again on return. Anyone else is removed at once. A lobby whose only members are kept places does not count against `maxCustomTeams` until someone is back.

### Match log

Not an endpoint, but part of the contract with whatever reads results later. For every real player the game writes one JSON object per line, from `server/src/plugins/matchLogPlugin.ts` through `server/src/utils/datedLog.ts`, to one file per UTC day next to the path named by `matchLog` (default `server/logs/matches.jsonl`): `matches.jsonl` means `matches-2026-11-30.jsonl` and so on. Files older than the retention period (`LOG_RETENTION_DAYS`, 90 days by default) are deleted at start and once a day, and so is the undated file at the configured path itself, written before logs were dated, once it was last written to before that period.

`time` (ISO 8601), `region`, `game`, `matchId` (the match's own id, the same in every line of that match and in its analytics events), `party` (true when the player came with a party), `map`, `teamMode`, `playerId` (the anonymous id, or `null`), `name`, `platform` (tag), `input` (`"touch"` or `"keyboard+mouse"`), `build`, `outcome` (`"won"`, `"died"` or `"left"`), `rank` (1 for a win, else `aliveCount + 1` when the player died or left. Unlike the GameOver packet it is not raised to 2, so a player who dies or leaves when no other participant is alive, for example one killed by a zombie before the match starts, is logged with rank 1 and the outcome `died` or `left`), `kills`, `zombieKills`, `realPlayers`, `bots`, `damageDone`, `damageTaken`, `timeAlive` (seconds), `cause`, when another identified real player got the kill `killerId`, and `rttMs`. No IP address is written.

- `kills` counts participants only: real players and bots. Zombies killed are in `zombieKills` and never in `kills`.
- `realPlayers` and `bots` are how many real players (this one included) and bots had joined the match when the line was written (`Game.realPlayersJoined`, `Game.botsJoined`), counting those who had already left. Zombies are not counted.
- `rttMs` is the median round trip of the player's game socket in whole milliseconds, over at most the newest 720 samples (about an hour; at most 4 pings wait for an answer, older ones are forgotten), from WebSocket ping frames the game sends every 5 seconds (`linkPingIntervalMs`, `server/src/utils/linkStats.ts`; control frames, not part of the byte stream), or `null` when no answer came before the line was written.
- `cause` says what killed the player. When the killer was a player-entity it is `self` (the player's own doing), `player` (a real player, the only case with a `killerId`), `bot` or `zombie`. Otherwise it is the damage source in lower case (`gas`, `bleedout`, `disconnect`, ...) or `object`. A `won` line has no `cause`.

Bots and zombies have no socket and get no line of their own. `left` means the player closed the connection while still alive. The game then kills the body, so a `left` line carries the placement that gave and the cause `disconnect` (or the attacker's kind, with a `killerId` for a real player, when someone who had just hit the leaver gets the kill). On a map whose spawn mode is `fixed` leaving does not kill, and `rank` is `null`. A connection that is refused, or closed before it joins, writes nothing.

## Connection and handshake

### Where a client gets its addresses

A client is built once and must run in a desktop browser, a mobile browser, the Telegram webview and native app shells. Inside a native shell the page's own address may be something like `capacitor://localhost` (the iOS app loads the page from the game's own web address, but nothing may rely on that), so no address is ever derived from `window.location` (`client/src/scripts/config.ts`).

1. The client knows one URL, the API base. It is `window.__GAME_CONFIG__.apiUrl` if set (by `config.js`, a small uncached file served beside `index.html` that a deployment can replace, or by a native shell before the page loads), else the `VITE_API_URL` the client was built with, else the local development server in development builds.
2. `GET {apiUrl}/api/serverInfo` returns the versions the server accepts and the region list.
3. `GET {region.apiUrl}/api/getGame` returns the WebSocket address of a game.

The run-time configuration may also list `regions` (`{ id, apiUrl }`), addresses the client asks for `serverInfo` at the same time as `apiUrl`, so a page starts even when its configured region is down. Which region a client then plays in, and how it measures and remembers it, is client behaviour, described under "Regions in the client" in `docs/ARCHITECTURE.md`.

### Sequence

```
client                                              servers
  | GET /api/serverInfo ----------------------------> |  main server
  | <----------- protocolVersion, clientBuildId, regions
  |   compare versions; on mismatch show the update screen and stop
  | POST /api/identity (once per installation) -----> |
  | <------------------------------------ playerToken |
  |
  | GET /api/getGame?protocol=&build=&platform= ----> |
  | <------- address, region   or   update_required   |
  |   compare versions again; on mismatch show the update screen and stop
  |
  | WebSocket {address}/play?... -------------------> |  game worker
  |                                                   |  open: a player object is created, a 5 s join timer starts
  | Join packet ------------------------------------> |  version check on the frozen prefix, then the rest
  | <---------------------------------------- Map packet        (its own message, sent at once)
  | <----------------------------- Joined + first Update packet (one message, on the next tick)
  | <------------------------------ Update packet, every tick
  | Input packet, on change or about every 100 ms --> |
```

The WebSocket URL may carry these query parameters, all optional: `teamID`, `key`, `autoFill`, `role`, `password`, `nameColor`, `lobbyClearing`, `weaponPreset`. `key` is the party member's key from the lobby's `Started` message and is required with `teamID` in a team game. The upgrade is refused with HTTP 403 when the `Origin` is not allowed or, in a team game, when `teamID` comes without a key the party's lobby issued for this game, or with one already used; and, as upstream does it, with status 200 and the body `403 Forbidden` when the game no longer accepts joins or the address is barred by the moderation API. A browser sees each of these only as a socket that never opened. In a solo game `teamID` alone is ignored, but `teamID` with a `key` is refused with HTTP 403 (party games are never solo, so the slot was rebuilt for plain Play after the member was sent there). Two refusals are made after the upgrade instead, so the page can tell the player why: an address over the connection or join-attempt limits (IPv4 addresses count whole, IPv6 by their /64; requests without the address header share one count) gets a socket that is closed at once with 4005, and a join that would take the match past `maxPlayersPerGame` (participants alive, joins in flight, counted from the moment the upgrade is accepted until the Join packet is handled or the socket closes, and places held by unused party keys) one closed at once with 4006. Nothing is sent before either close (see "Disconnect reasons").

The server checks versions in `Game.activatePlayer` (`server/src/game.ts`) before anything else, including plugins. If the client is not acceptable the socket is closed with code 4001 or 4002 and nothing else is sent: an outdated client never receives a Map, Joined or Update packet.

### What an outdated client does

The comparison runs three times: on page load, before every match, and when a socket is closed with code 4001 or 4002. On page load and before a match, only the configured server (the one that serves the page's build) and a party's own region send the page to the update screen; another region that refuses the client is simply not offered, or passed over for the next one. One exception on page load: when the configured server does not answer and every other address that answers refuses this client, that refusal is used as the answer and the page goes to the update screen (`fetchServerData`). A socket closed with 4001 or 4002 shows it whatever the region. On a mismatch the client shows an update screen (`client/src/scripts/utils/updateScreen.ts`):

- **Web, including the Telegram webview:** it reloads after 1.5 seconds with `?v=<expected build id>` added to the URL. `index.html` and `config.js` must be served without caching and every other file has a content hash in its name, so a reload fetches the current build; the parameter defeats caches that ignore that. If the page already carries the parameter for the build it is being asked for and is still out of date, it does not reload again: it says the update has not arrived yet and offers a manual retry. This is what happens when the servers were updated before the static files.
- **Native shell (`ios`, `android`):** a shell that loads the page from the server reloads exactly like the web; this is the default (`shellUpdate: "reload"` in the run-time configuration, or no `shellUpdate`). Only a shell whose client is part of the app sets `shellUpdate: "store"`, and then the screen asks the player to update the app and opens `updateUrl` if the shell configured one.

Unregistering service workers and clearing `CacheStorage` happens before the reload. The client registers neither today; a wrapper might.

### Platform tags

Sent in the Join prefix as one byte and in `getGame` as a string. Values are permanent; new platforms are added at the end (`Platform`, `common/src/handshake.ts`).

| Byte | Tag | Meaning |
| --- | --- | --- |
| 0 | `web-desktop` | Browser, no touch device detected |
| 1 | `web-mobile` | Browser on a touch device |
| 2 | `telegram` | Telegram mini app webview |
| 3 | `ios` | Native iOS shell |
| 4 | `android` | Native Android shell |

The tag says where the client runs. It is separate from `isMobile`, which says how the player is providing input (see "One input contract"). The server logs both for every player.

### Build id

1 to 32 characters from `A-Z a-z 0-9 . _ -`. Set at build time: the `BUILD_ID` environment variable if present, otherwise the short git commit plus a timestamp. Development builds use `dev`. The client build writes `build.json` (`buildId`, `protocolVersion`, `builtAt`) beside `index.html`; the server reads that file to learn which build is current and re-reads it when it changes, so deploying a new client makes a running server require it.

### One input contract

Keyboard-and-mouse and touch clients send the same Input packet (see "Input"). Touch clients set `isMobile` and send an analogue direction (`mobile.moving`, `mobile.angle`); other clients send four direction flags. `tests/src/networkTest.ts` drives one player each way for 1.5 seconds and checks they travel the same distance.

The server does **not** treat the two identically in two places, both inherited from upstream and both keyed on the `isMobile` flag of the Join packet, which the client declares about itself:

- `GunItem` (`server/src/inventory/gunItem.ts`): a single-fire gun keeps firing while a touch player holds the attack input. A keyboard-and-mouse player must release and press again for each shot.
- `MeleeItem` (`server/src/inventory/meleeItem.ts`): the same for melee weapons.

The intent is sound (tapping a virtual stick for every shot is impractical), but it means a desktop client that claims `isMobile` gets automatic fire on semi-automatic weapons. It is the main reason to consider input-based matchmaking pools (below). A second consequence: the flag is fixed for the match at join, so a player who switches input method mid-match keeps the rules of the first one, and analogue movement is ignored for a player who joined without the flag (`Player.update` reads `this.isMobile`).

### Not built yet: reconnecting

There is no session resume. When a socket closes for any reason, `Game.removePlayer` runs at once:

- On a map whose spawn mode is not `fixed` (every real map, `village` included) a living player is killed immediately. If another player damaged them in the last 12 seconds (`combatLogTimeoutMs`), that player is credited with the kill; otherwise the death is recorded as `Disconnect`. The combat-log window decides only who gets the kill. It is not a grace period.
- The player object stays in the world as a corpse; its loot drops as for any death.
- A new connection is a new player in whatever game `getGame` returns. A party member is the one exception in part: a page that reloads rejoins its lobby, is sent `Started` with a new key while the party's game takes joins (only with a verified anonymous id that had a key before, see "Keys"), and is pulled back into that game by itself as a new player on the party's team, even when the party is full, because a member who left no longer holds a place (`Game.addPlayer`). Its earlier body stays dead.

A phone that loses signal for two seconds, or a tab that iOS suspends, therefore loses the match. To add resume later, without changing the Join prefix: have the server issue a per-match session token in the Joined packet, keep a disconnected player's object alive (invulnerable or not is a design choice) for a short window instead of killing it, and accept a Join that carries the token by re-attaching the new socket to the existing object and sending full state. The anonymous player token already identifies the installation, so the server can also refuse a second live session for one identity. This needs one protocol bump.

### Not built yet: input-based matchmaking pools

All players share one pool. The server knows each player's platform tag and input type at `getGame` time (the `platform` query parameter) and at join, so pools can be added in `GameManager.findGame` without a wire change: keep separate joinable games per pool and route on the declared input type. Because the declaration is the client's own, a pool boundary is only as strong as the checks behind it; the server can cross-check it against the Input packets it receives (touch clients send `mobile` fields, others do not) and against the platform tag.

## Primitive encodings

### Byte order

Big-endian everywhere. Every `ByteStream` method calls `DataView.getX/setX` without the `littleEndian` argument (`common/src/utils/byteStream.ts`), and `DataView` defaults to big-endian. This applies to u16, u24, u32, u64, i16, i32, i64, f32 and f64, to quantised floats, and to the 16-bit boolean group, so **bits 8 to 15 of a 16-bit flag word are in the first byte on the wire and bits 0 to 7 in the second** (see the `00 52` and `89 0f` words in the Update example).

### Integers

| Method | Bytes | Range | Notes |
| --- | --- | --- | --- |
| `writeUint8` / `readUint8` | 1 | 0 to 255 | |
| `writeUint16` / `readUint16` | 2 | 0 to 65,535 | |
| `writeUint24` / `readUint24` | 3 | 0 to 16,777,215 | Not a native `DataView` method. Written as `setUint16(value >> 8)` then `setUint8(value)`; read as `(getUint16 << 8) + getUint8`. Big-endian, high byte first. |
| `writeUint32` / `readUint32` | 4 | 0 to 4,294,967,295 | |
| `writeUint64` / `readUint64` | 8 | bigint | Not used by any packet. |
| `writeInt8` / `readInt8` | 1 | -128 to 127 | |
| `writeInt16`, `writeInt32`, `writeInt64` | 2, 4, 8 | signed | Not used by any packet. |
| `writeFloat32` / `readFloat32` | 4 | IEEE single | Used for `minMax` in player data and `speed` in Debug. |
| `writeFloat64` / `readFloat64` | 8 | IEEE double | Not used by any packet. |

Writes use the `DataView` conversions (`ToUint8`, `ToUint16`, ...): a non-integer is truncated toward zero, the result is taken modulo 2^bits, and `NaN` and infinities become 0. **Nothing is clamped.** The code relies on this in several places: `writeUint8(-1)` writes 255 (`isTrail`, `spectating`, `isNew`, `activeC4s`), and `writeObjectId(-1)` writes 65,535 (kill leader "none", `Player.secondUpdate`).

### Quantised floats

`writeFloat(value, min, max, bytes)` and `readFloat(min, max, bytes)` (`byteStream.ts`), for `bytes` in 1 to 4:

```
range   = 2^(8 * bytes) - 1
encoded = trunc(((value - min) / (max - min)) * range + 0.5)    // then mod 2^(8*bytes), see above
decoded = min + (max - min) * encoded / range
```

The `+ 0.5` makes this round-half-up. `min` and `max` decode exactly. The step is `(max - min) / range` and the worst-case error is half a step. **A value outside `[min, max]` is not clamped; it wraps.** A value a little above `max` decodes near `min` (worked example "distanceToMouse hazard").

### Booleans and boolean groups

There is no single-boolean primitive. Lone flags are a u8 written as `0`/`1` (GameOver `alive`) or `0`/`255` (`writeUint8(b ? -1 : 0)`); readers test `!== 0` except GameOver, which tests `=== 1`.

`writeBooleanGroup(b0..b7)` writes one u8 with `b0` in bit 0 (value 1) up to `b7` in bit 7 (value 128). `writeBooleanGroup2(b0..bF)` writes one u16, `b0` in bit 0 up to `bF` in bit 15, big-endian. Omitted arguments are written as 0. A group is always 1 or 2 bytes whatever the number of flags used; groups of more than 16 flags do not exist (the item bitfield in "Items" uses repeated u8 groups).

### Strings and player names

`writeString(n, s)` (`byteStream.ts`) encodes `s` as UTF-8 and writes at most `n` bytes, stopping right after it writes a 0 byte:

- If the UTF-8 encoding is shorter than `n` bytes: the bytes, then one 0 terminator. Size = length + 1.
- If it is `n` bytes or longer: exactly the first `n` bytes, no terminator. Truncation can cut a multi-byte character in half; `TextDecoder` then yields U+FFFD.
- An embedded NUL ends the string.

`readString(n)` reads bytes until it reads a 0 or has read `n` bytes. So a field is variable-length on the wire, between 1 and `n` bytes (0 bytes when `n` is 0).

`writePlayerName` / `readPlayerName` (`suroiByteStream.ts`) are the same with `n = GameConstants.player.nameMaxLength` = **16 bytes** (bytes, not characters).

Fixed limits in use: player names 16, map place names 24 (`MapPacket`), report IDs 8 (`ReportPacket`).

### Positions, vectors, rotations, scales, layers, IDs

| Encoding | Method (`suroiByteStream.ts` / `byteStream.ts`) | Bytes | Range | Step | Worst error |
| --- | --- | --- | --- | --- | --- |
| Position | `writePosition` / `readPosition` | 4 (x then y, u16 each) | 0 to `maxPosition` = 1924 on both axes | 1924 / 65535 = 0.02936 units | 0.01468 units |
| Vector | `writeVector(v, minX, minY, maxX, maxY, bytes)` | 2 x `bytes` | caller-chosen | `(max - min) / (2^(8*bytes) - 1)` | half a step |
| Rotation (1 byte) | `writeRotation` / `readRotation` | 1 | -pi to pi | 2pi / 255 = 0.02464 rad (1.41 degrees) | 0.01232 rad |
| Rotation (2 bytes) | `writeRotation2` / `readRotation2` | 2 | -pi to pi | 2pi / 65535 = 9.59e-5 rad | 4.79e-5 rad |
| Obstacle / decal rotation | `writeObstacleRotation(value, mode)` | 1 or 0 | see below | | |
| Scale | `writeScale` / `readScale` | 1 | `objectMinScale` 0.15 to `objectMaxScale` 3 | 2.85 / 255 = 0.01118 | 0.00559 |
| Layer | `writeLayer` / `readLayer` | 1 (i8) | -2 to 2 (`Layer`) | exact | |
| Object ID | `writeObjectId` / `readObjectId` | 2 (u16) | 0 to 65,535 | exact | |
| Object category | `writeObjectType` / `readObjectType` | 1 (u8) | `ObjectCategory` | exact | |

Formulas: position `encoded = trunc(x / 1924 * 65535 + 0.5)`, `decoded = 1924 * encoded / 65535`. Rotation: `encoded = trunc((angle / 2pi + 0.5) * 255 + 0.5)`, `decoded = 2pi * (encoded / 255 - 0.5)`; the 2-byte form uses 65535. Scale: `encoded = trunc((s - 0.15) / 2.85 * 255 + 0.5)`.

`maxPosition` is fixed at 1924 by the protocol, independent of the map size; a map larger than 1924 units cannot be addressed, and a position outside `[0, 1924]` wraps (no clamping). Plane positions are the one place that needs a wider range; they use `writeVector` over `[-1924, 3848]` with 3 bytes per axis (step 3.44e-4 units).

A rotation outside `[-pi, pi]` also wraps modulo 256 (or 65536) steps. Because the period on the wire is 256 steps but a full turn is 255 steps, a wrapped angle is off by up to one step; callers keep angles in range.

`writeObstacleRotation(value, mode)` by `RotationMode`: `Full` = 1-byte rotation; `Limited` and `Binary` = u8 holding the orientation integer (0 to 3); `None` = nothing. `readObstacleRotation` decodes `Limited` as `rotation = -orientation * pi/2` and `Binary` as `pi/2` when the byte is non-zero, else 0. Obstacles inside the Update and Map packets do not use this method; they pack the orientation with other bits (see those sections).

World coordinates: x grows to the right and y grows downwards, so the Input flag `up` decreases y. For player rotations (Input `rotation`, `mobile.angle`, and the Player object's rotation) angle 0 points along +x and a positive angle turns towards +y, so a client computes an aim angle as `atan2(dy, dx)` of the world offset. Bullet rotation is different: a bullet is fired at its shooter's rotation plus pi / 2, and its direction is `(sin(rotation), -cos(rotation))`, so bullet rotation 0 points along -y.

### Arrays

`writeArray(items, writer, bytes)` and `readArray(reader, bytes)` (`byteStream.ts`) write a length prefix of `bytes` = 1 (u8, default) or 2 (u16), then the elements with no separator. `writeSet` is the same for a `Set`. A longer source is silently truncated to 255 or 65,535 elements. Element sizes are not on the wire.

### Definition references

`ObjectDefinitions.writeToStream` / `readFromStream` (`common/src/utils/objectDefinitions.ts`) write a definition as its index in its list: **u8 when the list has at most 255 entries, u16 when it has 256 or more** (`overLength = count > 255`). The decoder throws `RangeError` for an index past the end. Sizes at protocol version 1004, measured with the real lists (1003 changed no list; 1004 appended six entries to `Obstacles`, 496 before, and three to `Buildings`, 231 before, without moving an earlier index):

| List | Entries | Index width | Used in |
| --- | --- | --- | --- |
| `Loots` | 290 | **2** | Join skin, Input DropItem/UseItem, Pickup, Debug, player active item and action item, loot objects, inventory weapons |
| `Obstacles` | 502 | **2** | Map objects, obstacle objects, player disguise, Kill weapon (obstacle) |
| `Emotes` | 240 | 1 | Joined, Join, Input Emote, Update emotes |
| `Buildings` | 234 | 1 | Map objects, building objects |
| `Bullets` | 93 | 1 | Update bullets |
| `Skins` | 93 | 1 | player full data |
| `Guns` | 78 | 1 | Kill weapon |
| `Perks` | 44 | 1 | player data perks |
| `Melees` | 27 | 1 | Kill weapon, player back-equipped melee |
| `Explosions` | 24 | 1 | Kill weapon, Update explosions |
| `Badges` | 21 | 1 | Join, Update new players |
| `Decals` | 15 | 1 | decal objects |
| `Armors` | 10 | 1 | player helmet and vest, Debug |
| `Throwables` | 9 | 1 | Kill weapon, projectile objects |
| `MapPings`, `MapIndicators`, `SyncedParticles` | 6 each | 1 | Input MapPing, Update map pings / indicators, synced particles |
| `Backpacks`, `Scopes` | 5 each | 1 | player full data, player items |

The same item can be sent through different lists: a skin is a 2-byte `Loots` index in the Join packet and a 1-byte `Skins` index in player full data.

## Packets

Each table lists the fields after the packet type byte, in wire order. "Cond." is the condition under which the field is present; blank means always.

### GameOver

Server to client. Queued by `Player.sendGameOverPacket` (`server/src/objects/player.ts`) when a player dies or wins, and also queued for each of that player's spectators. `common/src/packets/gameOverPacket.ts`.

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| rank | u8 | 1 | | 1 for a win, else `aliveCount + 1` but at least 2, so a player who did not win is never sent 1 (one killed by a zombie before the match starts could otherwise be). `aliveCount` counts participants, never zombies. |
| teammates | array, u8 length | 1 + 10n | | |
| . playerID | u16 | 2 | | |
| . kills | u8 | 1 | | |
| . damageDone | u16 | 2 | | truncated to an integer |
| . damageTaken | u16 | 2 | | truncated to an integer |
| . timeAlive | u16 | 2 | | seconds, truncated (the server computes a float) |
| . alive | u8 | 1 | | `1` alive, `0` dead; read as `=== 1` |

### Input

Client to server. `common/src/packets/inputPacket.ts`. Built by `InputManager.update` (`client/src/scripts/managers/inputManager.ts`); applied by `Player.processInputs`. One layout for desktop and touch.

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| pingSeq | u8 | 1 | | Bits 0 to 6: sequence number 0 to 127. Bit 7 set: "sequence only", **nothing else follows** (see Cadence). |
| flags | boolean group | 1 | bit 7 of pingSeq clear | bit 0 up, 1 down, 2 left, 3 right, 4 isMobile, 5 mobile.moving (written 0 when not mobile), 6 turning, 7 attacking |
| mobile.angle | rotation, 2 bytes | 2 | isMobile | joystick movement direction, radians |
| rotation | rotation, 2 bytes | 2 | turning | aim direction, radians |
| distanceToMouse | float [0, 256], 2 bytes | 2 | turning | aim distance in game units; step 0.0039 |
| actions | array, u8 length | 1 + ... | | |
| . action byte | u8 | 1 | | bits 0 to 5 `InputActions` value; bits 6 and 7 the slot (0 to 3) for EquipItem, DropWeapon, LockSlot, UnlockSlot, ToggleSlotLock, else 0 |
| . item | `Loots` index | 2 | DropItem, UseItem | |
| . emote | `Emotes` index | 1 | Emote | |
| . ping | `MapPings` index | 1 | MapPing | |
| . position | position | 4 | MapPing | |

Other actions (EquipLastItem, EquipOtherWeapon, SwapGunSlots, Interact, Reload, Cancel, Loot, ExplodeC4) are the action byte alone.

When bit 7 of pingSeq is set, `deserialize` returns an object with only `type`; it does not even store `pingSeq`. On a valid full packet the server stores `pingSeq & 127`.

`processInputs` takes `movement` and, when `isMobile`, `mobile.moving` and `mobile.angle`; it updates `rotation` and `distanceToMouse` only when `turning` is set, so a non-turning packet keeps the last aim.

### Joined

Server to client. `common/src/packets/joinedPacket.ts`. Queued by `Game.activatePlayer` (`server/src/game.ts`) once the join is accepted; it leaves in the next tick's message, before that tick's Update. The Map packet is sent at the same moment with `sendData`, as its own message, so a client receives Map before Joined. The client starts the game on Joined (`Game.startGame`).

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| teamMode | u8 | 1 | | `TeamMode`: 1 solo, 2 duo, 4 squad |
| teamID | u8 | 1 | teamMode != Solo | the player's team, 1 to 255 |
| emote presence | boolean group | 1 | | bit i set when emote slot i (0 to 7) is filled |
| emotes | `Emotes` index each | 1 per set bit | | slots in order 0 to 7, empty slots skipped |

### Join

Client to server, once, as the first message on the socket. `common/src/packets/joinPacket.ts`.

The first three fields are the **frozen prefix**. Every client this project ever ships sends them first and in this encoding, so a server can tell which version it is talking to before decoding anything version-specific. They must never be reordered, resized or preceded by another field.

| Field | Encoding | Bytes | Meaning |
| --- | --- | --- | --- |
| `protocolVersion` | u16 | 2 | Frozen. The sender's protocol version. |
| `platform` | u8 | 1 | Frozen. See "Platform tags". |
| `buildId` | u8 length, then that many ASCII bytes | 1 + n, n ≤ 32 | Frozen. Characters outside `A-Z a-z 0-9 . _ -` are sent as `_`. |
| flags | boolean group, 2 bytes | 2 | `isMobile`, `hasBadge`, then one bit per emote slot 0 to 7. Bit order as for all 16-bit groups (see "Booleans and boolean groups"). |
| `playerToken` | u8 length, then ASCII bytes | 1 + n, n ≤ 64 | The anonymous identity token. Length 0 means none. |
| `name` | player name | 1 to 16 | NUL-terminated UTF-8, see "Strings and player names". |
| `skin` | `Loots` index | 2 | The requested skin. The server keeps it only if the entry is a skin, is not `hideFromLoadout` and has no `rolesRequired` or the player's role is in that list. A player has a role only when the `role` and `password` query parameters of the WebSocket URL match an entry in `Config.roles`. Otherwise the player gets the default skin, `survivor` (`GameConstants.player.defaultSkin`). `Game.activatePlayer` decides. |
| `badge` | `Badges` index | 1 | Present if `hasBadge`. |
| emotes | `Emotes` index each | 1 each | One per emote slot whose flag is set, in slot order. |

Counting the packet type byte, the version is always bytes 1 and 2 of the message, the platform byte 3, and the build id length byte 4.

**Decoding rule.** A receiver reads the prefix, then compares `protocolVersion` with its own. If they differ it must stop: the rest of the message was laid out by another version. `JoinPacket.deserialize` sets `compatible = false` and moves the read index to the end of the buffer, and the server answers with close code 4001. The prefix reader never reads past the end of the buffer and never returns more than the maximum length, whatever the length byte claims, because it runs on bytes from clients it cannot trust to share its layout (`readShortAscii`, `common/src/handshake.ts`). `networkTest` covers an older version of our own layout, upstream's layout, and a message cut off after the version; all three get 4001.

Upstream sent `protocolVersion` after a two-byte flag field and compared it only after decoding the whole packet, so a layout change could fail inside the decoder and surface five seconds later as a timeout.

### Kill

Server to client. `common/src/packets/killPacket.ts`. Built in `Player.die` and `Player.down` (`server/src/objects/player.ts`) and pushed to `game.packets`, so it is appended to **every** connected player's message that tick, with no visibility culling.

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| kfData | u16 | 2 | | bits 0 to 4 `DamageSources`; bit 5 killed; bit 6 downed; bits 7 and 8 credit state (`01` credited player is the victim, `10` a different credited player follows, `00` none); bit 9 attacker present; bits 10 to 15 unused (0) |
| victimId | u16 | 2 | | |
| attackerId | u16 | 2 | bit 9 | |
| creditedId | u16 | 2 | credit state `10` | |
| kills | u8 | 1 | bit 9 or credit state `10` (the encoder follows the same rule since 1003; see Hazard 1) | kill count of the credited player |
| weaponUsed | index | 1 or 2 | by damageSource | Gun: `Guns` (1), Melee: `Melees` (1), Throwable: `Throwables` (1), Explosion: `Explosions` (1), Obstacle: `Obstacles` (2); Gas, BleedOut, FinallyKilled, Disconnect: nothing |
| killstreak | u8 | 1 | weapon definition has `killstreak: true` | killer's streak with that weapon |

Zombies (server-controlled players that are not participants, see `docs/ARCHITECTURE.md`) change two things, both in `Player.die`. A zombie's death sends no Kill packet at all. A player killed by a zombie gets a Kill packet with the zombie as `attackerId`, `kills` 0 and no `creditedId`, and the weapon `zombie_claws` (Melee); in team modes, a downed player finished by a zombie is credited to whoever downed them (`creditedId` and their `kills`), and a zombie is never recorded as the one who downed a player. Bots are ordinary players here.

The comment diagram in `KillPacket.serialize` (`a c c d k s s s s s r r r r r r`) does not match the bit positions the code uses; the table above follows the code.

### Map

Server to client. `common/src/packets/mapPacket.ts`. Serialized once per game in the `GameMap` constructor (`server/src/map.ts`) into `map.buffer` and sent as a whole message by `Game.activatePlayer`. Objects are buildings (unless `hideOnMap`) and obstacles that are visible on the minimap (`GameMap.generateObstacle`).

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| seed | u32 | 4 | | map RNG seed (server uses 0 to 2^31) |
| width | u16 | 2 | | |
| height | u16 | 2 | | |
| oceanSize | u16 | 2 | | |
| beachSize | u16 | 2 | | |
| rivers | array, u8 length | | | rivers and trails |
| . width | u8 | 1 | | |
| . points | array (u8 length) of positions | 1 + 4n | | |
| . isTrail | u8 | 1 | | 255 trail, 0 river |
| objects | array, **u16 length** | | | |
| . category | u8 | 1 | | `ObjectCategory.Obstacle` (1) or `Building` (4); anything else decodes as `undefined` |
| . id | u16 | 2 | | object ID, same as in Update |
| . position | position | 4 | | |
| . (obstacle) definition | `Obstacles` index | 2 | Obstacle | |
| . (obstacle) data | u8 | 1 | Obstacle | `Limited`/`Binary`: orientation in **bits 0 and 1**; otherwise 0 |
| . (obstacle) rotation | rotation, 1 byte | 1 | Obstacle with `rotationMode` Full | |
| . (building) definition | `Buildings` index | 1 | Building | |
| . (building) orientation | u8 | 1 | Building | 0 to 3 |
| . (building) layer | i8 | 1 | Building | |
| places | array, u8 length | | | named places |
| . name | string, max 24 | 1 to 24 | | |
| . position | position | 4 | | |

Rivers a map definition places at exact points (`fixedRivers`, as the `village` creek) are sent in `rivers` like random ones. Place positions are the definition's fractions times the map size plus a random offset of up to 4% of the map size, or exactly those positions when the map sets `exactPlaces` (`GameMap` constructor). Neither changes the layout.

Obstacle scale and layer are not sent; the decoder uses `definition.scale.spawnMax ?? 1`. An obstacle's variation is not sent either, in this packet or in Update. When `definition.variations` is defined, the client uses the object ID modulo `definition.variations` (`Obstacle` in `client/src/scripts/objects/obstacle.ts` and `MapManager` in `client/src/scripts/managers/mapManager.ts`). Decoded rotation: `Limited` = `-orientation * pi/2`, `Binary` = `orientation * pi/2`.

### Pickup

Server to client. `common/src/packets/pickupPacket.ts`. Queued by loot pickup (`server/src/objects/loot.ts`) and by `ThrowableItem` (flare message).

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| pickupData | u8 | 1 | | bit 7 item present; bit 6 message present; bits 0 to 2 `InventoryMessages` value (only when there is no item) |
| item | `Loots` index | 2 | bit 7 | item picked up |

### Report

Server to client, in reply to a Spectate packet with action `Report` (`Player.spectate`). `common/src/packets/reportPacket.ts`.

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| playerID | u16 | 2 | | reported player |
| reportID | string, max 8 | 1 to 8 | | the server sends 8 hex characters (`randomBytes(4)`), so 8 bytes with no terminator |

### Spectate

Client to server. `common/src/packets/spectatePacket.ts`, handled by `Player.spectate`.

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| spectateAction | u8 | 1 | | `SpectateActions` |
| playerID | u16 | 2 | action = SpectateSpecific (3) | player to watch |

Only participants can be watched. The server picks targets from `Game.spectatablePlayers`, which never holds a zombie, or takes the kill leader, who is never a zombie, so a SpectateSpecific naming a zombie finds nobody.

### Update

Server to client, once per tick per connected player (`Player.secondUpdate`). `common/src/packets/updatePacket.ts`.

The packet is a u16 of flags followed by the optional blocks in flag-bit order. A block is present only when its flag bit is set. The server sets a flag only when it has something to send: an array block is omitted, not sent empty.

| Bit | Flag (`UpdateFlags`) | Block |
| --- | --- | --- |
| 0 | PlayerData | player data |
| 1 | DeletedObjects | u16 length, then u16 object IDs |
| 2 | FullObjects | u16 length, then full object blocks |
| 3 | PartialObjects | u16 length, then partial object blocks |
| 4 | Bullets | u8 length, then bullets |
| 5 | Explosions | u8 length, then explosions |
| 6 | Emotes | u8 length, then emotes |
| 7 | Gas | gas state, 15 bytes |
| 8 | GasPercentage | float [0, 1], 2 bytes |
| 9 | NewPlayers | u8 length, then new players |
| 10 | DeletedPlayers | u8 length, then u16 player IDs |
| 11 | AliveCount | u8 |
| 12 | Planes | u8 length, then planes |
| 13 | MapPings | u8 length, then map pings |
| 14 | MapIndicators | u8 length, then map indicators |
| 15 | KillLeader | u16 id, u8 kills |

The flag word is big-endian: bits 8 to 15 are the first byte.

#### Player data

Always present in practice: `Player.secondUpdate` always sets `pingSeq` and `blockEmoting`, and `UpdatePacket.serialize` includes the block when the object has any key. It describes the player being watched (`this.spectating ?? this`), except `pingSeq`, which is always the connection's own. `serializePlayerData` / `deserializePlayerData`.

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| presence word | boolean group, 16 bits | 2 | | bit 0 minMax, 1 health, 2 adrenaline, 3 shield, 4 zoom, 5 layer, 6 id, 7 teammates, 8 highlightedPlayers, 9 inventory, 10 lockedSlots, 11 items, 12 activeC4s, 13 perks, 14 teamID, **15 blockEmoting (a value, not a presence bit)** |
| presence byte | boolean group | 1 | | bit 0 infection, bit 1 reserved (upstream's disabled `updatedPerks`, always written 0), bit 2 zombieKills, bits 3 to 7 unused |
| pingSeq | u8 | 1 | | echo of the last input `pingSeq` the server accepted (0 to 127) |
| maxHealth | f32 | 4 | minMax | |
| minAdrenaline | f32 | 4 | minMax | |
| maxAdrenaline | f32 | 4 | minMax | |
| health | float [0, 1], 2 bytes | 2 | health | normalised; step 1.5e-5 |
| adrenaline | float [0, 1], 2 bytes | 2 | adrenaline | normalised |
| shield | float [0, 1], 2 bytes | 2 | shield | normalised |
| infection | float [0, 1], 2 bytes | 2 | infection (presence byte bit 0) | normalised. Note: after shield, although its bit is in the second group |
| zoom | u8 | 1 | zoom | scope zoom level |
| layer | i8 | 1 | layer | |
| id.spectating | u8 | 1 | id | 255 when spectating, 0 otherwise |
| id.id | u16 | 2 | id | ID of the player being shown |
| teammates | array, u8 length | 1 + 9n | teammates | |
| . status | u8 | 1 | | bit 1 downed, bit 0 disconnected |
| . id | u16 | 2 | | |
| . position | position | 4 | | |
| . normalizedHealth | float [0, 1], 1 byte | 1 | | step 0.0039 |
| . colorIndex | u8 | 1 | | |
| highlightedPlayers | array, u8 length | 1 + 3n | highlightedPlayers | |
| . id | u16 | 2 | | |
| . normalizedHealth | float [0, 1], 1 byte | 1 | | |
| inventory | | | inventory | see below |
| lockedSlots | u8 | 1 | lockedSlots | bit mask of locked weapon slots |
| items | | | items | see below |
| activeC4s | u8 | 1 | activeC4s | 255 when the player has live C4, else 0 |
| perks | array (u8 length) of `Perks` index | 1 + n | perks | |
| teamID | u8 | 1 | teamID | |
| zombieKills | u16 | 2 | zombieKills (presence byte bit 2) | zombies the watched player has killed. The last field of player data, after teamID. |

**`zombieKills`** is sent only in a game that has had a zombie (`Game.hadZombies`, set by the first `spawnZombie` in `server/src/ai/participants.ts`, which also marks every connected player so that each is sent its 0). In such a game it is sent in a player's first Update, whenever the value changes (`Player.zombieKills` marks `dirty.zombieKills`), and when the player starts spectating, when it describes the spectated player. The server clamps it to 65,535. It costs 0 bytes when absent and 2 when present. A client that has never received it shows no zombie counter (`#zombie-kill-counter` in `client/index.html` stays hidden). Zombie kills are never counted in `kills` or in the inventory weapon `kills` byte.

**Inventory** (weapon slots):

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| activeWeaponIndex | u8 | 1 | | 0 to 3 |
| slot flags | boolean group | 1 | | bits 0 to 3: slot i holds a weapon; bits 4 to 7: slot i has a count |
| then for each slot i = 0..3 with bit i set: | | | | |
| . definition | `Loots` index | 2 | | |
| . count | u8 | 1 | bit 4 + i | ammo in a gun, or count of a countable item (throwables) |
| . kills | u8 | 1 | definition has `killstreak: true` | |

**Items** (healing items, ammo, scopes, throwables):

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| presence bits | `ceil(itemKeysLength / 8)` u8 groups | 5 at versions 1002 to 1004 | | `itemKeysLength` = 33. Bit `k mod 8` of byte `k div 8` is set when item key `k` has a count above 0. Key order is `itemKeys` (`common/src/defaultInventory.ts`): HealingItems, Ammos, Scopes, Throwables, each in list order. At versions 1002 to 1004 that is keys 0 to 4 HealingItems (`Loots` indices 128 to 132), 5 to 18 Ammos (78 to 91), 19 to 23 Scopes (148 to 152) and 24 to 32 Throwables (119 to 127). The lists are the full `HealingItems`, `Ammos`, `Scopes` and `Throwables` definition lists, with nothing filtered out. Bits past the last key are 0. |
| counts | u16 each | 2 per set bit | | in key order |
| scope | `Scopes` index | 1 | | active scope |

#### Deleted objects

u16 count, then a u16 object ID per object that left the player's view or was destroyed. Sent only on ticks when visibility is recalculated (see Cadence).

#### Full and partial object blocks

Each object block starts with its ID and category, then the category's fields:

- **Full block** (FullObjects): `id` u16, `category` u8, partial fields, full fields.
- **Partial block** (PartialObjects): `id` u16, `category` u8, partial fields.

On the server, `BaseGameObject.serializePartial` (`server/src/objects/gameObject.ts`) writes id + category + partial fields into the object's `partialStream`, and `serializeFull` also writes the full fields into a separate `fullStream`; `UpdatePacket.serialize` copies `partialStream` then `fullStream` for a full block. An object is serialized once per tick and the same bytes go to every player who sees it. `secondUpdate` leaves objects that are in the full list out of the partial list, but it adds newly joined teammates to the full set after the partial list is built, so a new teammate can appear in both lists of one packet. A decoder should apply full blocks before partial ones, as `deserialize` returns them.

A full block is sent when the object enters the player's view or is fully dirty; a partial block when only partially dirty. Categories with no full fields (DeathMarker, Decal, SyncedParticle) have identical full and partial blocks. The decoder looks up `ObjectSerializations[category]`; an unknown category makes it throw.

The partial fields of several categories do not carry the definition (Obstacle, Loot, Building, Parachute, Projectile). A client must have received a full block for that ID first to interpret them.

##### Player (category 0)

Partial:

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| position | position | 4 | | |
| rotation | rotation, 2 bytes | 2 | | |
| actAnim | u8 | 1 | | bit 7 animation present; bits 3 to 6 `AnimationType` (0 to 15); bits 1 and 2 `PlayerActions` (0 to 3); bit 0 action present |
| action item | `Loots` index | 2 | decoder: action present and action = UseItem (2). Encoder: action present and `action.item` defined | healing item being used |

Full:

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| layer | i8 | 1 | | |
| flags | boolean group, 16 bits | 2 | | bit 0 dead, 1 downed, 2 beingRevived, 3 invulnerable, 4 has reloadMod, 5 halloweenThrowableSkin, 6 has helmet, 7 has vest, 8 has disguise, 9 infected, 10 has back-equipped melee, 11 hasBubble, 12 activeOverdrive, 13 hasMagneticField, 14 isCycling, 15 emitLowHealthParticles |
| teamID | u8 | 1 | | 1 to 255 in team modes; 0 means no team (a zombie, and every player in solo). The lowest free id is given to a new team, so the ids of teams that are gone are reused within a game (`Game.nextTeamID`). |
| activeItem | `Loots` index | 2 | | held weapon |
| sizeMod | float [0, 4], 1 byte | 1 | | step 0.0157 |
| reloadMod | float [0, 4], 1 byte | 1 | bit 4 | |
| skin | `Skins` index | 1 | | |
| helmet | `Armors` index | 1 | bit 6 | |
| vest | `Armors` index | 1 | bit 7 | |
| backpack | `Backpacks` index | 1 | | |
| activeDisguise | `Obstacles` index | 2 | bit 8 | |
| backEquippedMelee | `Melees` index | 1 | bit 10 | |

##### Obstacle (category 1)

Partial:

| Field | Encoding | Bytes | Meaning |
| --- | --- | --- | --- |
| flags | boolean group | 1 | bit 0 dead, 1 playMaterialDestroyedSound, 2 waterOverlay, 3 powered |
| scale | scale | 1 | |

Full:

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| definition | `Obstacles` index | 2 | | |
| position | position | 4 | | |
| layer | i8 | 1 | | |
| obstacleData | u8 | 1 | | door (`definition.isDoor`): bit 0 locked, bits 1 and 2 door offset (0 to 3). Activatable (`definition.isActivatable`, not a door): bit 0 activated. `Limited`/`Binary` rotation mode: orientation in **bits 3 and 4**. |
| rotation | rotation, 1 byte | 1 | `definition.rotationMode` = Full | step 1.41 degrees |

Decoded rotation for `Limited`: `-orientation * pi/2`; for `Binary`: `orientation * pi/2`; `None`: 0.

Variation is not part of `obstacleData` or any other field. A client derives it as object ID modulo `definition.variations`, as for the Map packet.

##### DeathMarker (category 2)

Partial only: position (4), layer i8 (1), isNew u8 (1, 255 or 0), playerID u16 (2). 8 bytes.

##### Loot (category 3)

Partial: position (4), layer i8 (1).

Full: definition `Loots` index (2); u16 with bit 15 = isNew and bits 0 to 14 = count (0 to 32,767).

A `Loot` is never created with a count of 0 or less (its constructor throws), so a stack on the wire has at least 1. A count of 0 means an unbounded stack: the server holds the count as `Infinity`, which `writeUint16` writes as 0. Maps such as `arena` and `singleGun` spawn ammo, throwables and healing items this way. Picking one up fills the player's stock to the backpack capacity and leaves the loot in place, so a client must not show 0 as an empty stack. A finite count above 32,767 would set the isNew bit, and the server never creates one.

##### Building (category 4)

Partial: flags boolean group (1: bit 0 dead, bit 1 has puzzle, bit 2 puzzle solved, bit 3 puzzle errorSeq), layer i8 (1). The decoder sets `puzzle` only when bit 1 is set.

Full: definition `Buildings` index (1), position (4), orientation u8 (1, 0 to 3).

##### Decal (category 5)

Partial only: definition `Decals` index (1), position (4), rotation by `definition.rotationMode` using `writeObstacleRotation` (Full 1 byte, Limited/Binary u8 orientation, None 0 bytes), layer i8 (1).

##### Parachute (category 6)

Partial: height, float [0, 1], 1 byte. Full: position (4).

##### Projectile (category 7)

Partial: position (4), rotation 2 bytes (2), layer i8 (1), height float [0, `projectiles.maxHeight` = 5], 1 byte (1, step 0.0196).

Full: definition `Throwables` index (1); flags boolean group (1: bit 0 halloweenSkin, bit 1 activated); if `definition.c4`: throwerTeamID u8 (1), tintIndex u8 (1).

##### SyncedParticle (category 8)

Partial only. Which optional fields follow depends on the definition:

| Field | Encoding | Bytes | Cond. (decoder) |
| --- | --- | --- | --- |
| definition | `SyncedParticles` index | 1 | |
| startPosition | position | 4 | |
| endPosition | position | 4 | |
| layer | i8 | 1 | |
| age | float [0, 1], 1 byte | 1 | |
| lifetime | float [def.lifetime.min, max], 1 byte | 1 | `definition.lifetime` is an object |
| angularVelocity | float [min, max], 1 byte | 1 | `definition.angularVelocity` is an object |
| scale.start, scale.end | scale | 2 | `definition.scale` is an object |
| alpha.start, alpha.end | float [0, 1], 1 byte each | 2 | `definition.alpha` is an object |
| variant | u8 | 1 | `definition.variations` defined |
| creatorID | u16 | 2 | `definition.hasCreatorID` |

The encoder decides the last four from the data instead (`scale !== undefined`, `alpha !== undefined`, `variant !== undefined`, `creatorID !== undefined`); see Hazards.

#### Bullets

u8 count, then per bullet (`BaseBullet.serialize` / `BaseBullet.deserialize`, `common/src/utils/baseBullet.ts`):

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| definition | `Bullets` index | 1 | | |
| initialPosition | position | 4 | | |
| rotation | rotation, 2 bytes | 2 | | |
| layer | i8 | 1 | | |
| rangeVariance | float [0, 1], **4 bytes** | 4 | | |
| reflectionCount | u8 | 1 | | |
| sourceID | u16 | 2 | | shooter object ID |
| flags | boolean group, 16 bits | 2 | | bit 0 has modifiers, 1 speed mod, 2 range mod, 3 tracer opacity mod, 4 tracer width mod, 5 tracer length mod, 6 saturate, 7 thin, 8 split, 9 shotFX, 10 lastShot, 11 cycle, 12 reflective; 13 to 15 unused |
| speed mod | float [0, 4], 1 byte | 1 | bits 0 and 1 | |
| range mod | float [0, 4], 1 byte | 1 | bits 0 and 2 | |
| tracer opacity mod | float [0, 4], 1 byte | 1 | bits 0 and 3 | |
| tracer width mod | float [0, 4], 1 byte | 1 | bits 0 and 4 | |
| tracer length mod | float [0, 4], 1 byte | 1 | bits 0 and 5 | |
| range override | float [0, `definition.range * (range mod ?? 1)`], 2 bytes | 2 | `definition.allowRangeOverride` | `maxDistance` |

Damage and damage-to-obstacle modifiers are not sent. Bullets are culled to those whose path crosses the player's screen rectangle.

#### Explosions

u8 count, then per explosion: definition `Explosions` index (1), position (4), layer i8 (1). Culled to the screen rectangle and 128 units.

#### Emotes

u8 count, then per emote: definition `Emotes` index (1), playerID u16 (2). Only emotes from visible players.

#### Gas

15 bytes: state u8 (`GasState`), currentDuration u8 (seconds of the current stage), oldPosition (4), newPosition (4), oldRadius float [0, 2048] 2 bytes, newRadius float [0, 2048] 2 bytes (step 0.03125 units), boolean group with bit 0 = finalStage.

#### GasPercentage

Float [0, 1], 2 bytes: completion ratio of the current stage.

#### New players

u8 count, then per player: id u16, name (player name, 1 to 16 bytes), decorations u8 (bit 1 has colour, bit 0 has badge), nameColor u24 if bit 1 (RGB), badge `Badges` index (1) if bit 0. The first Update a player receives lists every player in the game; later ones list players who joined that tick. Bots and zombies are listed like anyone else. Every zombie has the name `Zombie`.

#### Deleted players

u8 count, then u16 IDs.

An ID appears here when a player object is taken out of the game, and then it also appears in Deleted objects of the same Update. For a real player that happens only in `Game.removePlayer`, when the socket closes and `Player.canDespawn` is still true. `canDespawn` becomes false once the player takes damage, is downed or dies, or presses the interact key. A real player who is killed and then disconnects is therefore never listed, and stays in the world as a dead Player object.

Players without a socket (bots and zombies, and the dummies of the `gunsTest` and debug maps) are removed by `Game.removeAiPlayer`. A dead one is removed on the tick after it died, after that tick's Kill packet has named it, so its ID is listed here then. A living one removed by the server is listed at once if it is a zombie or a bot nothing has happened to yet. Any other living bot first dies as a `Disconnect` (a Kill packet) and is listed on the next tick.

What a leaver causes depends on the map. On a map whose spawn mode is not `fixed` (every real map, `village` with its `edge` spawn included) a living leaver is killed at once, so `canDespawn` becomes false: other clients receive a Kill (source `Disconnect`, or the credited attacker) and no Deleted players entry. On a map with `spawn: { mode: "fixed" }`, such as `arena`, `singleBuilding`, `singleObstacle`, `singleGun`, `layoutFixes` and `bunkerSpawnTest`, a leaver is not killed. If `canDespawn` is still true they are removed and listed here and in Deleted objects. Otherwise they stay as an idle Player object.

#### Alive count

u8. Above 255 it wraps. It counts participants (real players and bots) and never zombies (`Game.aliveCount` is `livingPlayers` minus `livingZombies`).

#### Planes

u8 count, then per plane: position as `writeVector` over `[-1924, 3848]` on both axes with 3 bytes per axis (6), direction rotation 2 bytes (2).

#### Map pings

u8 count, then per ping: definition `MapPings` index (1), position (4), playerId u16 (2) if `definition.isPlayerPing`.

#### Map indicators

u8 count, then per indicator: id u8, boolean group (bit 0 positionDirty, bit 1 definitionDirty, bit 2 dead), position (4) if positionDirty, definition `MapIndicators` index (1) if definitionDirty.

#### Kill leader

id u16 (65,535 when there is no kill leader; the server writes -1), kills u8. A zombie is never kill leader (`Game.updateKillLeader`).

### Debug

Client to server; the server acts on it only when `NODE_ENV === "development"` (`Game.onMessage`). `common/src/packets/debugPacket.ts`.

| Field | Encoding | Bytes | Cond. | Meaning |
| --- | --- | --- | --- | --- |
| flags | boolean group | 1 | | bit 0 overrideZoom, 1 noClip, 2 invulnerable, 3 spawn loot, 4 spawnDummy, 5 dummy has vest, 6 dummy has helmet |
| speed | f32 | 4 | | |
| layerOffset | i8 | 1 | | |
| zoom | u8 | 1 | bit 0 | |
| spawnLootType | `Loots` index | 2 | bit 3 | |
| dummyVest | `Armors` index | 1 | bits 4 and 5 | |
| dummyHelmet | `Armors` index | 1 | bits 4 and 6 | |

## Cadence

### Server

- **Tick rate.** `GameConstants.tps` = 40. `Game.tick` reschedules itself with `setTimeout(idealDt - elapsed)`, so ticks are nominally 25 ms apart.
- **Per tick, per connected player** (`Player.secondUpdate`), one WebSocket message is sent. It contains, in order: the packets queued on that player with `sendPacket` since the last message (Joined, Pickup, GameOver, Report), then that tick's Update, then every packet in `game.packets` (Kill packets, shared by all players). Packets queued after `secondUpdate` in a tick (for example GameOver from the win check at the end of `Game.tick`) go out with the next tick's message.
- **Map** is the exception: it is sent with `sendData` as a message of its own when the join is accepted.
- **Players without a socket** (bots, zombies) are in the game's player sets but get no message: `Player.secondUpdate` returns before building their Update and drops whatever was queued for them. `Player.buildUpdatesWithoutSocket` switches this off for tests that measure the cost.
- **Serialization order within a tick.** All players move (`player.update`), then every partially dirty object is serialized, then every fully dirty one, then each player's `secondUpdate` assembles its packet from the cached bytes.
- **Visibility.** Recalculated in `secondUpdate` when `ticksSinceLastUpdate > 8` (every ninth tick, 225 ms), or when `game.updateObjects` or `player.updateObjects` is set (objects created or removed, layer or scope changes and similar). The visible set is the objects in a square of side `zoom * 2 + 8` centred on the watched player (`screenHitbox`). Objects that left the square go in DeletedObjects; objects that entered go in FullObjects. On other ticks only dirty objects already in view are sent.
- **First Update** (`_firstPacket`) always carries gas, gas percentage, alive count, kill leader, all players as new players, and every map indicator with both dirty flags set.
- **Starting to spectate** (`startedSpectating`) forces every optional player-data field into the next Update.

### Client

- **When input is evaluated.** `InputManager.update` is called from `Game.tick`, which `Game.processUpdate` calls at the end of handling each Update packet (`client/src/scripts/game.ts`). Input is therefore evaluated once per received Update, not once per rendered frame. It is skipped while `!gameStarted`, and while `gameOver && !spectating`.
- **When input is sent.** An Input packet is sent if there is no previous packet, if `areDifferent(last, current)` is true, or if `_inputPacketTimer >= 100`. The timer adds `Game.serverDt` (time between the last two Updates) on each call and resets on send, so the 100 ms is measured in Update arrivals: at 40 TPS, an unchanged input is resent about every fourth Update.
- **`areDifferent`** (`common/src/packets/inputPacket.ts`): true if the new packet has any action; or any of `movement.up/down/left/right` differ; or `isMobile` differs; or, when mobile, `mobile.moving` or `mobile.angle` differ; or `attacking`, `turning`, `rotation` or `distanceToMouse` differ. Comparison is `!==` on the unquantised values, so any change in aim, however small, triggers a send. `pingSeq` is not compared. `turning` is set by pointer movement and cleared after every evaluation, so a moving mouse produces a packet per Update.

### Ping sequence (`pingSeq`)

- **Client.** `Game.takePingSeq` returns `(previous + 1) % 128`, starting at 0, and stores `Date.now()` in `seqsSent[n]`. It is called on every input evaluation, whether or not the packet is then sent, so sent packets skip numbers. `InputManager.update` adds 128 when `Game.gameOver` is set.
- **High bit.** Bit 7 set means "sequence only": the encoder stops after the pingSeq byte, and the decoder returns nothing but the type. The client sets it on its game-over screen while spectating.
- **Server.** `Player.processInputs` stores the packet's `pingSeq`; `Game.onMessage` calls it only for joined, living players while the game is not over. Every Update's player data carries the stored value, so the same number is echoed on every tick until a newer input arrives. Before any input the echo is 0.
- **Ping.** `UIManager.updateUI` (`client/src/scripts/managers/uiManager.ts`) looks up `seqsSent[pingSeq]`. If present it records `Date.now() - sentTime` as the ping and clears the slot, so each number is measured once. The value is the round trip plus up to one tick of server wait plus the client's processing delay. Because input is ignored for dead players, the echo stops advancing while spectating and the ping graph stops.

### Measured cost

Measured with `tests/src/stressTest.ts` at protocol version 1001, before the `village` map, bots and zombies existed and before the tick log had its `ai` figure. They have not been repeated at 1002. Tick times are from the game worker's own log. The first two rows are a production-mode server on a single development machine with the clients on the same machine, so they describe message sizes and simulation cost, not network conditions. The third is the staging container on Railway (shared virtual CPUs) with the clients on another continent.

| Scenario | Clients | Tick, average | Tick, worst | Ticks over the 25 ms budget | Down per client | Up per client | Largest message |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `normal` map (1632 units), bots spread out, 110 s | 41 | 0.9 to 1.2 ms | 4.1 ms | 0 | 1.1 to 1.4 kB/s, 38 msg/s | 0.23 to 0.28 kB/s, 25 msg/s | 27,160 B (the Map packet, once) |
| `melee_madness` map (384 units), everyone in view and fighting, 75 s | 40 falling to 21 | 0.8 to 1.2 ms | 5.4 ms | 0 | 3.3 to 5.7 kB/s, 39 msg/s | 0.25 to 0.29 kB/s, 26 msg/s | 4,145 B |
| Staging, `normal` map, bots spread out and not fighting, 170 s, over the internet | 40 simulated plus 2 browsers | 2.5 to 3.3 ms | 23.2 ms | 0 | 1.1 to 1.5 kB/s, 38 to 40 msg/s | 0.24 to 0.29 kB/s, 23 to 28 msg/s | 26,789 B (the Map packet, once) |

The staging host's cores are about three times slower than the development machine's for this work, and its worst tick came close to the budget once in 170 seconds with the average at an eighth of it. Anything added to the tick has to be judged on that host, not locally.

These are payload bytes. Each message also costs WebSocket, TLS and TCP/IP framing, roughly 60 to 70 bytes, which at 40 messages a second adds about 2.5 kB/s in each busy direction: more than the payload on a quiet map.

What a phone on mobile data would notice:

- **Not the in-match traffic.** Under 10 kB/s including framing in the worst case measured, about 30 MB an hour.
- **The first load.** A first visit in the `normal` mode downloads about 0.45 MB of script (gzipped), 3.8 MB of sprite atlases (2.1 MB at low resolution) and a 6.1 MB audio atlas, roughly 11 to 15 MB before the first match (figures from before the start-up was reordered; not measured again). The audio atlas is the largest single item. The menu now waits only for the scripts, styles, fonts, translations, the server list and the renderer's set-up; the atlases download in the background, a match waits for them, and the menu music streams once they are in (see "Start-up" in `docs/ARCHITECTURE.md`).
- **Packet loss.** Everything rides one TCP connection at 40 messages a second, so one lost packet delays all later ones. Expect visible stalls on a weak signal.
- **Any drop of the connection ends the match** for that player (see "Not built yet: reconnecting").
- **Radio and battery.** The client sends about 25 small messages a second even when idle input repeats, so the radio never sleeps during a match.

## Disconnect reasons

The game server ends a connection by closing the WebSocket with one of these codes (`DisconnectCode`, `common/src/handshake.ts`). 4000 to 4999 is the range the WebSocket specification reserves for applications. A client acts on the code. The close reason text (at most 120 bytes) is for people and logs and may change freely. Codes are never renumbered or reused.

| Code | Name | Sent when | What the client does |
| --- | --- | --- | --- |
| 4001 | `ProtocolMismatch` | The Join prefix carries a different `protocolVersion`. | Update screen. |
| 4002 | `ClientOutdated` | Same protocol, but the server enforces a client build and the build id differs. | Update screen. |
| 4003 | `JoinTimeout` | No Join packet within 5 seconds of the socket opening. | Shows the reason; back to the menu. |
| 4004 | `Rejected` | A server plugin refused the join. | Shows the reason. |
| 4005 | `TooManyFromAddress` | Too many game sockets are open, or too many joins were tried, from the player's address (an IPv6 /64). The socket is accepted and closed at once, before any packet. | Its own sentence ("too many players are connected from your network"); back to the menu or the party's lobby. |
| 4006 | `GameFull` | The match already holds `maxPlayersPerGame` participants, counting bots, joins in flight and places promised to party members. Accepted and closed at once, before any packet. | Its own sentence ("that match just filled up"); back to the menu or the party's lobby. |
| 4010 | `GameEnded` | The match finished; sent to everyone still connected one second after the winner is decided. | Normal end of match. |
| 4011 | `GameKilled` | The server shut the match down (map switch, restart). | Shows the reason; back to the menu. |
| 4020 | `TooMuchTraffic` | The socket sent more than the limits allow: a frame over 1,024 bytes (`maxFrameBytes`), a text frame, more than 4 packets in one frame (`maxPacketsPerFrame`), or more frames than a budget that refills at 80 a second (`framesPerSecond`) up to 4,800 (`frameBurst`, a 120-second stall at 40 inputs a second); or a frame the server cannot decode, or 5 frames it could decode but failed to handle (`maxMessageErrors`). A new socket's frame budget starts at 160 (`frameStartBudget`), not at the full 4,800. Limits in `server/src/gameManager.ts` and `Game.onMessage`. A frame over 16 KiB is closed by the WebSocket layer itself, without this code. | Shows the reason; back to the menu. It is not an update code. |
| 1000 with no reason, or 1006 | | The transport closed: the network dropped, the tab was suspended, or the server process died. | "Connection lost". |

There is no in-band disconnect packet: `PacketType.Disconnect` is never serialized.

## Enumerations

Values are the numbers on the wire. Sources: `common/src/constants.ts` unless stated.

**`PacketType`** (`common/src/packets/packet.ts`; wire byte = value - 1): Disconnect 0 (never on the wire), GameOver 1, Input 2, Joined 3, Join 4, Kill 5, Map 6, Pickup 7, Report 8, Spectate 9, Update 10, Debug 11.

**`ObjectCategory`**: Player 0, Obstacle 1, DeathMarker 2, Loot 3, Building 4, Decal 5, Parachute 6, Projectile 7, SyncedParticle 8.

**`InputActions`** (6 bits on the wire): EquipItem 0, EquipLastItem 1, EquipOtherWeapon 2, DropWeapon 3, DropItem 4, SwapGunSlots 5, LockSlot 6, UnlockSlot 7, ToggleSlotLock 8, Interact 9, Reload 10, Cancel 11, UseItem 12, Emote 13, MapPing 14, Loot 15, ExplodeC4 16.

**`SpectateActions`**: BeginSpectating 0, SpectatePrevious 1, SpectateNext 2, SpectateSpecific 3, SpectateKillLeader 4, Report 5.

**`PlayerActions`** (2 bits): None 0, Reload 1, UseItem 2, Revive 3.

**`AnimationType`** (4 bits): None 0, Melee 1, Downed 2, ThrowableCook 3, ThrowableThrow 4, GunFire 5, GunFireAlt 6, GunClick 7, Revive 8.

**`GasState`**: Inactive 0, Waiting 1, Advancing 2.

**`Layer`** (i8): Basement -2, ToBasement -1, Ground 0, ToUpstairs 1, Upstairs 2.

**`TeamMode`**: Solo 1, Duo 2, Squad 4.

**`DamageSources`** (`common/src/packets/killPacket.ts`, 5 bits): Gun 0, Melee 1, Throwable 2, Explosion 3, Gas 4, Obstacle 5, BleedOut 6, FinallyKilled 7, Disconnect 8.

**`InventoryMessages`** (3 bits, Pickup): NotEnoughSpace 0, ItemAlreadyEquipped 1, BetterItemEquipped 2, CannotUseFlare 3.

**`RotationMode`** (not on the wire itself, but selects obstacle and decal layouts): Full 0, Limited 1, Binary 2, None 3.

**`UpdateFlags`** (`common/src/packets/updatePacket.ts`): see the Update table; PlayerData 1, DeletedObjects 2, FullObjects 4, PartialObjects 8, Bullets 16, Explosions 32, Emotes 64, Gas 128, GasPercentage 256, NewPlayers 512, DeletedPlayers 1024, AliveCount 2048, Planes 4096, MapPings 8192, MapIndicators 16384, KillLeader 32768.

**Orientation** (`common/src/typings.ts`): 0 to 3, quarter turns. **Variation**: 0 to 7.

`DataSplitTypes` in `packet.ts` is not on the wire; the client uses it only to attribute received bytes in the network graph.

## Worked examples

Produced by `cd tests && bun src/protocolExamples.ts` (also `bun run protocolExamples`). Each example is encoded with the real serializers, printed, decoded with the real deserializers and checked against the inputs within the precision in "Primitive encodings". The field sizes in each annotation are checked to add up to the bytes written. The first byte of each packet is the wire type byte (`PacketType - 1`).

```
### Desktop Input packet
12 bytes: 01 05 c9 9f ff 78 80 02 40 0c 00 82

offset  bytes                    field
     0  01                       packet type: PacketType.Input (2) - 1 = 1
     1  05                       pingSeq = 5 (high bit clear: full packet follows)
     2  c9                       boolean group: up, down, left, right, isMobile, moving, turning, attacking
     3  9f ff                    rotation, writeRotation2(pi/4)
     5  78 80                    distanceToMouse, writeFloat(120.5, 0, 256, 2)
     7  02                       actions length = 2 (uint8)
     8  40                       action 0: EquipItem (0) + (slot 1 << 6) = 0x40
     9  0c                       action 1: UseItem (12)
    10  00 82                    action 1 item: Loots index of "cola" = 130 (uint16, Loots has 290 entries)
decoded: rotation 0.7853622101741295 (sent 0.7853981633974483), distanceToMouse 120.50183871213855 (sent 120.5)
```

`c9` = `1100 1001`: bit 0 up, bit 3 right, bit 6 turning, bit 7 attacking. `9f ff` = 40959 = trunc((0.125 + 0.5) * 65535 + 0.5).

```
### Touch Input packet
18 bytes: 01 06 70 40 00 d1 7c c7 ff 02 0d 00 0e 02 80 00 40 08

offset  bytes                    field
     0  01                       packet type: Input - 1 = 1
     1  06                       pingSeq = 6
     2  70                       boolean group: isMobile (bit 4), moving (bit 5), turning (bit 6)
     3  40 00                    mobile.angle, writeRotation2(-pi/2)
     5  d1 7c                    rotation, writeRotation2(2)
     7  c7 ff                    distanceToMouse, writeFloat(200, 0, 256, 2)
     9  02                       actions length = 2
    10  0d                       action 0: Emote (13)
    11  00                       action 0 emote: Emotes index of "happy_face" = 0 (uint8, Emotes has 240 entries)
    12  0e                       action 1: MapPing (14)
    13  02                       action 1 ping: MapPings index of "arrow_ping" = 2 (uint8)
    14  80 00                    action 1 position x, writePosition (uint16)
    16  40 08                    action 1 position y, writePosition (uint16)
decoded: mobile.angle -1.5707723579793507, rotation 2.000005906773781, ping at (962.0146791790646, 481.24220645456626)
```

Order of the two rotations: `mobile.angle` first, then the aim `rotation`. The four direction bits are 0 for a touch player; direction comes from `mobile.angle` and `moving`.

```
### Sequence-only Input packet (pingSeq high bit set)
2 bytes: 01 87

offset  bytes                    field
     0  01                       packet type: Input - 1 = 1
     1  87                       pingSeq = 7 + 128; nothing follows
decoded: {"type":2} (only the type survives)
```

```
### Two Spectate packets in one message
6 bytes: 08 03 00 2a 08 02

offset  bytes                    field
     0  08                       packet type: PacketType.Spectate (9) - 1 = 8
     1  03                       spectateAction = SpectateSpecific (3)
     2  00 2a                    playerID = 42 (uint16 object ID)
     4  08                       packet type: Spectate - 1 = 8
     5  02                       spectateAction = SpectateNext (2); no playerID
decoded: 2 packets, SpectateSpecific(42) then SpectateNext
```

```
### Joined packet
7 bytes: 02 02 03 0b 00 01 02

offset  bytes                    field
     0  02                       packet type: PacketType.Joined (3) - 1 = 2
     1  02                       teamMode = Duo (2)
     2  03                       teamID = 3 (present because teamMode != Solo)
     3  0b                       emote presence bits: slots 0, 1, 3 = 0b00001011
     4  00                       emote slot 0: "happy_face" = 0
     5  01                       emote slot 1: "sad_face" = 1
     6  02                       emote slot 3: "thumbs_up" = 2
decoded: teamMode 2, teamID 3, emotes ["happy_face","sad_face",null,"thumbs_up",null,null,null,null]

### Joined packet, solo, no emotes
3 bytes: 02 01 00

offset  bytes                    field
     0  02                       packet type: Joined - 1 = 2
     1  01                       teamMode = Solo (1); no teamID
     2  00                       emote presence bits = 0
```

```
### Update packet
49 bytes: 09 89 0f 00 52 00 05 bf ff 30 00 00 2a 00 01 00 11 00 01 00 64 03 42 8f 9f bb 00 00 17 80 01 00 01 00 2a 00 43 dc 9e 56 57 41 a8 80 00 25 00 2a 05

offset  bytes                    field
     0  09                       packet type: PacketType.Update (10) - 1 = 9
     1  89 0f                    flags (uint16): PlayerData|DeletedObjects|FullObjects|PartialObjects|GasPercentage|AliveCount|KillLeader = 0x890f
     3  00 52                    player data: presence group 1 (uint16): bits 1 health, 4 zoom, 6 id = 0x0052
     5  00                       player data: presence group 2 (uint8): bit 0 = infection
     6  05                       player data: pingSeq echo = 5
     7  bf ff                    player data: health, writeFloat(0.75, 0, 1, 2)
     9  30                       player data: zoom = 48
    10  00                       player data: id.spectating = 0
    11  00 2a                    player data: id.id = 42
    13  00 01                    deleted objects: count = 1 (uint16)
    15  00 11                    deleted objects: id 17
    17  00 01                    full objects: count = 1 (uint16)
    19  00 64                    full object: id 100
    21  03                       full object: category Loot (3)
    22  42 8f                    full object, loot partial: position x
    24  9f bb                    full object, loot partial: position y
    26  00                       full object, loot partial: layer = 0 (int8)
    27  00 17                    full object, loot full: Loots index of "ak47" = 23 (uint16)
    29  80 01                    full object, loot full: isNew (bit 15) + count 1 = 0x8001
    31  00 01                    partial objects: count = 1 (uint16)
    33  00 2a                    partial object: id 42
    35  00                       partial object: category Player (0)
    36  43 dc                    player partial: position x
    38  9e 56                    player partial: position y
    40  57 41                    player partial: rotation, writeRotation2(-1)
    42  a8                       player partial: animation/action byte: 128 + (GunFire 5 << 3) = 0xa8
    43  80 00                    gas progress, writeFloat(0.5, 0, 1, 2)
    45  25                       alive count = 37
    46  00 2a                    kill leader: id 42
    48  05                       kill leader: kills 5
decoded: health 0.7499961852445258, loot at (500.2370641641871, 1200.4926222629128), player at (510.0133974212253, 1190.0116884107729) rotation -1.0000269222024365, gasProgress 0.5000076295109483
```

Both 16-bit flag words show the byte order: `89 0f` is bits 15 (KillLeader), 11 (AliveCount), 8 (GasPercentage) in the first byte and bits 0 to 3 in the second.

The last two examples show hazards described in the next section.

```
### Hazard: Input with distanceToMouse = 300 (> maxMouseDist 256)
8 bytes: 01 09 40 80 00 2b ff 00

offset  bytes                    field
     0  01                       packet type: Input - 1 = 1
     1  09                       pingSeq = 9
     2  40                       boolean group: turning
     3  80 00                    rotation, writeRotation2(0)
     5  2b ff                    distanceToMouse: 300/256*65535+0.5 = 76799.3, truncated, mod 65536 = 11263
     7  00                       actions length = 0
decoded: distanceToMouse 43.9967650873579 (sent 300)

### Kill packet with creditedId = victimId and no attackerId, followed by a Spectate packet
7 bytes: 04 00 e6 00 2a 08 02

offset  bytes                    field
     0  04                       packet type: PacketType.Kill (5) - 1 = 4
     1  00 e6                    kfData (uint16): source BleedOut (6) | killed << 5 | downed << 6 | credited bits 01 << 7
     3  00 2a                    victimId = 42 (no kills byte: no attacker and no other credited player)
     5  08                       packet type: Spectate - 1 = 8
     6  02                       spectateAction = SpectateNext (2)
decoded: the Kill packet is 5 bytes and the Spectate packet after it decodes intact

Up to protocol 1002 the encoder wrote a kills byte 00 after the victim id here, which the decoder did not read: it took the stray byte as a GameOver packet and threw RangeError (Hazard 1).

All examples round-tripped through the real deserializers.
```

## Hazards for other client implementations

### Encoder and decoder disagree

1. **Kill packet: self-credited death without an attacker (fixed in 1003).** Up to 1002, `KillPacket.serialize` wrote the `kills` byte when `attackerId !== undefined || creditedId !== undefined`, while `deserialize` reads it only when the attacker bit is set or the credit state is `10`; for credit state `01` (credited player = victim) with no attacker it does not. `Player.die` (`server/src/objects/player.ts`) produces exactly this when a player who downed themselves (`downedBy.player === this`) then dies from gas, bleed-out, obstacle, "finally killed" or disconnect, and every client misread the rest of that tick's message. Since 1003 the encoder writes the byte only when the decoder reads it; the last worked example shows the fixed stream. A decoder must still follow the decoder's rule, which is the layout.
2. **Kill packet: killstreak byte depends on different things.** The encoder writes it when `data.weaponUsed` is set, is not an explosion, and has `killstreak`, whatever `damageSource` is. The decoder reads it only when it decoded a weapon, which happens only for damage sources Gun, Melee, Throwable, Explosion and Obstacle. `Player.die` sets `weaponUsed` from the item before it overrides `damageSource` for gas, bleed-out and so on, so a death with one of those sources and a killstreak weapon in `weaponUsed` would add an unread byte. No current code path sets both; treat it as latent.
3. **Player partial: action item.** The encoder writes the `Loots` index when `action.item !== undefined`; the decoder reads it when the action type is UseItem. A UseItem action without an item, or another action with an item, desynchronises.
4. **SyncedParticle partial.** For `scale`, `alpha`, `variant` and `creatorID`, the encoder tests the data and the decoder tests the definition (`typeof definition.scale === "object"`, `definition.variations !== undefined`, `definition.hasCreatorID`). They agree only while the server always fills those fields exactly when the definition has them.
5. **Projectile full.** The encoder writes the two C4 bytes when `definition.c4 && full.c4`; the decoder reads them when `definition.c4`.
6. **Obstacle full, door.** The encoder fills the door bits only when `definition.isDoor && door`; the decoder always reads them for doors. Harmless, because the byte is always written, but a door without door data decodes as offset 0, unlocked.
7. **Bullet range override range.** `BaseBullet.serialize` scales `maxDistance` over `[0, range * modifiers.range]` with the exact modifier; `deserialize` uses the modifier it decoded, quantised to 1 byte over `[0, 4]`. The decoded override is off by the modifier's quantisation error (up to 0.4 % of range).
8. **Pickup with both item and message.** The encoder sets both bits but writes the message only when there is no item; the decoder ignores the message when there is an item. The message is lost, not misaligned.
9. **Sequence-only Input.** `InputPacket.deserialize` returns an object with only `type` when bit 7 of `pingSeq` is set. `Game.onMessage` still passes it to `Player.processInputs` if the player is joined, alive and the game is not over; there `this._pingSeq` becomes `undefined`, movement becomes undefined, and `for (const action of packet.actions)` throws. The upstream client only sends these while spectating after its own death, when the server ignores input, so this needs a second client to trigger.

### Decode depends on data the client must already hold

10. **Definition lists, exactly as the server has them.** Every definition reference is an index (see "Definition references"). A client needs the same lists in the same order, and must know each list's length to pick the 1- or 2-byte width. `Emotes` has 240 entries: 16 more and every emote field becomes 2 bytes. `Emotes` also grows with every gun, melee weapon and throwable added, because each has an emote. `Buildings` has 234, `Obstacles` 502 (already 2 bytes).
11. **Definition properties that change the layout.** The decoder reads these from its own copy of the definition: `killstreak` (inventory weapons, Kill), `rotationMode`, `isDoor`, `isActivatable` (obstacles in Update and Map), `rotationMode` (decals), `allowRangeOverride` and `range` (bullets), `c4` (projectiles), `lifetime`, `angularVelocity`, `scale`, `alpha`, `variations`, `hasCreatorID` (synced particles), `isPlayerPing` (map pings), `scale.spawnMax` (Map obstacle scale). Changing any of these changes the wire format without touching a list, and the comment on `protocolVersion` does not ask for a bump in that case.
12. **Inventory item keys.** The items block assumes both sides build `itemKeys` the same way (`common/src/defaultInventory.ts`: HealingItems, Ammos, Scopes, Throwables in that order). The bitfield is `ceil(33 / 8)` = 5 bytes at versions 1002 to 1004; at 41 keys it becomes 6.
13. **Partial blocks need a prior full block.** Obstacle, Loot, Building, Parachute and Projectile partial blocks carry no definition. A client that missed the full block (for example, it ignored a FullObjects entry it could not decode) cannot use the partial ones.

### Widths, ranges and lossy values

14. **No clamping anywhere.** Quantised floats and integers wrap modulo 2^bits when out of range (`writeFloat`, `writeUint8`, ...). The desktop client does not clamp `distanceToMouse` to `maxMouseDist` (`pointermove` handler in `InputManager.init`), so aiming more than 256 units away (possible with high-zoom scopes) sends a small distance instead; the worked example sends 300 and the server decodes 44. Positions outside `[0, 1924]` wrap to the other side of the map.
15. **Inventory counts.** Weapon `count` is a u8 (gun ammo above 255 wraps). Loot `count` is 15 bits; 32,768 or more sets the isNew bit. Item counts are u16. Ephemeral ammo is held as `Infinity` (`DEFAULT_INVENTORY`), and `writeUint16(Infinity)` writes 0 with its presence bit set, so the client receives a count of 0 for it.
16. **`aliveCount`, `kills`, `rank`, teammate counts** are u8; `timeAlive` is truncated to whole seconds.
17. **Lossy geometry.** Obstacles with `RotationMode.Full` are sent with the 1-byte rotation (1.41 degree steps; the code comment in `serializeFull` says "2 bytes", the code writes 1), and obstacle scale with 1 byte (0.011 steps). A client that rebuilds hitboxes for prediction from these will differ slightly from the server. Positions are 0.029-unit steps.
18. **Two obstacle rotation packings.** The Map packet puts a Limited/Binary orientation in bits 0 and 1 of the obstacle byte; the Update full block puts it in bits 3 and 4, with door and activation bits below. `Binary` decodes as `+orientation * pi/2` and `Limited` as `-orientation * pi/2`.
19. **16-bit flag words are big-endian.** The first byte of a 16-bit boolean group holds bits 8 to 15. An implementation that reads bit flags byte by byte from the left gets them backwards.
20. **Strings are not fixed width.** A name shorter than 16 bytes takes length + 1 bytes; a 16-byte name takes 16 with no terminator. A decoder that always skips 16 bytes, or always expects a terminator, misaligns.
21. **Object IDs are u16.** The server's ID allocator must stay below 65,536; 65,535 doubles as "no kill leader".

### Framing and version skew

22. **No packet lengths, no unknown-packet skipping.** An unknown type byte, an unknown object category or an index past the end of a list throws in the decoder and loses the rest of the message (`PacketStream.deserialize`, `ObjectSerializations[type]`, `ObjectDefinitions.readFromStream`). A newer server adding a packet type, an object category or an Update flag breaks older clients for the whole message.
23. **Silent mis-decode under list skew.** If server and client lists have the same length class but different order, every index decodes to a valid but wrong definition. Nothing in the protocol detects this; only the version check does.
24. **Message size.** The server's per-player message and the map packet are limited to 65,536 bytes each; exceeding either throws `RangeError` on the server. A large map with many minimap obstacles is the most likely to approach the limit.
25. **Arrays truncate silently at 255 or 65,535 elements** while the flag stays set; the receiver sees fewer entries than the sender held (for example, more than 255 new bullets in one tick, or more than 255 players joining or removed in one tick in New players and Deleted players, where server-spawned bots and zombies count too).

### Not verified

- Not checked at runtime: what the Bun WebSocket `message` handler's `message.buffer` (`server/src/gameManager.ts`) contains for small messages. `PacketStream` reads to `buffer.byteLength` and ignores any `byteOffset`; if Bun ever hands over a `Buffer` that is a view into a larger pooled `ArrayBuffer`, the decoder would read past the message. This has not been observed; it is a reading of the code only.
- Hazard 2 has no known trigger in the current server code.
