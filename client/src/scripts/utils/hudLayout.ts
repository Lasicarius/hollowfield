/**
 * The in-game HUD on a phone, as data.
 *
 * Every element of the phone HUD is one row of `PHONE_HUD`: the corner (or edge centre) of
 * the HUD box it hangs from, its offsets and its size, in design pixels. `resolveHud` turns
 * the table into rectangles for one screen: the viewport, its safe-area insets, the
 * player's HUD-size setting and the left-handed (swap sides) setting. The page applies the
 * rectangles as inline styles (`utils/touchHud.ts`); the tests call the same function
 * without a browser. Nothing here touches the DOM.
 *
 * The design is drawn for a HUD box of 750 x 357 (an 844 x 390 phone minus its insets)
 * and scaled by the viewport height, so it keeps its proportions from a phone browser
 * with its bars shown (about 270 px tall) up to a tablet. The sticks are not part of the
 * scaled box: only their rest positions come from here.
 */

export type Anchor = "top-left" | "top-center" | "top-right" | "bottom-left" | "bottom-center" | "bottom-right";

/** How the element is drawn, which is also where it takes touches (browsers hit-test rounded corners). */
export type Shape = "rect" | "round" | "pill";

export interface HudItem {
    /** Key of the element; the page maps it to a DOM element */
    readonly id: string
    readonly anchor: Anchor
    /**
     * Horizontal offset in design pixels. From the left edge for left anchors, from the right
     * edge for right anchors (to the element's right side), from the centre line for centre
     * anchors (to the element's centre).
     */
    readonly x: number
    /** Vertical offset in design pixels, from the top or the bottom edge */
    readonly y: number
    readonly w: number
    readonly h: number
    /** When true, `x` and `y` place the element's centre instead of its near edges */
    readonly centred?: boolean
    /** Takes touches (everything else in the phone HUD lets them through to the sticks) */
    readonly touch: boolean
    readonly shape?: Shape
    /** Changes sides with the left-handed setting (the two thumb clusters) */
    readonly mirror?: boolean
}

export interface Rect {
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
}

export interface Point {
    readonly x: number
    readonly y: number
}

export interface Insets {
    readonly top: number
    readonly right: number
    readonly bottom: number
    readonly left: number
}

/** The HUD box the design is drawn for, in design pixels */
export const DESIGN_BOX = Object.freeze({ width: 750, height: 357 });

/** Viewport height at which the design is drawn at scale 1 */
export const DESIGN_VIEWPORT_HEIGHT = 390;

export const HUD_SCALE_LIMITS = Object.freeze({ min: 0.68, max: 1.3 });
export const HUD_SIZE_LIMITS = Object.freeze({ min: 0.8, max: 1.2, default: 1 });

/** Smallest distance kept from each screen edge, whatever the safe-area insets say */
export const MIN_INSET = 12;

/** Radius around each stick's rest position, in design pixels, where nothing takes touches */
export const THUMB_RADIUS = 70;

const GAP = 4;
const SLOT = { w: 54, h: 46 } as const;
const WEAPON = { w: 60, h: 46 } as const;
const ROUND = 44;
const ROUND_GAP = 8;
const SCOPE = 44;
/** Scope definitions; the scopes row is laid out for all of them at once */
export const SCOPE_COUNT = 5;
const SCOPES_WIDTH = SCOPE_COUNT * SCOPE + (SCOPE_COUNT - 1) * GAP;
const CLUSTER_TOP = 116;
const HEALTH = { w: 220, h: 22 } as const;
const ICON = 22;
const ICON_GAP = 2;
const ICON_ROW = 3 * ICON + 2 * ICON_GAP;
const CHIP = 26;

/**
 * Sizes inside the rows of the table (a scope button, a small icon, a status chip). The page
 * writes them as custom properties on #game-ui (`--hud-scope` and so on) once, and the
 * stylesheet sizes the rows' children from them, so the children follow the table.
 */
export const HUD_PARTS = Object.freeze({ scope: SCOPE, scopeGap: GAP, icon: ICON, iconGap: ICON_GAP, chip: CHIP });

export const STICK_REST = Object.freeze({ x: 84, y: 76 });

/** The phone HUD, in design pixels; see the table in the module comment above */
export const PHONE_HUD: readonly HudItem[] = Object.freeze([
    // top left: minimap, then the team panel beside it
    { id: "minimap", anchor: "top-left", x: 0, y: 0, w: 104, h: 104, touch: true },
    { id: "team", anchor: "top-left", x: 112, y: 0, w: 88, h: 4 * 22, touch: false },

    // top centre: gas timer, players alive, kills; scopes under them
    { id: "status", anchor: "top-center", x: 0, y: 0, w: 200, h: CHIP, touch: false },
    { id: "scopes", anchor: "top-center", x: 0, y: CHIP + 6, w: SCOPES_WIDTH, h: SCOPE, touch: true },

    // top right: ping, emote, menu (menu in the corner), the kill feed under them
    { id: "ping", anchor: "top-right", x: 2 * (ROUND + ROUND_GAP), y: 0, w: ROUND, h: ROUND, touch: true, shape: "round" },
    { id: "emote", anchor: "top-right", x: ROUND + ROUND_GAP, y: 0, w: ROUND, h: ROUND, touch: true, shape: "round" },
    { id: "menu", anchor: "top-right", x: 0, y: 0, w: ROUND, h: ROUND, touch: true, shape: "round" },
    { id: "killfeed", anchor: "top-right", x: 0, y: 52, w: 280, h: 52, touch: false },

    // left cluster: consumables in a 2 x 2 grid, a fifth slot beside it when owned
    { id: "gauze", anchor: "top-left", x: 0, y: CLUSTER_TOP, ...SLOT, touch: true, mirror: true },
    { id: "medikit", anchor: "top-left", x: SLOT.w + GAP, y: CLUSTER_TOP, ...SLOT, touch: true, mirror: true },
    { id: "cola", anchor: "top-left", x: 0, y: CLUSTER_TOP + SLOT.h + GAP, ...SLOT, touch: true, mirror: true },
    { id: "tablets", anchor: "top-left", x: SLOT.w + GAP, y: CLUSTER_TOP + SLOT.h + GAP, ...SLOT, touch: true, mirror: true },
    { id: "vaccine_syringe", anchor: "top-left", x: 116, y: CLUSTER_TOP, ...SLOT, touch: true, mirror: true },

    // right cluster: weapons in a 2 x 2 grid (guns above, melee and throwable below), C4 beside it
    { id: "weapon1", anchor: "top-right", x: WEAPON.w + GAP, y: CLUSTER_TOP, ...WEAPON, touch: true, mirror: true },
    { id: "weapon2", anchor: "top-right", x: 0, y: CLUSTER_TOP, ...WEAPON, touch: true, mirror: true },
    { id: "weapon3", anchor: "top-right", x: WEAPON.w + GAP, y: CLUSTER_TOP + WEAPON.h + GAP, ...WEAPON, touch: true, mirror: true },
    { id: "weapon4", anchor: "top-right", x: 0, y: CLUSTER_TOP + WEAPON.h + GAP, ...WEAPON, touch: true, mirror: true },
    { id: "c4", anchor: "top-right", x: 132, y: 140, w: 48, h: 48, touch: true, mirror: true },

    // inner side of the right thumb: reload, and above it the interact pill
    { id: "reload", anchor: "bottom-right", x: 186, y: 62, w: 56, h: 56, centred: true, touch: true, shape: "round", mirror: true },
    { id: "interact", anchor: "bottom-right", x: 200, y: 132, w: 112, h: 48, centred: true, touch: true, shape: "pill", mirror: true },

    // bottom centre: health and adrenaline, armour and backpack above its left end, perks above its right end
    { id: "health", anchor: "bottom-center", x: 0, y: 0, ...HEALTH, touch: false },
    { id: "armour", anchor: "bottom-center", x: -(HEALTH.w - ICON_ROW) / 2, y: HEALTH.h + 4, w: ICON_ROW, h: ICON, touch: false },
    { id: "perks", anchor: "bottom-center", x: (HEALTH.w - ICON_ROW) / 2, y: HEALTH.h + 4, w: ICON_ROW, h: ICON, touch: false }
] satisfies HudItem[]);

/**
 * While spectating, the controls of play step back (`HIDDEN_WHILE_SPECTATING`) and the
 * spectate bar takes the bottom centre, above the armour row: the row of spectate buttons
 * (5 of 44 with gaps of 4 and a padding of 4), and above it the watched player's name with
 * the button that hides the row.
 */
const SPECTATE_BUTTONS = 5;
const SPECTATE_CONTROLS = { w: SPECTATE_BUTTONS * ROUND + (SPECTATE_BUTTONS + 1) * GAP, h: ROUND + 2 * GAP } as const;
const SPECTATE_BOTTOM = HEALTH.h + 4 + ICON + 10;
export const SPECTATING_HUD: readonly HudItem[] = Object.freeze([
    { id: "spectateControls", anchor: "bottom-center", x: 0, y: SPECTATE_BOTTOM, ...SPECTATE_CONTROLS, touch: true },
    { id: "spectate", anchor: "bottom-center", x: 0, y: SPECTATE_BOTTOM + SPECTATE_CONTROLS.h + GAP, w: 240, h: ROUND, touch: true }
] satisfies HudItem[]);

/** Rows of `PHONE_HUD` not shown while spectating */
export const HIDDEN_WHILE_SPECTATING: readonly string[] = Object.freeze(["scopes", "ping", "emote", "menu", "c4", "reload", "interact"]);

/**
 * The smallest HUD box, in design pixels, that the table fits without breaking its own rules.
 * Height: the clusters end 212 down (116 + 2 x 46 + 4); under them each thumb circle
 * (70) around a rest position 76 up from the bottom: 212 + 70 + 76.
 * Width: the scopes row, centred, clear of the minimap (104 + 4) and of the round buttons
 * (3 x 44 + 2 x 8 + 4): 2 x 152 + the row.
 */
export const MIN_DESIGN_BOX = Object.freeze({
    width: 2 * (3 * ROUND + 2 * ROUND_GAP + GAP) + SCOPES_WIDTH,
    height: CLUSTER_TOP + 2 * SLOT.h + GAP + THUMB_RADIUS + STICK_REST.y
});

export interface HudInput {
    readonly width: number
    readonly height: number
    /** Safe-area insets in CSS pixels; each is raised to at least `MIN_INSET` */
    readonly insets: Insets
    /** The player's HUD size, 0.8 to 1.2 */
    readonly hudSize?: number
    /** Left-handed: the two thumb clusters and the sticks change sides */
    readonly swap?: boolean
}

export interface HudLayout {
    /** Design pixels to CSS pixels */
    readonly scale: number
    /** The HUD box on the screen, in CSS pixels */
    readonly box: Rect
    /** The HUD box in design pixels (its size after the scale is divided out) */
    readonly design: { readonly width: number, readonly height: number }
    /** Every element, in design pixels from the top left corner of the HUD box */
    readonly rects: Readonly<Record<string, Rect>>
    /** The spectate bar (`SPECTATING_HUD`), in design pixels */
    readonly spectating: Readonly<Record<string, Rect>>
    /** Stick rest positions in design pixels, by side of the screen */
    readonly restsDesign: { readonly left: Point, readonly right: Point }
    /** Stick rest positions in CSS pixels on the screen */
    readonly rests: { readonly left: Point, readonly right: Point }
}

export function clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max);
}

/**
 * Design pixels to CSS pixels: the viewport height over 390, kept within 0.68 to 1.3, times
 * the player's HUD size; but never so large that the box gets smaller than `MIN_DESIGN_BOX`.
 */
export function hudScale(viewportHeight: number, boxWidth: number, boxHeight: number, hudSize = 1): number {
    const size = clamp(Number.isFinite(hudSize) ? hudSize : 1, HUD_SIZE_LIMITS.min, HUD_SIZE_LIMITS.max);
    const wanted = clamp(viewportHeight / DESIGN_VIEWPORT_HEIGHT, HUD_SCALE_LIMITS.min, HUD_SCALE_LIMITS.max) * size;
    return Math.max(0.1, Math.min(wanted, boxWidth / MIN_DESIGN_BOX.width, boxHeight / MIN_DESIGN_BOX.height));
}

function mirrorAnchor(anchor: Anchor): Anchor {
    switch (anchor) {
        case "top-left": return "top-right";
        case "top-right": return "top-left";
        case "bottom-left": return "bottom-right";
        case "bottom-right": return "bottom-left";
        default: return anchor;
    }
}

/** One table row in design pixels inside a box of `width` x `height` */
export function placeItem(item: HudItem, width: number, height: number, swap = false): Rect {
    const mirrored = swap && item.mirror === true;
    const anchor = mirrored ? mirrorAnchor(item.anchor) : item.anchor;
    const x = mirrored && anchor.endsWith("center") ? -item.x : item.x;
    const centred = item.centred === true;

    let left: number;
    if (anchor.endsWith("left")) {
        left = centred ? x - item.w / 2 : x;
    } else if (anchor.endsWith("right")) {
        left = centred ? width - x - item.w / 2 : width - x - item.w;
    } else {
        left = width / 2 + x - item.w / 2;
    }

    let top: number;
    if (anchor.startsWith("top")) {
        top = centred ? item.y - item.h / 2 : item.y;
    } else {
        top = centred ? height - item.y - item.h / 2 : height - item.y - item.h;
    }

    return { x: left, y: top, w: item.w, h: item.h };
}

export function resolveHud(input: HudInput, table: readonly HudItem[] = PHONE_HUD): HudLayout {
    const insets: Insets = {
        top: Math.max(input.insets.top, MIN_INSET),
        right: Math.max(input.insets.right, MIN_INSET),
        bottom: Math.max(input.insets.bottom, MIN_INSET),
        left: Math.max(input.insets.left, MIN_INSET)
    };
    const boxWidth = Math.max(1, input.width - insets.left - insets.right);
    const boxHeight = Math.max(1, input.height - insets.top - insets.bottom);
    const scale = hudScale(input.height, boxWidth, boxHeight, input.hudSize);
    const width = boxWidth / scale;
    const height = boxHeight / scale;
    const swap = input.swap === true;

    const rects: Record<string, Rect> = {};
    for (const item of table) {
        rects[item.id] = placeItem(item, width, height, swap);
    }

    const spectating: Record<string, Rect> = {};
    for (const item of SPECTATING_HUD) {
        spectating[item.id] = placeItem(item, width, height, swap);
    }

    const restsDesign = {
        left: { x: STICK_REST.x, y: height - STICK_REST.y },
        right: { x: width - STICK_REST.x, y: height - STICK_REST.y }
    };
    const toScreen = (p: Point): Point => ({ x: insets.left + p.x * scale, y: insets.top + p.y * scale });

    return {
        scale,
        box: { x: insets.left, y: insets.top, w: boxWidth, h: boxHeight },
        design: { width, height },
        rects,
        spectating,
        restsDesign,
        rests: { left: toScreen(restsDesign.left), right: toScreen(restsDesign.right) }
    };
}

// ---- geometry used by the checks (and by anyone placing more elements) ----

/** An element's rectangle on the screen, in CSS pixels */
export function toScreenRect(layout: HudLayout, rect: Rect): Rect {
    const { box, scale } = layout;
    return { x: box.x + rect.x * scale, y: box.y + rect.y * scale, w: rect.w * scale, h: rect.h * scale };
}

/** Whether a rectangle and a circle share any point */
export function rectTouchesCircle(rect: Rect, centre: Point, radius: number): boolean {
    return distanceToShape(centre, rect) <= radius;
}

/**
 * The rows of the table that take touches and lie, even in part, under a circle on the
 * screen (CSS pixels): what an open emote or ping wheel covers.
 */
export function touchItemsUnder(layout: HudLayout, centre: Point, radius: number, table: readonly HudItem[] = PHONE_HUD): string[] {
    const ids: string[] = [];
    for (const item of table) {
        const rect = layout.rects[item.id];
        if (item.touch && rect !== undefined && rectTouchesCircle(toScreenRect(layout, rect), centre, radius)) ids.push(item.id);
    }
    return ids;
}

export function rectsOverlap(a: Rect, b: Rect): boolean {
    return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** Distance from a point to the touch area of an element drawn as `shape` in `rect` (0 inside) */
export function distanceToShape(point: Point, rect: Rect, shape: Shape = "rect"): number {
    // a rounded rectangle: the rectangle shrunk by the corner radius, then grown by it again
    const radius = shape === "round" || shape === "pill" ? Math.min(rect.w, rect.h) / 2 : 0;
    const innerLeft = rect.x + radius;
    const innerRight = rect.x + rect.w - radius;
    const innerTop = rect.y + radius;
    const innerBottom = rect.y + rect.h - radius;
    const dx = Math.max(innerLeft - point.x, 0, point.x - innerRight);
    const dy = Math.max(innerTop - point.y, 0, point.y - innerBottom);
    return Math.max(0, Math.hypot(dx, dy) - radius);
}
