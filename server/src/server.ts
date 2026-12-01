import Cluster from "node:cluster";
import { createHash, timingSafeEqual } from "node:crypto";
import { URLSearchParams } from "node:url";
import { Brand } from "@common/brand";
import { GameConstants } from "@common/constants";
import { Badges } from "@common/definitions/badges";
import { BUILD_ID_MAX_LENGTH, checkVersion, isSafeAscii, PLAYER_TOKEN_MAX_LENGTH, platformFromTag } from "@common/handshake";
import { Skins } from "@common/definitions/items/skins";
import { LOBBY_LEAVE_CODE, PunishmentMessage } from "@common/typings";
import os from "os";
import { version } from "../../package.json";
import { Analytics, type AnalyticsEvent } from "./analytics";
import { GameManager } from "./gameManager";
import { callPartyHook, CustomTeam, CustomTeamPlayer, CustomTeamPlayerContainer, type LeaveKind, type LobbyRequest, PartyHooks } from "./team";
import { Config, ConfigOverrides, ConfigProblems, Parties } from "./utils/config";
import { logRetentionDays } from "./utils/datedLog";
import { cleanUsername } from "./utils/misc";
import { TuningOverrides, TuningProblems } from "./data/tuning";
import * as Net from "./utils/net";
import { addressKey, getIP, getPunishment, getSearchParams, parseRole, RateLimiter, serverError, serverLog, serverWarn, TokenBucket } from "./utils/serverHelpers";

/** Open party lobbies by code (primary process) */
let customTeams: Map<string, CustomTeam> | undefined;
/**
 * Open lobbies per creating address, for `maxCustomTeams`, under the address's
 * `addressKey` (an IPv6 address by its /64, like every other per-address
 * limit). Kept in memory only, never logged.
 */
const lobbiesByAddress = new Map<string, number>();
/**
 * Lobbies nobody is in, only kept for members to come back to after a reload:
 * they do not count against `maxCustomTeams` until someone is back
 */
const keptOnly = new WeakSet<CustomTeam>();

function countLobby(creatorKey: string, delta: 1 | -1): void {
    const count = (lobbiesByAddress.get(creatorKey) ?? 0) + delta;
    if (count > 0) lobbiesByAddress.set(creatorKey, count);
    else lobbiesByAddress.delete(creatorKey);
}

/** A member's page went or came back: a lobby with nobody here stops counting, and counts again when someone is back. */
function lobbyPresence(team: CustomTeam): void {
    if (customTeams?.get(team.id) !== team) return;
    const nobodyHere = team.present.length === 0;
    if (nobodyHere === keptOnly.has(team)) return;
    if (nobodyHere) {
        keptOnly.add(team);
        countLobby(team.creatorKey, -1);
    } else {
        keptOnly.delete(team);
        countLobby(team.creatorKey, 1);
    }
}

/** Largest lobby frame accepted, in bytes; a client's lobby messages are a few dozen bytes */
const lobbyMaxPayload = 1024;
/** Lobby messages one socket may send in one second before it is closed */
const lobbyMessagesPerSecond = 10;

function lobbyClosed(team: CustomTeam): void {
    team.dispose();
    if (customTeams?.get(team.id) !== team) return; // already dropped by resetTeams
    customTeams.delete(team.id);

    if (!keptOnly.has(team)) countLobby(team.creatorKey, -1);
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

/**
 * A plain-text refusal of a lobby request, with a real HTTP status, and the CORS
 * headers of an allowed origin, so a page served from another origin can read
 * the status.
 */
function refuseLobby(status: number, reason: string, cors: Record<string, string> = {}): Response {
    return new Response(reason, { status, headers: { ...cors, "Content-Type": "text/plain; charset=utf-8" } });
}

// ------------------------------------------------------------------ analytics

/**
 * The analytics database, from `ANALYTICS_DB`. Unset means analytics are off:
 * nothing is recorded anywhere, not even in memory.
 */
const analyticsPath = process.env.ANALYTICS_DB?.trim() || undefined;

/** Records an analytics event when analytics are on (never throws). */
function recordEvent(event: AnalyticsEvent, at?: number): void {
    if (analyticsPath === undefined) return;
    Analytics.record(event, at);
}

/** Longest the primary waits on shutdown for the games to end their matches, in ms */
const shutdownGraceMs = 1500;

/** Invite events recorded over all addresses: a burst of 300, then one every 5 s */
const inviteEventBurst = 300;
const inviteEventsPerSecond = 0.2;

/** Largest body accepted by `POST /api/session`, in bytes; a real one is under 150 */
const sessionMaxBody = 1024;

/**
 * Reads a request body of at most `max` bytes. Undefined when it is larger, or
 * when it cannot be read; reading stops as soon as it is too large.
 */
async function readSmallBody(req: Request, max: number): Promise<string | undefined> {
    if (Number(req.headers.get("content-length") ?? 0) > max) return undefined;
    if (!req.body) return "";
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > max) {
                reader.cancel().catch(() => { /* the client went away */ });
                return undefined;
            }
            chunks.push(value);
        }
    } catch {
        return undefined;
    }
    return Buffer.concat(chunks).toString("utf8");
}

/**
 * Checks the body of `POST /api/session`: `{ token?, platform, build?, invited? }`.
 * Returns the event to record, or the reason it was refused. A missing, forged
 * or malformed token is no reason to refuse: the session simply has no id.
 */
function sessionEvent(text: string): AnalyticsEvent | string {
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        return "not_json";
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return "not_an_object";
    const { token, platform, build, invited } = body as Record<string, unknown>;

    if (token !== undefined && token !== null && typeof token !== "string") return "bad_token";
    if (typeof platform !== "string" || platformFromTag(platform) === undefined) return "bad_platform";
    if (
        build !== undefined && build !== null
        && (typeof build !== "string" || build.length > BUILD_ID_MAX_LENGTH || !isSafeAscii(build))
    ) return "bad_build";
    if (invited !== undefined && invited !== null && typeof invited !== "boolean") return "bad_invited";

    const pid = typeof token === "string" && token.length <= PLAYER_TOKEN_MAX_LENGTH
        ? Net.verifyPlayerToken(token)
        : undefined;
    return {
        kind: "session_start",
        pid,
        platform,
        build: typeof build === "string" && build !== "" ? build : undefined,
        invited: typeof invited === "boolean" ? invited : undefined
    };
}

/**
 * Shortest stats password accepted. A right password is always let in, so a
 * guesser with many addresses learns at once whether a guess was right: only a
 * long password keeps guessing hopeless.
 */
/**
 * Refused matchmaking requests (a client of another protocol or an older
 * build) are logged so a rollout can be followed, but every value in them
 * comes from the client: each is cut to what a real client sends, anything
 * else is replaced by its length, and at most this many are logged a minute.
 * The rest are counted and reported with the next refusal after the minute.
 */
const refusalsLoggedPerMinute = 20;
const refusalLog = { windowStart: 0, logged: 0, skipped: 0 };

function shownClientValue(value: string | null, maxLength: number): string {
    if (value === null || value === "") return "-";
    return value.length <= maxLength && isSafeAscii(value) ? value : `(unreadable, ${value.length} characters)`;
}

function logRefusedMatchmaking(verdict: string, params: URLSearchParams): void {
    const now = Date.now();
    if (now - refusalLog.windowStart >= 60_000) {
        if (refusalLog.skipped > 0) {
            serverWarn(`Refused matchmaking: ${refusalLog.skipped} more refusals in the last minute were not logged one by one`);
        }
        refusalLog.windowStart = now;
        refusalLog.logged = 0;
        refusalLog.skipped = 0;
    }
    if (refusalLog.logged >= refusalsLoggedPerMinute) {
        refusalLog.skipped++;
        return;
    }
    refusalLog.logged++;
    const platform = params.get("platform");
    serverWarn(
        `Refused matchmaking: ${verdict} mismatch`,
        `(client protocol ${shownClientValue(params.get("protocol"), 10)}, build ${shownClientValue(params.get("build"), BUILD_ID_MAX_LENGTH)},`,
        `platform ${platformFromTag(platform) === undefined ? "-" : platform})`
    );
}

const statsSecretMinLength = 20;

/**
 * The stats page's password, from `STATS_SECRET`. Unset, or shorter than
 * `statsSecretMinLength`, means the page does not exist.
 */
const statsSecretSetting = process.env.STATS_SECRET?.trim() ? process.env.STATS_SECRET : undefined;
const statsSecret = statsSecretSetting !== undefined && statsSecretSetting.length >= statsSecretMinLength ? statsSecretSetting : undefined;

/** Days the stats page covers when not asked, and the most it covers */
const statsDefaultDays = 14;
const statsMaxDays = 90;

/** Headers of every stats answer: never cached, never indexed, nothing external allowed */
const statsHeaders: Readonly<Record<string, string>> = {
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
};

const sha256 = (text: string): Buffer => createHash("sha256").update(text, "utf8").digest();

/**
 * Whether a request carries HTTP Basic credentials whose password is the stats
 * secret (any user name). Both sides are hashed first, so the comparison takes
 * the same time whatever the length or content of the guess.
 */
function statsAuthorized(req: Request, secret: string): boolean {
    const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(req.headers.get("authorization") ?? "");
    const decoded = match ? Buffer.from(match[1], "base64").toString("utf8") : "";
    const colon = decoded.indexOf(":");
    const given = colon < 0 ? "" : decoded.slice(colon + 1);
    const same = timingSafeEqual(sha256(given), sha256(secret));
    return same && colon >= 0;
}

/** `?days=`: a whole number of days from 1 to 90; anything else means the default */
function statsDays(raw: string | null): number {
    const days = raw === null || raw.trim() === "" ? NaN : Number(raw);
    if (!Number.isFinite(days)) return statsDefaultDays;
    return Math.min(statsMaxDays, Math.max(1, Math.trunc(days)));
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

/** Unhandled promise rejections in the primary since it started, for /api/health */
let unhandledRejections = 0;

/** When the primary started, for the uptime in /api/health */
const startedAt = Date.now();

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
        /** Stops every worker, writes the events still queued and closes the database */
        const finish = (): void => {
            for (const game of gameManager.games) {
                game?.worker.kill();
            }
            Analytics.close();
        };
        // A signal (a deploy, a restart, Ctrl+C) first lets each game end its
        // match, so every player in it gets a result, for at most
        // `shutdownGraceMs`; then the workers are stopped
        const shutdown = (): void => {
            if (exiting) return;
            exiting = true;
            serverLog("Shutting down...");
            const games = gameManager.games.filter(game => game !== undefined && !game.dead);
            Promise.all(games.map(game => game?.stop(shutdownGraceMs)))
                .catch((e: unknown) => serverError("Ending the matches failed:", e))
                .finally(() => {
                    finish();
                    process.exit();
                });
        };
        process.on("exit", () => {
            if (exiting) return;
            exiting = true;
            finish();
        });
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
        process.on("SIGUSR2", shutdown);

        process.on("uncaughtException", e => {
            serverError("An unhandled error occurred. Details:", e);
            for (const game of gameManager.games) {
                game?.worker.kill();
            }
            process.exit(1);
        });

        // In this Bun an unhandled promise rejection ends the process with status 1
        // unless a handler is registered; `uncaughtException` is not called for it.
        // With this handler the process keeps running: the rejection is logged as
        // an error and counted in /api/health. Whatever it leaves undone is caught
        // by the game supervision (a stuck game is killed), and a primary that
        // stops answering is restarted by the container's watchdog.
        process.on("unhandledRejection", reason => {
            unhandledRejections++;
            serverError("An unhandled promise rejection occurred. Details:", reason);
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

        if (analyticsPath !== undefined) {
            // Events and ids older than the retention period go, at start and once a day
            setInterval(() => Analytics.prune(logRetentionDays()), 86_400_000).unref?.();
        }
    }
    globalThis.initialSetupComplete = true;

    if (analyticsPath !== undefined) {
        Analytics.open(analyticsPath);
        Analytics.prune(logRetentionDays());

        // Game processes report when a real player starts and ends a match
        gameManager.onEvent = (event, at) => recordEvent(event, at);
        // Party lobbies: a new lobby is an invite created, a member arriving by
        // its code an invite joined. The lobby code itself is never recorded.
        // A client that opens and closes lobbies in a loop could write rows
        // without end: past a budget over all addresses the events are dropped
        // (the lobbies themselves are limited separately, per address).
        const inviteEvents = new TokenBucket(inviteEventBurst, inviteEventsPerSecond);
        let inviteCapLoggedAt = 0;
        const recordInvite = (event: AnalyticsEvent): void => {
            if (inviteEvents.take()) {
                recordEvent(event);
            } else if (Date.now() - inviteCapLoggedAt >= 3_600_000) {
                inviteCapLoggedAt = Date.now();
                serverWarn("Analytics: more invite events than the budget allows; the rest are not recorded");
            }
        };
        PartyHooks.created = playerId => recordInvite({ kind: "invite_created", pid: playerId });
        PartyHooks.joined = playerId => recordInvite({ kind: "invite_joined", pid: playerId });
    }

    // Page loads one address may report per minute, and failed stats logins
    const sessionsStarted = new RateLimiter(30, 60000);
    const statsFailures = new RateLimiter(10, 60000);
    // The same over all addresses together, for clients that can change their
    // address at will: 1200 page loads a minute (20 a second on average, a
    // burst of 1200), and 100 failed stats logins an hour.
    const allSessions = new TokenBucket(1200, 20);
    const allStatsFailures = new TokenBucket(100, 100 / 3600);

    /** `GET /api/stats` (HTML) and `/api/stats.json`: the analytics report, behind the stats secret */
    const statsRoute = (json: boolean) => (req: Bun.BunRequest, server: Parameters<typeof getIP>[1]): Response => {
        const plain = (status: number, text: string, extra: Record<string, string> = {}): Response =>
            new Response(text, { status, headers: { ...statsHeaders, "Content-Type": "text/plain; charset=utf-8", ...extra } });

        try {
            if (statsSecret === undefined) return plain(404, "Not found");
            if (req.method !== "GET" && req.method !== "HEAD") return plain(405, "Method not allowed", { Allow: "GET, HEAD" });

            // The right password is let in whatever others have guessed, so
            // nobody can lock the operator out. Wrong guesses are limited per
            // address, and over all addresses together; a guess refused for the
            // latter still counts against its own address, so one address
            // cannot take every guess the hour gives back.
            const ip = getIP(req, server);
            if (statsFailures.isLimited(ip)) return plain(429, "Too many failed attempts; try again later");
            if (!statsAuthorized(req, statsSecret)) {
                statsFailures.increment(ip);
                if (!allStatsFailures.take()) return plain(429, "Too many failed attempts; try again later");
                return plain(401, "Authentication required", { "WWW-Authenticate": 'Basic realm="stats", charset="UTF-8"' });
            }

            const report = Analytics.stats(statsDays(getSearchParams(req).get("days")));
            return json
                ? Response.json(report, { headers: statsHeaders })
                : new Response(Analytics.renderStatsPage(report), {
                    headers: { ...statsHeaders, "Content-Type": "text/html; charset=utf-8" }
                });
        } catch (e) {
            serverError("The stats page failed:", e);
            return plain(500, "Internal error");
        }
    };

    customTeams = new Map<string, CustomTeam>();
    const lobbies = customTeams;

    // New anonymous identities one address may request per minute. Generous,
    // because a whole household or office can sit behind one address. Over all
    // addresses: a burst of 600, then one a second.
    const identitiesIssued = new RateLimiter(30, 60000);
    const allIdentities = new TokenBucket(600, 1);

    // Lobby codes cannot be guessed: unknown codes one address may ask for per
    // minute (on /team and /api/getGame), and over all addresses a burst of 600
    // then 10 a second. While the latter is spent, an address that already
    // asked for an unknown code in this minute gets no further one. Asking for
    // a code that exists never counts.
    const failedLookups = new RateLimiter(20, 60000);
    const allFailedLookups = new TokenBucket(600, 10);
    const lookupsRefused = (ip: string): boolean =>
        failedLookups.isLimited(ip) || (failedLookups.count(ip) > 0 && allFailedLookups.empty);
    const lookupFailed = (ip: string): void => {
        failedLookups.increment(ip);
        allFailedLookups.take();
    };

    // Lobby sockets (new lobbies and joins by code) one address may open, when configured
    const lobbyRequests = Config.maxLobbyRequests
        ? new RateLimiter(Config.maxLobbyRequests.count, Config.maxLobbyRequests.duration)
        : undefined;

    // Plain Play requests (/api/getGame without a party code) one address may
    // send in a window, when configured. Each one that reaches matchmaking holds
    // a place in a game for a moment and keeps that game marked in use, so
    // without a limit one address could keep every slot looking busy. A request
    // whose address is unknown (the configured address header was missing) is
    // not counted: all of those would share one count and throttle every
    // player together. Refusals are logged as a count, at most once a minute.
    // A count below 1 would refuse every plain Play, so such a setting is
    // ignored with a warning, as is a window that is not above 0 ms.
    const gameRequestLimit = Config.maxGameRequests;
    const gameRequestLimitValid = gameRequestLimit !== undefined
        && Number.isFinite(gameRequestLimit.count) && gameRequestLimit.count >= 1
        && Number.isFinite(gameRequestLimit.duration) && gameRequestLimit.duration > 0;
    if (gameRequestLimit !== undefined && !gameRequestLimitValid) {
        ConfigProblems.push(`maxGameRequests ${JSON.stringify(gameRequestLimit).slice(0, 80)}: count must be at least 1 and duration above 0; plain Play requests are not limited`);
    }
    const gameRequests = gameRequestLimitValid
        ? new RateLimiter(gameRequestLimit.count, gameRequestLimit.duration)
        : undefined;
    const gameRequestRefusals = { count: 0, loggedAt: 0 };
    const gameRequestRefused = (): void => {
        gameRequestRefusals.count++;
        const now = Date.now();
        if (now - gameRequestRefusals.loggedAt < 60000) return;
        serverWarn(`Refused ${gameRequestRefusals.count} matchmaking requests over the per-address limit (since the last report)`);
        gameRequestRefusals.count = 0;
        gameRequestRefusals.loggedAt = now;
    };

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
            "/api/getGame": api(async(req, res) => {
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
                        logRefusedMatchmaking(verdict, searchParams);
                        return { success: false, reason: "update_required", mismatch: verdict, ...versions };
                    }
                }

                // A party member gets the party's game, whatever the matchmaking mode,
                // and never a matchmaking game in its place; plain Play only ever
                // gets a game of the matchmaking mode
                let gameID: number | undefined;
                const teamID = searchParams.get("teamID");
                if (teamID) {
                    const ip = getIP(req, res);
                    if (lookupsRefused(ip)) {
                        return Response.json({ success: false, reason: "rate_limited", ...versions }, { status: 429 });
                    }
                    const team = lobbies.get(teamID);
                    if (team === undefined) lookupFailed(ip);
                    gameID = team?.gameID;
                } else {
                    const ip = gameRequests ? getIP(req, res) : "";
                    if (ip !== "") {
                        if (gameRequests?.isLimited(ip)) {
                            gameRequestRefused();
                            return Response.json({ success: false, reason: "rate_limited", ...versions }, { status: 429 });
                        }
                        gameRequests?.increment(ip);
                    }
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
                if (identitiesIssued.isLimited(ip) || !allIdentities.take()) {
                    return Response.json({ success: false, reason: "rate_limited" }, { status: 429 });
                }
                identitiesIssued.increment(ip);

                return { success: true, playerToken: Net.issuePlayerToken() };
            }),
            "/api/session": api(async(req, res) => {
                if (req.method !== "POST") {
                    return Response.json({ success: false, reason: "method_not_allowed" }, { status: 405 });
                }

                const ip = getIP(req, res);
                if (sessionsStarted.isLimited(ip) || !allSessions.take()) {
                    return Response.json({ success: false, reason: "rate_limited" }, { status: 429 });
                }
                sessionsStarted.increment(ip);

                const text = await readSmallBody(req, sessionMaxBody);
                if (text === undefined) {
                    return Response.json({ success: false, reason: "too_large" }, { status: 413 });
                }
                const event = sessionEvent(text);
                if (typeof event === "string") {
                    return Response.json({ success: false, reason: event }, { status: 400 });
                }

                recordEvent(event);
                return { success: true };
            }),
            // For a client measuring how far away this region is: no work, no
            // body, no log line, never cached. Timing-Allow-Origin lets a page
            // from an allowed origin read the detailed timing of the request.
            "/api/ping": api(req => new Response(null, {
                status: 204,
                headers: {
                    "Cache-Control": "no-store",
                    "Timing-Allow-Origin": Net.timingAllowOrigin(req.headers.get("origin"))
                }
            })),
            // Liveness for the container's watchdog and an outside uptime check:
            // 200 while matchmaking can hand out or create a game, 503 when it
            // cannot. Counts only, never player data; any origin, never cached.
            "/api/health": () => {
                const headers = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };
                try {
                    const { canHandOut, reason, games } = gameManager.health();
                    return Response.json({
                        ok: canHandOut,
                        reason,
                        build: Net.versionInfo().clientBuildId ?? null,
                        protocol: GameConstants.protocolVersion,
                        region: Net.region.id,
                        identity: Net.identityFingerprint,
                        uptime: Math.round((Date.now() - startedAt) / 1000),
                        games,
                        unhandledRejections
                    }, { status: canHandOut ? 200 : 503, headers });
                } catch (e) {
                    serverError("The health check failed:", e);
                    return Response.json({ ok: false, reason: "error" }, { status: 503, headers });
                }
            },
            "/api/stats": statsRoute(false),
            "/api/stats.json": statsRoute(true),
            "/team": async(req, res) => {
                const origin = req.headers.get("origin");
                if (!Net.isOriginAllowed(origin)) {
                    return refuseLobby(403, "Origin not allowed");
                }
                // Every other answer carries the CORS headers of the origin
                const cors = Net.corsHeadersFor(origin);
                const refuse = (status: number, reason: string): Response => refuseLobby(status, reason, cors);
                if (!Parties) {
                    return refuse(404, "Party lobbies are off on this server");
                }

                const ip = getIP(req, res);
                const searchParams = getSearchParams(req);
                const teamID = searchParams.get("teamID") ?? undefined;

                // Limits come first, so a refused request costs no lookup
                if (teamID !== undefined && lookupsRefused(ip)) {
                    return refuse(429, "Too many unknown lobby codes; try again later");
                }
                if (lobbyRequests?.isLimited(ip)) {
                    return refuse(429, "Too many lobby requests; try again later");
                }

                const punishmentMessage = (await getPunishment(ip))?.message;
                if (punishmentMessage !== undefined && punishmentMessage !== "noname") {
                    return refuse(403, "Forbidden");
                }

                // Join a lobby by its code, or open a new one
                const creatorKey = addressKey(ip);
                if (teamID !== undefined) {
                    const team = lobbies.get(teamID);
                    if (!team) {
                        lookupFailed(ip);
                        return refuse(404, "No such lobby");
                    }
                    // A member coming back to the place the lobby kept for them is
                    // let in even when the lobby is locked or full
                    const returning = team.awayMember(Net.verifyPlayerToken(searchParams.get("token") ?? undefined));
                    if (returning === undefined) {
                        if (team.locked) return refuse(403, "Lobby is locked");
                        if (team.players.length >= Parties.maxSize) return refuse(409, "Lobby is full");
                    }
                } else if (Config.maxCustomTeams && (lobbiesByAddress.get(creatorKey) ?? 0) >= Config.maxCustomTeams) {
                    return refuse(429, "Too many lobbies open");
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

                // A page coming back to its own lobby after a reload says so
                const rejoin = searchParams.get("rejoin") === "1";

                const request: LobbyRequest = { ip, creatorKey, teamID, rejoin, name, skin, badge, nameColor, playerId };
                const upgraded = res.upgrade(req, {
                    data: { request, messageCount: 0, messageWindowStart: 0 } satisfies CustomTeamPlayerContainer
                });
                if (!upgraded) return refuse(426, "Expected a WebSocket upgrade");
                lobbyRequests?.increment(ip);
                return undefined;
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
                    // The same player (by verified anonymous id) coming back to a kept place gets it back
                    const away = existing?.awayMember(request.playerId);
                    if (existing !== undefined && away !== undefined) {
                        socket.data.player = away;
                        existing.reclaim(away, socket);
                        return;
                    }
                    if (!existing || existing.locked || existing.players.length >= (Parties?.maxSize ?? 0)) {
                        socket.close(1008, "Lobby is full or closed");
                        return;
                    }
                    team = existing;
                } else if (Parties) {
                    team = new CustomTeam(gameManager, CustomTeam.newCode(code => lobbies.has(code)), Parties.teamMode, request.creatorKey);
                    team.onEmpty = lobbyClosed;
                    team.onPresence = lobbyPresence;
                    lobbies.set(team.id, team);
                    lobbiesByAddress.set(request.creatorKey, (lobbiesByAddress.get(request.creatorKey) ?? 0) + 1);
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

                // A rejoin after a reload is the same member, not a new invite joined
                if (created) callPartyHook("created", request.playerId, team.id);
                else if (!request.rejoin) callPartyHook("joined", request.playerId, team.id);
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

            close(socket: Bun.ServerWebSocket<CustomTeamPlayerContainer>, code: number) {
                const { player } = socket.data;
                // A socket that is no longer the member's (a kept place taken back on a new one)
                if (!player || player.socket !== socket) return;

                // A page that leaves on purpose says so; any other end may be a
                // reload, for which the lobby keeps a leader's or a last member's place
                const kind: LeaveKind = code === LOBBY_LEAVE_CODE ? "left" : "lost";
                player.team.memberLeft(player, kind);
            }
        }
    });

    process.stdout.write("\x1Bc"); // clears screen
    serverLog(`${Brand.name} Server v${version} (protocol ${GameConstants.protocolVersion})`);
    serverLog(`Listening on ${Config.hostname}:${Config.port}`);
    serverLog(`Public URL: ${Net.publicUrl} | region: ${Net.region.id} | games at: ${Net.gameAddressFor(0)}`);
    serverLog(`Allowed origins: ${Net.allowedOriginsSummary}`);
    serverLog(`Regions: ${Net.regions.map(r => `${r.id} ${r.apiUrl}`).join(", ")}`);
    for (const problem of Net.RegionProblems) serverWarn(problem);
    serverLog(`Identity secret: fingerprint ${Net.identityFingerprint} (${Net.identitySecretSource === "configured" ? "IDENTITY_SECRET" : "this server's own file"})`);
    {
        const warning = Net.identityWarning();
        if (warning !== undefined) serverWarn(warning);
    }
    {
        const { clientBuildId, enforceClientBuild } = Net.versionInfo();
        serverLog(
            clientBuildId === undefined
                ? "Expected client build: unknown (any build may join)"
                : `Expected client build: ${clientBuildId} (${enforceClientBuild ? "enforced" : "reported only"})`
        );
    }
    serverLog(
        analyticsPath === undefined
            ? "Analytics: off (ANALYTICS_DB is not set)"
            : `Analytics: recording to ${analyticsPath}, kept ${logRetentionDays()} days`
    );
    if (statsSecretSetting !== undefined && statsSecret === undefined) {
        serverWarn(`Stats page: off, because STATS_SECRET is shorter than ${statsSecretMinLength} characters; use a long random value`);
    } else {
        serverLog(`Stats page: ${statsSecret === undefined ? "off (STATS_SECRET is not set)" : "on, at /api/stats"}`);
    }
    if (ConfigOverrides.length) serverLog(`Settings from the environment: ${ConfigOverrides.join(", ")}`);
    for (const problem of ConfigProblems) serverWarn(`Setting ignored (${problem})`);
    serverLog(`Capacity: ${Config.maxGames} games of up to ${Config.maxPlayersPerGame} participants`);
    if (TuningOverrides.length) serverLog(`Tuning overrides: ${TuningOverrides.join(", ")}`);
    for (const problem of TuningProblems) serverWarn(`Tuning override ignored (${problem})`);
    serverLog("Press Ctrl+C to exit.");

    gameManager.supervise();
    gameManager.newGame(gameManager.teamMode.current, 0).catch((e: unknown) => {
        serverError("Could not create the first game. Details:", e);
    });
}
