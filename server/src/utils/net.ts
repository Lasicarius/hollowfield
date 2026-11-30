/**
 * Everything the server needs to know about how clients reach it: its public
 * addresses, the region list, which web origins may talk to it, which client
 * build it expects, and the anonymous player identity tokens it issues.
 *
 * Each setting is read from an environment variable first, then from
 * config.json, then falls back to a value that works for local development.
 * Environment variables exist so one container image can run in every
 * environment without a rebuilt config file. See docs/DEPLOY.md.
 */

import { GameConstants } from "@common/constants";
import { type VersionInfo } from "@common/handshake";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { Config } from "./config";

function env(name: string): string | undefined {
    const value = process.env[name]?.trim();
    return value ? value : undefined;
}

const isDevelopment = process.env.NODE_ENV === "development";

// --- Public addresses -------------------------------------------------------

/** A hostname a client can actually dial; 0.0.0.0 is only a bind address. */
const dialHost = Config.hostname === "0.0.0.0" || Config.hostname === "::" ? "127.0.0.1" : Config.hostname;

/** Public base URL of this main (API) server, without a trailing slash. */
export const publicUrl = (env("PUBLIC_URL") ?? Config.publicUrl ?? `http://${dialHost}:${Config.port}`).replace(/\/+$/, "");

const gameAddressTemplate = (env("GAME_ADDRESS") ?? Config.gameAddress ?? `ws://${dialHost}:<port>`).replace(/\/+$/, "");

/**
 * Public WebSocket base address of a game, without the `/play` path.
 * The template may use `<port>` (the game's real port), `<gameID>` (0-based)
 * or `<slot>` (gameID + 1).
 */
export function gameAddressFor(gameID: number): string {
    return gameAddressTemplate
        .replace("<port>", String(Config.port + gameID + 1))
        .replace("<gameID>", String(gameID))
        .replace("<slot>", String(gameID + 1));
}

// --- Regions ----------------------------------------------------------------

export interface RegionEntry {
    readonly id: string
    readonly name: string
    readonly flag?: string
    /** Base URL of that region's main server. */
    readonly apiUrl: string
}

/** The region this server belongs to. */
export const region: RegionEntry = {
    id: env("REGION_ID") ?? Config.region?.id ?? "local",
    name: env("REGION_NAME") ?? Config.region?.name ?? "Local server",
    flag: Config.region?.flag,
    apiUrl: publicUrl
};

/** Every region a client may choose, this one first. Served by /api/serverInfo. */
export const regions: readonly RegionEntry[] = [
    region,
    ...(Config.regions ?? [])
        .filter(r => r.id !== region.id)
        .map(r => ({ ...r, apiUrl: r.apiUrl.replace(/\/+$/, "") }))
];

// --- Origin allow-list ------------------------------------------------------

const originPatterns = (env("ALLOWED_ORIGINS")?.split(",") ?? Config.allowedOrigins)
    ?.map(pattern => pattern.trim())
    .filter(pattern => pattern.length > 0);

const allowAnyOrigin = originPatterns === undefined || originPatterns.includes("*");

const originMatchers = (originPatterns ?? []).map(pattern =>
    new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[A-Za-z0-9.-]*")}$`, "i")
);

/**
 * Whether a request with this `Origin` header may use the API and sockets.
 *
 * With no allow-list configured, everything is allowed (local development).
 * A request with no Origin header is always allowed: browsers and webviews
 * always send one, so its absence means a non-browser client, which could
 * forge the header anyway. The check exists to stop other websites from
 * driving our servers from their visitors' browsers, not to authenticate clients.
 */
export function isOriginAllowed(origin: string | null): boolean {
    if (allowAnyOrigin || origin === null) return true;
    return originMatchers.some(matcher => matcher.test(origin));
}

/** CORS response headers for a request that passed {@link isOriginAllowed}. */
export function corsHeadersFor(origin: string | null): Record<string, string> {
    const headers: Record<string, string> = {
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "origin, content-type, accept",
        "Access-Control-Max-Age": "3600"
    };
    if (allowAnyOrigin) {
        headers["Access-Control-Allow-Origin"] = "*";
    } else if (origin !== null) {
        headers["Access-Control-Allow-Origin"] = origin;
        headers.Vary = "Origin";
    }
    return headers;
}

export const allowedOriginsSummary = allowAnyOrigin ? "any origin" : (originPatterns ?? []).join(", ");

// --- Expected client build --------------------------------------------------

const clientBuildFile = Config.clientBuild?.file ?? "../client/dist/build.json";
let cachedBuildId: string | undefined;
let cachedBuildMtime = -1;
let lastBuildCheck = 0;

/**
 * The client build this server expects, or undefined when it does not know one.
 *
 * Sources, in order: CLIENT_BUILD_ID, `clientBuild.id` in the config, then the
 * `build.json` the client build writes. The file is re-read when it changes, so
 * deploying a new client makes the running server require it without a restart.
 * In development the file is ignored, because a stale `client/dist` from an
 * earlier production build would lock the dev client out.
 */
export function clientBuildId(): string | undefined {
    const fixed = env("CLIENT_BUILD_ID") ?? Config.clientBuild?.id;
    if (fixed) return fixed;
    if (isDevelopment) return undefined;

    const now = Date.now();
    if (now - lastBuildCheck < 5000) return cachedBuildId;
    lastBuildCheck = now;

    try {
        const mtime = statSync(clientBuildFile).mtimeMs;
        if (mtime !== cachedBuildMtime) {
            cachedBuildMtime = mtime;
            const parsed = JSON.parse(readFileSync(clientBuildFile, "utf8")) as { buildId?: unknown };
            cachedBuildId = typeof parsed.buildId === "string" && parsed.buildId ? parsed.buildId : undefined;
        }
    } catch {
        cachedBuildId = undefined;
        cachedBuildMtime = -1;
    }
    return cachedBuildId;
}

/** Whether joins from any other build id are refused. On unless turned off. */
export function enforceClientBuild(): boolean {
    const override = env("ENFORCE_CLIENT_BUILD");
    if (override !== undefined) return override === "true" || override === "1";
    return Config.clientBuild?.enforce ?? true;
}

export function versionInfo(): VersionInfo {
    const id = clientBuildId();
    return {
        protocolVersion: GameConstants.protocolVersion,
        clientBuildId: id,
        enforceClientBuild: id !== undefined && enforceClientBuild()
    };
}

// --- Anonymous player identity ----------------------------------------------

/*
    A player token is `v1.<id>.<signature>`:
      id         16 random bytes, base64url (22 characters)
      signature  first 16 bytes of HMAC-SHA256(secret, "v1.<id>"), base64url

    The signature lets any game server check that we issued an id without a
    database or a network call. The id is what match results are logged against.
    It identifies an installation, not a person: there is no account behind it.
*/

const secretFile = "identity.secret";

function loadIdentitySecret(): Buffer {
    const configured = env("IDENTITY_SECRET") ?? Config.identitySecret;
    if (configured) return Buffer.from(configured, "utf8");

    if (!existsSync(secretFile)) {
        // First run with nothing configured: create a secret and keep it, so
        // tokens survive restarts. Multi-server deployments must set
        // IDENTITY_SECRET to the same value everywhere instead.
        writeFileSync(secretFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    }
    return Buffer.from(readFileSync(secretFile, "utf8").trim(), "utf8");
}

const identitySecret = loadIdentitySecret();

function sign(payload: string): string {
    return createHmac("sha256", identitySecret).update(payload).digest().subarray(0, 16).toString("base64url");
}

/** Issues a new anonymous player token. */
export function issuePlayerToken(): string {
    const payload = `v1.${randomBytes(16).toString("base64url")}`;
    return `${payload}.${sign(payload)}`;
}

/**
 * Returns the player id inside a token we issued, or undefined if the token
 * is missing, malformed or not signed by us.
 */
export function verifyPlayerToken(token: string | undefined): string | undefined {
    if (!token) return undefined;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "v1" || parts[1].length !== 22) return undefined;

    const expected = Buffer.from(sign(`v1.${parts[1]}`));
    const given = Buffer.from(parts[2]);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
    return parts[1];
}

// --- Match log --------------------------------------------------------------

/** Path of the JSON-lines match result log, or undefined when disabled. */
export const matchLogPath: string | undefined = (() => {
    const fromEnv = env("MATCH_LOG");
    if (fromEnv !== undefined) return fromEnv === "false" || fromEnv === "off" ? undefined : fromEnv;
    if (Config.matchLog === false) return undefined;
    return typeof Config.matchLog === "string" ? Config.matchLog : "logs/matches.jsonl";
})();
