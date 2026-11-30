/**
 * Start-up progress: the one place that knows how far the page has come, in bytes.
 *
 * The build writes the sizes of every start-up file into `index.html` (the boot manifest,
 * see `client/vite/plugins/boot-plugin.ts`). From it this module knows in advance how many
 * bytes this device will fetch, and reports what has arrived as it arrives: the entry
 * scripts and styles, the translations, the server list, each sprite sheet file and the
 * sound file as it streams. The inline loading screen in `index.html` shows the result
 * through `window.__boot`; a native app shell gets the same numbers (`nativeShell.ts`).
 *
 * Two groups of work are tracked:
 * - `menu`: what the menu needs before it can be used (page, translations, server list,
 *   graphics set-up). The loading screen shows this group and gives way to the menu when
 *   it is complete.
 * - `match`: what a match needs on top (sprite sheets and sounds). These downloads start
 *   at once, in parallel with the menu's, and the Play button shows their progress.
 *
 * A fraction shown never goes down, and a group reads 1 only when its work is done. Files
 * that the manifest does not list count with weight 0 (they never hold the bar back).
 * Without a manifest (the development server) every file counts as one unit.
 *
 * The first half of this file is plain logic with no DOM access (unit-tested); the second
 * half drives the page.
 */

// ---------------------------------------------------------------------------------------
// Manifest

/** One file: path relative to the page, bytes on the wire (estimated for text files). */
export interface BootFile {
    readonly f: string
    readonly b: number
}

export interface BootSheetSet {
    /** The script module holding the sheets' frame data */
    readonly data: BootFile
    readonly images: readonly BootFile[]
}

export interface BootManifest {
    readonly v: 1
    /** Entry scripts and styles of the main page */
    readonly entry: readonly BootFile[]
    /** Translation modules every visitor loads (the language list and English) */
    readonly text: readonly BootFile[]
    /** Web fonts the entry styles make the menu fetch (requested as soon as the styles apply) */
    readonly fonts?: readonly BootFile[]
    /** Sprite sheets per mode, low and high resolution */
    readonly sheets: Readonly<Record<string, { readonly low?: BootSheetSet, readonly high?: BootSheetSet }>>
    /** Sound file per sound set */
    readonly sounds: Readonly<Record<string, BootFile>>
    /** Menu music: name (`menu_music`, `menu_music_old`, ...) to its content-hashed path */
    readonly music?: Readonly<Record<string, string>>
}

/** Weight of the steps that are not files, in bytes-equivalent, so they move the bar a little. */
export const NOMINAL_BYTES = {
    servers: 24_000,
    graphics: 24_000
} as const;

const isFile = (value: unknown): value is BootFile =>
    typeof value === "object" && value !== null
    && typeof (value as BootFile).f === "string"
    && typeof (value as BootFile).b === "number" && Number.isFinite((value as BootFile).b) && (value as BootFile).b >= 0;

/** The manifest, if `value` is one; anything else (the development placeholder, garbage) gives undefined. */
export function parseManifest(value: unknown): BootManifest | undefined {
    if (typeof value !== "object" || value === null) return undefined;
    const m = value as Partial<BootManifest>;
    if (m.v !== 1 || !Array.isArray(m.entry) || !m.entry.every(isFile)) return undefined;
    if (!Array.isArray(m.text) || !m.text.every(isFile)) return undefined;
    if (m.fonts !== undefined && (!Array.isArray(m.fonts) || !m.fonts.every(isFile))) return undefined;
    if (typeof m.sheets !== "object" || m.sheets === null || typeof m.sounds !== "object" || m.sounds === null) return undefined;
    return m as BootManifest;
}

export interface DeviceChoice {
    /** Sprite sheet set (mode name) */
    readonly mode: string
    /** Sound set (the mode, or the mode it is `similarTo`) */
    readonly soundSet: string
    readonly highRes: boolean
}

/** The sprite sheet files this device fetches, or undefined when the manifest does not list the set. */
export function sheetFiles(manifest: BootManifest | undefined, choice: DeviceChoice): BootSheetSet | undefined {
    const set = manifest?.sheets[choice.mode];
    return choice.highRes ? set?.high : set?.low;
}

export interface BootTotals {
    /** Bytes the menu needs */
    readonly menu: number
    /** Bytes a match needs on top of the menu */
    readonly match: number
    /** The parts of `match` */
    readonly map: number
    readonly sounds: number
}

const sum = (files: readonly BootFile[]): number => files.reduce((total, file) => total + file.b, 0);

/** What a device with this choice fetches before the menu and before a match. */
export function totals(manifest: BootManifest, choice: DeviceChoice): BootTotals {
    const sheets = sheetFiles(manifest, choice);
    const map = sheets === undefined ? 0 : sheets.data.b + sum(sheets.images);
    const sounds = manifest.sounds[choice.soundSet]?.b ?? 0;
    return {
        menu: sum(manifest.entry) + sum(manifest.text) + sum(manifest.fonts ?? []) + NOMINAL_BYTES.servers + NOMINAL_BYTES.graphics,
        match: map + sounds,
        map,
        sounds
    };
}

// ---------------------------------------------------------------------------------------
// Progress

export type BootGroup = "menu" | "match";
export type BootStep = "page" | "styles" | "text" | "servers" | "graphics" | "fonts" | "map" | "sounds";

/**
 * Steps in the order the bar names them. The web fonts come last of the menu's: they
 * arrive alongside the rest and are named only when nothing else is left.
 */
export const STEP_ORDER: readonly BootStep[] = ["page", "styles", "text", "servers", "graphics", "fonts", "map", "sounds"];

interface Unit {
    readonly group: BootGroup
    readonly step: BootStep
    /** Share of the group's bar */
    weight: number
    /** Size in bytes, when known */
    size?: number
    loaded: number
    done: boolean
}

export interface StepBytes {
    readonly loaded: number
    readonly total: number
}

/**
 * Units of work and how far each is. With a manifest the weight of a unit is its size in
 * bytes (0 when the manifest does not know it); without one every unit weighs 1.
 */
export class BootProgress {
    private readonly units = new Map<string, Unit>();
    private readonly shown: Record<BootGroup, number> = { menu: 0, match: 0 };
    /** Groups declared finished: they read 1 from then on */
    private readonly finished = new Set<BootGroup>();

    constructor(readonly countBytes: boolean) {}

    /**
     * Declares a unit of work. `bytes` is its expected size from the manifest; a unit the
     * manifest does not know still shows in the byte counts once it reports a size, but
     * never moves the bar. Declaring an existing unit again keeps what it has received.
     */
    expect(id: string, group: BootGroup, step: BootStep, bytes?: number): void {
        const existing = this.units.get(id);
        const weight = this.countBytes ? bytes ?? 0 : 1;
        if (existing !== undefined) {
            existing.weight = weight;
            if (bytes !== undefined) existing.size = bytes;
            return;
        }
        this.units.set(id, { group, step, weight, size: bytes, loaded: 0, done: false });
    }

    has(id: string): boolean { return this.units.has(id); }

    /** `loaded` bytes of the unit have arrived so far; `size` is the whole, when the response said. */
    received(id: string, loaded: number, size?: number): void {
        const unit = this.units.get(id);
        if (unit === undefined) return;
        if (size !== undefined && size > 0 && unit.size === undefined) unit.size = size;
        unit.loaded = Math.max(unit.loaded, loaded);
    }

    finish(id: string): void {
        const unit = this.units.get(id);
        if (unit === undefined) return;
        unit.done = true;
        if (unit.size === undefined || unit.loaded > unit.size) unit.size = unit.loaded;
        unit.loaded = unit.size;
    }

    /** Forgets a unit that will not be needed after all (a download for the wrong mode). */
    drop(id: string): void {
        this.units.delete(id);
    }

    /** Marks a group as complete: its bar reads 1 whatever the units say. */
    complete(group: BootGroup): void {
        this.finished.add(group);
    }

    isComplete(group: BootGroup): boolean { return this.finished.has(group); }

    /** True when every unit of the group has finished (the group may still be waiting on code). */
    allDone(group: BootGroup): boolean {
        for (const unit of this.units.values()) {
            if (unit.group === group && !unit.done) return false;
        }
        return true;
    }

    private unitFraction(unit: Unit): number {
        if (unit.done) return 1;
        if (unit.size === undefined || unit.size <= 0) return 0;
        return Math.min(1, unit.loaded / unit.size);
    }

    /** The group's bar, from 0 to 1. Never goes down from one call to the next. */
    fraction(group: BootGroup): number {
        if (this.finished.has(group)) {
            this.shown[group] = 1;
            return 1;
        }
        let total = 0;
        let done = 0;
        for (const unit of this.units.values()) {
            if (unit.group !== group || unit.weight <= 0) continue;
            total += unit.weight;
            done += unit.weight * this.unitFraction(unit);
        }
        // Short of 1 until the group is declared complete: the last step may be code, not bytes
        const raw = total > 0 ? Math.min(done / total, 0.99) : 0;
        if (raw > this.shown[group]) this.shown[group] = raw;
        return this.shown[group];
    }

    /** Bytes received and expected for a group, or for one step of it. */
    bytes(group: BootGroup, step?: BootStep): StepBytes {
        let loaded = 0;
        let total = 0;
        for (const unit of this.units.values()) {
            if (unit.group !== group || (step !== undefined && unit.step !== step)) continue;
            const size = unit.size ?? 0;
            total += size;
            loaded += unit.done ? size : Math.min(unit.loaded, size || unit.loaded);
        }
        return { loaded, total: Math.max(total, loaded) };
    }

    /** The first step of the group, in bar order, that still has unfinished work. */
    current(group: BootGroup): BootStep | undefined {
        let best: BootStep | undefined;
        for (const unit of this.units.values()) {
            if (unit.group !== group || unit.done) continue;
            if (best === undefined || STEP_ORDER.indexOf(unit.step) < STEP_ORDER.indexOf(best)) best = unit.step;
        }
        return best;
    }
}

/** "1.4 of 2.2 MB", one decimal; the total never shows less than what arrived. */
export function formatMegabytes({ loaded, total }: StepBytes): string {
    const mb = (bytes: number): string => (bytes / 1_000_000).toFixed(1);
    return `${mb(loaded)} of ${mb(Math.max(total, loaded))} MB`;
}

// ---------------------------------------------------------------------------------------
// The page

/** What the inline loading screen in index.html offers (absent on other pages). */
export interface InlineBootScreen {
    set(fraction: number, label: string): void
    /** Resolves two animation frames after the loading screen became visible */
    painted(): Promise<void>
    /** Fades to the menu after the screen's minimum time; resolves when the menu shows */
    done(): Promise<void>
    /** Something arrived (any download): the screen's stall timer starts again */
    alive?(): void
    /** Shows a sentence and the Retry button instead of the tips */
    fail?(text: string): void
    /** Back to the normal state after a failure */
    recover?(): void
    /** Called by the Retry button and when the browser comes back online; reloads when unset */
    onRetry?: () => void
    /** True when the screen itself already told an app shell it was painted */
    paintedSent?: boolean
    /**
     * True when the screen itself sends an app shell its `boot` messages (the fraction and
     * label it shows, from the first paint on); the module then sends none of its own
     */
    postsBoot?: boolean
    /** Set by this module when it takes over the bar from the screen's own early count */
    taken?: boolean
    /** Replaces the screen's built-in English sentences once translations are in */
    texts?(texts: Partial<Record<"slow" | "stalled" | "offline" | "retry", string>>): void
}

declare global {
    interface Window {
        __boot?: InlineBootScreen
        __BOOT_MANIFEST__?: unknown
        __bootTimes?: BootTimes
    }
}

export interface BootTimes {
    /** Milliseconds since navigation start, per step */
    readonly steps: Record<string, number>
    /** Bytes received per step */
    readonly bytes: Record<string, number>
}

/** Words the bar uses, replaced by translations once they are loaded. */
export interface BootLabels {
    page: string
    styles: string
    text: string
    servers: string
    graphics: string
    fonts: string
    map: string
    sounds: string
    /** `<attempt>` and `<total>` are filled in */
    serversAttempt: string
}

const ENGLISH: BootLabels = {
    page: "Loading the game",
    styles: "Loading the game",
    text: "Loading the text",
    servers: "Reaching the servers",
    graphics: "Getting the graphics ready",
    fonts: "Loading the game",
    map: "Loading the map",
    sounds: "Loading the sounds",
    serversAttempt: "Reaching the servers (try <attempt> of <total>)"
};

type Listener = (fraction: number, label: string) => void;

const now = (): number => (typeof performance === "undefined" ? Date.now() : performance.now());

const BYTE_STEPS = new Set<BootStep>(["page", "styles", "fonts", "text", "map", "sounds"]);

/** Background downloads (sprite sheets, sounds) that run at the same time. */
export const BACKGROUND_DOWNLOADS = 2;

/** How long to wait between attempts of a failed download, by attempt number. */
export function retryDelay(attempt: number): number {
    return Math.min(1000 * 2 ** attempt, 15_000);
}

/** Attempts of a script module (frame data, sound list) before a match is given up on. */
export const IMPORT_ATTEMPTS = 3;

/**
 * True when an HTTP status means the file is not there and asking again will not help
 * (404, 403, 410...). Timeouts and rate limits (408, 429) and server errors are worth
 * another try.
 */
export function isPermanentStatus(status: number): boolean {
    return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** A permanent answer (see `isPermanentStatus`) seen this many times ends a download. */
export const PERMANENT_ATTEMPTS = 2;

/** A download that will not succeed in this page: the file is missing on the server. */
export class DownloadFailed extends Error {}

/**
 * Tries `load` up to `attempts` times with a growing pause in between, and when the
 * browser comes back online; rethrows the last error. Used for script modules, which a
 * browser may refuse to fetch again after a failure (then the last error stands).
 */
export async function withRetries<T>(
    load: () => Promise<T>,
    attempts = IMPORT_ATTEMPTS,
    wait: (attempt: number) => Promise<void> = attempt => new Promise(resolve => setTimeout(resolve, retryDelay(attempt)))
): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await load();
        } catch (error) {
            if (attempt + 1 >= attempts) throw error;
            console.warn(`Loading failed (attempt ${attempt + 1} of ${attempts}), trying again.`, error);
            await wait(attempt);
        }
    }
}

class BootClass {
    manifest: BootManifest | undefined;
    progress = new BootProgress(false);
    labels: BootLabels = { ...ENGLISH };

    private screen: InlineBootScreen | undefined;
    private readonly listeners = new Set<Listener>();
    private readonly matchListeners = new Set<(fraction: number) => void>();
    private readonly times: Record<string, number> = {};
    private readonly stepBytes: Record<string, number> = {};
    /**
     * Downloads in flight, and finished ones that nobody has taken yet. `take` hands the
     * bytes over and forgets them, so no finished file stays in memory for the life of
     * the page.
     */
    private readonly downloads = new Map<string, { readonly promise: Promise<ArrayBuffer>, readonly abort: AbortController }>();
    private matchFailure: string | undefined;
    private readonly failListeners = new Set<(what: string) => void>();
    private serverAttempt: { attempt: number, total: number } | undefined;
    private retryWaiters: Array<() => void> = [];
    private initialized = false;
    private menuShown = false;
    private lastLabel = "";

    /** Reads the manifest and takes over the loading screen. Call once, first thing. */
    init(): void {
        if (this.initialized) return;
        this.initialized = true;
        this.manifest = parseManifest(window.__BOOT_MANIFEST__);
        this.progress = new BootProgress(this.manifest !== undefined);
        this.screen = window.__boot;
        this.mark("script");

        if (this.screen !== undefined) {
            this.screen.onRetry = () => this.retry();
            this.screen.taken = true;
        }

        // The entry scripts have run by now; the styles may still be on their way
        const entry = this.manifest?.entry ?? [];
        for (const file of entry) {
            const isStyle = file.f.endsWith(".css");
            this.progress.expect(`entry:${file.f}`, "menu", isStyle ? "styles" : "page", file.b);
            if (!isStyle) this.progress.finish(`entry:${file.f}`);
        }
        if (this.manifest === undefined) {
            this.progress.expect("entry:page", "menu", "page");
            this.progress.finish("entry:page");
        }
        // The web fonts count with the styles; they arrive whenever the browser asks for them
        // (the menu does not wait for them: its bar reads 1 when it is usable)
        const fonts = this.manifest?.fonts ?? [];
        for (const file of fonts) this.progress.expect(`font:${file.f}`, "menu", "fonts", file.b);
        if (fonts.length > 0) this.watchFonts(fonts);
        for (const file of this.manifest?.text ?? [{ f: "text", b: 0 }]) {
            this.progress.expect(`text:${file.f}`, "menu", "text", this.manifest === undefined ? undefined : file.b);
        }
        this.progress.expect("servers", "menu", "servers", NOMINAL_BYTES.servers);
        this.progress.expect("graphics", "menu", "graphics", NOMINAL_BYTES.graphics);
        this.publish();
        this.watchStyles();

        window.addEventListener("online", () => this.retry(false));
    }

    /** Records the time of a step (`performance.mark("boot:<name>")`). */
    mark(name: string): void {
        const at = now();
        if (this.times[name] === undefined) this.times[name] = Math.round(at);
        try {
            performance.mark(`boot:${name}`);
        } catch { /* marks are optional */ }
    }

    setLabels(labels: Partial<BootLabels>): void {
        Object.assign(this.labels, labels);
        this.publish();
    }

    /** Passes translated sentences to the loading screen. */
    setScreenTexts(texts: Partial<Record<"slow" | "stalled" | "offline" | "retry", string>>): void {
        this.screen?.texts?.(texts);
    }

    /** The current loading-screen label. */
    label(): string {
        // The web fonts are never named: they come with the page's own files
        const current = this.progress.current("menu");
        const step = current === undefined || current === "fonts" ? "graphics" : current;
        if (step === "servers" && this.serverAttempt !== undefined && this.serverAttempt.attempt > 1) {
            return this.labels.serversAttempt
                .replace("<attempt>", String(this.serverAttempt.attempt))
                .replace("<total>", String(this.serverAttempt.total));
        }
        const words = this.labels[step];
        if (this.manifest === undefined || !BYTE_STEPS.has(step)) return words;
        // The page's own files (scripts, styles, web fonts) are counted together, as the
        // loading screen does before this module runs
        const bytes = step === "page" || step === "styles"
            ? sumBytes(sumBytes(this.progress.bytes("menu", "page"), this.progress.bytes("menu", "styles")), this.progress.bytes("menu", "fonts"))
            : this.progress.bytes("menu", step);
        return bytes.total >= 100_000 ? `${words} · ${formatMegabytes(bytes)}` : words;
    }

    /** Called whenever the loading screen should change. */
    onProgress(listener: Listener): () => void {
        this.listeners.add(listener);
        listener(this.progress.fraction("menu"), this.lastLabel || this.label());
        return () => this.listeners.delete(listener);
    }

    /** Progress of what a match needs (sprite sheets and sounds), 0 to 1. */
    matchFraction(): number { return this.progress.fraction("match"); }

    onMatchProgress(listener: (fraction: number) => void): () => void {
        this.matchListeners.add(listener);
        return () => this.matchListeners.delete(listener);
    }

    private publish(): void {
        if (!this.menuShown) {
            const fraction = this.progress.fraction("menu");
            const label = this.label();
            this.lastLabel = label;
            this.screen?.set(fraction, label);
            for (const listener of this.listeners) listener(fraction, label);
        }
        const match = this.progress.fraction("match");
        for (const listener of this.matchListeners) listener(match);
    }

    /** A step that is not a download finished. */
    stepDone(step: "text" | "servers" | "graphics"): void {
        if (step === "text") {
            for (const file of this.manifest?.text ?? [{ f: "text", b: 0 }]) this.progress.finish(`text:${file.f}`);
        } else {
            this.progress.finish(step);
        }
        this.mark(step);
        this.publish();
    }

    /** The server list is being asked for, attempt `attempt` of `total`. */
    serverTry(attempt: number, total: number): void {
        this.serverAttempt = { attempt, total };
        this.publish();
    }

    /** Declares the files a match needs, so the bar for it can be shown before they start. */
    expectMatchFiles(sheets: BootSheetSet | undefined, sound: BootFile | undefined): void {
        if (sheets !== undefined) {
            this.progress.expect(`file:${sheets.data.f}`, "match", "map", sheets.data.b);
            for (const image of sheets.images) this.progress.expect(`file:${image.f}`, "match", "map", image.b);
        }
        if (sound !== undefined) this.progress.expect(`file:${sound.f}`, "match", "sounds", sound.b);
        this.publish();
    }

    /** Size of a file according to the manifest, if listed. */
    sizeOf(path: string): number | undefined {
        const m = this.manifest;
        if (m === undefined) return undefined;
        for (const file of m.entry) if (file.f === path) return file.b;
        for (const sound of Object.values(m.sounds)) if (sound.f === path) return sound.b;
        for (const set of Object.values(m.sheets)) {
            for (const sheets of [set.low, set.high]) {
                if (sheets === undefined) continue;
                if (sheets.data.f === path) return sheets.data.b;
                for (const image of sheets.images) if (image.f === path) return image.b;
            }
        }
        return undefined;
    }

    /** A file that arrives whole (a script module) has arrived. */
    fileArrived(path: string, step: "map" | "sounds"): void {
        const id = `file:${path}`;
        if (!this.progress.has(id)) this.progress.expect(id, "match", step, this.sizeOf(path));
        this.progress.finish(id);
        this.bytesFor(step, this.sizeOf(path) ?? 0);
        this.screen?.alive?.();
        this.publish();
    }

    private bytesFor(step: string, bytes: number): void {
        this.stepBytes[step] = (this.stepBytes[step] ?? 0) + bytes;
    }

    /**
     * Fetches a file whole, reporting bytes as they stream in. A download started earlier
     * for the same path is reused. Failed attempts are retried with a growing pause, and at
     * once when the browser comes back online. The promise rejects when aborted, and with
     * `DownloadFailed` when the server keeps saying the file is not there (a 404).
     * Whoever uses the bytes calls `take` instead, so they are not kept.
     */
    download(path: string, step: "map" | "sounds", options: { readonly priority?: "high" | "low" | "auto" } = {}): Promise<ArrayBuffer> {
        const existing = this.downloads.get(path);
        if (existing !== undefined) return existing.promise;

        const id = `file:${path}`;
        if (!this.progress.has(id)) this.progress.expect(id, "match", step, this.sizeOf(path));
        this.publish();

        const abort = new AbortController();
        const priority = options.priority ?? "auto";
        const promise = (async(): Promise<ArrayBuffer> => {
            for (let attempt = 0; ; attempt++) {
                // Background downloads take turns, so the menu's own small requests are not
                // left with a sliver of a slow connection
                const release = priority === "low" ? await this.slot(abort.signal) : () => { /* not queued */ };
                try {
                    const buffer = await this.fetchOnce(path, id, abort.signal, priority);
                    release();
                    this.progress.finish(id);
                    this.bytesFor(step, buffer.byteLength);
                    this.publish();
                    return buffer;
                } catch (error) {
                    release();
                    if (abort.signal.aborted) throw error;
                    if (error instanceof DownloadFailed && attempt + 1 >= PERMANENT_ATTEMPTS) {
                        console.error(`Download of ${path} failed for good.`, error);
                        throw error;
                    }
                    console.warn(`Download of ${path} failed (attempt ${attempt + 1}), trying again.`, error);
                    this.progress.received(id, 0);
                    await this.pause(retryDelay(attempt), abort.signal);
                }
            }
        })();
        // An aborted download is not an error anyone waits for; one that failed for good
        // is reported by whoever needed it (`take`)
        promise.catch(() => { /* see above */ });
        this.downloads.set(path, { promise, abort });
        return promise;
    }

    /**
     * Like `download`, for the one consumer of the bytes: once they are handed over the
     * boot module lets go of them (a later `download` of the same path fetches it again).
     */
    async take(path: string, step: "map" | "sounds", options: { readonly priority?: "high" | "low" | "auto" } = {}): Promise<ArrayBuffer> {
        const promise = this.download(path, step, options);
        try {
            return await promise;
        } finally {
            if (this.downloads.get(path)?.promise === promise) this.downloads.delete(path);
        }
    }

    /** Downloads still held (in flight, or finished and not taken). */
    heldDownloads(): number { return this.downloads.size; }

    /**
     * A file a match needs cannot be had in this page (missing on the server, or a script
     * module the browser will not fetch again). Only a reload can help: whoever waits for
     * a match is told (`onMatchFailed`).
     */
    failMatch(what: string): void {
        if (this.matchFailure !== undefined) return;
        this.matchFailure = what;
        this.mark("match-failed");
        console.error(`A match cannot start: ${what} could not be loaded.`);
        for (const listener of this.failListeners) listener(what);
    }

    get matchFailed(): boolean { return this.matchFailure !== undefined; }

    /** Called once if a match cannot start (at once when that is already so). */
    onMatchFailed(listener: (what: string) => void): () => void {
        if (this.matchFailure !== undefined) {
            listener(this.matchFailure);
            return () => { /* nothing to remove */ };
        }
        this.failListeners.add(listener);
        return () => this.failListeners.delete(listener);
    }

    private activeBackground = 0;
    private readonly backgroundQueue: Array<() => void> = [];

    /** Waits for one of the `BACKGROUND_DOWNLOADS` places; the result frees it. */
    private async slot(signal: AbortSignal): Promise<() => void> {
        if (this.activeBackground < BACKGROUND_DOWNLOADS) {
            this.activeBackground++;
        } else {
            // A freed place is handed straight to the next in line (the count stays the same)
            await new Promise<void>((resolve, reject) => {
                const waiter = (): void => resolve();
                this.backgroundQueue.push(waiter);
                signal.addEventListener("abort", () => {
                    const index = this.backgroundQueue.indexOf(waiter);
                    if (index !== -1) this.backgroundQueue.splice(index, 1);
                    reject(new Error("aborted"));
                });
            });
        }
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const next = this.backgroundQueue.shift();
            if (next !== undefined) next();
            else this.activeBackground--;
        };
    }

    /** Stops a download that is no longer needed and takes it out of the bar. */
    cancel(path: string): void {
        const download = this.downloads.get(path);
        if (download === undefined) return;
        download.abort.abort();
        this.downloads.delete(path);
        this.progress.drop(`file:${path}`);
        this.publish();
    }

    /** Paths of the downloads started so far. */
    downloadPaths(): string[] { return [...this.downloads.keys()]; }

    private async fetchOnce(path: string, id: string, signal: AbortSignal, priority: "high" | "low" | "auto"): Promise<ArrayBuffer> {
        const response = await fetch(path, { signal, priority } as RequestInit);
        if (!response.ok) {
            throw isPermanentStatus(response.status)
                ? new DownloadFailed(`HTTP ${response.status}`)
                : new Error(`HTTP ${response.status}`);
        }
        const header = Number(response.headers.get("Content-Length"));
        // A compressed response's length is not the length of the body we read
        const encoded = response.headers.get("Content-Encoding");
        const size = Number.isFinite(header) && header > 0 && (encoded === null || encoded === "identity") ? header : undefined;
        const reader = response.body?.getReader();
        if (reader === undefined) {
            const buffer = await response.arrayBuffer();
            this.progress.received(id, buffer.byteLength);
            return buffer;
        }

        const chunks: Uint8Array[] = [];
        let loaded = 0;
        let lastPublish = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            loaded += value.byteLength;
            this.progress.received(id, loaded, size);
            this.screen?.alive?.();
            const at = now();
            if (at - lastPublish > 100) {
                lastPublish = at;
                this.publish();
            }
        }
        const out = new Uint8Array(loaded);
        let offset = 0;
        for (const chunk of chunks) {
            out.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return out.buffer;
    }

    private pause(ms: number, signal: AbortSignal): Promise<void> {
        return new Promise(resolve => {
            const done = (): void => {
                clearTimeout(timer);
                window.removeEventListener("online", done);
                signal.removeEventListener("abort", done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            window.addEventListener("online", done);
            signal.addEventListener("abort", done);
        });
    }

    /** Marks each web font of the manifest as arrived when the browser has it. */
    private watchFonts(fonts: readonly BootFile[]): void {
        const pending = new Set(fonts.map(file => file.f));
        const seen = (entries: readonly PerformanceEntry[]): void => {
            let changed = false;
            for (const { name } of entries) {
                for (const file of pending) {
                    if (!name.endsWith(`/${file}`)) continue;
                    pending.delete(file);
                    this.progress.finish(`font:${file}`);
                    changed = true;
                }
            }
            if (changed) {
                this.screen?.alive?.();
                this.publish();
            }
        };
        try {
            // What already arrived counts at once, so the first label is not lower than the screen's
            seen(performance.getEntriesByType("resource"));
            new PerformanceObserver(list => seen(list.getEntries())).observe({ type: "resource" });
        } catch {
            // No resource timing: the fonts simply do not move the bar
        }
    }

    /** Waits for the stylesheets, which the page loads without blocking the first paint. */
    private watchStyles(): void {
        const links = Array.from(document.querySelectorAll<HTMLLinkElement>("link[data-boot-style]"));
        const styleUnits = (this.manifest?.entry ?? []).filter(file => file.f.endsWith(".css"));
        const finishStyles = (): void => {
            for (const file of styleUnits) this.progress.finish(`entry:${file.f}`);
            this.mark("styles");
            this.publish();
        };
        if (links.length === 0) {
            finishStyles();
            this.stylesPromise = Promise.resolve();
            return;
        }
        this.stylesPromise = Promise.all(links.map(link => new Promise<void>(resolve => {
            const check = (): boolean => {
                if (link.rel === "stylesheet" && link.sheet !== null) {
                    resolve();
                    return true;
                }
                return false;
            };
            if (check()) return;
            const timer = setInterval(() => { if (check()) clearInterval(timer); }, 50);
            link.addEventListener("load", () => { if (check()) clearInterval(timer); });
        }))).then(finishStyles);
    }

    private stylesPromise: Promise<void> = Promise.resolve();

    /** Resolves when the page's stylesheets apply. */
    stylesReady(): Promise<void> { return this.stylesPromise; }

    /**
     * Shows a sentence and Retry on the loading screen and resolves when the player taps
     * Retry or the browser comes back online.
     */
    waitForRetry(text: string): Promise<void> {
        this.mark("failed");
        this.screen?.fail?.(text);
        return new Promise(resolve => this.retryWaiters.push(resolve));
    }

    /** Retry, from the button or the browser coming back online. Reloads when nothing waits for it. */
    retry(reloadIfIdle = true): void {
        const waiters = this.retryWaiters;
        this.retryWaiters = [];
        if (waiters.length > 0) {
            this.screen?.recover?.();
            for (const resolve of waiters) resolve();
            return;
        }
        if (reloadIfIdle && !this.menuShown) location.reload();
    }

    /** True when the loading screen already sent `painted` to an app shell itself. */
    get paintedSent(): boolean { return this.screen?.paintedSent === true; }

    /** True when the loading screen sends the app shell's `boot` messages itself. */
    get screenPostsBoot(): boolean { return this.screen?.postsBoot === true; }

    /** The screen has been drawn (two animation frames after it became visible). */
    painted(): Promise<void> {
        return this.screen?.painted() ?? new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }

    /**
     * The menu is usable: fill the bar, let the loading screen fade to the menu. Resolves
     * when the menu shows.
     */
    async menuReady(): Promise<void> {
        this.mark("menu-usable");
        this.progress.complete("menu");
        this.screen?.set(1, this.lastLabel);
        for (const listener of this.listeners) listener(1, this.lastLabel);
        this.menuShown = true;
        await (this.screen?.done() ?? Promise.resolve());
        this.mark("menu-shown");
        this.report("menu");
    }

    /** Everything a match needs is in. */
    matchReady(): void {
        if (this.progress.isComplete("match")) return;
        this.progress.complete("match");
        this.mark("match-ready");
        this.publish();
        if (this.menuShown) this.report("match");
    }

    get isMenuShown(): boolean { return this.menuShown; }

    /** With `?perf=1`, prints the steps with times and bytes; always leaves them in `window.__bootTimes`. */
    private report(when: "menu" | "match"): void {
        const bytes: Record<string, number> = { ...this.stepBytes };
        for (const step of STEP_ORDER) {
            const group: BootGroup = step === "map" || step === "sounds" ? "match" : "menu";
            const counted = this.progress.bytes(group, step);
            if (counted.total > 0) bytes[step] = counted.loaded;
        }
        const times: BootTimes = { steps: { ...this.times }, bytes };
        window.__bootTimes = times;
        if (new URLSearchParams(window.location.search).get("perf") !== "1") return;
        const rows = Object.entries(times.steps)
            .sort(([, a], [, b]) => a - b)
            .map(([step, at]) => ({ step, ms: at, bytes: bytes[step] ?? "" }));
        console.log(`Start-up (${when === "menu" ? "menu usable" : "ready for a match"}):`);
        console.table(rows);
    }
}

function sumBytes(a: StepBytes, b: StepBytes): StepBytes {
    return { loaded: a.loaded + b.loaded, total: a.total + b.total };
}

export const Boot = new BootClass();
