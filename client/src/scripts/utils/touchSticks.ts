import {
    lockedStartAllowed,
    readStick,
    roleOfSide,
    sideOfTouch,
    stickGeometry,
    type StickGeometry,
    type StickPoint,
    type StickReading,
    type StickRole,
    type StickSide
} from "./stickMath";

/**
 * The two touch sticks: touch handling and drawing. The arithmetic is in `stickMath.ts`.
 *
 * A touch that begins in the left half of the screen drives the left stick, in the right
 * half the right stick (the left one moves and the right one aims unless the sides are
 * swapped). The touch zone is a layer under the HUD that covers the whole screen, notch and
 * rounded corners included: a touch that begins on a HUD control lands on the control
 * instead, and never starts a stick. Each stick follows its own finger by touch identifier
 * until that finger lifts, wherever it goes; a cancelled touch ends it like a lift, with
 * the cancel flag set.
 *
 * The drawing is a second layer above the HUD that takes no touches: the base appears
 * centred under the finger (or at the rest position with locked sticks), the knob follows
 * the finger up to the travel distance, and a faint ring marks each stick's rest position
 * while that stick is not held. Positions are written as direct style values.
 */

export type StickPhase = "start" | "move" | "end" | "cancel";

export interface StickEvent {
    readonly role: StickRole
    readonly side: StickSide
    readonly phase: StickPhase
    readonly reading: StickReading
    readonly geometry: StickGeometry
}

export interface StickSettings {
    /** `mb_joystick_size`, base diameter in CSS pixels */
    readonly size: number
    /** 0 to 1 */
    readonly opacity: number
    readonly leftColor: string
    readonly rightColor: string
    /** Share of the travel where the fire ring sits */
    readonly fireDistance: number
    readonly locked: boolean
    readonly swap: boolean
}

interface ActiveStick {
    readonly id: number
    readonly start: StickPoint
    current: StickPoint
}

interface StickView {
    readonly root: HTMLDivElement
    readonly base: HTMLDivElement
    readonly ring: HTMLDivElement
    readonly knob: HTMLDivElement
    readonly ghost: HTMLDivElement
}

const SIDES: readonly StickSide[] = ["left", "right"];

function makeDiv(className: string, parent: HTMLElement): HTMLDivElement {
    const element = document.createElement("div");
    element.className = className;
    parent.appendChild(element);
    return element;
}

class TouchSticksClass {
    private readonly _views = new Map<StickSide, StickView>();
    private readonly _active = new Map<StickSide, ActiveStick>();

    private _settings: StickSettings = {
        size: 120,
        opacity: 0.8,
        leftColor: "#ffffff",
        rightColor: "#ffffff",
        fireDistance: 0.5,
        locked: false,
        swap: false
    };

    private _geometry: StickGeometry = stickGeometry(120, 390);
    private _rests: Record<StickSide, StickPoint> = { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } };
    private _firing = false;

    /** Called for every stick event */
    onStick?: (event: StickEvent) => void;

    /**
     * Asked before a touch may start a stick; returning true keeps the touch for something
     * else (a tap on the emote wheel, placing a ping)
     */
    interceptTouch?: (x: number, y: number) => boolean;

    get geometry(): StickGeometry { return this._geometry; }
    get settings(): StickSettings { return this._settings; }
    get rests(): Readonly<Record<StickSide, StickPoint>> { return this._rests; }

    /** Whether the stick on a side is held, and from where */
    held(side: StickSide): { start: StickPoint, current: StickPoint } | undefined {
        const stick = this._active.get(side);
        return stick === undefined ? undefined : { start: stick.start, current: stick.current };
    }

    roleOf(side: StickSide): StickRole {
        return roleOfSide(side, this._settings.swap);
    }

    sideOf(role: StickRole): StickSide {
        return this.roleOf("left") === role ? "left" : "right";
    }

    private _initialized = false;

    init(zone: HTMLDivElement, view: HTMLDivElement): void {
        if (this._initialized) throw new Error("TouchSticks has already been initialized");
        this._initialized = true;

        for (const side of SIDES) {
            const ghost = makeDiv(`touch-stick-ghost touch-stick-${side}`, view);
            const root = makeDiv(`touch-stick touch-stick-${side}`, view);
            const base = makeDiv("touch-stick-base", root);
            const ring = makeDiv("touch-stick-ring", root);
            const knob = makeDiv("touch-stick-knob", root);
            root.style.display = "none";
            this._views.set(side, { root, base, ring, knob, ghost });
        }

        zone.addEventListener("touchstart", this._onTouchStart, { passive: false });
        // Chrome moves a touch that lands near a control onto that control ("touch adjustment"),
        // choosing among elements that respond to clicks. Responding to clicks makes the zone
        // one of those, and as it is under the finger it keeps the touch.
        zone.addEventListener("click", () => { /* nothing: see above */ });
        window.addEventListener("touchmove", this._onTouchMove, { passive: true });
        window.addEventListener("touchend", this._onTouchEnd, { passive: true });
        window.addEventListener("touchcancel", this._onTouchCancel, { passive: true });
        // the system took a touch that began on the zone (an edge gesture, a call): end the sticks
        zone.addEventListener("pointercancel", () => this.cancelAll());
        window.addEventListener("blur", () => this.cancelAll());
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState !== "visible") this.cancelAll();
        });

        this._applySettings();
    }

    configure(settings: Partial<StickSettings>): void {
        this._settings = { ...this._settings, ...settings };
        this._applySettings();
    }

    /** Rest positions in CSS pixels on the screen, by side (from the HUD layout) */
    setRests(rests: Record<StickSide, StickPoint>): void {
        this._rests = { left: { ...rests.left }, right: { ...rests.right } };
        this._applySettings();
    }

    /** Lights the aim stick's fire ring */
    setFiring(firing: boolean): void {
        if (firing === this._firing) return;
        this._firing = firing;
        const view = this._views.get(this.sideOf("aim"));
        view?.ring.classList.toggle("firing", firing);
    }

    /** Ends every held stick as cancelled (death, leaving the match, the page hidden) */
    cancelAll(): void {
        for (const side of SIDES) {
            if (this._active.has(side)) this._finish(side, "cancel");
        }
    }

    private _applySettings(): void {
        this._geometry = stickGeometry(this._settings.size, window.innerHeight);
        const { base, knob, travel } = this._geometry;
        const opacity = String(Math.min(Math.max(this._settings.opacity, 0.1), 1));

        for (const side of SIDES) {
            const view = this._views.get(side);
            if (view === undefined) continue;
            const color = side === "left" ? this._settings.leftColor : this._settings.rightColor;
            const isAim = this.roleOf(side) === "aim";

            view.root.style.width = `${base}px`;
            view.root.style.height = `${base}px`;
            view.root.style.opacity = opacity;
            view.base.style.borderColor = color;

            const ringSize = 2 * travel * this._settings.fireDistance;
            view.ring.style.display = isAim ? "block" : "none";
            view.ring.style.width = `${ringSize}px`;
            view.ring.style.height = `${ringSize}px`;
            view.ring.style.left = `${(base - ringSize) / 2}px`;
            view.ring.style.top = `${(base - ringSize) / 2}px`;
            view.ring.style.borderColor = color;

            view.knob.style.width = `${knob}px`;
            view.knob.style.height = `${knob}px`;
            view.knob.style.left = `${(base - knob) / 2}px`;
            view.knob.style.top = `${(base - knob) / 2}px`;
            view.knob.style.backgroundColor = color;

            const rest = this._rests[side];
            view.ghost.style.width = `${base}px`;
            view.ghost.style.height = `${base}px`;
            view.ghost.style.borderColor = color;
            view.ghost.style.transform = `translate3d(${rest.x - base / 2}px, ${rest.y - base / 2}px, 0)`;
            view.ghost.classList.toggle("locked", this._settings.locked);
            view.ghost.style.opacity = this._active.has(side) ? "0" : this._ghostOpacity();

            const active = this._active.get(side);
            if (active !== undefined) this._draw(side, active);
        }
    }

    /** The rest-position rings are faint; with locked sticks they are where the sticks are, so stronger */
    private _ghostOpacity(): string {
        const opacity = Math.min(Math.max(this._settings.opacity, 0.1), 1);
        return String(opacity * (this._settings.locked ? 0.6 : 0.3));
    }

    private _draw(side: StickSide, stick: ActiveStick): void {
        const view = this._views.get(side);
        if (view === undefined) return;
        const { base, travel } = this._geometry;
        const reading = readStick(stick.start, stick.current, travel);
        view.root.style.transform = `translate3d(${stick.start.x - base / 2}px, ${stick.start.y - base / 2}px, 0)`;
        view.knob.style.transform = `translate3d(${reading.knob.x}px, ${reading.knob.y}px, 0)`;
    }

    private _emit(side: StickSide, phase: StickPhase, stick: ActiveStick): void {
        const reading = readStick(stick.start, stick.current, this._geometry.travel);
        this.onStick?.({ role: this.roleOf(side), side, phase, reading, geometry: this._geometry });
    }

    private _sideOfId(id: number): StickSide | undefined {
        for (const [side, stick] of this._active) {
            if (stick.id === id) return side;
        }
        return undefined;
    }

    private readonly _onTouchStart = (event: TouchEvent): void => {
        // the zone takes every touch it receives: no scrolling, no emulated mouse events
        if (event.cancelable) event.preventDefault();

        for (const touch of Array.from(event.changedTouches)) {
            const point = { x: touch.clientX, y: touch.clientY };
            if (this.interceptTouch?.(point.x, point.y) === true) continue;

            const side = sideOfTouch(point.x, window.innerWidth);
            if (this._active.has(side)) continue; // one finger per stick; others do not disturb it

            let start = point;
            if (this._settings.locked) {
                const rest = this._rests[side];
                if (!lockedStartAllowed(point, rest, this._geometry.base)) continue;
                start = { ...rest };
            }

            const stick: ActiveStick = { id: touch.identifier, start, current: point };
            this._active.set(side, stick);

            const view = this._views.get(side);
            if (view !== undefined) {
                view.root.style.display = "block";
                view.ghost.style.opacity = "0";
            }
            this._draw(side, stick);
            this._emit(side, "start", stick);
        }
    };

    private readonly _onTouchMove = (event: TouchEvent): void => {
        for (const touch of Array.from(event.changedTouches)) {
            const side = this._sideOfId(touch.identifier);
            if (side === undefined) continue;
            // biome-ignore lint/style/noNonNullAssertion: the side was found in the map just above
            const stick = this._active.get(side)!;
            stick.current = { x: touch.clientX, y: touch.clientY };
            this._draw(side, stick);
            this._emit(side, "move", stick);
        }
    };

    private readonly _onTouchEnd = (event: TouchEvent): void => {
        for (const touch of Array.from(event.changedTouches)) {
            const side = this._sideOfId(touch.identifier);
            if (side === undefined) continue;
            // biome-ignore lint/style/noNonNullAssertion: the side was found in the map just above
            this._active.get(side)!.current = { x: touch.clientX, y: touch.clientY };
            this._finish(side, "end");
        }
    };

    private readonly _onTouchCancel = (event: TouchEvent): void => {
        for (const touch of Array.from(event.changedTouches)) {
            const side = this._sideOfId(touch.identifier);
            if (side !== undefined) this._finish(side, "cancel");
        }
    };

    private _finish(side: StickSide, phase: "end" | "cancel"): void {
        const stick = this._active.get(side);
        if (stick === undefined) return;
        this._active.delete(side);
        const view = this._views.get(side);
        if (view !== undefined) {
            view.root.style.display = "none";
            view.ghost.style.opacity = this._ghostOpacity();
        }
        if (this.roleOf(side) === "aim") this.setFiring(false);
        this._emit(side, phase, stick);
    }
}

export const TouchSticks = new TouchSticksClass();
