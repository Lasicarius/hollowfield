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
 * | `match`        | `state`: menu, lobby, playing, spectating, over | what the player is doing |
 * | `haptic`       | `kind`: tap, select, hit, hurt, kill, explosion, win | feedback |
 * | `share`        | `url`, `text?`                          | share sheet for an invite link |
 * | `openExternal` | `url` (https)                           | open in the system browser |
 *
 * App to page: `window.__shell.lifecycle("background" | "foreground")`,
 * `window.__shell.openInvite({ region, code })` and `window.__shell.power({ lowPower })`.
 * Each is safe to call at any time, also before this module has loaded (the inline script
 * in index.html queues the calls), and reaches listeners that register later: the last
 * lifecycle and power state are replayed to a new listener, invites wait until one listens.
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
        if (typeof invite !== "object" || invite === null || typeof invite.code !== "string" || invite.code === "") return;
        const clean: InviteRequest = typeof invite.region === "string" ? { region: invite.region, code: invite.code } : { code: invite.code };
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
        }
    };
}
