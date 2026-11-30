/**
 * Frame-time statistics for the optional end-of-match performance readout
 * (client variable `pf_frame_stats`, or `?perf=1` in the address), the frame-rate
 * cap used with touch controls (client variable `mb_max_fps`), and the other small
 * rules that keep a match smooth and its memory bounded.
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

    /** The recorded values read as durations of work (average and 95th percentile). */
    work(): WorkSummary | undefined {
        if (this._times === undefined) return undefined;
        return summarizeWork(this._times, this._count);
    }
}

/** What the performance readout counts once a second. */
export const PERF_COUNTS = ["displayObjects", "drawnObjects", "gameObjects", "particles", "bullets", "soundSeconds", "soundMB", "heapMB"] as const;
export type PerfCount = typeof PERF_COUNTS[number];

export interface PerfSummary {
    readonly frames: FrameSummary | undefined
    /** Time spent handling each update message (decoding included). */
    readonly update: WorkSummary | undefined
    /** Time spent on each rendered frame: the game's own per-frame work and the renderer's. */
    readonly frame: WorkSummary | undefined
    readonly counts: Record<PerfCount, { readonly avg: number, readonly max: number, readonly last: number }>
}

/**
 * Everything the performance readout records over one match: frame times, the time
 * spent per update and per frame, and the counts sampled once a second. Nothing is
 * allocated until the first value comes in, and each call is a store into a typed array.
 */
export class PerfRecorder {
    readonly frameTimes = new FrameRecorder();
    readonly updateWork = new FrameRecorder();
    readonly frameWork = new FrameRecorder();
    readonly counts = Object.fromEntries(PERF_COUNTS.map(key => [key, new CountSampler()])) as Record<PerfCount, CountSampler>;

    reset(): void {
        this.frameTimes.reset();
        this.updateWork.reset();
        this.frameWork.reset();
        for (const sampler of Object.values(this.counts)) sampler.reset();
    }

    summary(): PerfSummary {
        return {
            frames: this.frameTimes.summary(),
            update: this.updateWork.work(),
            frame: this.frameWork.work(),
            counts: Object.fromEntries(PERF_COUNTS.map(key => {
                const sampler = this.counts[key];
                return [key, { avg: sampler.average, max: sampler.max, last: sampler.last }];
            })) as PerfSummary["counts"]
        };
    }
}

/** The second line of the readout: where the time goes and what is held. */
export function formatPerfDetails(summary: PerfSummary): string {
    const work = (label: string, w: WorkSummary | undefined): string => w === undefined
        ? `${label} -`
        : `${label} ${round(w.avgMs, 2)} ms avg, ${round(w.p95Ms, 2)} ms p95, ${round(w.maxMs, 1)} ms max`;
    const c = summary.counts;
    const count = (label: string, key: PerfCount, digits = 0): string =>
        `${label} ${round(c[key].avg, digits)} avg / ${round(c[key].max, digits)} max`;
    return [
        work("update", summary.update),
        work("frame work", summary.frame),
        count("display objects", "displayObjects"),
        count("drawn", "drawnObjects"),
        count("particles", "particles"),
        count("bullets", "bullets"),
        `decoded sound ${round(c.soundSeconds.last, 0)} s, ${round(c.soundMB.last, 1)} MB (max ${round(c.soundMB.max, 1)} MB)`,
        c.heapMB.max === 0 ? "heap -" : `heap ${round(c.heapMB.last, 1)} MB (max ${round(c.heapMB.max, 1)} MB)`
    ].join(" · ");
}

/** Average and 95th percentile of a list of durations in milliseconds. */
export interface WorkSummary {
    readonly count: number
    readonly avgMs: number
    readonly p95Ms: number
    readonly maxMs: number
}

/**
 * Summarises durations (ms) such as the time spent on each update or each frame.
 * Values that are not finite or negative are ignored. `undefined` when none is left.
 */
export function summarizeWork(times: ArrayLike<number>, count = times.length): WorkSummary | undefined {
    const end = Math.min(count, times.length);
    const kept = new Float64Array(end);
    let n = 0;
    let total = 0;
    for (let i = 0; i < end; i++) {
        const t = times[i];
        if (!Number.isFinite(t) || t < 0) continue;
        kept[n++] = t;
        total += t;
    }
    if (n === 0) return undefined;
    const sorted = kept.subarray(0, n).sort();
    return {
        count: n,
        avgMs: total / n,
        // nearest rank
        p95Ms: sorted[Math.min(n - 1, Math.ceil(0.95 * n) - 1)],
        maxMs: sorted[n - 1]
    };
}

/** Average and largest value of a quantity sampled now and then (objects alive, memory held). */
export class CountSampler {
    private _samples = 0;
    private _total = 0;
    private _max = 0;
    private _last = 0;

    get samples(): number { return this._samples; }
    get average(): number { return this._samples === 0 ? 0 : this._total / this._samples; }
    get max(): number { return this._max; }
    get last(): number { return this._last; }

    add(value: number): void {
        if (!Number.isFinite(value)) return;
        if (this._samples === 0 || value > this._max) this._max = value;
        this._samples++;
        this._total += value;
        this._last = value;
    }

    reset(): void {
        this._samples = this._total = this._max = this._last = 0;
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

/**
 * The time over which an object is drawn moving from one update's position to the next:
 * a running average of the gaps between update messages, kept between
 * {@link UpdateGapAverage.MIN_MS} and {@link UpdateGapAverage.MAX_MS}.
 *
 * Using the last gap alone turns every late message into a stutter: after an 80 ms gap the
 * next step is drawn four times too slowly, and two messages that then arrive 2 ms apart
 * make objects jump. An average of the recent gaps moves at the steady rate the server
 * sends at. It changes nothing about what is sent or received.
 */
export class UpdateGapAverage {
    static readonly MIN_MS = 20;
    static readonly MAX_MS = 75;
    /** A single gap counts for at most this much (a stall of seconds is not a cadence). */
    static readonly MAX_SAMPLE_MS = 150;

    private _average: number;

    /**
     * @param initialMs the value before any gap is seen (the server's tick, 25 ms)
     * @param weight how much each new gap counts (0.1: about the last ten gaps)
     */
    constructor(readonly initialMs = 25, readonly weight = 0.1) {
        this._average = initialMs;
    }

    /** The current window in ms, within the bounds. */
    get value(): number {
        return Math.min(UpdateGapAverage.MAX_MS, Math.max(UpdateGapAverage.MIN_MS, this._average));
    }

    /** Adds the gap between the last two update messages and returns the new window. */
    add(gapMs: number): number {
        if (Number.isFinite(gapMs) && gapMs >= 0) {
            const sample = Math.min(gapMs, UpdateGapAverage.MAX_SAMPLE_MS);
            this._average += this.weight * (sample - this._average);
        }
        return this.value;
    }

    reset(): void {
        this._average = this.initialMs;
    }
}

/** A decoded sound held in memory, for {@link soundsOverLimit} and {@link soundsUnusedSince}. */
export interface HeldSound {
    readonly id: string
    /** Size of the decoded samples. */
    readonly bytes: number
    /** When it was last started (any clock, the same for all). */
    readonly lastUsed: number
    /** Playing now: never released. */
    readonly playing: boolean
}

/**
 * Which decoded sounds to release so that what is held is at most `limitBytes`: the least
 * recently used first, never one that is playing. If the sounds playing alone are over
 * the limit, every other one is released and the total stays over until they end.
 */
export function soundsOverLimit(sounds: readonly HeldSound[], limitBytes: number): string[] {
    let total = 0;
    for (const sound of sounds) total += sound.bytes;
    if (total <= limitBytes) return [];
    const candidates = sounds.filter(sound => !sound.playing).sort((a, b) => a.lastUsed - b.lastUsed);
    const released: string[] = [];
    for (const sound of candidates) {
        if (total <= limitBytes) break;
        released.push(sound.id);
        total -= sound.bytes;
    }
    return released;
}

/** The decoded sounds not started since `since` and not playing: those a match did not use. */
export function soundsUnusedSince(sounds: readonly HeldSound[], since: number): string[] {
    return sounds.filter(sound => !sound.playing && sound.lastUsed < since).map(sound => sound.id);
}

/** The frame rate the automatic render quality aims for when nothing lower is asked. */
export const TARGET_FPS = 60;

/**
 * The time a rendered frame may take, judged against what the frame rate should be rather
 * than what it is: on a phone that is slow on every frame, the measured refresh interval
 * is itself the slow frame time, and a budget taken from it would never find a frame long.
 *
 * When the frame-rate cap skips refreshes (`refreshesPerFrame` above 1), the display is
 * known to be faster than the cap, and the budget is those refreshes (45 fps on a 90 Hz
 * display capped at 60). Otherwise the target is the cap, at most {@link TARGET_FPS}
 * (no cap: {@link TARGET_FPS}).
 */
export function frameBudgetMs(refreshIntervalMs: number | undefined, refreshesPerFrame: number, capFps: number): number {
    if (refreshIntervalMs !== undefined && refreshIntervalMs > 0 && refreshesPerFrame > 1) {
        return refreshIntervalMs * refreshesPerFrame;
    }
    const target = Number.isFinite(capFps) && capFps > 0 ? Math.min(capFps, TARGET_FPS) : TARGET_FPS;
    return 1000 / target;
}

/** The render-quality setting with touch controls (`mb_render_quality`). */
export type RenderQuality = "auto" | "sharp" | "balanced" | "fast";

/**
 * The renderer's resolution (device pixels per CSS pixel) for a quality setting: sharp 2,
 * balanced 1.5, fast 1, never above the screen's own pixel ratio. Automatic starts sharp.
 */
export function qualityResolution(quality: RenderQuality, devicePixelRatio: number): number {
    const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1;
    switch (quality) {
        case "balanced": return Math.min(dpr, 1.5);
        case "fast": return Math.min(dpr, 1);
        default: return Math.min(dpr, 2);
    }
}

/**
 * The automatic render quality: starts at the sharpest resolution and steps down (2, then
 * 1.5, then 1.25) when frames run long for {@link AutoResolution.SLOW_SECONDS} seconds in
 * a row. It never steps back up: a phone that could not keep up a moment ago will not
 * keep up after the next fight either, and a picture that sharpens and softens by turns
 * is worse than one that stays soft.
 *
 * A second is slow when its frames took on average more than 1.2 times the frame budget
 * ({@link frameBudgetMs}): at a 60 fps target, under 50 fps. Pauses (over a second: the
 * page was hidden) end a run.
 */
export class AutoResolution {
    static readonly STEPS = [2, 1.5, 1.25] as const;
    static readonly SLOW_SECONDS = 3;
    /** Seconds not judged after a step, while the renderer settles at its new size. */
    static readonly SETTLE_SECONDS = 2;
    static readonly SLOW_FACTOR = 1.2;

    private _step: number;
    private _windowStart: number | undefined;
    private _windowTime = 0;
    private _windowFrames = 0;
    private _slowRun = 0;
    private _settle = 0;

    /** @param maxResolution the highest resolution allowed (the screen's pixel ratio, at most 2) */
    constructor(readonly maxResolution: number) {
        const steps = AutoResolution.STEPS;
        let step = 0;
        while (step < steps.length - 1 && steps[step] > maxResolution) step++;
        this._step = step;
    }

    /** The resolution to render at now. */
    get resolution(): number {
        return Math.min(this.maxResolution, AutoResolution.STEPS[this._step]);
    }

    /** True once there is no lower step left. */
    get atLowest(): boolean { return this._step === AutoResolution.STEPS.length - 1; }

    /**
     * Counts a rendered frame: `frameMs` since the previous one, `budgetMs` the time a frame
     * may take, `now` a clock in ms. Returns the new resolution when it steps down.
     */
    addFrame(frameMs: number, budgetMs: number, now: number): number | undefined {
        if (!(frameMs > 0) || frameMs > 1000) {
            // a pause: start again
            this._windowStart = undefined;
            this._slowRun = 0;
            return undefined;
        }
        this._windowStart ??= now;
        this._windowTime += frameMs;
        this._windowFrames++;
        if (now - this._windowStart < 1000) return undefined;

        const slow = this._windowTime / this._windowFrames > budgetMs * AutoResolution.SLOW_FACTOR;
        this._windowStart = now;
        this._windowTime = 0;
        this._windowFrames = 0;

        if (this._settle > 0) {
            this._settle--;
            return undefined;
        }
        this._slowRun = slow ? this._slowRun + 1 : 0;
        if (this._slowRun < AutoResolution.SLOW_SECONDS || this.atLowest) return undefined;

        this._slowRun = 0;
        this._settle = AutoResolution.SETTLE_SECONDS;
        const before = this.resolution;
        while (!this.atLowest && this.resolution >= before) this._step++;
        return this.resolution < before ? this.resolution : undefined;
    }
}
