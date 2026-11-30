/**
 * Where a thrown grenade comes to rest, for the landing marker drawn while a phone player
 * holds the aim stick with a throwable.
 *
 * It follows the server's throw (`server/src/inventory/throwableItem.ts`) and projectile
 * step (`server/src/objects/projectile.ts`) on open ground: the launch speed is the aim
 * distance, capped by the throwable's range, times the distance multiplier; the grenade
 * rises and falls under gravity with air drag, then slides with ground drag until it stops
 * or its fuse runs out. Walls, obstacles, water and the thrower's own running speed are not
 * modelled, so the marker is where it lands on open ground.
 */

export interface ThrowPhysics {
    readonly maxThrowDistance: number
    readonly initialZVelocity: number
    readonly initialHeight: number
    readonly drag?: { readonly air: number, readonly ground: number }
}

export interface ThrowConstants {
    readonly distanceToMouseMultiplier: number
    readonly gravity: number
    readonly maxHeight: number
    readonly drag: { readonly air: number, readonly ground: number }
    /** Server step in milliseconds */
    readonly tickMs: number
}

/**
 * Distance in game units from the throw's start to where the grenade stops.
 * `aimDistance` is the packet's `distanceToMouse`; `rangeMod` a perk's range multiplier.
 */
export function throwLandingDistance(
    physics: ThrowPhysics,
    constants: ThrowConstants,
    aimDistance: number,
    { rangeMod = 1, fuseMs = Number.POSITIVE_INFINITY }: { readonly rangeMod?: number, readonly fuseMs?: number } = {}
): number {
    let speed = Math.min(physics.maxThrowDistance * rangeMod, Math.max(0, aimDistance)) * constants.distanceToMouseMultiplier;
    const drag = physics.drag ?? constants.drag;
    const dt = constants.tickMs / 1000;
    let height = physics.initialHeight;
    let velocityZ = physics.initialZVelocity;
    let travelled = 0;

    for (let time = 0; time < fuseMs && time < 30000; time += constants.tickMs) {
        if (height > 0) {
            velocityZ -= constants.gravity * dt;
            height = Math.min(Math.max(height + velocityZ * dt, 0), constants.maxHeight);
        }
        const onFloor = height <= 0;
        speed /= 1 + dt * (onFloor ? drag.ground : drag.air);
        travelled += speed * dt;
        if (onFloor && speed < 0.05) break;
    }
    return travelled;
}
