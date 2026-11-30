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
import { isRegionFlag, isRegionId, isRegionName, parseRegions, type RegionEntry } from "./regionList";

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

export type { RegionEntry };

/**
 * Problems with the region settings from the environment, one line each, for
 * the start-up log. A value with a problem is ignored as a whole.
 */
export const RegionProblems: string[] = [];

/**
 * One of this server's own region settings: the environment variable when it
 * is set and passes the same check as an entry of `REGIONS`, else the config
 * file's value when that passes, else the fallback. A value that fails is
 * ignored with one warning, so a client is never handed one that was not checked.
 */
function ownRegionSetting<T extends string | undefined>(
    name: string,
    configValue: string | undefined,
    isValid: (value: unknown) => value is string,
    rule: string,
    fallback: T
): string | T {
    const raw = env(name);
    if (raw !== undefined) {
        if (isValid(raw)) return raw;
        RegionProblems.push(`${name} must be ${rule}; using the config file's value, if any`);
    }
    if (configValue === undefined) return fallback;
    if (isValid(configValue)) return configValue;
    RegionProblems.push(`region in the config file: ${name.replace("REGION_", "").toLowerCase()} must be ${rule}; ignored`);
    return fallback;
}

/** The region this server belongs to. */
export const region: RegionEntry = {
    id: ownRegionSetting("REGION_ID", Config.region?.id, isRegionId, "1 to 16 of a-z, 0-9 and -", "local"),
    name: ownRegionSetting("REGION_NAME", Config.region?.name, isRegionName, "1 to 32 characters without markup or control characters", "Local server"),
    flag: ownRegionSetting("REGION_FLAG", Config.region?.flag, isRegionFlag, "1 to 16 characters without markup", undefined),
    apiUrl: publicUrl
};

/**
 * The other regions: `REGIONS` when it is set and valid, else `regions` in the
 * config file. An invalid `REGIONS` is ignored with one warning.
 */
const otherRegions = ((): readonly RegionEntry[] => {
    const raw = env("REGIONS");
    if (raw !== undefined) {
        const parsed = parseRegions(raw);
        if ("value" in parsed) return parsed.value;
        RegionProblems.push(`REGIONS ignored: ${parsed.problem}; using the config file's list, if any`);
    }
    return (Config.regions ?? []).map(r => ({ ...r, apiUrl: r.apiUrl.replace(/\/+$/, "") }));
})();

/**
 * Every region a client may choose, this one always first (an entry with this
 * server's id or address is left out of the rest). Served by /api/serverInfo.
 */
export const regions: readonly RegionEntry[] = [
    region,
    ...otherRegions.filter(r => r.id !== region.id && r.apiUrl !== region.apiUrl)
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

/**
 * `Timing-Allow-Origin` for a request that passed {@link isOriginAllowed}: the
 * request's own origin (or `*` when every origin is allowed), so a page from
 * an allowed origin can read the request's detailed timing.
 */
export function timingAllowOrigin(origin: string | null): string {
    return allowAnyOrigin || origin === null ? "*" : origin;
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

/** Where the secret is kept when none is configured (the container points this at its volume). */
const secretFile = env("IDENTITY_SECRET_FILE") ?? "identity.secret";

/**
 * Where the identity secret came from: `configured` (IDENTITY_SECRET or the
 * config file, the way several servers share one) or `file` (this server's
 * own, generated on its first start).
 */
function loadIdentitySecret(): { readonly secret: Buffer, readonly source: "configured" | "file" } {
    const configured = env("IDENTITY_SECRET") ?? Config.identitySecret;
    if (configured) return { secret: Buffer.from(configured, "utf8"), source: "configured" };

    if (!existsSync(secretFile)) {
        // First run with nothing configured: create a secret and keep it, so
        // tokens survive restarts. Multi-server deployments must set
        // IDENTITY_SECRET to the same value everywhere instead.
        writeFileSync(secretFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    }
    return { secret: Buffer.from(readFileSync(secretFile, "utf8").trim(), "utf8"), source: "file" };
}

const { secret: identitySecret, source: identitySecretSource } = loadIdentitySecret();
export { identitySecretSource };

/**
 * A short fingerprint of the identity secret (8 hexadecimal digits of an HMAC
 * of a fixed text), never the secret itself. Two servers that show the same
 * fingerprint accept each other's player tokens.
 */
export const identityFingerprint = createHmac("sha256", identitySecret)
    .update("identity secret fingerprint")
    .digest("hex")
    .slice(0, 8);

/**
 * The warning for a server that lists other regions but signs player tokens
 * with a secret of its own, or undefined when there is nothing to warn about.
 */
export function identityWarning(): string | undefined {
    if (regions.length < 2 || identitySecretSource === "configured") return undefined;
    return `${regions.length - 1} other region(s) are listed but IDENTITY_SECRET is not set: this server signs `
        + "player tokens with a secret of its own, so a player who comes from another region is an anonymous "
        + "stranger here (no player id in the match log or the analytics) and gets a new id when this region "
        + "issues one. Set the same IDENTITY_SECRET on every region.";
}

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
