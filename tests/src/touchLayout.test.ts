// Phone-only layout rules of the client.
// Run with `bun test src/touchLayout.test.ts` from tests/.
//
// The in-game HUD on a phone is one table of rectangles (client/src/scripts/utils/hudLayout.ts)
// resolved for a viewport, its safe-area insets, a HUD size and the left-handed setting.
// The checks below resolve it for the phone sizes the client is looked at with and check
// that nothing that takes touches overlaps, leaves the HUD box, is smaller than 44 design
// pixels, or reaches into the circle around either stick's rest position. The rest of the
// file checks phone rules of the compiled stylesheet.
import { describe, expect, test } from "@jest/globals";
import { readFileSync } from "node:fs";
import path from "node:path";
import postcss from "postcss";
import * as sass from "sass";
import {
    distanceToShape,
    HIDDEN_WHILE_SPECTATING,
    HUD_PARTS,
    MIN_DESIGN_BOX,
    PHONE_HUD,
    rectsOverlap,
    resolveHud,
    SPECTATING_HUD,
    THUMB_RADIUS,
    toScreenRect,
    touchItemsUnder,
    type HudLayout,
    type Insets
} from "../../client/src/scripts/utils/hudLayout";
import { restingRingDiameter, STICK_LIMITS, stickBaseSize } from "../../client/src/scripts/utils/stickMath";

const clientDir = path.join(__dirname, "../../client");
const css = sass.compile(path.join(clientDir, "src/scss/pages/client.scss"), { style: "expanded" }).css;

interface Viewport {
    readonly width: number
    readonly height: number
    /** safe-area insets in CSS px (the notch side and the home indicator) */
    readonly safe?: { readonly top?: number, readonly right?: number, readonly bottom?: number, readonly left?: number }
}

interface Decl { readonly selectors: readonly string[], readonly media: readonly string[], readonly prop: string, readonly value: string, readonly important: boolean }

const decls: Decl[] = [];
postcss.parse(css).walkDecls(decl => {
    const rule = decl.parent;
    if (rule?.type !== "rule") return;
    const media: string[] = [];
    let inKeyframes = false;
    for (let p = rule.parent; p && p.type !== "root"; p = p.parent) {
        if (p.type === "atrule") {
            const at = p as postcss.AtRule;
            if (at.name.endsWith("keyframes")) inKeyframes = true;
            if (at.name === "media") media.push(at.params);
        }
    }
    if (inKeyframes) return;
    decls.push({
        selectors: (rule as postcss.Rule).selectors.map(s => s.replace(/\s+/g, " ").trim()),
        media,
        prop: decl.prop,
        value: decl.value,
        important: decl.important
    });
});

/** A phone: coarse pointer, screen, landscape unless taller than wide. */
function mediaMatches(query: string, vp: Viewport): boolean {
    return query.split(",").some(part => {
        const q = part.trim();
        if (/^not\b/.test(q)) return false;
        for (const word of q.replace(/\([^)]*\)/g, " ").split(/\s+/).filter(Boolean)) {
            if (!["screen", "all", "only", "and"].includes(word)) return false;
        }
        for (const [, feature, rawValue] of q.matchAll(/\(\s*([a-z-]+)\s*:\s*([^)]+?)\s*\)/g)) {
            const value = rawValue.trim();
            const px = Number.parseFloat(value);
            switch (feature) {
                case "max-width": if (!(vp.width <= px)) return false; break;
                case "min-width": if (!(vp.width >= px)) return false; break;
                case "max-height": if (!(vp.height <= px)) return false; break;
                case "min-height": if (!(vp.height >= px)) return false; break;
                case "orientation": if (value !== (vp.height > vp.width ? "portrait" : "landscape")) return false; break;
                case "pointer":
                case "any-pointer": if (value !== "coarse") return false; break;
                case "hover":
                case "any-hover": if (value !== "none") return false; break;
                default: return false;
            }
        }
        return true;
    });
}

/**
 * The value of `prop` for an element matched by any of `selectors` (exact compiled
 * selectors, listed from least to most specific), as a touch-controls phone at `vp` sees it:
 * an !important value wins, then the more specific selector, then the later rule.
 */
function computed(selectors: readonly string[], prop: string, vp: Viewport): string | undefined {
    let best: { value: string, rank: number, important: boolean } | undefined;
    decls.forEach((d, order) => {
        if (d.prop !== prop || !d.media.every(m => mediaMatches(m, vp))) return;
        const specificity = Math.max(...d.selectors.map(s => selectors.indexOf(s)));
        if (specificity < 0) return;
        const rank = specificity * 1e6 + order;
        if (best === undefined || (d.important && !best.important) || (d.important === best.important && rank > best.rank)) {
            best = { value: d.value, rank, important: d.important };
        }
    });
    return best?.value;
}

function px(value: string | undefined, fallback = 0): number {
    if (value === undefined) return fallback;
    const n = Number.parseFloat(value);
    return Number.isFinite(n) ? n : fallback;
}

/** What `--inset-*` resolves to: the safe-area inset, at least 12px. */
function inset(vp: Viewport, side: "top" | "right" | "bottom" | "left"): number {
    const def = computed([":root"], `--inset-${side}`, vp);
    expect(def).toBe(`max(env(safe-area-inset-${side}, 0px), 12px)`);
    return Math.max(vp.safe?.[side] ?? 0, 12);
}

describe("rotate prompt", () => {
    const portraitRule = decls.filter(d => d.prop === "display" && d.value === "flex"
        && d.selectors.some(s => s.endsWith("#rotate-overlay"))
        && d.media.some(m => /orientation:\s*portrait/.test(m)));

    test("shows in portrait only while the player is in play, on a touch device", () => {
        expect(portraitRule.length).toBe(1);
        const [rule] = portraitRule;
        expect(rule.media.some(m => /any-pointer:\s*coarse/.test(m))).toBe(true);
        expect(rule.selectors).toEqual(["html.touch-device.in-play #rotate-overlay"]);
    });

    test("in-play is cleared when the end screen is shown and when the match is left", () => {
        const game = readFileSync(path.join(clientDir, "src/scripts/game.ts"), "utf8");
        expect(game).toMatch(/setInPlay\(false\);\s*UIManager\.showGameOverScreen\(packet\);/);
        expect(game).toMatch(/ui\.canvas\.addClass\("active"\);[\s\S]{0,200}setInPlay\(true\);/);
        const endGame = game.slice(game.indexOf("endGame("));
        expect(endGame.slice(0, 1200)).toContain("setInPlay(false);");
    });
});

describe("no text selection during play on a touch device", () => {
    const hasRule = (selector: string, prop: string, value: string): boolean =>
        decls.some(d => d.selectors.includes(selector) && d.prop === prop && d.value === value
            && d.media.some(m => /any-pointer:\s*coarse/.test(m)));

    test("prefixed for Safari and unprefixed, on #game and everything in it", () => {
        for (const selector of ["html.touch-device #game", "html.touch-device #game *"]) {
            expect(hasRule(selector, "-webkit-user-select", "none")).toBe(true);
            expect(hasRule(selector, "user-select", "none")).toBe(true);
        }
    });

    test("the frame-rate readout can still be selected and the menu's fields are outside #game", () => {
        expect(hasRule("html.touch-device #game #frame-stats", "-webkit-user-select", "text")).toBe(true);
        const html = readFileSync(path.join(clientDir, "index.html"), "utf8");
        const gameStart = html.indexOf('<div id="game">');
        expect(gameStart).toBeGreaterThan(0);
        expect(html.indexOf('id="username-input"')).toBeLessThan(gameStart);
    });
});

// End screen, party lobby and menu footer on phones

const landscapePhones: [string, Viewport][] = [
    ["iPhone SE / 8", { width: 667, height: 375 }],
    ["iPhone X / 11 Pro", { width: 812, height: 375, safe: { left: 44, right: 44, bottom: 21 } }],
    ["iPhone 12 to 14", { width: 844, height: 390, safe: { left: 47, right: 47, bottom: 21 } }],
    ["iPhone Plus / Max", { width: 926, height: 428, safe: { left: 47, right: 47, bottom: 21 } }],
    ["Android 360 dp", { width: 640, height: 360 }],
    ["Android 412 dp", { width: 915, height: 412 }],
    ["Android, browser bar shown", { width: 740, height: 340 }],
    ["Android 360 dp, browser bar shown", { width: 740, height: 304 }]
];

const phones = landscapePhones;

describe("end screen cards on a landscape phone", () => {
    const cards = ["#player-game-over-cards", "html.touch-controls #player-game-over-cards"];
    const CARD = 224; // card width at full size: a 200px block plus 12px padding on both sides
    const CARD_HEIGHT = 159; // card height at full size on screens up to 1280px wide
    test.each(phones)("%s: four cards drawn whole and centred; the row takes only the room it is drawn in", (_name, vp) => {
        const hudWidth = vp.width - inset(vp, "left") - inset(vp, "right");
        const zoom = Number(computed(cards, "zoom", vp) ?? 1);
        const transform = computed(cards, "transform", vp);
        expect(zoom).toBeCloseTo(0.6);
        expect(transform).toBe("none");
        const gap = px(computed(cards, "gap", vp));
        const row = (4 * CARD + 3 * gap) * zoom;
        const wraps = computed(cards, "flex-wrap", vp) === "wrap";
        expect(row <= hudWidth || wraps).toBe(true);
        expect(computed(cards, "bottom", vp)).toBe("auto");
    });

    test("iPhone SE / 8 with Play with friends: the whole end screen fits the 351px HUD box", () => {
        const vp = landscapePhones[0][1];
        const hudHeight = vp.height - inset(vp, "top") - inset(vp, "bottom");
        const zoom = Number(computed(cards, "zoom", vp) ?? 1);
        const top = 127; // space taken above the cards by the banner, the title and the rank
        const buttons = 98; // the buttons wrap into two 45px rows with an 8px gap below 643px wide
        expect(top + CARD_HEIGHT * zoom + 10 + buttons).toBeLessThanOrEqual(hudHeight);
    });
});

describe("party lobby held upright", () => {
    test("the cards row is as wide as the dialog, so a lone card's half share is half the dialog", () => {
        const vp = { width: 390, height: 844 };
        const sel = ["#create-team-menu #create-team-container #create-team-players"];
        expect(computed(sel, "width", vp)).toBe("100%");
        expect(computed(sel, "margin-left", vp)).toBe("0");
        expect(computed(sel, "margin-right", vp)).toBe("0");
    });
});

describe("menu footer on a phone", () => {
    for (const vp of [{ width: 390, height: 844 }, { width: 360, height: 640 }, { width: 844, height: 390 }, { width: 667, height: 375 }]) {
        test(`${vp.width}x${vp.height}: build line and links in the page's flow; links 44px tall`, () => {
            for (const id of ["#splash-version", "#splash-partners"]) {
                expect(computed([id, `html.touch-device ${id}`], "position", vp)).toBe("static");
            }
            expect(px(computed(["#splash-version a", "#splash-partners a"], "min-height", vp))).toBeGreaterThanOrEqual(44);
        });
    }
});

// ---- The phone HUD table ----

/** Phone sizes the client is looked at with, and the safe-area insets each has (left and right, top, bottom). */
const PHONE_SIZES: [string, number, number, Insets][] = [
    ["iPhone Safari landscape, bars shown", 874, 295, { left: 62, right: 62, top: 0, bottom: 0 }],
    ["iPhone 17 landscape", 874, 402, { left: 62, right: 62, top: 20, bottom: 20 }],
    ["iPhone 12 to 16 landscape", 844, 390, { left: 47, right: 47, top: 12, bottom: 21 }],
    ["iPhone Pro Max landscape", 932, 430, { left: 59, right: 59, top: 12, bottom: 21 }],
    ["iPhone SE landscape", 667, 375, { left: 12, right: 12, top: 12, bottom: 12 }],
    ["Android landscape", 800, 360, { left: 12, right: 12, top: 12, bottom: 12 }],
    ["iPhone portrait", 390, 844, { left: 0, right: 0, top: 47, bottom: 34 }],
    ["Android small portrait", 360, 640, { left: 0, right: 0, top: 24, bottom: 0 }],
    // the shortest a phone browser gets with its bars shown, and a tablet
    ["very short landscape", 640, 270, { left: 12, right: 12, top: 0, bottom: 0 }],
    ["iPad landscape", 1180, 820, { left: 0, right: 0, top: 24, bottom: 20 }]
];

const touchItems = PHONE_HUD.filter(item => item.touch);

function checkLayout(layout: HudLayout): string[] {
    const problems: string[] = [];
    const { width, height } = layout.design;
    for (const item of touchItems) {
        const r = layout.rects[item.id];
        if (r.x < -1e-9 || r.y < -1e-9 || r.x + r.w > width + 1e-9 || r.y + r.h > height + 1e-9) {
            problems.push(`${item.id} leaves the HUD box`);
        }
        if (Math.min(r.w, r.h) < 44) problems.push(`${item.id} is smaller than 44`);
        for (const [side, rest] of Object.entries(layout.restsDesign)) {
            const distance = distanceToShape(rest, r, item.shape);
            if (distance < THUMB_RADIUS - 1e-6) problems.push(`${item.id} is ${distance.toFixed(1)} from the ${side} thumb`);
        }
    }
    for (let i = 0; i < touchItems.length; i++) {
        for (let j = i + 1; j < touchItems.length; j++) {
            const a = touchItems[i];
            const b = touchItems[j];
            if (rectsOverlap(layout.rects[a.id], layout.rects[b.id])) problems.push(`${a.id} overlaps ${b.id}`);
        }
    }
    return problems;
}

describe("phone HUD table", () => {
    for (const swap of [false, true]) {
        for (const hudSize of [0.8, 1, 1.2]) {
            test.each(PHONE_SIZES)(`%s (%i x %i)${swap ? ", sides swapped" : ""}, HUD size ${hudSize}: no overlaps, inside the box, 44 px, thumbs free`, (_name, width, height, insets) => {
                const layout = resolveHud({ width, height, insets, hudSize, swap });
                expect(checkLayout(layout)).toEqual([]);
            });
        }
    }

    test("844 x 390 with its notch is the design, kept 1 design pixel taller for the thumb circles", () => {
        // At 750 x 357 the left thumb circle would reach 1 design pixel into the tablets slot
        // (212 + 70 + 76 = 358), so the box is scaled by 357 / 358 instead of 1.
        const layout = resolveHud({ width: 844, height: 390, insets: { left: 47, right: 47, top: 12, bottom: 21 } });
        expect(layout.scale).toBeCloseTo(357 / 358, 9);
        expect(layout.design.height).toBeCloseTo(358, 9);
        expect(layout.design.width).toBeCloseTo(750 * 358 / 357, 9);
        const W = layout.design.width;
        const H = layout.design.height;
        expect(layout.rects.minimap).toEqual({ x: 0, y: 0, w: 104, h: 104 });
        expect(layout.rects.weapon2.x).toBeCloseTo(W - 60, 9);
        expect(layout.rects.weapon2.y).toBe(116);
        expect(layout.rects.reload.x).toBeCloseTo(W - 186 - 28, 9);
        expect(layout.rects.reload.y).toBeCloseTo(H - 62 - 28, 9);
        expect(layout.rests.left.x).toBeCloseTo(47 + 84 * layout.scale, 9);
        expect(layout.rests.left.y).toBeCloseTo(12 + (H - 76) * layout.scale, 9);
        expect(layout.rests.right.x).toBeCloseTo(844 - 47 - 84 * layout.scale, 9);
    });

    test("the scale follows the viewport height within 0.68 to 1.3, times the HUD size", () => {
        const scale = (height: number, hudSize = 1): number => resolveHud({ width: 2000, height, insets: { top: 0, right: 0, bottom: 0, left: 0 }, hudSize }).scale;
        expect(scale(390)).toBeCloseTo(1);
        expect(scale(800)).toBeCloseTo(1.3);
        expect(scale(800, 0.8)).toBeCloseTo(1.04);
        expect(scale(295)).toBeCloseTo(Math.min(295 / 390, (295 - 24) / MIN_DESIGN_BOX.height));
    });

    test("never smaller than the box the table needs (a larger HUD size gives way on a short screen)", () => {
        for (const [, width, height, insets] of PHONE_SIZES) {
            const layout = resolveHud({ width, height, insets, hudSize: 1.2 });
            expect(layout.design.width).toBeGreaterThanOrEqual(MIN_DESIGN_BOX.width - 1e-9);
            expect(layout.design.height).toBeGreaterThanOrEqual(MIN_DESIGN_BOX.height - 1e-9);
        }
    });

    test("swapping sides mirrors the thumb clusters and keeps the top row", () => {
        const insets = { left: 47, right: 47, top: 12, bottom: 21 };
        const normal = resolveHud({ width: 844, height: 390, insets });
        const swapped = resolveHud({ width: 844, height: 390, insets, swap: true });
        const W = normal.design.width;
        for (const id of ["gauze", "medikit", "weapon1", "weapon4", "c4", "reload", "interact"]) {
            const a = normal.rects[id];
            const b = swapped.rects[id];
            expect(b.x).toBeCloseTo(W - a.x - a.w);
            expect(b.y).toBeCloseTo(a.y);
        }
        for (const id of ["minimap", "menu", "emote", "ping", "status", "health"]) {
            expect(swapped.rects[id]).toEqual(normal.rects[id]);
        }
    });

    test("insets below 12 px count as 12", () => {
        const layout = resolveHud({ width: 844, height: 390, insets: { left: 0, right: 0, top: 0, bottom: 0 } });
        expect(layout.box).toEqual({ x: 12, y: 12, w: 820, h: 366 });
    });
});

describe("phone HUD: the spectate bar", () => {
    const shown = PHONE_HUD.filter(item => !HIDDEN_WHILE_SPECTATING.includes(item.id));
    for (const swap of [false, true]) {
        test.each(PHONE_SIZES)(`%s (%i x %i)${swap ? ", sides swapped" : ""}: inside the box, 44 px, clear of everything still shown`, (_name, width, height, insets) => {
            const layout = resolveHud({ width, height, insets, swap });
            const problems: string[] = [];
            const { width: W, height: H } = layout.design;
            for (const item of SPECTATING_HUD) {
                const r = layout.spectating[item.id];
                if (r.x < -1e-9 || r.y < -1e-9 || r.x + r.w > W + 1e-9 || r.y + r.h > H + 1e-9) problems.push(`${item.id} leaves the HUD box`);
                if (Math.min(r.w, r.h) < 44) problems.push(`${item.id} is smaller than 44`);
                for (const other of shown) {
                    if (rectsOverlap(r, layout.rects[other.id])) problems.push(`${item.id} overlaps ${other.id}`);
                }
            }
            const [a, b] = SPECTATING_HUD;
            if (rectsOverlap(layout.spectating[a.id], layout.spectating[b.id])) problems.push(`${a.id} overlaps ${b.id}`);
            expect(problems).toEqual([]);
        });
    }

    test("the scopes row, which the spectate name used to cover, is hidden while spectating", () => {
        expect(HIDDEN_WHILE_SPECTATING).toContain("scopes");
        const hide = decls.filter(d => d.prop === "visibility" && d.value === "hidden" && d.important
            && d.selectors.includes("html.touch-controls.touch-spectating #game-ui #scopes-container"));
        expect(hide.length).toBe(1);
    });
});

describe("phone HUD: the resting stick rings", () => {
    // every stick size the setting allows, at every phone size and HUD size
    for (const hudSize of [0.8, 1, 1.2]) {
        test.each(PHONE_SIZES)(`%s (%i x %i), HUD size ${hudSize}: the ring drawn at each rest position touches no control`, (_name, width, height, insets) => {
            const layout = resolveHud({ width, height, insets, hudSize });
            const problems: string[] = [];
            for (let size = STICK_LIMITS.size.min; size <= STICK_LIMITS.size.max; size += 10) {
                const radius = restingRingDiameter(stickBaseSize(size, height), THUMB_RADIUS * layout.scale) / 2;
                for (const [side, rest] of Object.entries(layout.rests)) {
                    for (const item of PHONE_HUD.filter(i => i.touch)) {
                        const distance = distanceToShape(rest, toScreenRect(layout, layout.rects[item.id]), item.shape);
                        if (distance < radius - 1e-6) problems.push(`size ${size}: ${side} ring reaches ${item.id}`);
                    }
                }
            }
            expect(problems).toEqual([]);
        });
    }
});

describe("phone HUD: the emote and ping wheels", () => {
    // the wheel is drawn at the HUD scale (never above 1) around the screen centre
    const WHEEL_RADIUS = 130;

    test.each(PHONE_SIZES)("%s (%i x %i): the wheel fits the screen's height", (_name, width, height, insets) => {
        const layout = resolveHud({ width, height, insets });
        expect(WHEEL_RADIUS * Math.min(1, layout.scale)).toBeLessThanOrEqual(height / 2);
    });

    test("at 874 x 295 the wheel reaches the scopes row, which then steps back", () => {
        const layout = resolveHud({ width: 874, height: 295, insets: { left: 62, right: 62, top: 0, bottom: 0 } });
        const under = touchItemsUnder(layout, { x: 437, y: 147.5 }, WHEEL_RADIUS * Math.min(1, layout.scale));
        expect(under).toEqual(["scopes"]);
        const hide = decls.filter(d => d.prop === "pointer-events" && d.value === "none" && d.important
            && d.selectors.includes("html.touch-controls #game-ui .under-wheel"));
        expect(hide.length).toBe(1);
    });
});

describe("phone HUD: what is inside the rows follows the table", () => {
    const phones = [{ width: 667, height: 375 }, { width: 844, height: 390 }, { width: 874, height: 295 }];

    test("scope buttons are the table's size, at least 44, over the desktop's !important size", () => {
        expect(HUD_PARTS.scope).toBeGreaterThanOrEqual(44);
        for (const vp of phones) {
            for (const prop of ["width", "height"]) {
                expect(computed(["#scopes-container .inventory-slot", "html.touch-controls #game-ui #scopes-container .item-slot"], prop, vp))
                    .toBe(`var(--hud-scope, ${HUD_PARTS.scope}px)`);
            }
        }
    });

    test("armour and backpack icons are the table's size on every phone, also below the narrow-screen breakpoint", () => {
        for (const vp of phones) {
            for (const prop of ["width", "height"]) {
                expect(computed(["#equipment-container .inventory-slot", "html.touch-controls #game-ui #equipment-container .inventory-slot"], prop, vp))
                    .toBe(`var(--hud-icon, ${HUD_PARTS.icon}px)`);
            }
        }
    });
});
