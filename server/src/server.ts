import Cluster from "node:cluster";
import { URLSearchParams } from "node:url";
import { Brand } from "@common/brand";
import { GameConstants } from "@common/constants";
import { Badges } from "@common/definitions/badges";
import { checkVersion, platformFromTag } from "@common/handshake";
import { Skins } from "@common/definitions/items/skins";
import { PunishmentMessage } from "@common/typings";
import os from "os";
import { version } from "../../package.json";
import { GameManager } from "./gameManager";
import { callPartyHook, CustomTeam, CustomTeamPlayer, CustomTeamPlayerContainer, type LobbyRequest } from "./team";
import { Config, Parties } from "./utils/config";
import { cleanUsername } from "./utils/misc";
import { TuningOverrides, TuningProblems } from "./data/tuning";
import * as Net from "./utils/net";
import { getIP, getPunishment, getSearchParams, parseRole, RateLimiter, serverError, serverLog, serverWarn } from "./utils/serverHelpers";

/** Open party lobbies by code (primary process) */
let customTeams: Map<string, CustomTeam> | undefined;
/** Open lobbies per creating address, for `maxCustomTeams`. Kept in memory only, never logged. */
const lobbiesByAddress = new Map<string, number>();

/** Largest lobby frame accepted, in bytes; a client's lobby messages are a few dozen bytes */
const lobbyMaxPayload = 1024;
/** Lobby messages one socket may send in one second before it is closed */
const lobbyMessagesPerSecond = 10;

function lobbyClosed(team: CustomTeam): void {
    team.dispose();
    if (customTeams?.get(team.id) !== team) return; // already dropped by resetTeams
    customTeams.delete(team.id);

    const count = (lobbiesByAddress.get(team.creatorIp) ?? 1) - 1;
    if (count > 0) lobbiesByAddress.set(team.creatorIp, count);
    else lobbiesByAddress.delete(team.creatorIp);
}

export function resetTeams(): void {
    if (!customTeams) return;

    for (const team of customTeams.values()) {
        team.dispose();
        for (const player of team.players) player.socket?.close();
    }
    customTeams.clear();
    lobbiesByAddress.clear();
}

/**
 * A lobby member's name, cleaned the way the game cleans the name in a join
 * packet. Lobby names are also shown in a page, not only drawn as text, so the
 * characters that could start markup there (`<`, `>`, `&`, quotes, backtick)
 * are removed as well, including from a tag left open.
 */
function lobbyName(raw: string | null): string {
    const cut = (raw ?? "").slice(0, GameConstants.player.nameMaxLength);
    return cleanUsername(cut.split(/<[^>]+>/g).join("").replace(/[<>&"'`]/g, "").trim());
}

/** A plain-text refusal of a lobby request, with a real HTTP status. */
function refuseLobby(status: number, reason: string): Response {
    return new Response(reason, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

declare global {
    var initialSetupComplete: boolean | undefined
}

//
// Code for
//
// const name = "infection";
// const mapDef = Maps[name];
// console.log(
//     getReachableBuildings(mapDef)
//         .map(o => `public/img/game/buildings/${o.idString}`)
//         .sort()
//         .join("\n")
// );
// console.log(
//     Array.from(new Set([
//         ...[
//             ...Object.keys(mapDef.obstacles ?? {}),
//             ...Object.keys(mapDef.rivers?.obstacles ?? {}),
//             ...(mapDef.obstacleClumps ?? []).flatMap(c => c.clump.obstacles),
//         ].map(o => Obstacles.fromString(o)),
//         ...getReachableObstacles(mapDef, getReachableBuildings(mapDef))
//     ]))
//         .filter(o => !o.wall && !o.invisible)
//         .map(o => `public/img/game/obstacles/${o.idString}`)
//         .sort()
//         .join("\n")
// );

if (Cluster.isPrimary && require.main === module) {
    //                   ^^^^^^^^^^^^^^^^^^^^^^^ only starts server if called directly from command line (not imported)

    // Cleans up workers from previous runs if the process is hot reloaded
    for (const worker of Object.values(Cluster.workers ?? {})) {
        worker?.kill();
    }

    const gameManager = new GameManager();

    // Prevents multiple loops from piling up if the process is hot reloaded
    if (!globalThis.initialSetupComplete) {
        let exiting = false;
        const exit = (): void => {
            if (exiting) return;
            exiting = true;
            serverLog("Shutting down...");
            for (const game of gameManager.games) {
                game?.worker.kill();
            }
            process.exit();
        };
        process.on("exit", exit);
        process.on("SIGINT", exit);
        process.on("SIGTERM", exit);
        process.on("SIGUSR2", exit);

        process.on("uncaughtException", e => {
            serverError("An unhandled error occurred. Details:", e);
            for (const game of gameManager.games) {
                game?.worker.kill();
            }
            process.exit(1);
        });

        setInterval(() => {
            const memoryUsage = process.memoryUsage().rss;

            let perfString = `RAM usage: ${Math.round(memoryUsage / 1024 / 1024 * 100) / 100} MB`;

            // windows L
            if (os.platform() !== "win32") {
                const load = os.loadavg().join("%, ");
                perfString += ` | CPU usage (1m, 5m, 15m): ${load}%`;
            }

            serverLog(perfString);

            gameManager.updateMapScaleRange();
        }, 60000);
    }
    globalThis.initialSetupComplete = true;

    customTeams = new Map<string, CustomTeam>();
    const lobbies = customTeams;

    // New anonymous identities one address may request per minute. Generous,
    // because a whole household or office can sit behind one address.
    const identitiesIssued = new RateLimiter(30, 60000);

    /**
     * Wraps an API handler with the origin allow-list, CORS headers and the
     * preflight reply, so no route can forget them. A handler returns either a
     * plain object, sent as JSON, or a Response.
     */
    type ApiServer = Parameters<typeof getIP>[1];
    const api = (
        handler: (req: Bun.BunRequest, server: ApiServer) => unknown
    ) => async(req: Bun.BunRequest, server: ApiServer): Promise<Response> => {
        const origin = req.headers.get("origin");
        if (!Net.isOriginAllowed(origin)) {
            return Response.json({ success: false, reason: "origin_not_allowed" }, { status: 403 });
        }

        const headers = Net.corsHeadersFor(origin);
        if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });

        const result = await handler(req, server);
        if (result instanceof Response) {
            for (const [name, value] of Object.entries(headers)) result.headers.set(name, value);
            return result;
        }
        // Version and matchmaking answers must never come from a cache
        return Response.json(result, { headers: { ...headers, "Cache-Control": "no-store" } });
    };

    Bun.serve({
        hostname: Config.hostname,
        port: Config.port,
        routes: {
            "/api/serverInfo": api(async(req, res) => {
                // Set DEBUG_CLIENT_IP=1 briefly after changing proxies to check that the
                // address used for per-address limits is the player's and not a proxy's.
                // It only writes to the server log; nothing is added to the response.
                if (process.env.DEBUG_CLIENT_IP === "1") {
                    serverLog(`DEBUG_CLIENT_IP: request seen from "${getIP(req, res)}"`);
                }

                let punishment: PunishmentMessage | undefined;
                if (getSearchParams(req).get("checkPunishments") === "true") {
                    punishment = await getPunishment(getIP(req, res));
                }

                const { playerCount, teamMode, map, mode, nextMode } = gameManager;

                return {
                    ...Net.versionInfo(),
                    serverVersion: version,
                    region: Net.region.id,
                    regions: Net.regions,
                    playerCount,
                    teamMode: teamMode.current,
                    nextTeamMode: teamMode.next,
                    teamModeSwitchTime: teamMode.nextSwitch ? teamMode.nextSwitch - Date.now() : undefined,
                    mode,
                    nextMode,
                    modeSwitchTime: map.nextSwitch ? map.nextSwitch - Date.now() : undefined,
                    // Present only when party lobbies are on
                    parties: Parties ? { maxSize: Parties.maxSize } : undefined,
                    punishment
                };
            }),
            "/api/getGame": api(async req => {
                const searchParams = getSearchParams(req);
                const versions = Net.versionInfo();

                // A client that states its version gets a straight answer before it
                // opens a socket. Clients that do not (older tools) are still caught
                // by the same check when their join packet arrives.
                const clientProtocol = searchParams.get("protocol");
                if (clientProtocol !== null) {
                    const verdict = checkVersion(
                        { protocolVersion: Number(clientProtocol), buildId: searchParams.get("build") ?? "" },
                        versions
                    );
                    if (verdict !== "ok") {
                        const platform = platformFromTag(searchParams.get("platform"));
                        serverWarn(
                            `Refused matchmaking: ${verdict} mismatch`,
                            `(client protocol ${clientProtocol}, build ${searchParams.get("build") ?? "-"},`,
                            `platform ${platform === undefined ? "-" : searchParams.get("platform")})`
                        );
                        return { success: false, reason: "update_required", mismatch: verdict, ...versions };
                    }
                }

                // A party member gets the party's game, whatever the matchmaking mode,
                // and never a matchmaking game in its place; plain Play only ever
                // gets a game of the matchmaking mode
                let gameID: number | undefined;
                const teamID = searchParams.get("teamID");
                if (teamID) {
                    gameID = lobbies.get(teamID)?.gameID;
                } else {
                    gameID = await gameManager.findGame(gameManager.teamMode.current);
                }

                return gameID !== undefined
                    ? {
                        success: true,
                        gameID,
                        mode: gameManager.mode,
                        address: Net.gameAddressFor(gameID),
                        region: Net.region.id,
                        ...versions
                    }
                    : { success: false, reason: "no_game_available", ...versions };
            }),
            "/api/identity": api((req, res) => {
                if (req.method !== "POST") {
                    return Response.json({ success: false, reason: "method_not_allowed" }, { status: 405 });
                }

                const ip = getIP(req, res);
                if (identitiesIssued.isLimited(ip)) {
                    return Response.json({ success: false, reason: "rate_limited" }, { status: 429 });
                }
                identitiesIssued.increment(ip);

                return { success: true, playerToken: Net.issuePlayerToken() };
            }),
            "/team": async(req, res) => {
                if (!Net.isOriginAllowed(req.headers.get("origin"))) {
                    return refuseLobby(403, "Origin not allowed");
                }
                if (!Parties) {
                    return refuseLobby(404, "Party lobbies are off on this server");
                }

                const ip = getIP(req, res);
                const searchParams = getSearchParams(req);

                const punishmentMessage = (await getPunishment(ip))?.message;
                if (punishmentMessage !== undefined && punishmentMessage !== "noname") {
                    return refuseLobby(403, "Forbidden");
                }

                // Join a lobby by its code, or open a new one
                const teamID = searchParams.get("teamID") ?? undefined;
                if (teamID !== undefined) {
                    const team = lobbies.get(teamID);
                    if (!team) return refuseLobby(404, "No such lobby");
                    if (team.locked) return refuseLobby(403, "Lobby is locked");
                    if (team.players.length >= Parties.maxSize) return refuseLobby(409, "Lobby is full");
                } else if (Config.maxCustomTeams && (lobbiesByAddress.get(ip) ?? 0) >= Config.maxCustomTeams) {
                    return refuseLobby(429, "Too many lobbies open");
                }

                // Get name, skin, badge, & role
                const name = punishmentMessage === "noname" ? GameConstants.player.defaultName : lobbyName(searchParams.get("name"));
                let skin = searchParams.get("skin") ?? GameConstants.player.defaultSkin;
                let badge = searchParams.get("badge") ?? undefined;
                const { role = "", nameColor } = parseRole(searchParams);

                // Validate skin
                const skinDefinition = Skins.fromStringSafe(skin);
                const rolesRequired = skinDefinition?.rolesRequired;
                if (!skinDefinition || (rolesRequired && !rolesRequired.includes(role))) {
                    skin = GameConstants.player.defaultSkin;
                }

                // Validate badge
                const badgeDefinition = badge ? Badges.fromStringSafe(badge) : undefined;
                if (!badgeDefinition || (badgeDefinition.roles && !badgeDefinition.roles.includes(role))) {
                    badge = undefined;
                }

                // The anonymous player id, verified the way a game join verifies it.
                // A missing or bad token is no reason to refuse: the member has no id.
                const playerId = Net.verifyPlayerToken(searchParams.get("token") ?? undefined);

                const request: LobbyRequest = { ip, teamID, name, skin, badge, nameColor, playerId };
                const upgraded = res.upgrade(req, {
                    data: { request, messageCount: 0, messageWindowStart: 0 } satisfies CustomTeamPlayerContainer
                });
                return upgraded ? undefined : refuseLobby(426, "Expected a WebSocket upgrade");
            }
        },
        websocket: {
            idleTimeout: 960,
            // A larger frame closes the socket: the lobby runs in the process that
            // does matchmaking for everyone
            maxPayloadLength: lobbyMaxPayload,
            open(socket: Bun.ServerWebSocket<CustomTeamPlayerContainer>) {
                const { request } = socket.data;

                // The lobby is found or made only now, so a failed upgrade leaves
                // nothing behind. It may have filled or closed since the request.
                let team: CustomTeam;
                const created = request.teamID === undefined;
                if (request.teamID !== undefined) {
                    const existing = lobbies.get(request.teamID);
                    if (!existing || existing.locked || existing.players.length >= (Parties?.maxSize ?? 0)) {
                        socket.close(1008, "Lobby is full or closed");
                        return;
                    }
                    team = existing;
                } else if (Parties) {
                    team = new CustomTeam(gameManager, CustomTeam.newCode(code => lobbies.has(code)), Parties.teamMode, request.ip);
                    lobbies.set(team.id, team);
                    lobbiesByAddress.set(request.ip, (lobbiesByAddress.get(request.ip) ?? 0) + 1);
                } else {
                    socket.close(1008, "Party lobbies are off");
                    return;
                }

                const player = new CustomTeamPlayer(
                    request.ip, team, request.name, request.skin, request.badge, request.nameColor, request.playerId
                );
                socket.data.player = player;
                player.socket = socket;
                team.addPlayer(player);

                callPartyHook(created ? "created" : "joined", request.playerId, team.id);
            },

            message(socket: Bun.ServerWebSocket<CustomTeamPlayerContainer>, message: string | Buffer) {
                const data = socket.data;

                // A small budget per second: a flood would stall matchmaking
                const now = Date.now();
                if (now - data.messageWindowStart >= 1000) {
                    data.messageWindowStart = now;
                    data.messageCount = 0;
                }
                if (++data.messageCount > lobbyMessagesPerSecond) {
                    socket.close(1008, "Too many messages");
                    return;
                }

                const { player } = data;
                if (!player || typeof message !== "string") return;

                let parsed: unknown;
                try {
                    parsed = JSON.parse(message);
                } catch {
                    return; // not JSON: ignored
                }
                player.team.handleMessage(player, parsed);
            },

            close(socket: Bun.ServerWebSocket<CustomTeamPlayerContainer>) {
                const { player } = socket.data;
                if (!player) return;

                const team = player.team;
                team.removePlayer(player);
                if (!team.players.length) lobbyClosed(team);
            }
        }
    });

    process.stdout.write("\x1Bc"); // clears screen
    serverLog(`${Brand.name} Server v${version} (protocol ${GameConstants.protocolVersion})`);
    serverLog(`Listening on ${Config.hostname}:${Config.port}`);
    serverLog(`Public URL: ${Net.publicUrl} | region: ${Net.region.id} | games at: ${Net.gameAddressFor(0)}`);
    serverLog(`Allowed origins: ${Net.allowedOriginsSummary}`);
    {
        const { clientBuildId, enforceClientBuild } = Net.versionInfo();
        serverLog(
            clientBuildId === undefined
                ? "Expected client build: unknown (any build may join)"
                : `Expected client build: ${clientBuildId} (${enforceClientBuild ? "enforced" : "reported only"})`
        );
    }
    if (TuningOverrides.length) serverLog(`Tuning overrides: ${TuningOverrides.join(", ")}`);
    for (const problem of TuningProblems) serverWarn(`Tuning override ignored (${problem})`);
    serverLog("Press Ctrl+C to exit.");

    gameManager.newGame(gameManager.teamMode.current, 0).catch((e: unknown) => {
        serverError("Could not create the first game. Details:", e);
    });
}
