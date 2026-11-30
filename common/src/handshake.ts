/**
 * Shared vocabulary for joining a game: which shell a client runs in, why a
 * connection was closed, and the fixed bytes every join starts with.
 *
 * See docs/PROTOCOL.md ("Connection and handshake").
 */

import type { ByteStream } from "./utils/byteStream";

/**
 * Where the client is running. Sent in the join prefix and logged per player.
 * The numeric values are wire values and must never be renumbered; add new
 * platforms at the end.
 */
export enum Platform {
    WebDesktop = 0,
    WebMobile = 1,
    Telegram = 2,
    IOS = 3,
    Android = 4
}

export type PlatformTag = "web-desktop" | "web-mobile" | "telegram" | "ios" | "android";

const platformTags: Readonly<Record<Platform, PlatformTag>> = {
    [Platform.WebDesktop]: "web-desktop",
    [Platform.WebMobile]: "web-mobile",
    [Platform.Telegram]: "telegram",
    [Platform.IOS]: "ios",
    [Platform.Android]: "android"
};

/** Tag for logs and for the HTTP API. Unknown wire values become `unknown-<n>`. */
export function platformTag(platform: number): string {
    return platformTags[platform as Platform] ?? `unknown-${platform}`;
}

export function platformFromTag(tag: string | null | undefined): Platform | undefined {
    for (const [value, name] of Object.entries(platformTags)) {
        if (name === tag) return Number(value) as Platform;
    }
    return undefined;
}

/**
 * WebSocket close codes the game server uses. 4000-4999 is the range the
 * WebSocket spec reserves for applications, so these never collide with
 * transport-level codes such as 1006.
 *
 * Clients switch on the code. The close reason text is for humans and logs.
 * Codes are part of the protocol's frozen surface: an old client must be able
 * to understand them, so never reuse or renumber one.
 */
export enum DisconnectCode {
    /** The client's protocol version is not the server's. The client must update. */
    ProtocolMismatch = 4001,
    /** Same protocol, but the server requires a newer client build. The client must update. */
    ClientOutdated = 4002,
    /** No join packet arrived in time after the socket opened. */
    JoinTimeout = 4003,
    /** The join was refused by a server plugin. */
    Rejected = 4004,
    /** The match finished normally. */
    GameEnded = 4010,
    /** The match was shut down by the server (map switch, restart). */
    GameKilled = 4011,
    /**
     * The client sent more than the server accepts on the game socket: a frame
     * too large, too many packets in one frame, too many frames a second, or a
     * frame the server cannot read.
     */
    TooMuchTraffic = 4020,
    /**
     * Too many game sockets are open, or too many joins were tried, from the
     * player's network (one address; an IPv6 /64). The socket is accepted and
     * closed at once with this code, so the page can say so plainly.
     */
    TooManyFromAddress = 4005,
    /**
     * The match already holds as many participants as it may, counting bots
     * and joins still in flight. Another match may have room.
     */
    GameFull = 4006
}

/** Close codes that mean "this client build cannot play until it updates". */
export function requiresUpdate(code: number): boolean {
    return code === DisconnectCode.ProtocolMismatch || code === DisconnectCode.ClientOutdated;
}

export const BUILD_ID_MAX_LENGTH = 32;
export const PLAYER_TOKEN_MAX_LENGTH = 64;

/**
 * Build ids and player tokens are restricted to this alphabet so they survive
 * URLs, log lines and JSON without escaping.
 */
const SAFE_ASCII = /^[A-Za-z0-9._-]*$/;

export function isSafeAscii(value: string): boolean {
    return SAFE_ASCII.test(value);
}

/**
 * Writes a string as one length byte followed by that many ASCII bytes.
 * Characters outside the safe alphabet are replaced with `_`, and the string
 * is cut at `maxLength`.
 */
export function writeShortAscii(stream: ByteStream, value: string, maxLength: number): void {
    const length = Math.min(value.length, maxLength, 255);
    stream.writeUint8(length);
    for (let i = 0; i < length; i++) {
        const char = value[i];
        stream.writeUint8(SAFE_ASCII.test(char) ? char.charCodeAt(0) : 0x5f);
    }
}

/**
 * Reads a string written by {@link writeShortAscii}.
 *
 * This runs on bytes from clients that may be speaking another protocol
 * version, so it never reads past the end of the buffer and never returns
 * more than `maxLength` characters, whatever the length byte claims.
 */
export function readShortAscii(stream: ByteStream, maxLength: number): string {
    const end = stream.buffer.byteLength;
    if (stream.index >= end) return "";

    const declared = stream.readUint8();
    const available = Math.min(declared, end - stream.index);
    let result = "";
    for (let i = 0; i < available; i++) {
        const code = stream.readUint8();
        if (i < maxLength) {
            const char = String.fromCharCode(code);
            result += SAFE_ASCII.test(char) ? char : "_";
        }
    }
    return result;
}

/**
 * What the HTTP API tells a client about the versions the server accepts.
 * Returned by `/api/serverInfo` and `/api/getGame`.
 */
export interface VersionInfo {
    readonly protocolVersion: number
    /**
     * The client build the server expects, when it knows one. Absent in
     * development and on servers deployed without a client build file.
     */
    readonly clientBuildId?: string
    /** True when the server refuses joins from any other build id. */
    readonly enforceClientBuild?: boolean
}

export type VersionVerdict = "ok" | "protocol" | "build";

/**
 * When a build id names its time: deployments name a build `<commit>-<unix
 * seconds>`, for example `1a2b3c4d-1796048923` (a hexadecimal commit of 7 to 40
 * characters, then ten decimal digits). Undefined for any other id, such as
 * `dev`, a hand-picked name or the base-36 stamp of a local build.
 */
export function buildTime(buildId: string): number | undefined {
    const match = /^[0-9a-f]{7,40}-([0-9]{10})$/.exec(buildId);
    return match === null ? undefined : Number(match[1]);
}

/**
 * Whether a client build is older than the build a server expects.
 *
 * Builds that both carry a time (see {@link buildTime}) are ordered by it: only
 * an older client is out of date, so a client that is newer than the server it
 * talks to (a region not yet updated, a server being replaced) can still play.
 * Equal times with different ids, and ids without a time, fall back to
 * equality: any other id is out of date.
 */
export function isOlderBuild(clientBuildId: string, serverBuildId: string): boolean {
    if (clientBuildId === serverBuildId) return false;
    const clientTime = buildTime(clientBuildId);
    const serverTime = buildTime(serverBuildId);
    if (clientTime === undefined || serverTime === undefined || clientTime === serverTime) return true;
    return clientTime < serverTime;
}

/**
 * The one rule both sides use to decide whether a client may play.
 * `protocol` and `build` both mean the client has to update.
 *
 * The protocol must match exactly. The build is checked only when the server
 * enforces one, and then only an older client build is refused (see
 * {@link isOlderBuild}).
 */
export function checkVersion(
    client: { readonly protocolVersion: number, readonly buildId: string },
    server: VersionInfo
): VersionVerdict {
    if (client.protocolVersion !== server.protocolVersion) return "protocol";
    if (
        server.enforceClientBuild
        && server.clientBuildId !== undefined
        && isOlderBuild(client.buildId, server.clientBuildId)
    ) return "build";
    return "ok";
}
