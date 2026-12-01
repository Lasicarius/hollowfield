/**
 * Party codes, invite links and retry timing: plain functions with no access to the
 * page, so they can be tested on their own (`tests/src/partyLink.test.ts`).
 *
 * An invite link is `<web address>/?region=<region id>#<code>`. The server issues
 * codes of 6 characters from `a-z0-9`; the client accepts 4 to 8 letters and digits
 * so that older 4-character codes and a future change of length keep working.
 */

/** A party code as the client accepts it. */
export const PARTY_CODE_PATTERN = /^[A-Za-z0-9]{4,8}$/;

/** The same rule as `?region=` in the address (see `setUpUI`). */
const REGION_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export function isPartyCode(value: unknown): value is string {
    return typeof value === "string" && PARTY_CODE_PATTERN.test(value);
}

/**
 * The party code in an address fragment (`#abc123`), or undefined when the fragment
 * is anything else: empty, an anchor, or launch data from a host app such as
 * Telegram's `#tgWebAppData=...`.
 */
export function partyCodeFromHash(hash: string | null | undefined): string | undefined {
    if (!hash) return undefined;
    const code = hash.startsWith("#") ? hash.slice(1) : hash;
    return isPartyCode(code) ? code : undefined;
}

/**
 * The party code in something a player typed or pasted: the code itself, `#code`,
 * or a whole invite link. Surrounding spaces are ignored.
 */
export function partyCodeFromText(text: string | null | undefined): string | undefined {
    if (!text) return undefined;
    const trimmed = text.trim();
    const hashAt = trimmed.lastIndexOf("#");
    return partyCodeFromHash(hashAt === -1 ? trimmed : trimmed.slice(hashAt + 1));
}

/**
 * The invite link for a party. `base` is the public web address of the game (no
 * trailing slash needed); the region is left out when it is empty or not a valid id.
 */
export function inviteLink(base: string, region: string | undefined, code: string): string {
    const origin = base.trim().replace(/\/+$/, "");
    const query = region && REGION_PATTERN.test(region) ? `?region=${encodeURIComponent(region)}` : "";
    return `${origin}/${query}#${code}`;
}

/**
 * The page address with its fragment set to `#code`, or with no fragment at all when
 * `code` is undefined, and without the query parameters named in `dropParams`. Used
 * with `history.replaceState`, so the address changes without a reload, a `hashchange`
 * event or a new history entry.
 */
export function addressWithParty(href: string, code: string | undefined, dropParams: readonly string[] = []): string {
    const url = new URL(href);
    for (const name of dropParams) url.searchParams.delete(name);
    url.hash = code === undefined ? "" : `#${code}`;
    // `URL` keeps a lone "#" when the fragment is set to empty; drop it
    return code === undefined ? url.href.replace(/#$/, "") : url.href;
}

/** Where a tab keeps the party code it wrote into its own address (`sessionStorage`). */
export const OWN_ADDRESS_PARTY_KEY = "party_address_code";

/** The part of `Storage` used here, so a test can pass a stand-in. */
export interface PartyCodeStore {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
    removeItem(key: string): void
}

/**
 * Remembers, for this tab only, the code the page itself wrote into the address
 * (undefined: the code was removed). A reload keeps both, which is how the page tells
 * its own lobby from an invite link. A missing or failing store is ignored.
 */
export function rememberAddressParty(store: PartyCodeStore | undefined, code: string | undefined): void {
    try {
        if (code === undefined) store?.removeItem(OWN_ADDRESS_PARTY_KEY);
        else store?.setItem(OWN_ADDRESS_PARTY_KEY, code);
    } catch {
        // storage blocked: every code in the address then reads as an invite
    }
}

/**
 * The party named in the address fragment, and whether it is a rejoin: the code this
 * tab wrote there itself (the page was reloaded while in a lobby) rather than one
 * that came with an invite link. Undefined when the fragment holds no code.
 */
export function addressParty(hash: string | null | undefined, store: PartyCodeStore | undefined): { readonly code: string, readonly rejoin: boolean } | undefined {
    const code = partyCodeFromHash(hash);
    if (code === undefined) return undefined;
    let own: string | null = null;
    try {
        own = store?.getItem(OWN_ADDRESS_PARTY_KEY) ?? null;
    } catch {
        // storage blocked: read as an invite
    }
    return { code, rejoin: own === code };
}

/** Where a tab keeps the region of the invite link it was opened with (`sessionStorage`). */
export const INVITE_REGION_KEY = "invite_region";

/**
 * The region named by `?region=` in an address's query string, or undefined when it
 * is missing or not a valid id.
 */
export function regionFromSearch(search: string | null | undefined): string | undefined {
    if (!search) return undefined;
    let region: string | null;
    try {
        region = new URLSearchParams(search).get("region");
    } catch {
        return undefined;
    }
    return region !== null && REGION_PATTERN.test(region) ? region : undefined;
}

/**
 * Keeps, for this tab only, the region of the invite link the page was opened with
 * (undefined: forget it). An invite's region holds for that visit and never changes
 * the player's own choice: it is not written to the settings. A reload in the party's
 * lobby keeps it, so the lobby is found again in its region; leaving the party forgets
 * it. A missing or failing store is ignored.
 */
export function rememberInviteRegion(store: PartyCodeStore | undefined, region: string | undefined): void {
    try {
        if (region === undefined || !REGION_PATTERN.test(region)) store?.removeItem(INVITE_REGION_KEY);
        else store?.setItem(INVITE_REGION_KEY, region);
    } catch {
        // storage blocked: the region then lasts as long as the page itself
    }
}

/** The region of this tab's invite link, if one is kept (see {@link rememberInviteRegion}). */
export function inviteRegion(store: PartyCodeStore | undefined): string | undefined {
    let region: string | null = null;
    try {
        region = store?.getItem(INVITE_REGION_KEY) ?? null;
    } catch {
        return undefined;
    }
    return region !== null && REGION_PATTERN.test(region) ? region : undefined;
}

/**
 * The invite region that holds for the visit a page load starts, and the tab's note of
 * it brought up to date. The address's own `?region=` comes first. Without one, the
 * region kept by this tab counts only when the address still names the party the tab
 * itself joined (a reload in the lobby, see {@link addressParty}); any other address
 * (the game's plain address, a link without a code, another party's code) starts a
 * visit of the player's own, and the note is forgotten.
 */
export function inviteRegionAtStart(search: string | null | undefined, hash: string | null | undefined, store: PartyCodeStore | undefined): string | undefined {
    const fromAddress = regionFromSearch(search);
    if (fromAddress !== undefined) {
        rememberInviteRegion(store, fromAddress);
        return fromAddress;
    }
    if (addressParty(hash, store)?.rejoin) return inviteRegion(store);
    rememberInviteRegion(store, undefined);
    return undefined;
}

/**
 * Pauses before each new attempt when matchmaking has no game to give (every match
 * is full or every game slot is busy) or has refused this address for asking too
 * often, in milliseconds. Together they outlast the server's shipped per-address
 * window. After the last one the player is told to try again later.
 */
export const MATCHMAKING_RETRY_DELAYS: readonly number[] = [2000, 4000, 6000];

/** The pause before retry number `attempt` (0 for the first retry), or undefined when it is time to give up. */
export function matchmakingRetryDelay(attempt: number): number | undefined {
    return Number.isInteger(attempt) && attempt >= 0 ? MATCHMAKING_RETRY_DELAYS[attempt] : undefined;
}

/** What plain Play does once its region's tries are over without a game. */
export interface PlainPlayRefusal {
    /** Whether the next nearest region is asked */
    readonly moveOn: boolean
    /** The message for the menu when no region gave a game */
    readonly message: "servers_busy" | "network_busy" | "msg_err_finding"
}

/**
 * Decides what plain Play does when its region gave no game. `reason` is the reason of
 * the region's last answer (undefined when it did not answer) and `full` says whether
 * the region answered at least once, in these tries, that it has no free match. A full
 * region is left for the next nearest one whatever its last answer was, and the player
 * is told that the matches are full. A region that only refused this address for asking
 * too often is not left: that is about the address, not the region.
 */
export function plainPlayRefusal(reason: string | undefined, full: boolean): PlainPlayRefusal {
    const isFull = full || reason === "no_game_available";
    const limited = reason === "rate_limited";
    return {
        moveOn: isFull || !limited,
        message: isFull ? "servers_busy" : limited ? "network_busy" : "msg_err_finding"
    };
}

/** Why a party lobby could not be opened or joined. */
export type LobbyRefusal = "full" | "gone" | "locked" | "off" | "busy" | "wait" | "unknown";

/**
 * Reads a refused lobby. A browser's WebSocket never sees the HTTP status of a refused
 * handshake, so the client asks the same address again over plain HTTP and passes the
 * status and the answer's text here (`undefined` when that also failed). A lobby that
 * filled or closed between the two requests is closed by the server with a reason
 * text instead.
 *
 * A 429 is "busy" when this address has too many lobbies open, and "wait" when it
 * sent too many requests or unknown codes in a short time: then only waiting helps.
 */
export function lobbyRefusal(status: number | undefined, closeReason?: string, body?: string): LobbyRefusal {
    switch (status) {
        case 404: return "gone";
        case 403: return "locked";
        case 409: return "full";
        case 429: {
            const text = (body ?? "").toLowerCase();
            return text.includes("too many unknown lobby codes") || text.includes("too many lobby requests") ? "wait" : "busy";
        }
    }
    const reason = (closeReason ?? "").toLowerCase();
    if (reason.includes("off")) return "off";
    if (reason.includes("full")) return "full";
    return "unknown";
}

/** A promise with its resolve and reject at hand. */
export interface Deferred<T> {
    readonly promise: Promise<T>
    resolve(value: T): void
    reject(reason?: unknown): void
}

/**
 * A promise to settle later. A rejection nobody waits for is not reported as
 * unhandled; settling it a second time does nothing, as with any promise.
 */
export function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    promise.catch(() => { /* see above */ });
    return { promise, resolve, reject };
}

/**
 * Whether the team panel has anything to show. The server's list of teammates holds
 * the player too (or the watched player), so a team of one sends a list of one.
 */
export function hasTeammates(teammates: ReadonlyArray<{ readonly id: number }>, ownId: number | undefined): boolean {
    return teammates.some(teammate => teammate.id !== ownId);
}

/**
 * Attempts to open a lobby. Opening waits for the player token first; the lobby can
 * be closed, and opened again, during that wait. Each attempt gets a number, and only
 * the newest one that was not closed may go on to open its socket.
 */
export class LobbyAttempts {
    private _current = 0;
    private _opening = false;

    /** True while the newest attempt is waiting to open its socket. */
    get opening(): boolean { return this._opening; }

    /** A new attempt starts waiting; any older one is stale from now on. */
    begin(): number {
        this._opening = true;
        return ++this._current;
    }

    /** The lobby was closed during the wait: the waiting attempt must not open. */
    cancel(): void {
        this._current++;
        this._opening = false;
    }

    /** Called when an attempt's wait is over: true when it may open its socket. */
    finish(attempt: number): boolean {
        if (attempt !== this._current) return false;
        this._opening = false;
        return true;
    }
}

/**
 * What a late answer about a refused lobby may do. The menu is usable as soon as the
 * lobby is refused, and asking why takes a moment: by then the player may have tapped
 * Play (`joining`), be in a match, or have opened another lobby.
 */
export function refusalOutcome(state: {
    readonly lobbyOpen: boolean
    readonly joining: boolean
    readonly inMatch: boolean
}): "menu" | "message" | "none" {
    if (state.lobbyOpen || state.inMatch) return "none";
    return state.joining ? "message" : "menu";
}
