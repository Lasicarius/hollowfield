/**
 * The page side of a native app shell.
 *
 * A shell (the iOS app) shows this page in a web view and listens for messages on
 * `window.webkit.messageHandlers.shell`. Outside such a shell `post` does nothing, so every
 * call site can post freely. Page to app:
 *
 * | `type`         | fields                                  | when |
 * | -------------- | --------------------------------------- | ---- |
 * | `painted`      | none                                    | two animation frames after the loading screen became visible |
 * | `boot`         | `progress` (0 to 1), `label`            | start-up progress, the same the loading screen shows, at most 10 a second |
 * | `ready`        | none                                    | two animation frames after the menu became usable |
 * | `match`        | `state`: menu, lobby, playing, spectating, over | once after `ready`, then on every change (never twice the same) |
 * | `haptic`       | `kind`: tap, select, hit, hurt, kill, explosion, win | a control pressed or a moment of play felt (`haptics.ts`), at most 10 a second |
 * | `share`        | `url`, `text?`                          | the party lobby's Share button: the invite link, on the page's own origin (`shellShareAddress`) |
 * | `openExternal` | `url` (https)                           | a link that leaves the game (credits, legal pages, source, community, news, rules) |
 *
 * App to page: `window.__shell.lifecycle("background" | "foreground")`,
 * `window.__shell.openInvite({ region, code })` and `window.__shell.power({ lowPower })`.
 * Each is safe to call at any time, also before this module has loaded (the inline script
 * in index.html queues the calls), and reaches listeners that register later: the last
 * lifecycle and power state are replayed to a new listener, invites wait until one listens.
 * What the page does with them is in `mobile.ts`: away and back, the low-power frame cap,
 * and invites opened the way a link in the address is.
 */

export type MatchState = "menu" | "lobby" | "playing" | "spectating" | "over";
export type HapticKind = "tap" | "select" | "hit" | "hurt" | "kill" | "explosion" | "win";

export type ShellMessage =
    | { readonly type: "painted" }
    | { readonly type: "boot", readonly progress: number, readonly label: string }
    | { readonly type: "ready" }
    | { readonly type: "match", readonly state: MatchState }
    | { readonly type: "haptic", readonly kind: HapticKind }
    | { readonly type: "share", readonly url: string, readonly text?: string }
    | { readonly type: "openExternal", readonly url: string };

export type Lifecycle = "background" | "foreground";
export interface InviteRequest { readonly region?: string, readonly code: string }
export interface PowerState { readonly lowPower: boolean }

interface ShellHandler { postMessage(message: unknown): void }

/** What the app may call; the inline script's stand-in keeps a queue (`q`) until this module takes over. */
export interface ShellApi {
    lifecycle(state: Lifecycle): void
    openInvite(invite: InviteRequest): void
    power(state: PowerState): void
    q?: [string, unknown][]
}

declare global {
    interface Window {
        webkit?: { messageHandlers?: { shell?: ShellHandler } }
        __shell?: ShellApi
    }
}

function handler(): ShellHandler | undefined {
    try {
        return window.webkit?.messageHandlers?.shell;
    } catch {
        return undefined;
    }
}

/** True inside a shell that listens. */
export function inShell(): boolean {
    return handler() !== undefined;
}

/** Sends a message to the app shell; does nothing (and never throws) outside one. */
export function post(message: ShellMessage): void {
    const shell = handler();
    if (shell === undefined) return;
    try {
        shell.postMessage(message);
    } catch (error) {
        console.warn("Message to the app shell failed.", error);
    }
}

/** Calls `send` at most once per `interval` ms, always with the newest value, the last one included. */
export function throttle<T>(send: (value: T) => void, interval: number, clock: () => number = () => Date.now()): (value: T) => void {
    let last = -Infinity;
    let pending: { value: T } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = (): void => {
        timer = undefined;
        if (pending === undefined) return;
        const { value } = pending;
        pending = undefined;
        last = clock();
        send(value);
    };
    return (value: T) => {
        pending = { value };
        const wait = last + interval - clock();
        if (wait <= 0 && timer === undefined) {
            flush();
        } else {
            timer ??= setTimeout(flush, Math.max(0, wait));
        }
    };
}

// --- App to page ---------------------------------------------------------------------------

const lifecycleListeners = new Set<(state: Lifecycle) => void>();
const inviteListeners = new Set<(invite: InviteRequest) => void>();
const powerListeners = new Set<(state: PowerState) => void>();
let lastLifecycle: Lifecycle | undefined;
let lastPower: PowerState | undefined;
const pendingInvites: InviteRequest[] = [];

function deliver<T>(listeners: Set<(value: T) => void>, value: T): void {
    for (const listener of listeners) {
        try {
            listener(value);
        } catch (error) {
            console.error("App shell listener failed.", error);
        }
    }
}

const api: ShellApi = {
    lifecycle(state) {
        if (state !== "background" && state !== "foreground") return;
        lastLifecycle = state;
        deliver(lifecycleListeners, state);
    },
    openInvite(invite) {
        const clean = readInvite(invite);
        if (clean === undefined) return;
        if (inviteListeners.size === 0) {
            pendingInvites.push(clean);
            return;
        }
        deliver(inviteListeners, clean);
    },
    power(state) {
        if (typeof state !== "object" || state === null) return;
        lastPower = { lowPower: Boolean(state.lowPower) };
        deliver(powerListeners, lastPower);
    }
};

/** Listens for the app going to the background and back. The current state, if any, comes at once. */
export function onLifecycle(listener: (state: Lifecycle) => void): () => void {
    lifecycleListeners.add(listener);
    if (lastLifecycle !== undefined) listener(lastLifecycle);
    return () => lifecycleListeners.delete(listener);
}

/** Listens for invite links the app opened. Invites that came before any listener are delivered now. */
export function onOpenInvite(listener: (invite: InviteRequest) => void): () => void {
    inviteListeners.add(listener);
    for (const invite of pendingInvites.splice(0)) listener(invite);
    return () => inviteListeners.delete(listener);
}

/** Listens for Low Power Mode changes. The current state, if any, comes at once. */
export function onPower(listener: (state: PowerState) => void): () => void {
    powerListeners.add(listener);
    if (lastPower !== undefined) listener(lastPower);
    return () => powerListeners.delete(listener);
}

let installed = false;

/**
 * Installs `window.__shell`, taking over the calls the inline stand-in queued.
 * Safe to call more than once.
 */
export function installShellApi(): void {
    if (installed) return;
    installed = true;
    const queued = window.__shell?.q ?? [];
    window.__shell = api;
    for (const [name, argument] of queued) {
        switch (name) {
            case "lifecycle": api.lifecycle(argument as Lifecycle); break;
            case "openInvite": api.openInvite(argument as InviteRequest); break;
            case "power": api.power(argument as PowerState); break;
        }
    }
}

const twoFrames = (): Promise<void> => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

/**
 * Wires the start-up messages: `painted` once the loading screen is drawn, `boot` as it
 * progresses (at most 10 a second), `ready` once the menu is usable.
 */
export function startShellBoot(source: {
    painted(): Promise<void>
    /** The page's inline loading screen already posted `painted` (it can, before any module runs) */
    readonly paintedSent?: boolean
    /** The page's inline loading screen sends `boot` itself (what it shows, as it shows it) */
    readonly screenPostsBoot?: boolean
    onProgress(listener: (fraction: number, label: string) => void): () => void
}): { ready(): Promise<void> } {
    installShellApi();
    let sentPainted = false;
    let stopped = false;
    const pendingBoot: Array<{ progress: number, label: string }> = [];
    let lastSent: { progress: number, label: string } | undefined;
    let latest: { progress: number, label: string } | undefined;

    const sendBoot = throttle<{ progress: number, label: string }>(value => {
        if (stopped) return;
        // A progress message never comes before `painted`
        if (!sentPainted) {
            pendingBoot.splice(0, pendingBoot.length, value);
            return;
        }
        lastSent = value;
        post({ type: "boot", progress: value.progress, label: value.label });
    }, 100);

    void source.painted().then(() => {
        sentPainted = true;
        if (!source.paintedSent) post({ type: "painted" });
        const waiting = pendingBoot.pop();
        if (waiting !== undefined && !stopped) {
            lastSent = waiting;
            post({ type: "boot", ...waiting });
        }
    });

    // The loading screen reports what it shows from its first paint on, long before this
    // module runs: a second stream from here would only repeat or contradict it
    const unsubscribe = source.screenPostsBoot === true
        ? () => { /* nothing subscribed */ }
        : source.onProgress((fraction, label) => {
            latest = { progress: Math.round(Math.min(1, Math.max(0, fraction)) * 1000) / 1000, label };
            sendBoot(latest);
        });

    return {
        async ready() {
            await twoFrames();
            stopped = true;
            unsubscribe();
            if (!sentPainted) {
                sentPainted = true;
                if (!source.paintedSent) post({ type: "painted" });
            }
            // The full bar, if the throttle held it back
            if (latest !== undefined && lastSent?.progress !== latest.progress) post({ type: "boot", ...latest });
            post({ type: "ready" });
            shellReady = true;
            for (const listener of readyListeners.splice(0)) {
                try {
                    listener();
                } catch (error) {
                    console.error("App shell listener failed.", error);
                }
            }
        }
    };
}

// --- After `ready` ---------------------------------------------------------------------------

let shellReady = false;
const readyListeners: Array<() => void> = [];

/**
 * Runs `listener` once the page has told the app it is ready (the menu is usable), or at
 * once if it already has. Outside an app shell the same moment comes all the same.
 */
export function onShellReady(listener: () => void): void {
    if (shellReady) listener();
    else readyListeners.push(listener);
}

// --- Invites the app opened ----------------------------------------------------------------

/** The rule for `?region=` in the page's own address (see `setUpUI`). */
export const INVITE_REGION_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
/** The rule for a party code in the address fragment (see `partyLink.ts`). */
export const INVITE_CODE_PATTERN = /^[A-Za-z0-9]{4,8}$/;

/**
 * Reads what the app passed to `openInvite` with the rules of an invite link in the
 * address: no valid code, no invite; a region that is not a valid id is dropped, as
 * `?region=` with such a value is. Never throws, whatever it is given.
 */
export function readInvite(value: unknown): InviteRequest | undefined {
    try {
        if (typeof value !== "object" || value === null) return undefined;
        const { code, region } = value as { code?: unknown, region?: unknown };
        if (typeof code !== "string" || !INVITE_CODE_PATTERN.test(code)) return undefined;
        return typeof region === "string" && INVITE_REGION_PATTERN.test(region) ? { region, code } : { code };
    } catch {
        return undefined;
    }
}

/** How an invite is opened, decided from what the page is doing. */
export type InvitePlan =
    /** Already in that party: nothing to do */
    | { readonly kind: "none" }
    /** Leave the match or the party first, if the player agrees (`leave`), then `then` */
    | { readonly kind: "ask", readonly leave: "match" | "party", readonly then: "address" | "load" }
    /** Joined in place, as a code arriving in the address fragment is */
    | { readonly kind: "address" }
    /** The page loads `?region=<id>#<code>`, as an invite link opened from outside is */
    | { readonly kind: "load" };

/**
 * What opening `invite` takes. `sameRegion` says whether the invite's region (if any) is
 * the one the page already uses: if it is not, the page loads the invite address, which
 * applies the region exactly as a link does. A match or another party is never left
 * without the player's say.
 */
export function planInvite(invite: InviteRequest, page: {
    readonly sameRegion: boolean
    readonly inMatch: boolean
    /** The code of the party lobby that is open, `""` while one is opening, undefined with none */
    readonly lobbyCode: string | undefined
}): InvitePlan {
    const then = invite.region === undefined || page.sameRegion ? "address" : "load";
    if (page.lobbyCode !== undefined && page.lobbyCode.toLowerCase() === invite.code.toLowerCase()) return { kind: "none" };
    if (page.inMatch) return { kind: "ask", leave: "match", then };
    if (page.lobbyCode !== undefined) return { kind: "ask", leave: "party", then };
    return { kind: then };
}

/** The page's own address for an invite: the address an invite link would load. */
export function inviteAddress(pageHref: string, invite: InviteRequest): string {
    const url = new URL(pageHref);
    url.search = "";
    if (invite.region !== undefined) url.searchParams.set("region", invite.region);
    url.hash = invite.code;
    return url.href;
}

// --- Sharing an invite ----------------------------------------------------------------------

/**
 * The invite address the lobby's Share button hands to the app: `invite` (built on the
 * configured web address) moved onto `pageOrigin`, the origin the app loaded, with its
 * `?region=` and `#code` kept. The app only shares invite addresses of the game origin it
 * shows, so one on another domain would be dropped; the copied link keeps the configured
 * address. Anything that does not read as an address is returned as it was.
 */
export function shellShareAddress(invite: string, pageOrigin: string): string {
    try {
        const url = new URL(invite);
        const page = new URL(pageOrigin);
        if (page.protocol !== "https:" && page.protocol !== "http:") return invite;
        url.protocol = page.protocol;
        url.host = page.host;
        url.username = url.password = "";
        url.pathname = "/";
        return url.href;
    } catch {
        return invite;
    }
}

// --- What the player is doing --------------------------------------------------------------

/** Where the player is in a match, as the game reports it; undefined out of a match. */
export type MatchPhase = "playing" | "over" | "spectating" | undefined;

/** The state the app hears: in a match, where the player is in it; out of a match, an open party lobby is `lobby`. */
export function matchStateOf(phase: MatchPhase, lobbyOpen: boolean): MatchState {
    return phase ?? (lobbyOpen ? "lobby" : "menu");
}

/**
 * Sends the `match` state: never the same one twice in a row, nothing before `start`
 * (the app hears the state once the page is ready), and the state of that moment at
 * `start`, so the app always begins from a known state.
 */
export class MatchStateReporter {
    private _phase: MatchPhase;
    private _lobbyOpen = false;
    private _started = false;
    private _sent: MatchState | undefined;
    /** The player being watched, while spectating */
    private _watched: number | undefined;
    /**
     * The end screen came while watching this player (it died or won): updates about it
     * keep the end screen; the view moving on to another player brings spectating back
     */
    private _endedWatching: number | undefined;

    constructor(private readonly send: (state: MatchState) => void) {}

    get state(): MatchState { return matchStateOf(this._phase, this._lobbyOpen); }
    get phase(): MatchPhase { return this._phase; }

    start(): void {
        this._started = true;
        this.flush();
    }

    /** A match began: the player is in control. */
    playing(): void {
        this._watched = this._endedWatching = undefined;
        this.set("playing");
    }

    /**
     * The end screen: the player's own death or win, or the end of the player being
     * watched (the server sends that one to its watchers too).
     */
    over(): void {
        if (this._phase === undefined) return;
        if (this._phase === "spectating") this._endedWatching = this._watched;
        this.set("over");
    }

    /**
     * Watching player `watched`. The game reports it with every update while it lasts, so
     * this only acts on a change. After the watched player's end it acts only once the
     * view has moved on to someone else, as the spectate bar then comes back.
     */
    spectating(watched?: number): void {
        if (this._phase === undefined) return;
        if (this._phase === "spectating") {
            this._watched = watched;
            return;
        }
        if (this._phase === "over" && this._endedWatching !== undefined && (watched === undefined || watched === this._endedWatching)) return;
        this._watched = watched;
        this._endedWatching = undefined;
        this.set("spectating");
    }

    /** Back out of the match: to the menu, or to the party lobby. */
    left(): void {
        this._watched = this._endedWatching = undefined;
        this.set(undefined);
    }

    lobby(open: boolean): void {
        this._lobbyOpen = open;
        this.flush();
    }

    private set(phase: MatchPhase): void {
        this._phase = phase;
        this.flush();
    }

    private flush(): void {
        if (!this._started) return;
        const state = this.state;
        if (state === this._sent) return;
        this._sent = state;
        this.send(state);
    }
}

/** The page's one reporter (see `mobile.ts` for what feeds it). It starts once the page is ready. */
export const MatchStates = new MatchStateReporter(state => post({ type: "match", state }));
onShellReady(() => MatchStates.start());

// --- Low Power Mode ------------------------------------------------------------------------

/** The frame cap while the phone saves power. */
export const LOW_POWER_FPS = 30;
/** Where the player's own cap waits while the low-power cap is on, in case the page closes meanwhile. */
export const LOW_POWER_SAVED_KEY = "low_power_saved_fps";

interface ValueStore {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
    removeItem(key: string): void
}

/**
 * Lowers the frame cap setting to {@link LOW_POWER_FPS} while Low Power Mode lasts and
 * puts the player's own value back afterwards. The lowered value is not written to the
 * saved settings; if it gets there anyway (another setting was saved meanwhile) and the
 * page closes, `restore` at the next start puts the player's value back.
 */
export class LowPowerCap {
    private _saved: number | undefined;

    constructor(
        private readonly cap: { get(): number, set(fps: number, save: boolean): void },
        private readonly memory?: ValueStore
    ) {}

    get active(): boolean { return this._saved !== undefined; }

    restore(): void {
        if (this._saved !== undefined) return;
        const saved = this.read();
        if (saved === undefined) return;
        this.forget();
        if (this.cap.get() === LOW_POWER_FPS) this.cap.set(saved, true);
    }

    apply(lowPower: boolean): void {
        if (lowPower) {
            if (this._saved !== undefined) return;
            const own = this.cap.get();
            // already as low or lower: nothing to take back later
            if (own > 0 && own <= LOW_POWER_FPS) return;
            this._saved = own;
            try {
                this.memory?.setItem(LOW_POWER_SAVED_KEY, String(own));
            } catch { /* storage blocked: only this page knows */ }
            this.cap.set(LOW_POWER_FPS, false);
            return;
        }
        if (this._saved === undefined) return;
        const own = this._saved;
        this._saved = undefined;
        this.forget();
        // changed by hand meanwhile: the player's newer choice stays
        if (this.cap.get() === LOW_POWER_FPS) this.cap.set(own, true);
    }

    private read(): number | undefined {
        try {
            const text = this.memory?.getItem(LOW_POWER_SAVED_KEY);
            if (text === null || text === undefined || text === "") return undefined;
            const value = Number(text);
            return Number.isFinite(value) && value >= 0 ? value : undefined;
        } catch {
            return undefined;
        }
    }

    private forget(): void {
        try {
            this.memory?.removeItem(LOW_POWER_SAVED_KEY);
        } catch { /* nothing kept */ }
    }
}

// --- Links that leave the game -------------------------------------------------------------

/**
 * Where a link click goes inside the app: `undefined` when it stays in the page (a jump
 * within this document, or a link that is not a web address), else the absolute address
 * the app should open outside (`openExternal` takes https only; anything else is left to
 * the web view, which hands it to the system itself).
 */
export function leavingLink(href: string | null | undefined, pageHref: string): string | undefined {
    if (!href) return undefined;
    let url: URL;
    let page: URL;
    try {
        url = new URL(href, pageHref);
        page = new URL(pageHref);
    } catch {
        return undefined;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    // the same document with another fragment: a jump within the page
    if (url.origin === page.origin && url.pathname === page.pathname && url.search === page.search) return undefined;
    return url.href;
}

/**
 * Opens an address that leaves the game: inside the app in the system browser (the web
 * view would otherwise replace the game with it), elsewhere in a new tab as before.
 */
export function openOutside(url: string): void {
    const target = new URL(url, window.location.href);
    if (inShell() && target.protocol === "https:") {
        post({ type: "openExternal", url: target.href });
        return;
    }
    window.open(target.href, "_blank")?.focus();
}
