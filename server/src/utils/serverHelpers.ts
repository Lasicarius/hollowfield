import { ColorStyles, Logger, styleText } from "@common/utils/logging";
import { Cron } from "croner";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Numeric } from "@common/utils/math";
import { PunishmentMessage } from "@common/typings";
import type { AnalyticsEvent } from "../analytics";
import { Config } from "./config";

export function serverLog(...message: unknown[]): void {
    Logger.log(styleText("[Server]", ColorStyles.foreground.magenta.normal), ...message);
}

export function serverWarn(...message: unknown[]): void {
    Logger.warn(styleText("[Server] [WARNING]", ColorStyles.foreground.yellow.normal), ...message);
}

export function serverError(...message: unknown[]): void {
    Logger.warn(styleText("[Server] [ERROR]", ColorStyles.foreground.red.normal), ...message);
}

export function getSearchParams(req: Bun.BunRequest): URLSearchParams {
    return new URLSearchParams(req.url.slice(req.url.indexOf("?")));
}

export const corsHeaders = {
    headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "origin, content-type, accept, x-requested-with",
        "Access-Control-Max-Age": "3600"
    }
};

export function getIP(req: Bun.BunRequest, res: Bun.Server): string {
    return (
        Config.ipHeader
            ? req.headers.get(Config.ipHeader)
            : res.requestIP(req)?.address
    ) ?? "";
}

interface IPCheckResponse {
    readonly flagged: boolean
    readonly message: string
}

interface Punishment {
    readonly id: string
    readonly ip: string
    readonly reportId: string
    readonly reason: string
    readonly reporter: string
    readonly expires?: number
    readonly punishmentType: "warn" | "temp" | "perma" | "noname"
}

export async function getPunishment(ip: string): Promise<PunishmentMessage | undefined> {
    if (!Config.apiServer) return;

    const url = Config.apiServer.url;
    const opts: RequestInit = { headers: { "api-key": Config.apiServer.apiKey } };

    try {
        // Check for VPN/proxy
        const ipCheck = await (
            await fetch(`${url}/ipcheck/${ip}`, opts)
        ).json() as IPCheckResponse;
        if (ipCheck.flagged) {
            return { message: "vpn" };
        }

        // Check punishments
        const punishments = await (
            await fetch(`${url}/punishments/${ip}`, opts)
        ).json() as Punishment[];
        if (Array.isArray(punishments) && punishments.length) {
            const punishment = punishments[0];
            return {
                message: punishment.punishmentType,
                reason: punishment.reason,
                reportID: punishment.reportId
            };
        }
    } catch(e) {
        console.error(e);
    }
}

export function parseRole(searchParams: URLSearchParams): { readonly role?: string, readonly isDev: boolean, readonly nameColor?: number } {
    const password = searchParams.get("password");
    const givenRole = searchParams.get("role");
    let role: string | undefined;
    let isDev = false;
    let nameColor: number | undefined;
    if (
        password !== null
        && givenRole !== null
        && Config.roles
        && givenRole in Config.roles
        && Config.roles[givenRole].password === password
    ) {
        role = givenRole;
        isDev = Config.roles[givenRole].isDev ?? false;

        if (isDev) {
            try {
                const colorString = searchParams.get("nameColor");
                if (colorString) nameColor = Numeric.clamp(parseInt(colorString), 0, 0xffffff);
            } catch { /* guess your color sucks lol */ }
        }
    }
    return { role, isDev, nameColor };
}

/**
 * The key an address is counted under by the limits. An IPv6 address counts
 * by its /64, the block one subscriber usually holds, so that a client cannot
 * get a fresh count from each of its own addresses. An IPv4 address written as
 * IPv6 (`::ffff:a.b.c.d`) counts as itself. A missing address (the configured
 * address header was not sent) is the empty key, which all such requests share.
 */
export function addressKey(ip?: string): string {
    const address = (ip ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
    if (mapped) return mapped[1];
    if (!address.includes(":")) return address;

    const [head, tail] = address.split("::", 2);
    const headGroups = head === "" ? [] : head.split(":");
    const tailGroups = tail === undefined || tail === "" ? [] : tail.split(":");
    const groups = tail === undefined
        ? headGroups
        : [...headGroups, ...Array<string>(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill("0"), ...tailGroups];
    const prefix = groups.slice(0, 4).map(group => (Number.parseInt(group, 16) || 0).toString(16));
    while (prefix.length < 4) prefix.push("0");
    return `${prefix.join(":")}::/64`;
}

/**
 * Counts something per address: `max` is how many are allowed, so the
 * `max + 1`-th is limited. With a `resetInterval` (ms) every count goes back to
 * zero at that interval (a fixed window, not a sliding one); without one, the
 * caller counts up and down (for example open sockets).
 *
 * Addresses are counted under `addressKey`: IPv6 by /64, and requests without
 * an address all under one shared key. They are kept in memory only, and
 * dropped when their count is back at zero.
 */
export class RateLimiter {
    private readonly _ipMap = new Map<string, number>();

    constructor(readonly max: number, readonly resetInterval?: number) {
        if (resetInterval) {
            setInterval(() => this._ipMap.clear(), resetInterval).unref?.();
        }
    }

    increment(ip?: string): void {
        const key = addressKey(ip);
        this._ipMap.set(key, (this._ipMap.get(key) ?? 0) + 1);
    }

    decrement(ip?: string): void {
        const key = addressKey(ip);
        const val = (this._ipMap.get(key) ?? 0) - 1;
        if (val > 0) this._ipMap.set(key, val);
        else this._ipMap.delete(key);
    }

    /** Whether the address has already used all `max` it is allowed */
    isLimited(ip?: string): boolean {
        return this.count(ip) >= this.max;
    }

    /** How many the address has used */
    count(ip?: string): number {
        return this._ipMap.get(addressKey(ip)) ?? 0;
    }

    reset(): void {
        this._ipMap.clear();
    }
}

/**
 * A limit over all addresses together: `capacity` at once, refilled at
 * `perSecond`. It starts full.
 */
export class TokenBucket {
    private _tokens: number;
    private _at = Date.now();

    constructor(readonly capacity: number, readonly perSecond: number) {
        this._tokens = capacity;
    }

    private _refill(): void {
        const now = Date.now();
        this._tokens = Math.min(this.capacity, this._tokens + (now - this._at) * this.perSecond / 1000);
        this._at = now;
    }

    /** Whether nothing is left to take */
    get empty(): boolean {
        this._refill();
        return this._tokens < 1;
    }

    /** Takes one; false (and nothing taken) when nothing is left */
    take(): boolean {
        if (this.empty) return false;
        this._tokens--;
        return true;
    }
}

/**
 * A worker's message to the primary carrying one analytics event. The `type`
 * tells it apart from the game's status reports, which have no `type`, so an
 * event is never merged into a game's status.
 */
export interface WorkerEventMessage {
    readonly type: "analytics"
    readonly event: AnalyticsEvent
    /** When it happened, in ms since 1970, by the worker's clock */
    readonly at: number
}

export function isWorkerEvent(message: unknown): message is WorkerEventMessage {
    return typeof message === "object"
        && message !== null
        && (message as { type?: unknown }).type === "analytics"
        && typeof (message as { event?: unknown }).event === "object";
}

/**
 * Sends an analytics event from a game process to the primary, which alone
 * writes them. Does nothing outside a game process. Never throws.
 */
export function sendWorkerEvent(event: AnalyticsEvent, at: number): void {
    try {
        process.send?.({ type: "analytics", event, at } satisfies WorkerEventMessage);
    } catch {
        // The primary is gone or shutting down: the event is lost, the match goes on
    }
}

export type Switchable = string | number;
export interface Switched<T extends Switchable> {
    /**
     * List of items to rotate between.
     * When the end is reached, it will loop back to the beginning.
     */
    readonly rotation: T[]
    /**
     * Cron pattern to use for switching
     */
    readonly cron: string
}
export type StaticOrSwitched<T extends Switchable> = T | Switched<T>;

export class Switcher<T extends Switchable> {
    private readonly _cron: Cron | undefined;

    private _index = 0;
    get index(): number { return this._index; }

    private _current: T;
    get current(): T { return this._current; }

    private _next: T | undefined;
    get next(): T | undefined { return this._next; }

    get nextSwitch(): number | undefined { return this._cron?.nextRun()?.getTime(); }

    constructor(name: string, schedule: StaticOrSwitched<T>, callback: (current: T, next: T) => void) {
        if (typeof schedule === "object") {
            const rotation = schedule.rotation;
            const length = rotation.length;
            const filename = `${name}.txt`;

            this._index = existsSync(filename)
                ? parseInt(readFileSync(filename, "utf8"))
                : 0;

            this._current = rotation[this._index % length];
            this._next = rotation[(this._index + 1) % length];

            this._cron = new Cron(schedule.cron, () => {
                this._current = rotation[++this._index % length];
                this._next = rotation[(this._index + 1) % length];
                writeFileSync(filename, this._index.toString());
                callback(this._current, this._next);
            });
        } else {
            this._current = schedule;
            this._next = undefined;
        }
    }
}
