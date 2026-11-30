/**
 * Frame-time statistics for the optional end-of-match frame-rate readout
 * (client variable `pf_frame_stats`, or `?perf=1` in the address), and the frame-rate
 * cap used with touch controls (client variable `mb_max_fps`).
 *
 * Pure arithmetic with no browser dependencies, so it can be unit-tested.
 */

export interface FrameSummary {
    /** Frames counted (pauses excluded). */
    readonly frames: number
    /** Average frames per second over the counted frames: frames / total time. */
    readonly avgFps: number
    /**
     * "1% low": the average frame rate of the slowest 1% of frames
     * (at least one frame), i.e. 1000 / mean of the longest 1% of frame times.
     */
    readonly low1Fps: number
    /** The longest frame time, in milliseconds. */
    readonly worstMs: number
    /** Gaps longer than {@link FRAME_PAUSE_MS} that were left out (the page was hidden, or the tab paused). */
    readonly pauses: number
}

/** A frame time above this (ms) is a pause of the page, not a slow frame, and is not counted. */
export const FRAME_PAUSE_MS = 1000;

/**
 * Summarises frame times given in milliseconds. Values that are not finite or not
 * positive are ignored; values above {@link FRAME_PAUSE_MS} are counted as pauses.
 * Returns `undefined` when no frame is left to count.
 */
export function summarizeFrameTimes(times: ArrayLike<number>, count = times.length): FrameSummary | undefined {
    const kept: number[] = [];
    let pauses = 0;
    let total = 0;
    const end = Math.min(count, times.length);
    for (let i = 0; i < end; i++) {
        const t = times[i];
        if (!Number.isFinite(t) || t <= 0) continue;
        if (t > FRAME_PAUSE_MS) {
            pauses++;
            continue;
        }
        kept.push(t);
        total += t;
    }

    const frames = kept.length;
    if (frames === 0) return undefined;

    kept.sort((a, b) => b - a); // longest first
    const slowCount = Math.max(1, Math.floor(frames / 100));
    let slowTotal = 0;
    for (let i = 0; i < slowCount; i++) slowTotal += kept[i];

    return {
        frames,
        avgFps: 1000 * frames / total,
        low1Fps: 1000 * slowCount / slowTotal,
        worstMs: kept[0],
        pauses
    };
}

/**
 * Records frame times into a fixed buffer. Costs nothing until {@link FrameRecorder.add}
 * is called; the buffer is allocated on the first frame.
 */
export class FrameRecorder {
    private _times: Float32Array | undefined;
    private _count = 0;

    /** @param capacity frames kept; later frames are dropped (2^17 is about 36 minutes at 60 fps) */
    constructor(readonly capacity = 1 << 17) {}

    get count(): number { return this._count; }

    add(frameMs: number): void {
        if (this._count >= this.capacity) return;
        this._times ??= new Float32Array(this.capacity);
        this._times[this._count++] = frameMs;
    }

    reset(): void {
        this._count = 0;
    }

    summary(): FrameSummary | undefined {
        if (this._times === undefined) return undefined;
        return summarizeFrameTimes(this._times, this._count);
    }
}

/** One line of text for the console and the end screen. */
export function formatFrameSummary(
    summary: FrameSummary | undefined,
    context: {
        readonly devicePixelRatio: number
        readonly renderResolution: number
        readonly atlas: string
        readonly canvasWidth: number
        readonly canvasHeight: number
    }
): string {
    const ctx = `DPR ${round(context.devicePixelRatio, 2)} · render res ${round(context.renderResolution, 2)} · atlas ${context.atlas} · canvas ${context.canvasWidth}×${context.canvasHeight}`;
    if (summary === undefined) return `Frame rate: no frames recorded · ${ctx}`;
    return `Frame rate: avg ${round(summary.avgFps, 1)} fps · 1% low ${round(summary.low1Fps, 1)} fps · worst ${round(summary.worstMs, 1)} ms`
        + ` · ${summary.frames} frames${summary.pauses > 0 ? ` (${summary.pauses} pauses left out)` : ""} · ${ctx}`;
}

function round(value: number, digits: number): string {
    return String(Number(value.toFixed(digits)));
}

/**
 * How many display refreshes go by per rendered frame so the frame rate stays at or under
 * `capFps`: 1 (every refresh) when the display is not faster than the cap, 2 on a 120 Hz
 * display capped at 60, 2 on 90 Hz (45 fps: an even cadence, unlike 60 on 90 Hz).
 * A display a little faster than the cap (60.05 Hz against 60) still renders every refresh.
 */
export function refreshesPerFrame(refreshIntervalMs: number, capFps: number): number {
    if (!(refreshIntervalMs > 0) || !Number.isFinite(capFps) || capFps <= 0) return 1;
    return Math.max(1, Math.ceil(1000 / refreshIntervalMs / capFps - 0.05));
}

/**
 * Frame-rate cap that skips whole display refreshes.
 *
 * Pixi's own `maxFPS` compares a truncated whole-millisecond delta with the exact frame
 * time, so a cap equal to the refresh rate (60 on a 60 Hz phone) drops a refresh now and
 * then, and a cap between two divisors of the refresh rate renders at an uneven cadence.
 * This gate is asked once per animation frame instead: it measures the refresh interval
 * from those calls (the median of the last {@link FrameGate.SAMPLES} gaps, so it follows a
 * display that changes its rate) and lets every n-th refresh through, n from
 * {@link refreshesPerFrame}. With no cap, or a display no faster than the cap, every
 * refresh renders.
 */
export class FrameGate {
    /** Gaps between calls used for one estimate of the refresh interval. */
    static readonly SAMPLES = 30;

    private _cap = 0;
    private _interval: number | undefined;
    private _every = 1;
    private _lastCall: number | undefined;
    private _lastRender = Number.NEGATIVE_INFINITY;
    private readonly _gaps = new Float64Array(FrameGate.SAMPLES);
    private _gapCount = 0;

    /** The cap in frames per second (0: none). */
    get cap(): number { return this._cap; }
    /** The measured refresh interval in ms, once known. */
    get refreshInterval(): number | undefined { return this._interval; }
    /** Display refreshes per rendered frame. */
    get every(): number { return this._every; }

    /** Not finite or not above 0: no cap. Caps under 15 fps are raised to 15. */
    setCap(fps: number): void {
        this._cap = Number.isFinite(fps) && fps > 0 ? Math.max(fps, 15) : 0;
        this._every = this._interval === undefined ? 1 : refreshesPerFrame(this._interval, this._cap);
    }

    /** Call on every animation frame with its timestamp (ms); true when this one is rendered. */
    shouldRender(time: number): boolean {
        if (this._lastCall !== undefined) {
            const gap = time - this._lastCall;
            // a gap outside 2 to 100 ms is a pause or a duplicate call, not a refresh
            if (gap >= 2 && gap <= 100) {
                this._gaps[this._gapCount++] = gap;
                if (this._gapCount === FrameGate.SAMPLES) {
                    this._gapCount = 0;
                    const sorted = Float64Array.from(this._gaps).sort();
                    this._interval = (sorted[(FrameGate.SAMPLES - 1) >> 1] + sorted[FrameGate.SAMPLES >> 1]) / 2;
                    this._every = refreshesPerFrame(this._interval, this._cap);
                }
            }
        }
        this._lastCall = time;

        // half a refresh of slack absorbs timer jitter without ever letting two neighbouring refreshes through
        if (this._every > 1 && this._interval !== undefined && time - this._lastRender < (this._every - 0.5) * this._interval) {
            return false;
        }
        this._lastRender = time;
        return true;
    }
}

/**
 * Puts `gate` in front of a ticker's `update`, which its animation-frame loop calls once per
 * refresh. A skipped call leaves the ticker untouched, so the next rendered frame's
 * `elapsedMS` and `deltaMS` cover the skipped refreshes.
 */
export function gateTicker(ticker: { update: (currentTime?: number) => void }, gate: FrameGate): void {
    const update = ticker.update.bind(ticker);
    ticker.update = (currentTime: number = performance.now()): void => {
        if (gate.shouldRender(currentTime)) update(currentTime);
    };
}
