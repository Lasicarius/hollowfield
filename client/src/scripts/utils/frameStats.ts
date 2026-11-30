/**
 * Frame-time statistics for the optional end-of-match frame-rate readout
 * (client variable `pf_frame_stats`, or `?perf=1` in the address).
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
