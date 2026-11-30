// Arithmetic of the client's end-of-match frame-rate readout.
// Run with `bun test src/frameStats.test.ts` from tests/ (also picked up by jest).
import { describe, expect, test } from "@jest/globals";
import { FRAME_PAUSE_MS, FrameRecorder, formatFrameSummary, summarizeFrameTimes } from "../../client/src/scripts/utils/frameStats";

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
