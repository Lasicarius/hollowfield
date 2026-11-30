// Phone-only layout rules of the client, checked against the compiled stylesheet.
// Run with `bun test src/touchLayout.test.ts` from tests/.
//
// The in-game HUD on a landscape phone is modelled from the compiled CSS (the values the
// browser would pick for a touch device at the given viewport) to check that the healing
// item slots stay clear of the minimap and the round buttons beside it, which sit above
// them and take their taps.
import { describe, expect, test } from "@jest/globals";
import { readFileSync } from "node:fs";
import path from "node:path";
import postcss from "postcss";
import * as sass from "sass";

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

interface Box { readonly left: number, readonly top: number, readonly right: number, readonly bottom: number }

function overlaps(a: Box, b: Box): boolean {
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

const HEALING_ITEMS = 5; // every HealingItems definition gets a slot, shown or not

/** Boxes in the coordinates of the inset HUD box (#game-ui). */
function hudLayout(vp: Viewport): { healing: Box, minimap: Box, mobileOptions: Box, equipment: Box, perks: Box } {
    const hudHeight = vp.height - inset(vp, "top") - inset(vp, "bottom");

    // #healing-items-container: absolutely placed from the bottom left of #game-ui
    const container = ["#healing-items-container", "html.touch-controls #healing-items-container"];
    const slot = [".inventory-container .inventory-slot", ".items-container .item-slot", "html.touch-controls #healing-items-container .item-slot"];
    const slotHeight = Math.max(px(computed(slot, "height", vp)), px(computed(slot, "min-height", vp)));
    const slotWidth = Math.max(px(computed(slot, "width", vp)), px(computed(slot, "min-width", vp)));
    const gap = px(computed([".inventory-container", ...container], "gap", vp));
    const display = computed([".inventory-container", ...container], "display", vp);
    const columns = display === "grid"
        ? Number(/repeat\((\d+)/.exec(computed(container, "grid-template-columns", vp) ?? "")?.[1] ?? 1)
        : 1;
    const rows = Math.ceil(HEALING_ITEMS / columns);
    const healingBottom = hudHeight - px(computed(container, "bottom", vp));
    const healingLeft = px(computed(container, "left", vp));
    const healing: Box = {
        left: healingLeft,
        right: healingLeft + columns * slotWidth + (columns - 1) * gap,
        bottom: healingBottom,
        top: healingBottom - (rows * slotHeight + (rows - 1) * gap)
    };

    // #top-left-container holds the minimap and, beside it, the column of round buttons
    const topLeft = ["#top-left-container"];
    const tlTop = px(computed(topLeft, "top", vp));
    const tlLeft = px(computed(topLeft, "left", vp));
    const mapSize = px(computed(["#minimap-border"], "height", vp));
    const mapMargin = px(computed(["#minimap-border"], "margin-right", vp));
    const minimap: Box = { left: tlLeft, top: tlTop, right: tlLeft + mapSize, bottom: tlTop + mapSize };

    const button = ["#mobile-options button", "html.touch-controls #mobile-options button"];
    const buttonHeight = Math.max(px(computed(button, "height", vp)), px(computed(button, "min-height", vp)));
    const buttonWidth = Math.max(px(computed(button, "width", vp)), px(computed(button, "min-width", vp)));
    const buttonMargin = px(computed(button, "margin", vp));
    const buttons = 3; // menu, emotes, ping
    const optionsLeft = minimap.right + mapMargin;
    const mobileOptions: Box = {
        left: optionsLeft,
        top: tlTop,
        right: optionsLeft + buttonWidth + 2 * buttonMargin,
        bottom: tlTop + buttons * (buttonHeight + 2 * buttonMargin)
    };

    // #equipment-container and #perk-container along the bottom edge (z-index above the
    // healing slots); one row of perks, as a player normally holds one
    const hudWidth = vp.width - inset(vp, "left") - inset(vp, "right");
    const bottomRow = (id: string, slots: number): Box => {
        const container = [`#${id}`];
        const slot = [".inventory-container .inventory-slot", `#${id} .inventory-slot`];
        const width = px(computed(slot, "width", vp));
        const height = px(computed(slot, "height", vp));
        const margin = px(computed([`#${id} .perk-set .inventory-slot`], "margin", vp));
        const rowWidth = slots * (width + 2 * margin) + (slots - 1) * px(computed([".inventory-container"], "gap", vp));
        const leftValue = computed(container, "left", vp) ?? "0";
        let left = leftValue.endsWith("%") ? hudWidth * px(leftValue) / 100 : px(leftValue);
        const shift = /translateX\((-?[\d.]+)%\)/.exec(computed(container, "transform", vp) ?? "");
        if (shift) left += rowWidth * Number(shift[1]) / 100;
        const bottom = hudHeight - px(computed(container, "bottom", vp));
        return { left: left + margin, right: left + rowWidth - margin, bottom: bottom - margin, top: bottom - margin - height };
    };
    const equipment = bottomRow("equipment-container", 3);
    const perks = bottomRow("perk-container", 3);

    return { healing, minimap, mobileOptions, equipment, perks };
}

const landscapePhones: [string, Viewport][] = [
    ["iPhone SE / 8", { width: 667, height: 375 }],
    ["iPhone X / 11 Pro", { width: 812, height: 375, safe: { left: 44, right: 44, bottom: 21 } }],
    ["iPhone 12 to 14", { width: 844, height: 390, safe: { left: 47, right: 47, bottom: 21 } }],
    ["iPhone Plus / Max", { width: 926, height: 428, safe: { left: 47, right: 47, bottom: 21 } }],
    ["Android 360 dp", { width: 640, height: 360 }],
    ["Android 412 dp", { width: 915, height: 412 }],
    ["Android, browser bar shown", { width: 740, height: 340 }],
    ["Android 360 dp, browser bar shown", { width: 740, height: 304 }],
    ["iPad mini", { width: 1133, height: 744, safe: { bottom: 20 } }],
    ["iPad Air", { width: 1180, height: 820, safe: { bottom: 20 } }],
    ["iPad Pro 12.9-inch", { width: 1366, height: 1024, safe: { bottom: 20 } }]
];

describe("healing slots on a landscape phone or tablet", () => {
    test.each(landscapePhones)("%s: clear of the minimap, its buttons, the equipment and the perks", (_name, vp) => {
        const { healing, minimap, mobileOptions, equipment, perks } = hudLayout(vp);
        expect(healing.bottom - healing.top).toBeGreaterThan(0);
        expect(overlaps(healing, minimap)).toBe(false);
        expect(overlaps(healing, mobileOptions)).toBe(false);
        expect(overlaps(healing, equipment)).toBe(false);
        expect(overlaps(healing, perks)).toBe(false);
    });

    test("every slot is at least 44px tall", () => {
        for (const [, vp] of landscapePhones) {
            const slot = [".items-container .item-slot", "html.touch-controls #healing-items-container .item-slot"];
            expect(px(computed(slot, "min-height", vp))).toBeGreaterThanOrEqual(44);
        }
    });

    test("the desktop column is unchanged (one column of 40px slots, no touch rules)", () => {
        const desktop = (selectors: string[], prop: string): string | undefined => {
            // a desktop browser matches no html.touch-* class and no coarse-pointer media
            let value: string | undefined;
            for (const d of decls) {
                if (d.prop !== prop || d.media.some(m => /pointer|hover|max-/.test(m))) continue;
                if (d.selectors.some(s => selectors.includes(s))) value = d.value;
            }
            return value;
        };
        expect(desktop([".items-container .item-slot"], "height")).toBe("40px");
        expect(desktop([".inventory-container"], "display")).toBe("flex");
        expect(decls.some(d => d.selectors.includes("#healing-items-container") && d.prop === "display")).toBe(false);
    });
});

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
