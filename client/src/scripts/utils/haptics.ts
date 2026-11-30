/**
 * Feedback the player can feel: taps on the phone controls and moments of the match.
 *
 * Sources: the phone HUD announces its presses as `game:haptic` events on `document`
 * (`touchHud.ts`: `tap`, `select`); the game's own objects call {@link Haptics.play} for
 * a hit taken (`hurt`), a hit landed (`hit`), an explosion close by (`explosion`); a kill
 * is read from the player's own kill counters; the end screen gives `win` for a won match
 * and `hurt` for a death (what killed the player may arrive after play has stopped), but
 * only for the player's own end, never for the end of someone the player watches.
 * Everything comes from what the client already has: its packets and its objects.
 *
 * Inside the iOS app each one becomes a `haptic` message (the app plays it natively).
 * In a phone browser that can vibrate (Android) it becomes a short vibration pattern.
 * On a desktop, with the haptics setting off, while the page is away (hidden, or the app
 * in the background) and above {@link HAPTICS_PER_SECOND} (or closer together than
 * {@link HAPTIC_GAP_MS}, or {@link SAME_KIND_GAP_MS} for the same kind), nothing happens.
 */
import type { HapticKind } from "./nativeShell";

export const HAPTIC_KINDS: readonly HapticKind[] = ["tap", "select", "hit", "hurt", "kill", "explosion", "win"];

export function isHapticKind(value: unknown): value is HapticKind {
    return typeof value === "string" && (HAPTIC_KINDS as readonly string[]).includes(value);
}

/** Moments of play: felt only while the player is in control (not on the menu, the end screen or spectating). */
const IN_PLAY_ONLY: ReadonlySet<HapticKind> = new Set(["hit", "hurt", "kill", "explosion"]);

/**
 * What the end screen is felt as: the player's own win or death. `watching`: the end screen
 * came while spectating, so it is about the player being watched (the server sends that
 * player's end to its watchers too), and nothing is felt.
 */
export function endOfMatchHaptic(won: boolean, watching: boolean): HapticKind | undefined {
    if (watching) return undefined;
    return won ? "win" : "hurt";
}

/** At most this many in any second: a burst of hits must not turn into a buzz. */
export const HAPTICS_PER_SECOND = 10;
/** Two in a row are at least this far apart (a shower of shrapnel is felt once). */
export const HAPTIC_GAP_MS = 60;
/** The same kind again only after this long. */
export const SAME_KIND_GAP_MS = 120;

/** Vibration patterns in ms for browsers with `navigator.vibrate`: short, so they read as a tick, not a buzz. */
export const VIBRATION_PATTERNS: Readonly<Record<HapticKind, number | readonly number[]>> = {
    tap: 8,
    select: 12,
    hit: 14,
    hurt: 30,
    kill: [24, 40, 24],
    explosion: 90,
    win: [40, 60, 40, 60, 90]
};

/**
 * A sliding window (at most `limit` in any `windowMs`) with a smallest gap between any two
 * and a longer one between two of the same kind.
 */
export class HapticLimiter {
    private readonly _times: number[] = [];
    private readonly _lastOfKind = new Map<string, number>();

    constructor(
        readonly limit = HAPTICS_PER_SECOND,
        readonly windowMs = 1000,
        readonly gapMs = HAPTIC_GAP_MS,
        readonly sameKindGapMs = SAME_KIND_GAP_MS
    ) {}

    allow(now: number, kind = ""): boolean {
        const times = this._times;
        while (times.length > 0 && now - times[0] >= this.windowMs) times.shift();
        if (times.length >= this.limit) return false;
        if (times.length > 0 && now - times[times.length - 1] < this.gapMs) return false;
        const last = this._lastOfKind.get(kind);
        if (last !== undefined && now - last < this.sameKindGapMs) return false;
        times.push(now);
        this._lastOfKind.set(kind, now);
        return true;
    }
}

export interface HapticOutputs {
    /** The player's haptics setting */
    enabled(): boolean
    /** True while the player controls a character in a match */
    inPlay(): boolean
    /** Inside an app shell: the kind goes there */
    toShell?: (kind: HapticKind) => void
    /** A browser's vibration, where it exists */
    vibrate?: (pattern: number | number[]) => void
    now?: () => number
}

/** The decisions, with no access to the page (unit-tested). */
export class HapticsEngine {
    private _away = false;
    private readonly _limiter = new HapticLimiter();

    constructor(private readonly out: HapticOutputs) {}

    get away(): boolean { return this._away; }
    /** The page is hidden or the app is in the background: nothing is felt. */
    setAway(away: boolean): void { this._away = away; }

    /**
     * Plays `kind` if everything allows it; true if it went out. `atEnd`: the moment that
     * ends the player's part in the match (a death), felt although play has just stopped.
     */
    play(kind: HapticKind, atEnd = false): boolean {
        const out = this.out;
        if (this._away || (out.toShell === undefined && out.vibrate === undefined)) return false;
        if (!out.enabled()) return false;
        if (IN_PLAY_ONLY.has(kind) && !atEnd && !out.inPlay()) return false;
        if (!this._limiter.allow(out.now?.() ?? Date.now(), kind)) return false;
        if (out.toShell !== undefined) {
            out.toShell(kind);
        } else {
            const pattern = VIBRATION_PATTERNS[kind];
            out.vibrate?.(typeof pattern === "number" ? pattern : [...pattern]);
        }
        return true;
    }
}

/** Counts that only go up during a match: a rise is a kill (a reset to 0 for a new match is not). */
export class KillCounter {
    private _last = 0;

    /** Reads the counter's text; true when it rose. */
    read(text: string | null | undefined): boolean {
        const value = Number.parseInt(text ?? "", 10);
        if (!Number.isFinite(value)) return false;
        const rose = value > this._last;
        this._last = value;
        return rose;
    }
}

let engine: HapticsEngine | undefined;

export const Haptics = {
    /**
     * Starts listening (call once, on a phone or inside an app shell). `kills` are the
     * elements holding the player's own kill counts.
     */
    init(out: HapticOutputs, kills: readonly Element[] = []): void {
        if (engine !== undefined) return;
        const current = engine = new HapticsEngine(out);

        document.addEventListener("game:haptic", event => {
            const kind = (event as CustomEvent<{ kind?: unknown } | undefined>).detail?.kind;
            if (isHapticKind(kind)) current.play(kind);
        });

        for (const element of kills) {
            const counter = new KillCounter();
            counter.read(element.textContent);
            new MutationObserver(() => {
                if (counter.read(element.textContent)) current.play("kill");
            }).observe(element, { childList: true, characterData: true, subtree: true });
        }
    },

    /** Plays a moment of the match; does nothing before `init` (a desktop never calls it). */
    play(kind: HapticKind, atEnd = false): void {
        engine?.play(kind, atEnd);
    },

    setAway(away: boolean): void {
        engine?.setAway(away);
    }
};
