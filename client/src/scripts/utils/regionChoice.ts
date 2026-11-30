/**
 * Choosing a region: plain functions and one measuring routine with no access to the
 * page, so they can be tested on their own (`tests/src/regionChoice.test.ts`).
 *
 * Regions are separate deployments of the whole game. The client learns the list from
 * whichever server answers first, measures how far away each region is with
 * `GET <apiUrl>/api/ping`, and picks one by itself unless the player picked one by hand
 * (`cv_region`) or arrived through an invite link (that region holds for the visit only).
 */

/** A region id as the client accepts it from the address, the settings and the servers. */
export const REGION_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export function isRegionId(value: unknown): value is string {
    return typeof value === "string" && REGION_ID_PATTERN.test(value);
}

/**
 * Timed requests per region. Four on a warm connection are enough for the smallest to
 * be close to the true round trip on a phone network, and finish in well under a
 * second at the distances that matter.
 */
export const PING_SAMPLES = 4;

/**
 * Longest wait for one timed request, in ms. A region that takes longer than this is
 * unplayable anyway; the request is counted as lost.
 */
export const PING_TIMEOUT_MS = 2000;

/**
 * Longest wait for the first, uncounted request, in ms. It also sets up the connection
 * (name lookup, TCP and TLS), which over a long or slow path takes several round trips.
 */
export const PING_WARMUP_TIMEOUT_MS = 4000;

/**
 * A region with players in it is preferred over the nearest one when it is at most
 * this much slower (ms). Twenty milliseconds cannot be felt in this game (a server
 * tick is 25 ms), while splitting a few players over several regions leaves each of
 * them in a match of bots.
 */
export const CROWD_MARGIN_MS = 20;

/**
 * ...but only while it stays under this time (ms). Above about 80 ms the delay
 * between moving a thumb and seeing it starts to show, so no crowd is worth it.
 */
export const CROWD_LIMIT_MS = 80;

/**
 * When the chosen region has no free match or refuses, the client tries the next
 * nearest region only if it answers faster than this (ms). Above about 100 ms a match
 * is still playable but clearly heavier; further than that, waiting is better.
 */
export const FAILOVER_LIMIT_MS = 100;

/** How long an automatic choice and its time are remembered (ms): 24 hours. */
export const CHOICE_MEMORY_MS = 24 * 60 * 60 * 1000;

/**
 * Most regions the client asks and measures. A server lists at most twelve other
 * regions besides its own; anything past this is ignored, so a broken list cannot make
 * every visitor send thousands of requests.
 */
export const MAX_REGIONS = 13;

/** The signal shown beside a time: good under this many ms... */
export const SIGNAL_GOOD_MS = 60;
/** ...fair under this many, poor above. */
export const SIGNAL_FAIR_MS = 120;

/** The times measured for one region. */
export interface PingResult {
    /** The smallest time (ms): what regions are ranked by. */
    readonly best: number
    /** The median time (ms): what the player is shown. */
    readonly median: number
    /** Requests that were lost or took too long. */
    readonly lost: number
}

/**
 * Sums up the timed requests to one region: `undefined` marks a request that was lost
 * or timed out. Undefined when every request was lost.
 */
export function summarizePings(samples: ReadonlyArray<number | undefined>): PingResult | undefined {
    const times = samples
        .filter((time): time is number => typeof time === "number" && Number.isFinite(time) && time >= 0)
        .sort((a, b) => a - b);
    if (times.length === 0) return undefined;
    const middle = times.length >> 1;
    const median = times.length % 2 === 1 ? times[middle] : (times[middle - 1] + times[middle]) / 2;
    return {
        best: Math.round(times[0]),
        median: Math.round(median),
        lost: samples.length - times.length
    };
}

/** The signal for a time: good, fair or poor; undefined when there is no time. */
export function signalLevel(ms: number | undefined): "good" | "fair" | "poor" | undefined {
    if (ms === undefined || !Number.isFinite(ms)) return undefined;
    if (ms < SIGNAL_GOOD_MS) return "good";
    if (ms < SIGNAL_FAIR_MS) return "fair";
    return "poor";
}

/** A region as the choice sees it. */
export interface Candidate {
    readonly id: string
    /** The smallest measured time (ms); undefined until measured or when nothing came back. */
    readonly best?: number
    /** Players in the region right now, as its server last said. */
    readonly players?: number
}

/**
 * The regions from nearest to furthest. Regions without a time come last, in the
 * order given.
 */
export function rankRegions(candidates: readonly Candidate[]): string[] {
    return candidates
        .map((candidate, index) => ({ candidate, index }))
        .sort((a, b) => {
            const timeA = a.candidate.best ?? Infinity;
            const timeB = b.candidate.best ?? Infinity;
            return timeA === timeB ? a.index - b.index : timeA - timeB;
        })
        .map(({ candidate }) => candidate.id);
}

/**
 * The automatic choice: the nearest region; but a region with more players is taken
 * instead when it is at most {@link CROWD_MARGIN_MS} slower and still under
 * {@link CROWD_LIMIT_MS}, so that a few players are not split between regions.
 * Undefined when no region has a time.
 */
export function chooseAutomatic(candidates: readonly Candidate[]): string | undefined {
    const measured = candidates.filter(candidate => candidate.best !== undefined);
    if (measured.length === 0) return undefined;
    // biome-ignore lint/style/noNonNullAssertion: filtered above
    const nearest = measured.reduce((a, b) => (b.best! < a.best! ? b : a));
    let pick = nearest;
    for (const candidate of measured) {
        // biome-ignore lint/style/noNonNullAssertion: filtered above
        const best = candidate.best!;
        // biome-ignore lint/style/noNonNullAssertion: filtered above
        if (best - nearest.best! > CROWD_MARGIN_MS || best >= CROWD_LIMIT_MS) continue;
        const players = candidate.players ?? 0;
        const pickPlayers = pick.players ?? 0;
        // biome-ignore lint/style/noNonNullAssertion: filtered above
        if (players > pickPlayers || (players === pickPlayers && players > 0 && best < pick.best!)) pick = candidate;
    }
    return pick.id;
}

/**
 * Where to go when `current` has no free match or refuses: the other regions under
 * {@link FAILOVER_LIMIT_MS}, nearest first, leaving out the ones already tried.
 */
export function failoverRegions(current: string, candidates: readonly Candidate[], tried: ReadonlySet<string> = new Set()): string[] {
    return rankRegions(candidates.filter(candidate =>
        candidate.id !== current
        && !tried.has(candidate.id)
        && candidate.best !== undefined
        && candidate.best < FAILOVER_LIMIT_MS
    ));
}

/** An automatic choice as it is kept between visits. */
export interface RememberedChoice {
    readonly region: string
    /** The median time to that region (ms) when it was measured. */
    readonly ping: number
    /** When it was measured (ms since 1970). */
    readonly measuredAt: number
}

/** The stored form of a choice. */
export function rememberedText(choice: RememberedChoice): string {
    return JSON.stringify({ region: choice.region, ping: choice.ping, measuredAt: choice.measuredAt });
}

/**
 * The automatic choice kept from an earlier visit, if it is valid and less than
 * {@link CHOICE_MEMORY_MS} old. A time in the future (a clock set back) counts as stale.
 */
export function readRemembered(text: string | null | undefined, now: number): RememberedChoice | undefined {
    if (!text) return undefined;
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (typeof value !== "object" || value === null) return undefined;
    const { region, ping, measuredAt } = value as Record<string, unknown>;
    if (!isRegionId(region)) return undefined;
    if (typeof ping !== "number" || !Number.isFinite(ping) || ping < 0) return undefined;
    if (typeof measuredAt !== "number" || !Number.isFinite(measuredAt)) return undefined;
    const age = now - measuredAt;
    if (age < 0 || age >= CHOICE_MEMORY_MS) return undefined;
    return { region, ping, measuredAt };
}

/** Why a region is the one in use. */
export type ChoiceSource = "invite" | "manual" | "auto";

export interface ChoiceInput {
    /** Regions that answered with our protocol, in the order the server lists them. */
    readonly available: readonly string[]
    /** The region of the invite link this visit came from, if any. */
    readonly invite?: string
    /** The player's own pick (`cv_region`); empty means automatic. */
    readonly manual?: string
    /** The automatic choice measured in this visit. */
    readonly measured?: string
    /** The automatic choice kept from an earlier visit. */
    readonly remembered?: RememberedChoice
    /** The region of the server the list came from. */
    readonly fallback?: string
}

/**
 * The region to use now, and why. An invite's region comes first, then the player's
 * own pick, then this visit's measurement, then the one remembered from an earlier
 * visit, then the server the list came from. A region that is not available is passed
 * over (a pick by hand is kept in the settings and used again once it answers).
 */
export function resolveRegion(input: ChoiceInput): { readonly id: string, readonly source: ChoiceSource } | undefined {
    const { available } = input;
    const has = (id: string | undefined): id is string => id !== undefined && id !== "" && available.includes(id);
    if (has(input.invite)) return { id: input.invite, source: "invite" };
    if (has(input.manual)) return { id: input.manual, source: "manual" };
    if (has(input.measured)) return { id: input.measured, source: "auto" };
    if (has(input.remembered?.region)) return { id: input.remembered.region, source: "auto" };
    if (has(input.fallback)) return { id: input.fallback, source: "auto" };
    const first = available[0];
    return first === undefined ? undefined : { id: first, source: "auto" };
}

const stripSlash = (url: string): string => url.trim().replace(/\/+$/, "");

/**
 * The addresses to ask for the server list: the configured one first, then the
 * fallback regions from the run-time configuration, each once.
 */
export function bootstrapAddresses(apiUrl: string, fallbacks: ReadonlyArray<{ readonly apiUrl: string }> = []): string[] {
    const out: string[] = [];
    for (const url of [apiUrl, ...fallbacks.map(region => region.apiUrl)]) {
        const clean = stripSlash(url ?? "");
        if (clean !== "" && !out.includes(clean)) out.push(clean);
    }
    return out;
}

/**
 * An address a browser may be sent to for a region: `http` or `https`, a host name and
 * an optional port, nothing else (no path, query, fragment or user). The same rule as
 * the server's. A trailing slash is removed first. Undefined when it is not one.
 */
export function plainOrigin(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim().replace(/\/$/, "");
    return /^https?:\/\/[A-Za-z0-9][A-Za-z0-9.-]{0,252}(:[0-9]{1,5})?$/.test(trimmed) ? trimmed : undefined;
}

/** A region as the client keeps it from a server's list. */
export interface ListedRegion {
    readonly id: string
    readonly name: string
    readonly flag?: string
    readonly apiUrl: string
}

/**
 * The regions of a server's list that the client will ask and offer: a valid id and a
 * plain origin, each id and each address once (the first wins), at most
 * {@link MAX_REGIONS}. A name that is not a short string is replaced by the id; a flag
 * that is not one is left out. `own` (the region of the server that gave the list)
 * comes first, as the list names it or else with the address it answered on.
 */
export function cleanRegionList(list: unknown, own: { readonly id: string, readonly apiUrl: string }): { readonly regions: ListedRegion[], readonly dropped: number } {
    const entries: unknown[] = Array.isArray(list) ? list : [];
    const regions: ListedRegion[] = [];
    const ids = new Set<string>();
    const addresses = new Set<string>();
    let dropped = 0;
    const add = (entry: unknown, trusted = false): void => {
        if (typeof entry !== "object" || entry === null) {
            dropped++;
            return;
        }
        const { id, name, flag, apiUrl: rawUrl } = entry as Record<string, unknown>;
        // The address the list came from has answered already, whatever its form
        const apiUrl = trusted && typeof rawUrl === "string" ? stripSlash(rawUrl) : plainOrigin(rawUrl);
        if (!isRegionId(id) || apiUrl === undefined || ids.has(id) || addresses.has(apiUrl) || regions.length >= MAX_REGIONS) {
            dropped++;
            return;
        }
        ids.add(id);
        addresses.add(apiUrl);
        const shownName = typeof name === "string" && name.trim() !== "" && name.length <= 32 ? name : id;
        regions.push(typeof flag === "string" && flag !== "" && flag.length <= 16
            ? { id, name: shownName, flag, apiUrl }
            : { id, name: shownName, apiUrl });
    };
    // The answering server's own region goes first, as listed or else as it answered
    const isOwn = (entry: unknown): boolean => typeof entry === "object" && entry !== null && (entry as { id?: unknown }).id === own.id;
    for (const entry of entries.filter(isOwn)) add(entry);
    if (regions.length === 0) add({ id: own.id, name: own.id, apiUrl: own.apiUrl }, true);
    for (const entry of entries) {
        if (!isOwn(entry)) add(entry);
    }
    return { regions, dropped };
}

/**
 * What the client does with a server's answer about the versions it accepts.
 * `"offer"`: the region can be used. `"update"`: this client is out of date and must
 * reload; only the configured server (the one that serves this page's build) may say
 * so. `"skip"`: another region that does not accept this client is simply not offered:
 * a region updated before or after the others is never a reason to leave this one.
 */
export function versionUse(configured: boolean, verdict: "ok" | "protocol" | "build"): "offer" | "update" | "skip" {
    if (verdict === "ok") return "offer";
    return configured ? "update" : "skip";
}

/** What {@link measureRegion} needs from the page; tests pass stand-ins. */
export interface PingTools {
    /** `fetch`, or a stand-in: it must reject on a failed request. */
    readonly fetch: (url: string, init: RequestInit) => Promise<{ readonly status: number }>
    /** A clock in ms (`performance.now`). */
    readonly now: () => number
    /**
     * The network time of a finished request (ms), when the browser can tell it apart
     * from time the page spent busy (Resource Timing); undefined otherwise. The browser
     * records it a moment after the request has finished, so this may wait for it.
     */
    readonly networkTime?: (url: string) => Promise<number | undefined> | number | undefined
    readonly samples?: number
    readonly timeoutMs?: number
    readonly warmupTimeoutMs?: number
}

/**
 * Whether an answer to the ping counts: the route answers 204 with no body. An error
 * page, a redirect or anything else from a broken deployment or a proxy is no answer.
 */
export function isPingAnswer(response: { readonly status: number } | undefined): boolean {
    return response?.status === 204;
}

/** Resolves with whether the request got a ping answer, or with false once `ms` have passed. */
function withTimeout(request: Promise<{ readonly status: number }>, ms: number): Promise<boolean> {
    return new Promise<boolean>(resolve => {
        const finish = (ok: boolean): void => resolve(ok);
        const timer = setTimeout(finish, ms, false);
        request.then(
            response => { clearTimeout(timer); finish(isPingAnswer(response)); },
            () => { clearTimeout(timer); finish(false); }
        );
    });
}

/**
 * Measures one region: one request to set up the connection, not counted, then
 * {@link PING_SAMPLES} timed requests one after another on that connection. Undefined
 * when the first request fails or every timed one is lost.
 */
export async function measureRegion(apiUrl: string, tools: PingTools): Promise<PingResult | undefined> {
    const base = `${stripSlash(apiUrl)}/api/ping`;
    const samples = tools.samples ?? PING_SAMPLES;
    const timeoutMs = tools.timeoutMs ?? PING_TIMEOUT_MS;
    const request = (url: string, ms: number): Promise<boolean> => {
        let signal: AbortSignal | undefined;
        try {
            signal = AbortSignal.timeout(ms);
        } catch {
            // an older browser without AbortSignal.timeout: the race below still ends the wait
        }
        // A redirect is refused rather than followed: it would be timed as two round trips
        return withTimeout(tools.fetch(url, { cache: "no-store", credentials: "omit", redirect: "error", signal }), ms);
    };

    if (!await request(`${base}?w=1`, tools.warmupTimeoutMs ?? PING_WARMUP_TIMEOUT_MS)) return undefined;

    const times: Array<number | undefined> = [];
    for (let i = 1; i <= samples; i++) {
        // A distinct address per request: nothing in between may answer from a cache,
        // and the browser's timing entry for it can be found
        const url = `${base}?n=${i}`;
        const start = tools.now();
        const ok = await request(url, timeoutMs);
        const elapsed = tools.now() - start;
        if (!ok) {
            times.push(undefined);
            continue;
        }
        const network = await tools.networkTime?.(url);
        // The network time leaves out moments when the page was too busy to notice the
        // answer; without it, the wall time is all there is
        const time = network !== undefined && network > 0 && network <= elapsed ? network : elapsed;
        // Longer than the limit is too slow to count, however it came about
        times.push(time > timeoutMs ? undefined : time);
    }
    return summarizePings(times);
}
