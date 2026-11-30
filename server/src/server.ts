import Cluster from "node:cluster";
import { URLSearchParams } from "node:url";
import { Brand } from "@common/brand";
import { GameConstants, TeamMode } from "@common/constants";
import { Badges } from "@common/definitions/badges";
import { checkVersion, platformFromTag } from "@common/handshake";
import { Skins } from "@common/definitions/items/skins";
import { CustomTeamMessage, PunishmentMessage } from "@common/typings";
import os from "os";
import { version } from "../../package.json";
import { GameManager } from "./gameManager";
import { CustomTeam, CustomTeamPlayer, CustomTeamPlayerContainer } from "./team";
import { Config } from "./utils/config";
import { cleanUsername } from "./utils/misc";
import { TuningOverrides, TuningProblems } from "./data/tuning";
import * as Net from "./utils/net";
import { getIP, getPunishment, getSearchParams, parseRole, RateLimiter, serverError, serverLog, serverWarn } from "./utils/serverHelpers";

let customTeams: Map<string, CustomTeam> | undefined;
let teamsCreated: RateLimiter | undefined;

export function resetTeams(): void {
    if (!customTeams) return;

    for (const team of customTeams.values()) {
        for (const player of team.players) player.socket?.close();
    }
    customTeams.clear();
    teamsCreated?.reset();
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

    teamsCreated = Config.maxCustomTeams
        ? new RateLimiter(Config.maxCustomTeams)
        : undefined;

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

                let gameID: number | undefined;
                const teamID = gameManager.teamMode.current !== TeamMode.Solo && searchParams.get("teamID");
                if (teamID) {
                    gameID = customTeams?.get(teamID)?.gameID;
                } else {
                    gameID = await gameManager.findGame();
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
                    return new Response("403 Forbidden", { status: 403 });
                }

                const ip = getIP(req, res);
                const searchParams = getSearchParams(req);
                let punishmentMessage: string | undefined;

                // Prevent connection if it's solos + check rate limits & punishments
                if (
                    gameManager.teamMode.current === TeamMode.Solo
                    || teamsCreated?.isLimited(ip)
                    || (punishmentMessage = (await getPunishment(ip))?.message) && punishmentMessage !== "noname"
                ) {
                    return new Response("403 Forbidden");
                }

                // Get team
                const teamID = searchParams.get("teamID");
                let team: CustomTeam;
                if (teamID !== null) {
                    const givenTeam = customTeams?.get(teamID);
                    if (!givenTeam || givenTeam.locked || givenTeam.players.length >= (gameManager.teamMode.current as number)) {
                        return new Response("403 Forbidden"); // TODO "Team is locked" and "Team is full" messages
                    }
                    team = givenTeam;
                } else {
                    team = new CustomTeam(gameManager);
                    customTeams?.set(team.id, team);
                }

                // Get name, skin, badge, & role
                const name = punishmentMessage === "noname" ? GameConstants.player.defaultName : cleanUsername(searchParams.get("name"));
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

                // Upgrade the connection
                res.upgrade(req, {
                    data: { player: new CustomTeamPlayer(ip, team, name, skin, badge, nameColor) }
                });
            }
        },
        websocket: {
            idleTimeout: 960,
            open(socket: Bun.ServerWebSocket<CustomTeamPlayerContainer>) {
                const { player } = socket.data;
                player.socket = socket;
                player.team.addPlayer(player);
            },

            message(socket: Bun.ServerWebSocket<CustomTeamPlayerContainer>, message: Buffer) {
                try {
                    const { player } = socket.data;
                    void player.team.onMessage(player, JSON.parse(String(message)) as CustomTeamMessage);
                } catch (e) {
                    serverError("Error parsing team socket message. Details:", e);
                }
            },

            close(socket: Bun.ServerWebSocket<CustomTeamPlayerContainer>) {
                const { player } = socket.data;
                const team = player.team;
                team.removePlayer(player);
                if (!team.players.length) {
                    customTeams?.delete(team.id);
                }
                teamsCreated?.decrement(player.ip);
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

    void gameManager.newGame(0);
}
