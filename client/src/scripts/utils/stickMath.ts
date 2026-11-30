/**
 * The arithmetic of the two touch sticks, with no DOM and no game state.
 *
 * A stick is a start point (where the base is drawn), the finger's current point and a
 * size. From those come the knob position (clamped to the travel), the push as a fraction
 * of the travel, and what the game should do with it: for the move stick, walk or not and
 * in which direction; for the aim stick, turn or not, fire or not, and how hard to throw.
 * `utils/touchSticks.ts` does the touch handling and the drawing.
 *
 * Angles are screen angles (x right, y down), the convention of the input packet.
 */

export interface StickPoint {
    readonly x: number
    readonly y: number
}

export const STICK_LIMITS = Object.freeze({
    /** Base diameter in CSS pixels (the `mb_joystick_size` setting) */
    size: Object.freeze({ min: 90, max: 180, default: 120 }),
    /** The base is never taller than this share of the viewport height */
    maxViewportShare: 0.44,
    /** Knob diameter as a share of the base diameter */
    knobShare: 0.47,
    /** How far the knob travels from the centre, as a share of the base diameter */
    travelShare: 0.42,
    /** Inside this share of the travel the move stick does not walk */
    moveDeadZone: 0.1,
    /** Inside this share of the travel the aim stick does not turn the player */
    aimDeadZone: 0.08,
    /** Where firing starts, as a share of the travel (the `mb_fire_distance` setting) */
    fireDistance: Object.freeze({ min: 0.35, max: 0.8, default: 0.5 }),
    /** After the aim stick is released the player keeps its aim this long before facing the walk */
    facingHoldMs: 500
});

export interface StickGeometry {
    /** Base diameter */
    readonly base: number
    /** Knob diameter */
    readonly knob: number
    /** Largest distance of the knob's centre from the base's centre */
    readonly travel: number
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max);
}

/** The base diameter for a setting: within 90 to 180 and never more than 44 % of the viewport height. */
export function stickBaseSize(setting: number, viewportHeight: number): number {
    const { size, maxViewportShare } = STICK_LIMITS;
    const wanted = clamp(Number.isFinite(setting) ? setting : size.default, size.min, size.max);
    return Math.min(wanted, viewportHeight * maxViewportShare);
}

export function stickGeometry(setting: number, viewportHeight: number): StickGeometry {
    const base = stickBaseSize(setting, viewportHeight);
    return { base, knob: base * STICK_LIMITS.knobShare, travel: base * STICK_LIMITS.travelShare };
}

export function clampFireDistance(setting: number): number {
    const { min, max, default: fallback } = STICK_LIMITS.fireDistance;
    return clamp(Number.isFinite(setting) ? setting : fallback, min, max);
}

export interface StickReading {
    /** Knob offset from the base's centre, clamped to the travel */
    readonly knob: StickPoint
    /** Finger's distance from the base's centre (not clamped) */
    readonly distance: number
    /** Push as a share of the travel, 0 to 1 */
    readonly fraction: number
    /** Direction of the push; 0 when there is no push at all */
    readonly angle: number
}

/** A reading that `readStickInto` writes over, so a touch move allocates nothing */
export interface MutableStickReading {
    knob: { x: number, y: number }
    distance: number
    fraction: number
    angle: number
}

export function emptyReading(): MutableStickReading {
    return { knob: { x: 0, y: 0 }, distance: 0, fraction: 0, angle: 0 };
}

/** `readStick`, written into `out` (returned) */
export function readStickInto(out: MutableStickReading, start: StickPoint, current: StickPoint, travel: number): MutableStickReading {
    const dx = current.x - start.x;
    const dy = current.y - start.y;
    const distance = Math.hypot(dx, dy);
    out.distance = distance;
    if (distance === 0 || travel <= 0) {
        out.knob.x = 0;
        out.knob.y = 0;
        out.fraction = 0;
        out.angle = 0;
        return out;
    }
    const clamped = Math.min(distance, travel);
    out.knob.x = dx / distance * clamped;
    out.knob.y = dy / distance * clamped;
    out.fraction = clamped / travel;
    out.angle = Math.atan2(dy, dx);
    return out;
}

export function readStick(start: StickPoint, current: StickPoint, travel: number): StickReading {
    return readStickInto(emptyReading(), start, current, travel);
}

/**
 * A push rescaled past a dead zone: 0 up to the dead zone's edge, then rising evenly to 1 at
 * the rim, so the output starts from 0 at the edge instead of jumping to the dead zone's size.
 */
export function pastDeadZone(fraction: number, deadZone: number): number {
    if (fraction <= deadZone) return 0;
    return clamp((fraction - deadZone) / (1 - deadZone), 0, 1);
}

export interface MoveOutput {
    readonly moving: boolean
    readonly angle: number
    /** 0 to 1 past the dead zone (the wire carries the direction only) */
    readonly magnitude: number
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** The move stick's output; pass `out` to have it written over instead of a new object made */
export function moveStickOutput(
    reading: StickReading,
    deadZone: number = STICK_LIMITS.moveDeadZone,
    out: Mutable<MoveOutput> = { moving: false, angle: 0, magnitude: 0 }
): MoveOutput {
    const magnitude = pastDeadZone(reading.fraction, deadZone);
    out.moving = magnitude > 0;
    out.angle = reading.angle;
    out.magnitude = magnitude;
    return out;
}

export interface AimOutput {
    /** Past the aim dead zone: the player faces `angle` */
    readonly turning: boolean
    readonly angle: number
    /** At or beyond the fire ring */
    readonly pastRing: boolean
    /** 0 to 1 past the aim dead zone: throw strength and aim distance */
    readonly strength: number
}

/** The aim stick's output; pass `out` to have it written over instead of a new object made */
export function aimStickOutput(
    reading: StickReading,
    fireDistance: number,
    deadZone: number = STICK_LIMITS.aimDeadZone,
    out: Mutable<AimOutput> = { turning: false, angle: 0, pastRing: false, strength: 0 }
): AimOutput {
    const strength = pastDeadZone(reading.fraction, deadZone);
    out.turning = strength > 0;
    out.angle = reading.angle;
    out.pastRing = reading.fraction >= fireDistance;
    out.strength = strength;
    return out;
}

/**
 * How the held weapon fires from the aim stick:
 * - `ring`: fires while the knob is at or beyond the fire ring;
 * - `release`: guns that fire on release; the shot goes when the finger lifts, only if the
 *   knob is at or beyond the ring at that moment;
 * - `throwable`: the cook starts at the ring, and lifting the finger throws.
 */
export type FireMode = "ring" | "release" | "throwable";

export interface FireStep {
    /** Value of the packet's `attacking` field while the stick is held */
    readonly attacking: boolean
}

export interface FireRelease {
    /** Send one packet with `attacking` true at `angle`, then false */
    readonly fireOnce: boolean
    readonly angle: number
}

/**
 * Firing from the aim stick, one finger at a time. Feed every reading to `update`, then
 * call `release` when the finger lifts or `cancel` when the system takes the touch away.
 */
export class AimFire {
    /** Returned by `update` and written over by the next call (a touch move allocates nothing) */
    private readonly _step: Mutable<FireStep> = { attacking: false };
    private _cooking = false;
    private _lastAngle = 0;
    private _lastFraction = 0;
    private _turned = false;

    get cooking(): boolean { return this._cooking; }

    update(output: AimOutput, fraction: number, mode: FireMode): FireStep {
        this._lastFraction = fraction;
        if (output.turning) {
            this._lastAngle = output.angle;
            this._turned = true;
        }

        const step = this._step;
        switch (mode) {
            case "ring":
                this._cooking = false;
                step.attacking = output.pastRing;
                break;
            case "release":
                this._cooking = false;
                step.attacking = false;
                break;
            case "throwable":
                // once the cook has started it cannot be stopped without throwing
                if (output.pastRing) this._cooking = true;
                step.attacking = this._cooking;
                break;
        }
        return step;
    }

    release(mode: FireMode, fireDistance: number): FireRelease {
        const angle = this._lastAngle;
        let fireOnce = false;
        switch (mode) {
            case "ring":
                fireOnce = false;
                break;
            case "release":
                fireOnce = this._turned && this._lastFraction >= fireDistance;
                break;
            case "throwable":
                fireOnce = this._cooking;
                break;
        }
        this.reset();
        return { fireOnce, angle };
    }

    /**
     * The system took the touch (a gesture, a call): nothing fires that has not started.
     * A cook already running is the exception: the wire has no way to stop one without
     * throwing it, so it is thrown as on release.
     */
    cancel(): FireRelease {
        const fireOnce = this._cooking;
        const angle = this._lastAngle;
        this.reset();
        return { fireOnce, angle };
    }

    reset(): void {
        this._cooking = false;
        this._lastFraction = 0;
        this._turned = false;
    }
}

/**
 * Whether the player should face the walking direction: only while the aim stick is not
 * held, and not until `holdMs` after it was last released.
 */
export class FacingHold {
    private _aimHeld = false;
    private _releasedAt = Number.NEGATIVE_INFINITY;

    constructor(readonly holdMs: number = STICK_LIMITS.facingHoldMs) {}

    get aimHeld(): boolean { return this._aimHeld; }

    aimPressed(): void {
        this._aimHeld = true;
    }

    aimReleased(now: number): void {
        this._aimHeld = false;
        this._releasedAt = now;
    }

    faceMovement(now: number): boolean {
        return !this._aimHeld && now - this._releasedAt >= this.holdMs;
    }
}

export type StickSide = "left" | "right";
export type StickRole = "move" | "aim";

/** A touch that begins in the left half drives the left stick, in the right half the right stick. */
export function sideOfTouch(x: number, viewportWidth: number): StickSide {
    return x < viewportWidth / 2 ? "left" : "right";
}

/** The left stick moves and the right one aims, unless the sides are swapped. */
export function roleOfSide(side: StickSide, swap: boolean): StickRole {
    return (side === "left") !== swap ? "move" : "aim";
}

/**
 * Diameter of the faint ring drawn at a stick's rest position: the stick's base, but never
 * wider than the circle around the rest position that the HUD keeps free of controls, so a
 * thumb put anywhere on the ring starts the stick instead of pressing a control.
 */
export function restingRingDiameter(base: number, freeRadius: number): number {
    return Math.max(0, Math.min(base, 2 * freeRadius));
}

/** With locked sticks a stick starts only from a touch within one base diameter of its rest position. */
export function lockedStartAllowed(touch: StickPoint, rest: StickPoint, base: number): boolean {
    return Math.hypot(touch.x - rest.x, touch.y - rest.y) <= base;
}
