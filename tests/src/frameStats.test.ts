// Arithmetic of the client's end-of-match frame-rate readout, and its frame-rate cap.
// Run with `bun test src/frameStats.test.ts` from tests/.
import { beforeAll, describe, expect, test } from "@jest/globals";
import { FRAME_PAUSE_MS, FrameGate, FrameRecorder, formatFrameSummary, gateTicker, refreshesPerFrame, summarizeFrameTimes } from "../../client/src/scripts/utils/frameStats";

describe("summarizeFrameTimes", () => {
    test("steady 60 fps", () => {
        const times = new Array<number>(600).fill(1000 / 60);
        const s = summarizeFrameTimes(times);
        expect(s).toBeDefined();
        expect(s?.frames).toBe(600);
        expect(s?.avgFps).toBeCloseTo(60, 6);
        expect(s?.low1Fps).toBeCloseTo(60, 6);
        expect(s?.worstMs).toBeCloseTo(1000 / 60, 6);
        expect(s?.pauses).toBe(0);
    });

    test("average is frames over total time, not the mean of per-frame rates", () => {
        // 10 ms and 30 ms: total 40 ms for 2 frames = 50 fps (the mean of 100 and 33.3 would be 66.7)
        const s = summarizeFrameTimes([10, 30]);
        expect(s?.avgFps).toBeCloseTo(50, 6);
        expect(s?.worstMs).toBe(30);
    });

    test("1% low averages the slowest 1% of frames", () => {
        // 990 frames of 10 ms and 10 frames of 50 ms: the slowest 1% (10 frames) are all 50 ms -> 20 fps
        const times = [...new Array<number>(990).fill(10), ...new Array<number>(10).fill(50)];
        const s = summarizeFrameTimes(times);
        expect(s?.frames).toBe(1000);
        expect(s?.low1Fps).toBeCloseTo(20, 6);
        expect(s?.avgFps).toBeCloseTo(1000 * 1000 / (990 * 10 + 10 * 50), 6);
        expect(s?.worstMs).toBe(50);
    });

    test("1% low of a short run uses at least the single worst frame", () => {
        const s = summarizeFrameTimes([16, 16, 40, 16]);
        expect(s?.low1Fps).toBeCloseTo(25, 6);
    });

    test("1% low mixes the slowest frames when they differ", () => {
        // 200 frames: slowest 1% = 2 frames, 100 ms and 50 ms -> mean 75 ms -> 13.33 fps
        const times = [...new Array<number>(198).fill(10), 100, 50];
        const s = summarizeFrameTimes(times);
        expect(s?.low1Fps).toBeCloseTo(1000 / 75, 6);
        expect(s?.worstMs).toBe(100);
    });

    test("pauses and invalid values are left out", () => {
        const s = summarizeFrameTimes([10, FRAME_PAUSE_MS + 1, 5000, 0, -3, Number.NaN, Number.POSITIVE_INFINITY, 20]);
        expect(s?.frames).toBe(2);
        expect(s?.pauses).toBe(2);
        expect(s?.avgFps).toBeCloseTo(1000 * 2 / 30, 6);
        expect(s?.worstMs).toBe(20);
    });

    test("a frame of exactly the pause limit still counts", () => {
        const s = summarizeFrameTimes([FRAME_PAUSE_MS]);
        expect(s?.frames).toBe(1);
        expect(s?.pauses).toBe(0);
    });

    test("nothing to count", () => {
        expect(summarizeFrameTimes([])).toBeUndefined();
        expect(summarizeFrameTimes([5000])).toBeUndefined();
    });

    test("count limits the frames read", () => {
        const s = summarizeFrameTimes(new Float32Array([10, 10, 99, 99]), 2);
        expect(s?.frames).toBe(2);
        expect(s?.worstMs).toBe(10);
    });
});

describe("FrameRecorder", () => {
    test("allocates nothing until the first frame", () => {
        const r = new FrameRecorder(4);
        expect(r.summary()).toBeUndefined();
        expect(r.count).toBe(0);
    });

    test("records, drops past capacity, resets", () => {
        const r = new FrameRecorder(3);
        for (const t of [10, 20, 30, 40]) r.add(t);
        expect(r.count).toBe(3);
        expect(r.summary()?.worstMs).toBe(30);
        r.reset();
        expect(r.count).toBe(0);
        expect(r.summary()).toBeUndefined();
        r.add(16);
        expect(r.summary()?.frames).toBe(1);
    });
});

describe("formatFrameSummary", () => {
    const context = { devicePixelRatio: 3, renderResolution: 2, atlas: "low-res", canvasWidth: 1704, canvasHeight: 786 };

    test("one line with every number", () => {
        const text = formatFrameSummary(summarizeFrameTimes([10, 30]), context);
        expect(text).toBe("Frame rate: avg 50 fps · 1% low 33.3 fps · worst 30 ms · 2 frames · DPR 3 · render res 2 · atlas low-res · canvas 1704×786");
    });

    test("no frames", () => {
        expect(formatFrameSummary(undefined, context)).toBe("Frame rate: no frames recorded · DPR 3 · render res 2 · atlas low-res · canvas 1704×786");
    });
});

// Pixi's real ticker, loaded without its types: its type declarations clash with the DOM
// types of this project's test settings
interface TickerLike {
    maxFPS: number
    readonly elapsedMS: number
    update: (currentTime?: number) => void
    add: (fn: (ticker: TickerLike) => void) => unknown
}
let Ticker: new () => TickerLike;
const pixiModule = "pixi.js";

describe("frame-rate cap", () => {
    beforeAll(async() => {
        ({ Ticker } = await import(pixiModule) as { Ticker: new () => TickerLike });
    });

    test("refreshes per rendered frame", () => {
        expect(refreshesPerFrame(1000 / 60, 60)).toBe(1);
        expect(refreshesPerFrame(1000 / 60.05, 60)).toBe(1);
        expect(refreshesPerFrame(1000 / 120, 60)).toBe(2);
        expect(refreshesPerFrame(1000 / 90, 60)).toBe(2);
        expect(refreshesPerFrame(1000 / 144, 60)).toBe(3);
        expect(refreshesPerFrame(1000 / 120, 30)).toBe(4);
        expect(refreshesPerFrame(1000 / 120, 0)).toBe(1);
        expect(refreshesPerFrame(1000 / 120, Number.NaN)).toBe(1);
    });

    /**
     * Drives a real Pixi ticker the way its animation-frame loop does, one `update` per
     * display refresh, through the gate, and returns the gaps between rendered frames.
     */
    function run(hz: number, cap: number, jitterMs: number, seconds = 20): { fps: number, gaps: number[], elapsed: number[] } {
        let seed = 12345;
        const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
        const ticker = new Ticker();
        const gate = new FrameGate();
        gate.setCap(cap);
        gateTicker(ticker, gate);
        const rendered: number[] = [];
        const elapsed: number[] = [];
        let now = 0;
        ticker.add(t => { rendered.push(now); elapsed.push(t.elapsedMS); });
        const period = 1000 / hz;
        const refreshes = Math.round(hz * seconds);
        for (let i = 1; i <= refreshes; i++) {
            now = i * period + (random() - 0.5) * 2 * jitterMs;
            ticker.update(now);
        }
        // leave out the first second, while the refresh rate is still being measured
        const settled = rendered.filter(t => t >= 1000);
        const gaps = settled.slice(1).map((t, i) => t - settled[i]);
        return { fps: settled.length / (seconds - 1), gaps, elapsed };
    }

    test("Pixi's own maxFPS is off: the gate decides", () => {
        expect(new Ticker().maxFPS).toBe(0);
    });

    test("60 Hz capped at 60: every refresh renders, none dropped", () => {
        for (const jitter of [0, 0.2, 1]) {
            const { fps, gaps } = run(60, 60, jitter);
            expect(fps).toBeCloseTo(60, 0);
            expect(Math.max(...gaps)).toBeLessThan(1.5 * 1000 / 60);
        }
        expect(Math.max(...run(60.05, 60, 0).gaps)).toBeLessThan(1.5 * 1000 / 60);
    });

    test("120 Hz capped at 60: 60 fps at an even cadence", () => {
        const { fps, gaps } = run(120, 60, 0.3);
        expect(fps).toBeCloseTo(60, 0);
        for (const gap of gaps) expect(Math.abs(gap - 1000 / 60)).toBeLessThan(1.5);
    });

    test("90 Hz capped at 60: every second refresh (45 fps), even cadence", () => {
        const { fps, gaps } = run(90, 60, 0.3);
        expect(fps).toBeCloseTo(45, 0);
        for (const gap of gaps) expect(Math.abs(gap - 2000 / 90)).toBeLessThan(1.5);
    });

    test("no cap, or a cap above the refresh rate: every refresh", () => {
        expect(run(120, 0, 0.2).fps).toBeCloseTo(120, 0);
        expect(run(60, 90, 0.2).fps).toBeCloseTo(60, 0);
    });

    test("a late refresh is rendered at once, and the next one waits a full step", () => {
        const ticker = new Ticker();
        const gate = new FrameGate();
        gate.setCap(60);
        gateTicker(ticker, gate);
        let frames = 0;
        ticker.add(() => frames++);
        let t = 0;
        for (let i = 0; i < 60; i++) ticker.update(t += 1000 / 120);
        expect(gate.every).toBe(2);
        frames = 0;
        ticker.update(t += 1000 / 120);
        ticker.update(t += 1000 / 120);
        expect(frames).toBe(1);
        frames = 0;
        ticker.update(t += 3 * 1000 / 120); // three refreshes late
        expect(frames).toBe(1);
        ticker.update(t += 1000 / 120);
        expect(frames).toBe(1);
        ticker.update(t += 1000 / 120);
        expect(frames).toBe(2);
    });

    test("the recorded frame time covers the skipped refreshes", () => {
        const { elapsed } = run(120, 60, 0);
        const settled = elapsed.slice(-100);
        for (const ms of settled) expect(ms).toBeCloseTo(1000 / 60, 3);
    });

    test("follows a display that changes its rate, and a cap changed mid-match", () => {
        const ticker = new Ticker();
        const gate = new FrameGate();
        gate.setCap(60);
        gateTicker(ticker, gate);
        let t = 0;
        for (let i = 0; i < 120; i++) ticker.update(t += 1000 / 120);
        expect(gate.every).toBe(2);
        for (let i = 0; i < 120; i++) ticker.update(t += 1000 / 60);
        expect(gate.every).toBe(1);
        gate.setCap(30);
        expect(gate.every).toBe(2);
        gate.setCap(0);
        expect(gate.every).toBe(1);
        gate.setCap(5);
        expect(gate.cap).toBe(15);
    });
});
