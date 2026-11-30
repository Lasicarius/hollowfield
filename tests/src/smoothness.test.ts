// The pure rules behind the client's smoothness and memory on phones: the averaged time over
// which objects are drawn moving, the automatic render resolution, the decoded-sound limit,
// and the performance readout's sums. Run with `bun test src/smoothness.test.ts` from tests/.
import { describe, expect, test } from "@jest/globals";
import {
    AutoResolution,
    CountSampler,
    FrameGate,
    PerfRecorder,
    UpdateGapAverage,
    frameBudgetMs,
    formatPerfDetails,
    qualityResolution,
    soundsOverLimit,
    soundsUnusedSince,
    summarizeWork,
    type HeldSound
} from "../../client/src/scripts/utils/frameStats";

describe("UpdateGapAverage", () => {
    test("starts at the tick and stays there for a steady 25 ms cadence", () => {
        const average = new UpdateGapAverage(25);
        expect(average.value).toBe(25);
        for (let i = 0; i < 100; i++) average.add(25);
        expect(average.value).toBeCloseTo(25, 9);
    });

    test("one late message moves the window a little, not to the late gap", () => {
        const average = new UpdateGapAverage(25);
        for (let i = 0; i < 50; i++) average.add(25);
        // 80 ms late, then two messages 2 ms apart (a burst)
        const afterLate = average.add(80);
        expect(afterLate).toBeCloseTo(25 + 0.1 * 55, 9);
        const afterBurst = average.add(2);
        expect(afterBurst).toBeGreaterThan(25);
        expect(average.add(2)).toBeGreaterThan(20);
    });

    test("is kept between 20 and 75 ms", () => {
        const fast = new UpdateGapAverage(25);
        for (let i = 0; i < 200; i++) fast.add(1);
        expect(fast.value).toBe(UpdateGapAverage.MIN_MS);
        const slow = new UpdateGapAverage(25);
        for (let i = 0; i < 200; i++) slow.add(500);
        expect(slow.value).toBe(UpdateGapAverage.MAX_MS);
    });

    test("a stall of seconds counts as at most 150 ms", () => {
        const average = new UpdateGapAverage(25);
        average.add(5000);
        expect(average.value).toBeCloseTo(25 + 0.1 * (150 - 25), 9);
    });

    test("ignores gaps that are not numbers or negative, and resets", () => {
        const average = new UpdateGapAverage(25);
        average.add(Number.NaN);
        average.add(-10);
        average.add(Number.POSITIVE_INFINITY);
        expect(average.value).toBe(25);
        average.add(100);
        average.reset();
        expect(average.value).toBe(25);
    });

    test("a jittery stream is drawn over a steadier window than its last gap", () => {
        // gaps alternating 5 and 45 ms (mean 25): the last gap swings by 40 ms, the window by about 4
        const average = new UpdateGapAverage(25);
        const windows: number[] = [];
        for (let i = 0; i < 200; i++) windows.push(average.add(i % 2 === 0 ? 5 : 45));
        const tail = windows.slice(100);
        expect(Math.max(...tail) - Math.min(...tail)).toBeLessThan(10);
        expect(Math.min(...tail)).toBeGreaterThanOrEqual(UpdateGapAverage.MIN_MS);
    });
});

describe("qualityResolution", () => {
    test("each quality on a pixel-ratio-3 phone", () => {
        expect(qualityResolution("sharp", 3)).toBe(2);
        expect(qualityResolution("auto", 3)).toBe(2);
        expect(qualityResolution("balanced", 3)).toBe(1.5);
        expect(qualityResolution("fast", 3)).toBe(1);
    });

    test("never above the screen's pixel ratio", () => {
        expect(qualityResolution("sharp", 1)).toBe(1);
        expect(qualityResolution("balanced", 1.25)).toBe(1.25);
        expect(qualityResolution("fast", 0)).toBe(1);
    });
});

/** Feeds `seconds` of frames of `frameMs` each, from `start`; returns the steps taken. */
function feed(auto: AutoResolution, frameMs: number, seconds: number, budgetMs = 1000 / 60, start = 0): Array<{ at: number, resolution: number }> {
    const steps: Array<{ at: number, resolution: number }> = [];
    let now = start;
    while (now < start + seconds * 1000) {
        now += frameMs;
        const stepped = auto.addFrame(frameMs, budgetMs, now);
        if (stepped !== undefined) steps.push({ at: now, resolution: stepped });
    }
    return steps;
}

describe("AutoResolution", () => {
    test("starts at 2 on a sharp screen and stays there while frames keep up", () => {
        const auto = new AutoResolution(2);
        expect(auto.resolution).toBe(2);
        expect(feed(auto, 1000 / 60, 60)).toEqual([]);
        expect(auto.resolution).toBe(2);
    });

    test("steps down to 1.5 after three slow seconds in a row, then to 1.25, and no further", () => {
        const auto = new AutoResolution(2);
        // 25 ms frames (40 fps) against a 60 fps budget: every second is slow
        const steps = feed(auto, 25, 30);
        expect(steps.map(s => s.resolution)).toEqual([1.5, 1.25]);
        // the first step after about three seconds, not before
        expect(steps[0].at).toBeGreaterThanOrEqual(3000);
        expect(steps[0].at).toBeLessThan(4100);
        // then two seconds to settle and three more slow ones
        expect(steps[1].at - steps[0].at).toBeGreaterThanOrEqual(5000);
        expect(auto.atLowest).toBe(true);
        expect(auto.resolution).toBe(1.25);
    });

    test("short slow spells do not count: the run must be unbroken", () => {
        const auto = new AutoResolution(2);
        let now = 0;
        for (let round = 0; round < 10; round++) {
            // two slow seconds, then a good one
            const slow = feed(auto, 25, 2, 1000 / 60, now);
            now += 2000;
            const good = feed(auto, 1000 / 60, 1, 1000 / 60, now);
            now += 1000;
            expect([...slow, ...good]).toEqual([]);
        }
        expect(auto.resolution).toBe(2);
    });

    test("never steps back up, however good the frames become", () => {
        const auto = new AutoResolution(2);
        feed(auto, 25, 5);
        expect(auto.resolution).toBe(1.5);
        expect(feed(auto, 5, 120, 1000 / 60, 5000)).toEqual([]);
        expect(auto.resolution).toBe(1.5);
    });

    test("the budget follows the display: 30 fps frames are fine on a 30 Hz budget", () => {
        const auto = new AutoResolution(2);
        expect(feed(auto, 1000 / 30, 30, 1000 / 30)).toEqual([]);
        expect(auto.resolution).toBe(2);
    });

    test("a pause (the page hidden) breaks the run", () => {
        const auto = new AutoResolution(2);
        feed(auto, 25, 2.5);
        expect(auto.addFrame(5000, 1000 / 60, 7500)).toBeUndefined();
        expect(feed(auto, 25, 2.5, 1000 / 60, 7500)).toEqual([]);
        expect(auto.resolution).toBe(2);
    });

    test("a screen of pixel ratio 1.5 starts at 1.5; of ratio 1 it has nowhere to go", () => {
        const mid = new AutoResolution(1.5);
        expect(mid.resolution).toBe(1.5);
        expect(feed(mid, 25, 10).map(s => s.resolution)).toEqual([1.25]);
        const low = new AutoResolution(1);
        expect(low.resolution).toBe(1);
        expect(low.atLowest).toBe(true);
        expect(feed(low, 25, 10)).toEqual([]);
    });
});

/**
 * Runs the automatic resolution as the game does: every animation frame goes through the
 * frame-rate gate, and each rendered frame is judged against the budget from the gate.
 * `gapMs` gives the time between animation frames (the display's refresh, or a slow frame).
 */
function play(gapMs: (frame: number) => number, seconds: number, capFps = 60): { steps: Array<{ at: number, resolution: number }>, budget: number } {
    const gate = new FrameGate();
    gate.setCap(capFps);
    const auto = new AutoResolution(2);
    const steps: Array<{ at: number, resolution: number }> = [];
    let now = 1000;
    let lastRender: number | undefined;
    let budget = Number.NaN;
    for (let frame = 0; now < 1000 + seconds * 1000; frame++) {
        now += gapMs(frame);
        if (!gate.shouldRender(now)) continue;
        if (lastRender !== undefined) {
            budget = frameBudgetMs(gate.refreshInterval, gate.every, gate.cap);
            const stepped = auto.addFrame(now - lastRender, budget, now);
            if (stepped !== undefined) steps.push({ at: now - 1000, resolution: stepped });
        }
        lastRender = now;
    }
    return { steps, budget };
}

describe("automatic resolution with the frame-rate gate", () => {
    test("a phone steadily at 30 fps against the 60 fps cap steps down", () => {
        const { steps, budget } = play(() => 1000 / 30, 20);
        expect(budget).toBeCloseTo(1000 / 60, 6);
        expect(steps.map(s => s.resolution)).toEqual([1.5, 1.25]);
        expect(steps[0].at).toBeLessThan(5000);
    });

    test("steady 40 fps and steady 20 fps step down too", () => {
        expect(play(() => 25, 20).steps.map(s => s.resolution)).toEqual([1.5, 1.25]);
        expect(play(() => 50, 20).steps.map(s => s.resolution)).toEqual([1.5, 1.25]);
    });

    test("frames alternating between one and two refreshes (40 fps) step down", () => {
        expect(play(frame => frame % 2 === 0 ? 1000 / 60 : 2000 / 60, 20).steps.length).toBeGreaterThan(0);
    });

    test("a 60 Hz display keeping up does not step", () => {
        expect(play(() => 1000 / 60, 60).steps).toEqual([]);
    });

    test("a 120 Hz display capped at 60 renders every second refresh and does not step", () => {
        const { steps, budget } = play(() => 1000 / 120, 60);
        expect(budget).toBeCloseTo(1000 / 60, 6);
        expect(steps).toEqual([]);
    });

    test("a 90 Hz display capped at 60 renders at 45 fps by design and does not step", () => {
        const { steps, budget } = play(() => 1000 / 90, 60);
        expect(budget).toBeCloseTo(2000 / 90, 6);
        expect(steps).toEqual([]);
    });

    test("a 30 fps cap on a 60 Hz display does not step; under the cap it does", () => {
        expect(play(() => 1000 / 60, 60, 30).steps).toEqual([]);
        expect(play(() => 50, 20, 30).steps.length).toBeGreaterThan(0);
    });

    test("no cap: judged against 60 fps", () => {
        expect(play(() => 1000 / 60, 30, 0).steps).toEqual([]);
        expect(play(() => 1000 / 30, 20, 0).steps.length).toBeGreaterThan(0);
        expect(play(() => 1000 / 120, 30, 0).steps).toEqual([]);
    });
});

describe("frameBudgetMs", () => {
    test("the target, not the measured gap, when no refresh is skipped", () => {
        expect(frameBudgetMs(1000 / 30, 1, 60)).toBeCloseTo(1000 / 60, 9);
        expect(frameBudgetMs(undefined, 1, 60)).toBeCloseTo(1000 / 60, 9);
        expect(frameBudgetMs(1000 / 60, 1, 30)).toBeCloseTo(1000 / 30, 9);
        expect(frameBudgetMs(1000 / 60, 1, 144)).toBeCloseTo(1000 / 60, 9);
        expect(frameBudgetMs(1000 / 60, 1, 0)).toBeCloseTo(1000 / 60, 9);
    });

    test("the skipped refreshes when the cap skips some", () => {
        expect(frameBudgetMs(1000 / 120, 2, 60)).toBeCloseTo(1000 / 60, 9);
        expect(frameBudgetMs(1000 / 90, 2, 60)).toBeCloseTo(2000 / 90, 9);
        expect(frameBudgetMs(1000 / 60, 2, 30)).toBeCloseTo(1000 / 30, 9);
    });
});

const MB = 1024 * 1024;
const sound = (id: string, mb: number, lastUsed: number, playing = false): HeldSound => ({ id, bytes: mb * MB, lastUsed, playing });

describe("soundsOverLimit", () => {
    test("nothing to let go while under the limit", () => {
        expect(soundsOverLimit([sound("a", 10, 1), sound("b", 10, 2)], 48 * MB)).toEqual([]);
        expect(soundsOverLimit([], 0)).toEqual([]);
    });

    test("lets go of the least recently used first, just enough to fit", () => {
        const held = [sound("new", 20, 30), sound("old", 20, 10), sound("middle", 20, 20)];
        // 60 MB held, limit 48: letting go of the oldest (20 MB) is enough
        expect(soundsOverLimit(held, 48 * MB)).toEqual(["old"]);
        // limit 25: the oldest two
        expect(soundsOverLimit(held, 25 * MB)).toEqual(["old", "middle"]);
    });

    test("never one that is playing, even if it is the oldest", () => {
        const held = [sound("music", 40, 0, true), sound("shot", 5, 50), sound("step", 5, 40)];
        expect(soundsOverLimit(held, 42 * MB)).toEqual(["step", "shot"]);
    });

    test("when what plays is over the limit alone, every other sound goes", () => {
        const held = [sound("loop", 60, 0, true), sound("a", 1, 5), sound("b", 1, 6)];
        expect(soundsOverLimit(held, 48 * MB)).toEqual(["a", "b"]);
    });
});

describe("soundsUnusedSince", () => {
    test("the sounds a match did not start, except those still playing", () => {
        const held = [sound("menu", 1, 5), sound("gun", 1, 150), sound("ambience", 1, 50, true), sound("step", 1, 99)];
        expect(soundsUnusedSince(held, 100)).toEqual(["menu", "step"]);
    });

    test("a decoded total that does not climb over several matches", () => {
        // each match uses its own set of sounds; between matches the unused ones go
        let held: HeldSound[] = [];
        const totals: number[] = [];
        for (let match = 0; match < 6; match++) {
            const start = match * 1000;
            const used = Array.from({ length: 30 }, (_, i) => sound(`m${match % 3}-${i}`, 0.5, start + i));
            const byId = new Map(held.map(s => [s.id, s]));
            for (const s of used) byId.set(s.id, s);
            held = [...byId.values()];
            const released = new Set(soundsUnusedSince(held, start));
            held = held.filter(s => !released.has(s.id));
            totals.push(held.reduce((total, s) => total + s.bytes, 0));
        }
        expect(new Set(totals).size).toBe(1);
        expect(totals[0]).toBe(15 * MB);
    });
});

describe("summarizeWork and CountSampler", () => {
    test("average, 95th percentile (nearest rank) and worst", () => {
        const times = Array.from({ length: 100 }, (_, i) => i + 1);
        const w = summarizeWork(times);
        expect(w?.count).toBe(100);
        expect(w?.avgMs).toBeCloseTo(50.5, 9);
        expect(w?.p95Ms).toBe(95);
        expect(w?.maxMs).toBe(100);
    });

    test("ignores values that are not durations; nothing left is undefined", () => {
        expect(summarizeWork([Number.NaN, -1])).toBeUndefined();
        expect(summarizeWork([2, Number.NaN, 4])?.avgMs).toBe(3);
        expect(summarizeWork(new Float32Array([1, 2, 3, 4]), 2)?.maxMs).toBe(2);
    });

    test("a sampler keeps the average, the largest and the last value", () => {
        const sampler = new CountSampler();
        expect(sampler.average).toBe(0);
        for (const value of [4, 10, 1]) sampler.add(value);
        sampler.add(Number.NaN);
        expect(sampler.samples).toBe(3);
        expect(sampler.average).toBe(5);
        expect(sampler.max).toBe(10);
        expect(sampler.last).toBe(1);
        sampler.reset();
        expect(sampler.samples).toBe(0);
    });

    test("the recorder's summary and its line", () => {
        const perf = new PerfRecorder();
        for (let i = 0; i < 60; i++) perf.frameTimes.add(1000 / 60);
        perf.updateWork.add(0.5);
        perf.updateWork.add(1.5);
        perf.frameWork.add(2);
        perf.counts.displayObjects.add(900);
        perf.counts.drawnObjects.add(500);
        perf.counts.soundSeconds.add(60);
        perf.counts.soundMB.add(11.5);
        const summary = perf.summary();
        expect(summary.frames?.avgFps).toBeCloseTo(60, 3);
        expect(summary.update?.avgMs).toBe(1);
        expect(summary.counts.displayObjects.max).toBe(900);
        const line = formatPerfDetails(summary);
        expect(line).toContain("update 1 ms avg");
        expect(line).toContain("display objects 900 avg");
        expect(line).toContain("decoded sound 60 s, 11.5 MB");
        expect(line).toContain("heap -");
        perf.reset();
        expect(perf.summary().update).toBeUndefined();
    });
});
