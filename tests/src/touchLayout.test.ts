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

// Layout of the gas timer against the team panel, the end screen cards, the
// party lobby and the menu footer on phones

const phones = landscapePhones.filter(([, vp]) => vp.height <= 465);

/** Where the gas timer is drawn, and the whole gas area: the timer, the coordinates under it, and room to the right edge of the top-left group. */
function gasBoxes(vp: Viewport): { timer: Box, block: Box } {
    const tlTop = px(computed(["#top-left-container"], "top", vp));
    const tlLeft = px(computed(["#top-left-container"], "left", vp));
    const button = ["#mobile-options button", "html.touch-controls #mobile-options button"];
    const buttonHeight = Math.max(px(computed(button, "height", vp)), px(computed(button, "min-height", vp)));
    const buttonMargin = px(computed(button, "margin", vp));
    const mapSize = px(computed(["#minimap-border"], "height", vp));
    const containerHeight = Math.max(mapSize, 3 * (buttonHeight + 2 * buttonMargin));
    const gas = ["#gas-and-debug", ".gas-and-debug-mobile-patch"];
    const padding = px(computed(gas, "padding", vp));
    const left = tlLeft + px(computed(gas, "left", vp)) + px(computed(gas, "margin-left", vp));
    const bottom = tlTop + containerHeight - px(computed(gas, "bottom", vp));
    const timerWidth = px(computed(["#gas-timer", "#gas-and-debug #gas-timer"], "width", vp));
    const timerMargin = px(computed(["#gas-timer"], "margin", vp));
    const timerHeight = 26; // one 15px line of text with 4px padding above and below
    const readout = px(computed(["#gas-and-debug #coordinates-hud"], "height", vp));
    const height = padding + timerMargin + timerHeight + timerMargin + readout + padding;
    const top = bottom - height;
    const scale = /scale\(([\d.]+)%\)/.exec(computed([".gas-and-debug-mobile-patch"], "transform", vp) ?? "");
    const k = scale ? Number(scale[1]) / 100 : 1;
    const at = (x: number, y: number): [number, number] => [left + (x - left) * k, top + (y - top) * k];
    const [tl, tt] = at(left + padding, top + padding + timerMargin);
    const [tr, tb] = at(left + padding + timerWidth, top + padding + timerMargin + timerHeight);
    const [, bb] = at(left, bottom);
    return { timer: { left: tl, top: tt, right: tr, bottom: tb }, block: { left, top, right: tlLeft + 340, bottom: bb } };
}

/** The team panel holding `entries` players (including the viewer), drawn without names as on screens at most 465px tall. */
function teamPanel(vp: Viewport, entries: number): Box {
    const sel = ["#team-container", "html.touch-controls #team-container"];
    const left = px(computed(sel, "left", vp));
    const top = px(computed(sel, "top", vp));
    const k = Number(/scale\(([\d.]+)%\)/.exec(computed(sel, "transform", vp) ?? "")?.[1] ?? 100) / 100;
    const gap = px(computed(sel, "gap", vp));
    const item = 48 + 2 * 7;
    const length = (entries * item + (entries - 1) * gap) * k;
    return computed(sel, "flex-direction", vp) === "row"
        ? { left, top, right: left + length, bottom: top + item * k }
        : { left, top, right: left + item * k, bottom: top + length };
}

describe("team panel on a landscape phone", () => {
    for (const entries of [2, 4]) {
        test.each(phones)(`%s, ${entries} in the party: clear of the gas timer and readout, the healing slots and the round buttons`, (_name, vp) => {
            const panel = teamPanel(vp, entries);
            const { timer, block } = gasBoxes(vp);
            const { healing, mobileOptions } = hudLayout(vp);
            expect(overlaps(panel, timer)).toBe(false);
            expect(overlaps(panel, block)).toBe(false);
            expect(overlaps(panel, healing)).toBe(false);
            expect(overlaps(panel, mobileOptions)).toBe(false);
            expect(panel.bottom).toBeLessThanOrEqual(vp.height - inset(vp, "top") - inset(vp, "bottom"));
        });
    }
});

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
