// Arithmetic of the client's touch sticks.
// Run with `bun test src/stickMath.test.ts` from tests/.
import { describe, expect, test } from "@jest/globals";
import {
    AimFire,
    aimStickOutput,
    clampFireDistance,
    emptyReading,
    FacingHold,
    lockedStartAllowed,
    moveStickOutput,
    pastDeadZone,
    readStick,
    readStickInto,
    restingRingDiameter,
    roleOfSide,
    sideOfTouch,
    STICK_LIMITS,
    stickBaseSize,
    stickGeometry
} from "../../client/src/scripts/utils/stickMath";

const centre = { x: 200, y: 300 };
const at = (dx: number, dy: number): { x: number, y: number } => ({ x: centre.x + dx, y: centre.y + dy });

describe("sizes", () => {
    test("120 px base: knob 0.47, travel 0.42 (50 px)", () => {
        const g = stickGeometry(120, 390);
        expect(g.base).toBe(120);
        expect(g.knob).toBeCloseTo(56.4);
        expect(g.travel).toBeCloseTo(50.4);
    });

    test("the setting is kept within 90 to 180 and to 44 % of the viewport height", () => {
        expect(stickBaseSize(40, 400)).toBe(90);
        expect(stickBaseSize(400, 800)).toBe(180);
        expect(stickBaseSize(180, 295)).toBeCloseTo(295 * 0.44);
        expect(stickBaseSize(Number.NaN, 400)).toBe(STICK_LIMITS.size.default);
    });

    test("the fire distance is kept within 0.35 to 0.8", () => {
        expect(clampFireDistance(0.1)).toBe(0.35);
        expect(clampFireDistance(0.95)).toBe(0.8);
        expect(clampFireDistance(0.6)).toBe(0.6);
        expect(clampFireDistance(Number.NaN)).toBe(0.5);
    });
});

describe("reading a stick", () => {
    const travel = 50;

    test("the first event of a touch (no movement) neither walks nor turns", () => {
        const reading = readStick(centre, centre, travel);
        expect(reading.fraction).toBe(0);
        expect(moveStickOutput(reading).moving).toBe(false);
        expect(aimStickOutput(reading, 0.5).turning).toBe(false);
        expect(aimStickOutput(reading, 0.5).pastRing).toBe(false);
    });

    test("the knob is clamped to the travel and keeps the finger's direction", () => {
        const reading = readStick(centre, at(300, 400), travel);
        expect(Math.hypot(reading.knob.x, reading.knob.y)).toBeCloseTo(travel);
        expect(reading.knob.x / reading.knob.y).toBeCloseTo(300 / 400);
        expect(reading.fraction).toBe(1);
        expect(reading.distance).toBeCloseTo(500);
    });

    test("screen angles: right is 0, down is +pi/2, left is pi", () => {
        expect(readStick(centre, at(20, 0), travel).angle).toBeCloseTo(0);
        expect(readStick(centre, at(0, 20), travel).angle).toBeCloseTo(Math.PI / 2);
        expect(Math.abs(readStick(centre, at(-20, 0), travel).angle)).toBeCloseTo(Math.PI);
    });
});

describe("dead zones", () => {
    test("move: a 1 px slip does not walk; just past 10 % of the travel walks", () => {
        const travel = stickGeometry(120, 390).travel;
        expect(moveStickOutput(readStick(centre, at(1, 0), travel)).moving).toBe(false);
        expect(moveStickOutput(readStick(centre, at(travel * 0.1, 0), travel)).moving).toBe(false);
        expect(moveStickOutput(readStick(centre, at(travel * 0.1 + 0.5, 0), travel)).moving).toBe(true);
    });

    test("aim: inside 8 % of the travel the facing does not change", () => {
        const travel = 50;
        expect(aimStickOutput(readStick(centre, at(3.9, 0), travel), 0.5).turning).toBe(false);
        expect(aimStickOutput(readStick(centre, at(4.1, 0), travel), 0.5).turning).toBe(true);
    });

    test("no jump at the edge: the output rises from 0 continuously and reaches 1 at the rim", () => {
        for (const zone of [STICK_LIMITS.moveDeadZone, STICK_LIMITS.aimDeadZone]) {
            expect(pastDeadZone(zone, zone)).toBe(0);
            expect(pastDeadZone(zone + 1e-6, zone)).toBeLessThan(1e-5);
            expect(pastDeadZone(1, zone)).toBe(1);
            let last = 0;
            for (let f = 0; f <= 1.0001; f += 0.01) {
                const value = pastDeadZone(f, zone);
                expect(value).toBeGreaterThanOrEqual(last);
                expect(value - last).toBeLessThan(0.0125); // steps of 1 % of the travel move it by at most 1/(1 - zone) %
                last = value;
            }
        }
    });
});

describe("fire ring", () => {
    const travel = 50;
    const fire = 0.5;
    const push = (fraction: number): ReturnType<typeof readStick> => readStick(centre, at(travel * fraction, 0), travel);

    test("guns fire at or beyond the ring, not inside it", () => {
        const fireControl = new AimFire();
        expect(fireControl.update(aimStickOutput(push(0.3), fire), 0.3, "ring").attacking).toBe(false);
        expect(fireControl.update(aimStickOutput(push(0.5), fire), 0.5, "ring").attacking).toBe(true);
        expect(fireControl.update(aimStickOutput(push(0.9), fire), 0.9, "ring").attacking).toBe(true);
        expect(fireControl.update(aimStickOutput(push(0.49), fire), 0.49, "ring").attacking).toBe(false);
        expect(fireControl.release("ring", fire).fireOnce).toBe(false);
    });

    test("fire on release: lifting beyond the ring shoots once, at the last aimed angle", () => {
        const fireControl = new AimFire();
        const reading = readStick(centre, at(0, travel * 0.7), travel);
        expect(fireControl.update(aimStickOutput(reading, fire), reading.fraction, "release").attacking).toBe(false);
        const released = fireControl.release("release", fire);
        expect(released.fireOnce).toBe(true);
        expect(released.angle).toBeCloseTo(Math.PI / 2);
    });

    test("fire on release: lifting inside the ring fires nothing", () => {
        const fireControl = new AimFire();
        fireControl.update(aimStickOutput(push(0.9), fire), 0.9, "release");
        fireControl.update(aimStickOutput(push(0.3), fire), 0.3, "release");
        expect(fireControl.release("release", fire).fireOnce).toBe(false);
    });

    test("fire on release: a tap that never left the dead zone fires nothing", () => {
        const fireControl = new AimFire();
        fireControl.update(aimStickOutput(push(0), fire), 0, "release");
        expect(fireControl.release("release", 0.35).fireOnce).toBe(false);
    });

    test("throwables: the cook starts at the ring and stays on; lifting throws", () => {
        const fireControl = new AimFire();
        expect(fireControl.update(aimStickOutput(push(0.4), fire), 0.4, "throwable").attacking).toBe(false);
        expect(fireControl.update(aimStickOutput(push(0.6), fire), 0.6, "throwable").attacking).toBe(true);
        // pulled back inside the ring to throw shorter: still cooking
        expect(fireControl.update(aimStickOutput(push(0.2), fire), 0.2, "throwable").attacking).toBe(true);
        expect(fireControl.release("throwable", fire).fireOnce).toBe(true);
    });

    test("throwables: lifting before the cook started throws nothing", () => {
        const fireControl = new AimFire();
        fireControl.update(aimStickOutput(push(0.4), fire), 0.4, "throwable");
        expect(fireControl.release("throwable", fire).fireOnce).toBe(false);
    });

    test("a different fire distance moves the ring", () => {
        expect(aimStickOutput(push(0.4), 0.35).pastRing).toBe(true);
        expect(aimStickOutput(push(0.7), 0.8).pastRing).toBe(false);
    });
});

describe("a cancelled touch", () => {
    const travel = 50;
    const fire = 0.5;

    test("nothing that has not started fires, and nothing stays on", () => {
        const fireControl = new AimFire();
        fireControl.update(aimStickOutput(readStick(centre, at(40, 0), travel), fire), 0.8, "release");
        expect(fireControl.cancel().fireOnce).toBe(false);
        // the control is clean afterwards
        expect(fireControl.release("release", fire).fireOnce).toBe(false);

        const gun = new AimFire();
        expect(gun.update(aimStickOutput(readStick(centre, at(40, 0), travel), fire), 0.8, "ring").attacking).toBe(true);
        expect(gun.cancel().fireOnce).toBe(false);
    });

    test("a cook already running is thrown (the wire has no way to stop it otherwise)", () => {
        const fireControl = new AimFire();
        fireControl.update(aimStickOutput(readStick(centre, at(40, 0), travel), fire), 0.8, "throwable");
        expect(fireControl.cancel().fireOnce).toBe(true);
        expect(fireControl.cooking).toBe(false);
    });
});

describe("facing", () => {
    test("the player faces the walk only 0.5 s after the aim stick is released", () => {
        const hold = new FacingHold();
        expect(hold.faceMovement(0)).toBe(true);
        hold.aimPressed();
        expect(hold.faceMovement(1000)).toBe(false);
        hold.aimReleased(1000);
        expect(hold.faceMovement(1000)).toBe(false);
        expect(hold.faceMovement(1499)).toBe(false);
        expect(hold.faceMovement(1500)).toBe(true);
    });
});

describe("zones", () => {
    test("left half moves and right half aims; swapped, the other way round", () => {
        expect(sideOfTouch(10, 844)).toBe("left");
        expect(sideOfTouch(421, 844)).toBe("left");
        expect(sideOfTouch(422, 844)).toBe("right");
        expect(roleOfSide("left", false)).toBe("move");
        expect(roleOfSide("right", false)).toBe("aim");
        expect(roleOfSide("left", true)).toBe("aim");
        expect(roleOfSide("right", true)).toBe("move");
    });

    test("locked sticks start only within one base diameter of their rest position", () => {
        const rest = { x: 100, y: 300 };
        expect(lockedStartAllowed({ x: 100, y: 300 }, rest, 120)).toBe(true);
        expect(lockedStartAllowed({ x: 220, y: 300 }, rest, 120)).toBe(true);
        expect(lockedStartAllowed({ x: 221, y: 300 }, rest, 120)).toBe(false);
    });
});

describe("a touch move allocates nothing", () => {
    const travel = 50;

    test("a reading written over in place equals a new one, every time", () => {
        const out = emptyReading();
        for (const point of [at(30, -40), at(0, 0), at(-200, 5), at(1, 1)]) {
            expect(readStickInto(out, centre, point, travel)).toBe(out);
            expect(out).toEqual(readStick(centre, point, travel));
        }
    });

    test("outputs and the fire step are written over when an object is passed", () => {
        const move = { moving: false, angle: 0, magnitude: 0 };
        const aim = { turning: false, angle: 0, pastRing: false, strength: 0 };
        const reading = readStick(centre, at(40, 0), travel);
        expect(moveStickOutput(reading, undefined, move)).toBe(move);
        expect(move).toEqual(moveStickOutput(reading));
        expect(aimStickOutput(reading, 0.5, undefined, aim)).toBe(aim);
        expect(aim).toEqual(aimStickOutput(reading, 0.5));
        const fire = new AimFire();
        const first = fire.update(aim, reading.fraction, "ring");
        expect(fire.update(aim, reading.fraction, "ring")).toBe(first);
    });
});

describe("the resting ring", () => {
    test("is the base, but never wider than the circle the HUD keeps free", () => {
        expect(restingRingDiameter(120, 70)).toBe(120);
        expect(restingRingDiameter(120, 70 * 0.756)).toBeCloseTo(105.84);
        expect(restingRingDiameter(90, 30)).toBe(60);
        expect(restingRingDiameter(120, Number.POSITIVE_INFINITY)).toBe(120);
    });
});
