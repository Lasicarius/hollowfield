import { HUD_PARTS, HUD_SIZE_LIMITS, PHONE_HUD, resolveHud, SPECTATING_HUD, THUMB_RADIUS, touchItemsUnder, type HudLayout, type Insets, type Point, type Rect } from "./hudLayout";
import { TouchSticks } from "./touchSticks";

/**
 * Puts the phone HUD on the screen: resolves the layout table (`hudLayout.ts`) for the
 * current viewport, safe-area insets, HUD size and left-handed setting, scales `#game-ui`
 * to the result and writes every element's rectangle as inline left, top, width and height.
 * The stylesheet (`scss/pages/client/touch.scss`) does the rest: positioning context, what
 * takes touches, what is hidden on phones.
 *
 * It recomputes on resize, on orientation change and when the browser's bars show or hide.
 * Only used with touch controls.
 */

export type HapticKind = "tap" | "select";

/** Announces a press for whatever turns it into a vibration; nothing here vibrates. */
export function dispatchHaptic(kind: HapticKind): void {
    document.dispatchEvent(new CustomEvent("game:haptic", { detail: { kind } }));
}

/**
 * Press feedback for a HUD control: a class while the finger is down (the stylesheet scales
 * and brightens it, without moving anything) and a haptic announcement.
 */
export function bindPress(element: HTMLElement, kind: HapticKind = "tap"): void {
    const release = (): void => element.classList.remove("pressed");
    // in the capture phase: some slots stop the event's propagation in their own handler
    element.addEventListener("pointerdown", () => {
        element.classList.add("pressed");
        dispatchHaptic(kind);
    }, { passive: true, capture: true });
    element.addEventListener("pointerup", release, { passive: true });
    element.addEventListener("pointercancel", release, { passive: true });
    element.addEventListener("pointerleave", release, { passive: true });
}

export const HOLD_TO_DROP_MS = 700;

let holdRingTemplate: SVGSVGElement | undefined;

/** The ring that fills around a slot while it is held */
function holdRing(): SVGSVGElement {
    if (holdRingTemplate === undefined) {
        const ns = "http://www.w3.org/2000/svg";
        const svg = document.createElementNS(ns, "svg");
        svg.setAttribute("class", "hold-ring");
        svg.setAttribute("viewBox", "0 0 100 100");
        svg.setAttribute("preserveAspectRatio", "none");
        const rect = document.createElementNS(ns, "rect");
        rect.setAttribute("x", "2");
        rect.setAttribute("y", "2");
        rect.setAttribute("width", "96");
        rect.setAttribute("height", "96");
        rect.setAttribute("rx", "10");
        rect.setAttribute("pathLength", "100");
        svg.appendChild(rect);
        holdRingTemplate = svg;
    }
    return holdRingTemplate.cloneNode(true) as SVGSVGElement;
}

/** Whether a point on the screen lies inside a rectangle from `getBoundingClientRect` */
function inside(box: DOMRect, x: number, y: number): boolean {
    return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
}

/**
 * A tap on a HUD control: `onTap` runs when the finger that pressed the control lifts on it.
 * A touch stays with the element it began on wherever the finger goes, so a finger that
 * slides off the control and lifts elsewhere does nothing.
 */
export function bindTap(element: HTMLElement, onTap: (event: PointerEvent) => void): void {
    let pointerId: number | undefined;
    element.addEventListener("pointerdown", event => {
        pointerId = event.button === 0 ? event.pointerId : undefined;
    });
    element.addEventListener("pointercancel", () => { pointerId = undefined; });
    element.addEventListener("pointerup", event => {
        if (event.pointerId !== pointerId) return;
        pointerId = undefined;
        if (inside(element.getBoundingClientRect(), event.clientX, event.clientY)) onTap(event);
    });
}

/**
 * Starts a hold on a slot: a ring fills around it and `onComplete` runs after `ms` unless
 * the finger lifts, slides off the slot or is cancelled first, in which case `onTap` runs
 * (for a lift) or nothing does (slide-off, cancel). Without `onComplete` there is no ring
 * and no time limit: a tap that a slide-off cancels. Returns a function that cancels it.
 */
export function startHold(
    element: HTMLElement,
    event: PointerEvent,
    { ms = HOLD_TO_DROP_MS, onComplete, onTap }: { ms?: number, onComplete?: () => void, onTap?: () => void }
): () => void {
    let ring: SVGSVGElement | undefined;
    if (onComplete !== undefined) {
        ring = holdRing();
        const rect = ring.querySelector("rect");
        if (rect !== null) rect.style.animationDuration = `${ms}ms`;
        element.appendChild(ring);
    }
    const pointerId = event.pointerId;
    // read once: the slot does not move while it is held
    const box = element.getBoundingClientRect();

    let done = false;
    const finish = (): void => {
        if (done) return;
        done = true;
        if (timer !== undefined) window.clearTimeout(timer);
        ring?.remove();
        element.removeEventListener("pointerup", onUp);
        element.removeEventListener("pointercancel", onCancel);
        element.removeEventListener("pointermove", onMove);
        element.removeEventListener("pointerleave", onCancel);
    };
    const onUp = (e: PointerEvent): void => {
        if (e.pointerId !== pointerId) return;
        finish();
        onTap?.();
    };
    const onCancel = (e: PointerEvent): void => {
        if (e.pointerId === pointerId) finish();
    };
    // a touch is captured by the element it began on, so sliding off is checked by position
    const onMove = (e: PointerEvent): void => {
        if (e.pointerId === pointerId && !inside(box, e.clientX, e.clientY)) finish();
    };
    const timer = onComplete === undefined
        ? undefined
        : window.setTimeout(() => {
            if (done) return;
            finish();
            onComplete();
        }, ms);

    element.addEventListener("pointerup", onUp);
    element.addEventListener("pointercancel", onCancel);
    element.addEventListener("pointermove", onMove);
    element.addEventListener("pointerleave", onCancel);
    return finish;
}

type Placer = (rect: Rect) => void;

function place(element: HTMLElement, rect: Rect): void {
    const style = element.style;
    style.setProperty("left", `${rect.x}px`, "important");
    style.setProperty("top", `${rect.y}px`, "important");
    style.setProperty("width", `${rect.w}px`, "important");
    style.setProperty("height", `${rect.h}px`, "important");
}

class TouchHudClass {
    private _layout?: HudLayout;
    private _gameUi?: HTMLElement;
    private _probe?: HTMLDivElement;
    private readonly _placers = new Map<string, Placer>();
    /** The element of each row of the table that takes touches */
    private readonly _controls = new Map<string, HTMLElement>();
    private readonly _covered = new Set<HTMLElement>();
    private _hudSize: number = HUD_SIZE_LIMITS.default;
    private _swap = false;
    private _frame?: number;

    /** Runs after every new layout (the minimap follows its border) */
    onLayout?: () => void;

    get layout(): HudLayout | undefined { return this._layout; }

    /** Design pixels to CSS pixels */
    get scale(): number { return this._layout?.scale ?? 1; }

    get active(): boolean { return this._gameUi !== undefined; }

    init(gameUi: HTMLElement): void {
        if (this._gameUi !== undefined) throw new Error("TouchHud has already been initialized");
        this._gameUi = gameUi;

        // reads the stylesheet's inset variables: the safe area, never under 12 px
        const probe = this._probe = document.createElement("div");
        probe.id = "touch-inset-probe";
        document.body.appendChild(probe);

        const byId = (id: string): HTMLElement | null => document.getElementById(id);
        const simple: Record<string, string> = {
            minimap: "minimap-border",
            team: "team-container",
            status: "touch-status",
            scopes: "scopes-container",
            ping: "btn-toggle-ping",
            emote: "btn-emotes",
            menu: "btn-game-menu",
            killfeed: "kill-feed",
            c4: "c4-detonate-btn",
            reload: "touch-reload",
            interact: "interact-message",
            armour: "equipment-container",
            perks: "perk-container"
        };
        for (const item of PHONE_HUD) {
            let id = simple[item.id];
            if (id === undefined && item.id.startsWith("weapon")) id = `weapon-slot-${item.id.slice(6)}`;
            if (id === undefined && item.id !== "health") id = `${item.id}-slot`;
            if (id === undefined) continue;
            const element = byId(id);
            if (element === null) continue;
            this._placers.set(item.id, rect => place(element, rect));
            if (item.touch) this._controls.set(item.id, element);
        }

        // sizes inside the rows, from the table (set once: they do not change with the screen)
        const parts = gameUi.style;
        parts.setProperty("--hud-scope", `${HUD_PARTS.scope}px`);
        parts.setProperty("--hud-scope-gap", `${HUD_PARTS.scopeGap}px`);
        parts.setProperty("--hud-icon", `${HUD_PARTS.icon}px`);
        parts.setProperty("--hud-icon-gap", `${HUD_PARTS.iconGap}px`);
        parts.setProperty("--hud-chip", `${HUD_PARTS.chip}px`);

        // the spectate bar
        const spectating: Record<string, string> = { spectateControls: "spectating-container", spectate: "spectating-msg" };
        for (const item of SPECTATING_HUD) {
            const element = byId(spectating[item.id]);
            if (element !== null) this._placers.set(`spectating:${item.id}`, rect => place(element, rect));
        }

        // health on the bottom 16 pixels of its row, adrenaline as a strip above it
        const health = byId("health-bar-container");
        const adrenaline = byId("adrenaline-bar-container");
        this._placers.set("health", rect => {
            if (health !== null) place(health, { x: rect.x, y: rect.y + 6, w: rect.w, h: rect.h - 6 });
            if (adrenaline !== null) place(adrenaline, { x: rect.x, y: rect.y, w: rect.w, h: 4 });
        });

        // behind the end screen the HUD steps back (touch.scss): follow the overlay's display
        const gameOver = byId("game-over-overlay");
        if (gameOver !== null) {
            const sync = (): void => {
                document.documentElement.classList.toggle("touch-game-over", gameOver.style.display !== "none");
            };
            new MutationObserver(sync).observe(gameOver, { attributes: true, attributeFilter: ["style"] });
            sync();
        }

        const schedule = (): void => this.schedule();
        window.addEventListener("resize", schedule);
        window.addEventListener("orientationchange", schedule);
        window.visualViewport?.addEventListener("resize", schedule);

        // The safe area can change with no resize event at all: a web view inside an app gets
        // its insets only after the page has loaded, and a phone turned from one side to the
        // other keeps its size. The probe's border box is the four insets, so it changes with them.
        if (typeof ResizeObserver !== "undefined") {
            new ResizeObserver(schedule).observe(probe, { box: "border-box" });
        }

        this.update();
    }

    setOptions({ hudSize, swap }: { hudSize?: number, swap?: boolean }): void {
        if (hudSize !== undefined) this._hudSize = hudSize;
        if (swap !== undefined) this._swap = swap;
        this.update();
    }

    /** Recomputes on the next frame (several resize events often come together) */
    schedule(): void {
        if (this._frame !== undefined) return;
        this._frame = window.requestAnimationFrame(() => {
            this._frame = undefined;
            this.update();
        });
    }

    readInsets(): Insets {
        const probe = this._probe;
        if (probe === undefined) return { top: 0, right: 0, bottom: 0, left: 0 };
        const style = getComputedStyle(probe);
        const read = (value: string): number => {
            const number = Number.parseFloat(value);
            return Number.isFinite(number) ? number : 0;
        };
        return {
            top: read(style.paddingTop),
            right: read(style.paddingRight),
            bottom: read(style.paddingBottom),
            left: read(style.paddingLeft)
        };
    }

    update(): void {
        const gameUi = this._gameUi;
        if (gameUi === undefined) return;

        const layout = this._layout = resolveHud({
            width: window.innerWidth,
            height: window.innerHeight,
            insets: this.readInsets(),
            hudSize: this._hudSize,
            swap: this._swap
        });

        const style = gameUi.style;
        style.setProperty("left", `${layout.box.x}px`, "important");
        style.setProperty("top", `${layout.box.y}px`, "important");
        style.setProperty("width", `${layout.design.width}px`, "important");
        style.setProperty("height", `${layout.design.height}px`, "important");
        style.setProperty("transform", `scale(${layout.scale})`, "important");
        document.documentElement.classList.toggle("touch-swapped", this._swap);

        for (const [id, placer] of this._placers) {
            const rect = id.startsWith("spectating:") ? layout.spectating[id.slice(11)] : layout.rects[id];
            if (rect !== undefined) placer(rect);
        }
        // the scale, for the stylesheet's floor on text sizes (set per layout, never per frame)
        style.setProperty("--hud-scale", String(layout.scale));

        TouchSticks.setRests(layout.rests, THUMB_RADIUS * layout.scale);
        this.onLayout?.();
    }

    /** While spectating the controls of play step back and the spectate bar shows (touch.scss) */
    setSpectating(spectating: boolean): void {
        document.documentElement.classList.toggle("touch-spectating", spectating);
    }

    /**
     * An emote or ping wheel opened over the HUD (a circle on the screen in CSS pixels): every
     * control under it steps back, hidden and taking no touches, so a touch anywhere on the
     * wheel reaches the wheel. `uncover` brings them back.
     */
    cover(centre: Point, radius: number): void {
        this.uncover();
        const layout = this._layout;
        if (layout === undefined) return;
        for (const id of touchItemsUnder(layout, centre, radius)) {
            const element = this._controls.get(id);
            if (element === undefined) continue;
            element.classList.add("under-wheel");
            this._covered.add(element);
        }
    }

    uncover(): void {
        for (const element of this._covered) element.classList.remove("under-wheel");
        this._covered.clear();
    }

    /** A point on the screen in the HUD box's design pixels */
    toDesign(x: number, y: number): { x: number, y: number } {
        const layout = this._layout;
        if (layout === undefined) return { x, y };
        return { x: (x - layout.box.x) / layout.scale, y: (y - layout.box.y) / layout.scale };
    }
}

export const TouchHud = new TouchHudClass();
