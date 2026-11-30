// Landing distance of a thrown grenade, for the client's landing marker on touch controls.
// Run with `bun test src/throwPreview.test.ts` from tests/.
import { describe, expect, test } from "@jest/globals";
import { GameConstants } from "@common/constants";
import { Throwables } from "@common/definitions/items/throwables";
import { throwLandingDistance } from "../../client/src/scripts/utils/throwPreview";

const constants = { ...GameConstants.projectiles, tickMs: 1000 / GameConstants.tps };
const frag = Throwables.fromString("frag_grenade");

/** The server's projectile step on open ground, written out independently */
function serverSteps(aimDistance: number, rangeMod = 1): number {
    let velocity = Math.min(frag.physics.maxThrowDistance * rangeMod, aimDistance) * GameConstants.projectiles.distanceToMouseMultiplier;
    let height = frag.physics.initialHeight;
    let velocityZ = frag.physics.initialZVelocity;
    let x = 0;
    const dt = 1 / GameConstants.tps;
    const drag = frag.physics.drag ?? GameConstants.projectiles.drag;
    for (let elapsed = 0; elapsed < frag.fuseTime; elapsed += 1000 / GameConstants.tps) {
        if (height !== 0) {
            if (height > 0) velocityZ -= GameConstants.projectiles.gravity * dt;
            height = Math.min(Math.max(height + velocityZ * dt, 0), GameConstants.projectiles.maxHeight);
        }
        velocity /= 1 + dt * (height <= 0 ? drag.ground : drag.air);
        x += velocity * dt;
    }
    return x;
}

describe("throw landing distance", () => {
    test("matches the server's step on open ground", () => {
        for (const aim of [0, 20, 64, 128, 256]) {
            expect(throwLandingDistance(frag.physics, constants, aim, { fuseMs: frag.fuseTime })).toBeCloseTo(serverSteps(aim), 0);
        }
    });

    test("grows with the aim distance and stops at the throwable's range", () => {
        const at = (aim: number): number => throwLandingDistance(frag.physics, constants, aim, { fuseMs: frag.fuseTime });
        expect(at(0)).toBe(0);
        expect(at(64)).toBeGreaterThan(at(32));
        expect(at(128)).toBeGreaterThan(at(64));
        expect(at(256)).toBeCloseTo(at(frag.physics.maxThrowDistance), 9);
    });

    test("a range perk lets it go further", () => {
        const plain = throwLandingDistance(frag.physics, constants, 256, { fuseMs: frag.fuseTime });
        const perk = throwLandingDistance(frag.physics, constants, 256, { fuseMs: frag.fuseTime, rangeMod: 2 });
        expect(perk).toBeCloseTo(serverSteps(256, 2), 0);
        expect(perk).toBeGreaterThan(plain);
    });
});
