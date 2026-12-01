import { TeamMode } from "@common/constants";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import type { ConfigSchema } from "./config.d";

/*
    The server reads server/config.json, creating it from config.example.json on
    first run. Three environment variables can change that, so one checkout or one
    container image can serve several purposes without editing the file:

      SERVER_CONFIG    path of a different config file to load instead
      SERVER_HOSTNAME  overrides "hostname"
      SERVER_PORT      overrides "port"
      SERVER_MAP       overrides "map", for example "normal" or "singleBuilding:barn"

    Capacity and per-address limits can be changed the same way, so a capacity
    measurement can loosen them on a running deployment and unset them after,
    without a rebuild (see `CapacityOverrides` below). Public addresses, allowed
    origins and the other network settings have their own variables; see
    utils/net.ts.
*/
const customPath = process.env.SERVER_CONFIG?.trim();

if (!customPath && !existsSync("config.json") && existsSync("config.example.json")) {
    writeFileSync("config.json", readFileSync("config.example.json", "utf8"));
}

const file = (
    await import(customPath ? resolve(customPath) : "../../config.json") as { default: unknown }
).default as ConfigSchema;

const envPort = Number(process.env.SERVER_PORT);
const envHostname = process.env.SERVER_HOSTNAME?.trim();
const envMap = process.env.SERVER_MAP?.trim();

/** Environment overrides applied to the config file, as `NAME = value`, for the start-up log */
export const ConfigOverrides: string[] = [];
/** Environment overrides that were ignored, with the reason, for the start-up log */
export const ConfigProblems: string[] = [];

/**
 * A whole number from the environment between `min` and `max`, or undefined
 * when the variable is unset or empty. An invalid value is ignored and noted in
 * `ConfigProblems`, so a typo never stops the server.
 */
function envInteger(name: string, min: number, max: number): number | undefined {
    const raw = process.env[name]?.trim();
    if (!raw) return undefined;
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        ConfigProblems.push(`${name}=${JSON.stringify(raw.slice(0, 40))}: must be a whole number from ${min} to ${max}`);
        return undefined;
    }
    ConfigOverrides.push(`${name} = ${value}`);
    return value;
}

/** Takes variables back off the list of applied ones: they were read, but the setting they belong to was not applied. */
function withdraw(...names: string[]): void {
    for (const name of names) {
        const index = ConfigOverrides.findIndex(entry => entry.startsWith(`${name} = `));
        if (index !== -1) ConfigOverrides.splice(index, 1);
    }
}

/**
 * Capacity and per-address limits from the environment, each replacing one
 * value of the config file:
 *
 *   MAX_GAMES                "maxGames": games (matches) at once. At most 99,
 *                            the number of game ports NGINX routes (8001-8099).
 *   MAX_PLAYERS_PER_GAME     "maxPlayersPerGame": participants per game, real
 *                            players and bots together.
 *   MAX_SOCKETS_PER_ADDRESS  "maxSimultaneousConnections": game sockets one
 *                            address may hold open in one game.
 *   MAX_JOINS_PER_ADDRESS    "maxJoinAttempts.count": joins one address may try
 *                            on one game within JOIN_WINDOW_MS.
 *   JOIN_WINDOW_MS           "maxJoinAttempts.duration", in milliseconds.
 *   MAX_PLAY_REQUESTS_PER_ADDRESS  "maxGameRequests.count": plain Play requests
 *                            one address may send within PLAY_REQUEST_WINDOW_MS.
 *   PLAY_REQUEST_WINDOW_MS   "maxGameRequests.duration", in milliseconds.
 */
const CapacityOverrides = (() => {
    const maxGames = envInteger("MAX_GAMES", 1, 99);
    const maxPlayersPerGame = envInteger("MAX_PLAYERS_PER_GAME", 1, 255);
    const maxSockets = envInteger("MAX_SOCKETS_PER_ADDRESS", 1, 100000);
    const joinCount = envInteger("MAX_JOINS_PER_ADDRESS", 1, 1000000);
    const joinWindow = envInteger("JOIN_WINDOW_MS", 1000, 86400000);
    const playCount = envInteger("MAX_PLAY_REQUESTS_PER_ADDRESS", 1, 1000000);
    const playWindow = envInteger("PLAY_REQUEST_WINDOW_MS", 1000, 86400000);

    const overrides: Partial<ConfigSchema> = {};
    if (maxGames !== undefined) overrides.maxGames = maxGames;
    if (maxPlayersPerGame !== undefined) overrides.maxPlayersPerGame = maxPlayersPerGame;
    if (maxSockets !== undefined) overrides.maxSimultaneousConnections = maxSockets;
    if (joinCount !== undefined || joinWindow !== undefined) {
        const count = joinCount ?? file.maxJoinAttempts?.count;
        const duration = joinWindow ?? file.maxJoinAttempts?.duration;
        if (count !== undefined && duration !== undefined) {
            overrides.maxJoinAttempts = { count, duration };
        } else {
            withdraw("MAX_JOINS_PER_ADDRESS", "JOIN_WINDOW_MS");
            ConfigProblems.push(
                "MAX_JOINS_PER_ADDRESS and JOIN_WINDOW_MS: the config file has no maxJoinAttempts, so both must be set together"
            );
        }
    }
    if (playCount !== undefined || playWindow !== undefined) {
        const count = playCount ?? file.maxGameRequests?.count;
        const duration = playWindow ?? file.maxGameRequests?.duration;
        if (count !== undefined && duration !== undefined) {
            overrides.maxGameRequests = { count, duration };
        } else {
            withdraw("MAX_PLAY_REQUESTS_PER_ADDRESS", "PLAY_REQUEST_WINDOW_MS");
            ConfigProblems.push(
                "MAX_PLAY_REQUESTS_PER_ADDRESS and PLAY_REQUEST_WINDOW_MS: the config file has no maxGameRequests, so both must be set together"
            );
        }
    }
    return overrides;
})();

export const Config: ConfigSchema = {
    ...file,
    ...(envHostname ? { hostname: envHostname } : {}),
    ...(Number.isInteger(envPort) && envPort > 0 ? { port: envPort } : {}),
    ...(envMap ? { map: envMap } : {}),
    ...CapacityOverrides
};

/**
 * How the primary watches its game processes, in milliseconds. The defaults are
 * meant for production; the variables exist so a test can shorten them.
 *
 *   GAME_CREATION_TIMEOUT_MS  time a game may take to become joinable before its
 *                             process is killed (default 30000)
 *   GAME_HEARTBEAT_MS         how often a game process says it is alive
 *                             (default 5000)
 *   GAME_SILENCE_MS           a game process silent for this long is killed
 *                             (default 30000)
 */
export const Supervision: {
    readonly creationTimeoutMs: number
    readonly heartbeatMs: number
    readonly silenceMs: number
} = (() => {
    const heartbeatMs = envInteger("GAME_HEARTBEAT_MS", 100, 60000) ?? 5000;
    let silenceMs = envInteger("GAME_SILENCE_MS", 500, 600000) ?? 30000;
    if (silenceMs < heartbeatMs * 2) {
        ConfigProblems.push(`GAME_SILENCE_MS must be at least twice GAME_HEARTBEAT_MS; using ${heartbeatMs * 6}`);
        silenceMs = heartbeatMs * 6;
    }
    const creationTimeoutMs = envInteger("GAME_CREATION_TIMEOUT_MS", 1000, 600000) ?? 30000;
    return { creationTimeoutMs, heartbeatMs, silenceMs };
})();

/**
 * Party lobbies as the server uses them, or undefined when "parties" is not set.
 * The lobby size never exceeds the team size of the games parties are sent to.
 */
export const Parties: { readonly teamMode: TeamMode, readonly maxSize: number } | undefined = (() => {
    const parties = Config.parties;
    if (!parties) return undefined;
    const teamMode = parties.teamMode === "duo" ? TeamMode.Duo : TeamMode.Squad;
    const maxSize = Math.max(1, Math.min(Math.floor(parties.maxSize) || 1, teamMode as number));
    return { teamMode, maxSize };
})();
