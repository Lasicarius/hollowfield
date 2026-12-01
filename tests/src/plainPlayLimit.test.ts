// The way deployCheck.ts checks the per-address limit on plain Play, run against
// a stand-in for the server's fixed window: at every moment of the window, with a
// round trip, and with someone else on the same network pressing Play first.
// Run with `bun test src/plainPlayLimit.test.ts` from tests/.
import { describe, expect, test } from "@jest/globals";
import { askPastLimit, probePlainPlayLimit, type PlainAnswer } from "./plainPlayLimit";

/**
 * The server's `RateLimiter` for one address on a clock of its own: the count is
 * cleared every `duration` ms from `phase` on, and every request moves the clock
 * on by one round trip.
 */
function standIn(count: number, duration: number, phase: number, roundTrip: number) {
    let now = phase;
    let used = 0;
    let window = Math.floor(now / duration);
    const tick = (ms: number): void => {
        now += ms;
        const current = Math.floor(now / duration);
        if (current !== window) {
            window = current;
            used = 0;
        }
    };
    return {
        ask: (): Promise<PlainAnswer> => {
            tick(roundTrip);
            if (used >= count) return Promise.resolve({ status: 429, reason: "rate_limited" });
            used++;
            return Promise.resolve({ status: 200 });
        },
        wait: (ms: number): Promise<void> => {
            tick(ms);
            return Promise.resolve();
        }
    };
}

describe("the plain Play limit as deployCheck sees it", () => {
    const count = 5;
    const duration = 10000;

    test("the probe ends with a refusal wherever in the window it starts, even when the window begins again during it", () => {
        return (async() => {
            for (const roundTrip of [5, 150, 600]) {
                for (let phase = 0; phase < duration; phase += 50) {
                    const server = standIn(count, duration, phase, roundTrip);
                    // the checks before it: one plain request that was served
                    await server.ask();
                    await server.wait(3000);
                    const { ok, answers } = await probePlainPlayLimit(server.ask, count);
                    expect({ roundTrip, phase, ok, answers: answers.map(a => a.status) })
                        .toEqual({ roundTrip, phase, ok: true, answers: answers.map(a => a.status) });
                    expect(answers.length).toBeLessThanOrEqual(2 * count + 1);
                }
            }
        })();
    });

    test("six in a row are not enough: a window that begins again during them lets the sixth through", () => {
        return (async() => {
            const server = standIn(count, duration, duration - 300, 150);
            const six: PlainAnswer[] = [];
            for (let i = 0; i < 6; i++) six.push(await server.ask());
            expect(six.every(a => a.status === 200)).toBe(true);
        })();
    });

    test("a server without the limit fails the probe", () => {
        return (async() => {
            const { ok, answers } = await probePlainPlayLimit(() => Promise.resolve({ status: 200 }), count);
            expect(ok).toBe(false);
            expect(answers.length).toBe(2 * count + 1);
        })();
    });

    test("a refusal of another kind fails the probe", () => {
        return (async() => {
            let n = 0;
            const { ok } = await probePlainPlayLimit(() => Promise.resolve(++n < 3 ? { status: 200 } : { status: 503 }), count);
            expect(ok).toBe(false);
        })();
    });

    test("someone on the same network who used up the count is waited out once", () => {
        return (async() => {
            for (let phase = 0; phase < duration; phase += 250) {
                const server = standIn(count, duration, phase, 150);
                for (let i = 0; i < count; i++) await server.ask();
                const { answer } = await askPastLimit(server.ask, duration, server.wait);
                expect({ phase, status: answer.status }).toEqual({ phase, status: 200 });
            }
        })();
    });

    test("an answer that is not a refusal is taken as it is", () => {
        return (async() => {
            let asked = 0;
            const { answer, waited } = await askPastLimit(() => Promise.resolve({ status: 200, reason: `n${++asked}` }), duration, () => Promise.resolve());
            expect(answer.reason).toBe("n1");
            expect(waited).toBe(false);
        })();
    });
});
