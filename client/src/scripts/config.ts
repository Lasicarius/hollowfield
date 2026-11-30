import { type TeamMode } from "@common/constants";
import type { ModeName } from "@common/definitions/modes";
import { Platform, platformFromTag, type PlatformTag, type VersionInfo } from "@common/handshake";
import { isMobile } from "pixi.js";
import { Brand } from "@common/brand";

/**
 * Where the client gets its endpoints from.
 *
 * The client is built once and runs in several shells: a desktop browser, a
 * mobile browser, the Telegram webview, and later native iOS and Android
 * wrappers. In a native wrapper the page's own address is something like
 * `capacitor://localhost`, so nothing here is ever derived from
 * `window.location`. The client knows exactly one address, the API base URL,
 * and asks that API for everything else: the region list, the protocol and
 * build it expects, and the WebSocket address of each game.
 *
 * The API base URL is resolved in this order:
 *   1. `window.__GAME_CONFIG__.apiUrl`, set at run time. `config.js`, served
 *      next to index.html, exists for this: a deployment can point an already
 *      built client at its servers by replacing that one file, and a native
 *      shell can set the object before the page loads.
 *   2. `VITE_API_URL`, set at build time.
 *   3. The local development server, in development builds only.
 * A production build with none of these stops with a clear error instead of
 * guessing.
 */
export interface RuntimeConfig {
    /** Base URL of the API (main server) to start from, for example `https://play.example.com` */
    readonly apiUrl: string
    /** Overrides platform detection. Native shells set this to `ios` or `android`. */
    readonly platform?: PlatformTag
    /** Public web address of the game, used for team invite links. */
    readonly webUrl?: string
    /** Where a native shell sends the player when the app itself has to be updated. */
    readonly updateUrl?: string
    /**
     * Invite address of the community server, shown as an icon on the menu. Wins over
     * `Brand.links.discord`; the icon is hidden when both are empty. Only https
     * addresses are used.
     */
    readonly discordUrl?: string
    /**
     * How a native shell gets a new client. `"reload"` (the default): the page reloads
     * itself, exactly like the web, because the shell loads the page from the server.
     * `"store"`: the client is part of the app, so the update screen sends the player to
     * the store.
     */
    readonly shellUpdate?: "reload" | "store"
    /** Addresses to start from when `apiUrl` does not answer. */
    readonly regions?: ReadonlyArray<{ readonly id: string, readonly apiUrl: string }>
}

declare global {
    interface Window {
        __GAME_CONFIG__?: Partial<RuntimeConfig>
    }
}

const runtime: Partial<RuntimeConfig> = window.__GAME_CONFIG__ ?? {};

const DEV_API_URL = "http://127.0.0.1:8000";

const stripSlash = (url: string | undefined): string => (url ?? "").trim().replace(/\/+$/, "");

function detectPlatform(): Platform {
    const forced = platformFromTag(runtime.platform);
    if (forced !== undefined) return forced;

    // Telegram mini apps: the native clients expose a proxy object to the page,
    // and every client passes launch parameters in the URL fragment.
    const telegram = window as { TelegramWebviewProxy?: unknown, Telegram?: { WebApp?: { initData?: string } } };
    if (
        telegram.TelegramWebviewProxy !== undefined
        || Boolean(telegram.Telegram?.WebApp?.initData)
        || window.location.hash.includes("tgWebAppData=")
    ) return Platform.Telegram;

    return isMobile.any ? Platform.WebMobile : Platform.WebDesktop;
}

const platform = detectPlatform();

/** An https address, or the empty string: anything else must never become a link on the page. */
function httpsOrEmpty(value: unknown): string {
    if (typeof value !== "string") return "";
    const trimmed = value.trim();
    try {
        return new URL(trimmed).protocol === "https:" ? trimmed : "";
    } catch {
        return "";
    }
}

function fallbackRegions(value: unknown): ReadonlyArray<{ readonly id: string, readonly apiUrl: string }> {
    if (!Array.isArray(value)) return [];
    const out: Array<{ readonly id: string, readonly apiUrl: string }> = [];
    for (const entry of value as unknown[]) {
        if (typeof entry !== "object" || entry === null) continue;
        const { id, apiUrl } = entry as { id?: unknown, apiUrl?: unknown };
        if (typeof id !== "string" || id === "" || typeof apiUrl !== "string") continue;
        try {
            const url = new URL(apiUrl.trim());
            if (url.protocol !== "https:" && url.protocol !== "http:") continue;
        } catch {
            continue;
        }
        out.push({ id, apiUrl: stripSlash(apiUrl) });
    }
    return out;
}

export const ClientConfig = {
    apiUrl: stripSlash(runtime.apiUrl) || stripSlash(import.meta.env.VITE_API_URL as string | undefined) || (import.meta.env.DEV ? DEV_API_URL : ""),

    /** Identifies this build of the client. Sent when joining, compared with what the server expects. */
    buildId: BUILD_ID,

    platform,

    /** True inside a native app shell (iOS or Android). How it updates: `shellUpdate`. */
    isNativeShell: platform === Platform.IOS || platform === Platform.Android,

    webUrl: stripSlash(runtime.webUrl) || stripSlash(import.meta.env.VITE_WEB_URL as string | undefined),

    updateUrl: runtime.updateUrl ?? "",

    /** How a native shell updates; anything but `"store"` reloads like the web. */
    shellUpdate: runtime.shellUpdate === "store" ? "store" : "reload",

    /** Fallback regions from the run-time configuration (valid http(s) addresses only). */
    regions: fallbackRegions(runtime.regions),

    /** Community invite address: run-time config first, then the brand default; empty hides the icon. */
    discordUrl: httpsOrEmpty(runtime.discordUrl) || httpsOrEmpty(Brand.links.discord)
} as const;

/** A region as listed by the API. */
export interface Region {
    readonly id: string

    /** The name shown in the server selector. */
    readonly name: string

    /** An emoji flag to display alongside the region name. */
    readonly flag?: string

    /** Base URL of the region's main server. */
    readonly apiUrl: string
}

/** Response of `GET /api/serverInfo`. */
export interface ServerInfo extends VersionInfo {
    readonly serverVersion?: string

    /** The region the answering server belongs to. */
    readonly region: string
    /** Every region a player may choose, the answering server's first. */
    readonly regions: readonly Region[]

    readonly playerCount: number
    readonly teamMode: TeamMode
    readonly nextTeamMode?: TeamMode
    readonly teamModeSwitchTime?: number
    readonly mode: ModeName
    readonly nextMode?: ModeName
    readonly modeSwitchTime?: number

    /** Present when this server runs party lobbies ("Play with friends"). */
    readonly parties?: {
        /** Most players in one party */
        readonly maxSize: number
    }
}

/** Response of `GET /api/getGame`. */
export type GetGameResponse = Partial<VersionInfo> & (
    | {
        readonly success: true
        readonly gameID: number
        readonly mode: ModeName
        /** WebSocket base address of the game, without the `/play` path. */
        readonly address: string
        readonly region: string
    }
    | {
        readonly success: false
        readonly reason?: "update_required" | "no_game_available" | "origin_not_allowed" | "rate_limited"
        readonly mismatch?: "protocol" | "build"
    }
);
