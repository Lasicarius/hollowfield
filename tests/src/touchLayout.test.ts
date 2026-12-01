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
import { readdirSync, readFileSync } from "node:fs";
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

// The party lobby held upright

describe("party lobby held upright", () => {
    test("the cards row is as wide as the dialog, so a lone card's half share is half the dialog", () => {
        const vp = { width: 390, height: 844 };
        const sel = ["#create-team-menu #create-team-container #create-team-players"];
        expect(computed(sel, "width", vp)).toBe("100%");
        expect(computed(sel, "margin-left", vp)).toBe("0");
        expect(computed(sel, "margin-right", vp)).toBe("0");
    });
});

// ---- The menu, the lobby and the end screen on phones and tablets (menu-touch.scss) ----

/** Phone sizes the menu is designed for, with their safe-area insets */
const menuPhones: [string, Viewport][] = [
    ["iPhone Safari sideways, bars shown", { width: 874, height: 295 }],
    ["shortest phone browser", { width: 640, height: 270 }],
    ["iPhone 12 to 16 sideways", { width: 844, height: 390, safe: { left: 47, right: 47, bottom: 21 } }],
    ["iPhone 17 in the app", { width: 874, height: 402, safe: { left: 59, right: 59, bottom: 21 } }],
    ["iPhone Pro Max sideways", { width: 932, height: 430, safe: { left: 59, right: 59, bottom: 21 } }],
    ["iPhone SE sideways", { width: 667, height: 375 }],
    ["iPhone upright", { width: 390, height: 844, safe: { top: 47, bottom: 34 } }],
    ["small Android upright", { width: 360, height: 640 }],
    ["iPad sideways", { width: 1180, height: 820, safe: { top: 24, bottom: 20 } }]
];

const menu = (id: string): string[] => [`#splash-options ${id}`, `html.touch-device #splash-modals #splash-options ${id}`];
const height = (selectors: readonly string[], vp: Viewport): number =>
    Math.max(px(computed(selectors, "height", vp)), px(computed(selectors, "min-height", vp)));

describe("menu on a phone: thumb-sized, nothing scrolls", () => {
    test.each(menuPhones)("%s: Play, Play with friends, the name field and the region line", (_name, vp) => {
        const short = vp.width > vp.height && vp.height <= 340;
        const medium = vp.width > vp.height && vp.height < 380 && !short;
        expect(height(menu("#btn-play-solo"), vp)).toBe(short ? 52 : medium ? 56 : 64);
        expect(height(menu("#btn-play-friends"), vp)).toBe(short ? 44 : 48);
        expect(height(menu("#username-input"), vp)).toBeGreaterThanOrEqual(44);
        expect(px(computed(menu("#region-line-btn"), "min-height", vp))).toBeGreaterThanOrEqual(44);
        // Safari zooms into a field whose text is smaller than 16px when it gets focus
        expect(px(computed(menu("#username-input"), "font-size", vp))).toBeGreaterThanOrEqual(16);
        // the menu never scrolls: it is the screen, clipped
        expect(computed(["#splash-ui", "html.touch-device #splash-ui"], "position", vp)).toBe("fixed");
        expect(computed(["#splash-ui", "html.touch-device #splash-ui"], "overflow", vp)).toBe("clip");
    });

    test.each(menuPhones)("%s: the round buttons of the top row and Loadout are 44 px", (_name, vp) => {
        for (const sel of [["html.touch-device .menu-icon"], ["html.touch-device #language-dropdown #btn-language"]]) {
            expect(px(computed(sel, "width", vp))).toBe(44);
            expect(px(computed(sel, "height", vp))).toBe(44);
        }
        expect(px(computed(["html.touch-device #splash-modals #btn-customize"], "min-height", vp))).toBe(44);
        expect(computed(["html.touch-device #menu-bar"], "top", vp)).toBe("var(--inset-top)");
        // and the insets keep the row clear of the notch and the screen's edge
        expect(inset(vp, "top")).toBeGreaterThanOrEqual(12);
        expect(inset(vp, "right")).toBe(Math.max(vp.safe?.right ?? 0, 12));
        expect(computed(["html.touch-device #menu-bar"], "right", vp)).toBe("var(--inset-right)");
    });

    test.each(menuPhones)("%s: the tip line shows only with room for it", (_name, vp) => {
        const shown = computed(["#menu-tip", "html.touch-device #menu-tip"], "display", vp);
        expect(shown).toBe(vp.width > vp.height && vp.height <= 340 ? "none" : "block");
    });

    test("upright: one column, the rotate box gone from the menu (the prompt in a match stays)", () => {
        const vp = { width: 390, height: 844 };
        expect(computed(["html.touch-device #splash-modals"], "flex-direction", vp)).toBe("column");
        const rotate = decls.find(d => d.selectors.includes("html.touch-device #splash-rotate-message") && d.prop === "display");
        expect(rotate?.value).toBe("none");
        expect(rotate?.important).toBe(true);
    });

    test("the column keeps a long region name from widening it", () => {
        expect(computed(["#splash-options #region-line"], "width", { width: 874, height: 295 })).toBe("0");
        expect(computed(["#splash-options #region-line"], "min-width", { width: 874, height: 295 })).toBe("100%");
        expect(computed(["html.touch-device #splash-modals #splash-center"], "width", { width: 874, height: 295 })).toBe("min(360px, 50%)");
    });
});

describe("menu on a phone: the moving picture is cheap", () => {
    const touchDecls = decls.filter(d => d.selectors.some(s => s.startsWith("html.touch-device")));

    test("no blur filter in any rule for touch devices, and the desktop blurs are turned off there", () => {
        expect(touchDecls.filter(d => /blur\(/.test(d.value))).toEqual([]);
        const off = decls.filter(d => d.prop === "backdrop-filter" && d.value === "none" && d.selectors.some(s => s.startsWith("html.touch-device .blur")));
        expect(off.length).toBeGreaterThan(0);
        expect(computed(["#splash-options.loading #splash-options-wrapper", "html.touch-device #splash-modals #splash-options.loading #splash-options-wrapper"], "filter", { width: 844, height: 390 })).toBe("none");
    });

    test("one transform animation of 40 s or more, paused while the page is away, none for reduced motion", () => {
        const animation = computed(["html.touch-device #menu-backdrop"], "animation", { width: 844, height: 390 }) ?? "";
        const seconds = Number(/(\d+(?:\.\d+)?)s/.exec(animation)?.[1]);
        expect(animation.startsWith("menu-drift")).toBe(true);
        expect(seconds).toBeGreaterThanOrEqual(40);
        const keyframes = /@keyframes menu-drift\s*{([\s\S]*?)\n}/.exec(css)?.[1] ?? "";
        expect(keyframes).toContain("transform");
        expect(keyframes).not.toMatch(/\b(left|top|width|height|background|filter)\s*:/);
        expect(decls.some(d => d.selectors.includes("html.touch-device.menu-still #menu-backdrop") && d.prop === "animation-play-state" && d.value === "paused")).toBe(true);
        expect(decls.some(d => d.selectors.includes("html.touch-device #menu-backdrop") && d.prop === "animation" && d.value === "none"
            && d.media.some(m => /prefers-reduced-motion:\s*reduce/.test(m)))).toBe(true);
    });

    test("the lobby dims the menu with a layer, not a filter, on touch devices", () => {
        const ui = readFileSync(path.join(clientDir, "src/scripts/ui.ts"), "utf8");
        expect(ui).toMatch(/toggleClass\("lobby-open", on\)/);
        expect(decls.some(d => d.selectors.includes("html.touch-device #splash-ui.lobby-open") && d.prop === "filter" && d.value === "none")).toBe(true);
    });
});

describe("menu markup: what the scripts look up is still there", () => {
    const html = readFileSync(path.join(clientDir, "index.html"), "utf8");
    test.each([
        "splash-ui", "splash-logo", "splash-modals", "splash-news", "news-posts", "splash-center", "splash-server-message",
        "splash-server-message-text", "splash-rotate-message", "splash-options", "loader-container", "loader-text",
        "splash-options-wrapper", "username-input", "btn-play-solo", "btn-play-friends", "region-line", "region-line-btn",
        "region-line-text", "btn-play-duo", "btn-play-squad", "btn-join-team", "btn-create-team", "btn-rules", "rules-close-btn",
        "splash-socials", "splash-customize", "skin-container", "skin-base", "skin-left-fist", "skin-right-fist",
        "btn-customize", "btn-settings", "language-dropdown", "btn-language", "languages-selector", "splash-version",
        "splash-version-text", "splash-partners", "credits-link", "privacy-policy-link", "terms-link", "source-link", "btn-quit",
        "create-team-menu", "close-create-team", "create-team-players", "create-team-status", "create-team-url-field",
        "btn-copy-team-url", "btn-share-team-url", "btn-start-game", "create-team-waiting",
        "game-over-overlay", "game-over-text", "game-over-rank", "player-game-over-cards", "btn-play-again",
        "btn-play-friends-end", "btn-spectate", "btn-menu", "game-over-notice", "chicken-dinner",
        "menu-backdrop", "menu-bar", "btn-menu-news", "btn-menu-rules", "btn-menu-settings", "btn-menu-about",
        "menu-bar-community", "menu-tip", "btn-news-close"
    ])("#%s", id => {
        expect(html.match(new RegExp(`id="${id}"`, "g"))?.length).toBe(1);
    });

    test("the lobby is still shown and hidden through its own inline display (the app watches it)", () => {
        expect(html).toMatch(/class="modal dialog persistent-scrollbar" id="create-team-menu" style="display: none"/);
    });
});

describe("menu on a desktop: only the two repairs", () => {
    const desk = { width: 1366, height: 768 };
    test("the new elements do not show and the top row's language selector keeps its corner", () => {
        for (const id of ["#menu-backdrop", "#menu-tip", "#menu-bar-community"]) expect(computed([id], "display", desk)).toBe("none");
        expect(computed([".menu-icon"], "display", desk)).toBe("none");
        expect(computed(["#menu-bar"], "display", desk)).toBe("contents");
    });

    test("500 to 760 px wide: the build line sits above the links; the tips give way to the name", () => {
        for (const width of [520, 600, 660, 700, 760]) {
            expect(computed(["#splash-version"], "bottom", { width, height: 800 })).toBe("calc(0.5rem + 26px)");
        }
        expect(computed([".marquee-container"], "display", { width: 600, height: 800 })).toBe("none");
        expect(computed([".marquee-container"], "display", { width: 1366, height: 768 })).toBeUndefined();
    });
});

describe("end of a match on a phone", () => {
    test.each(menuPhones)("%s: drawn at the screen's own scale; the buttons one row of 44 px (two by two upright)", (_name, vp) => {
        const overlay = ["#game-over-overlay", "html.touch-device #game-over-overlay"];
        expect(computed(overlay, "transform", vp)).toBe("scale(calc(1 / var(--hud-scale, 1)))");
        expect(computed(overlay, "width", vp)).toBe("calc(100% * var(--hud-scale, 1))");
        const button = ["#game-over-buttons-holder .btn", "html.touch-device #game-over-overlay #game-over-buttons-holder .btn"];
        expect(px(computed(button, "height", vp))).toBe(44);
        const holder = ["#game-over-buttons-holder", "html.touch-device #game-over-overlay #game-over-buttons-holder"];
        expect(computed(holder, "flex-wrap", vp)).toBe(vp.height > vp.width ? "wrap" : "nowrap");
        expect(computed(["#player-game-over-cards", "html.touch-device #player-game-over-cards"], "zoom", vp)).toBe("1");
    });

    test("the tiles are built only on touch devices; the desktop keeps its cards", () => {
        const manager = readFileSync(path.join(clientDir, "src/scripts/managers/uiManager.ts"), "utf8");
        expect(manager).toMatch(/const tiles = document\.documentElement\.classList\.contains\("touch-device"\);/);
        expect(manager).toMatch(/<div class="game-over-screen">/);
    });
});

// ---- The menu's scripts: what they wire up, read from their source ----
// (the client has no DOM to run them in here; the browser checks run them for real)

/** The body of the function that `start` finds in `source`: from the first `{` after the match to its partner */
function bodyOf(source: string, start: RegExp): string {
    const match = start.exec(source);
    if (match === null) return "";
    const open = source.indexOf("{", match.index + match[0].length - 1);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        if (source[i] === "{") depth++;
        else if (source[i] === "}" && --depth === 0) return source.slice(open + 1, i);
    }
    return "";
}

/** A length of the compiled stylesheet in px, for a phone at `vp`: calc, min, max, the insets and the viewport units */
function lengthAt(value: string | undefined, vp: Viewport): number {
    expect(value).toBeDefined();
    const expression = (value ?? "")
        .replace(/var\(--inset-(top|right|bottom|left)\)/g, (_, side: "top" | "right" | "bottom" | "left") => `${inset(vp, side)}px`)
        .replace(/100d?vh/g, `${vp.height}px`)
        .replace(/100vw/g, `${vp.width}px`)
        .replace(/(\d+(?:\.\d+)?)px/g, "$1")
        .replace(/calc\(/g, "(")
        .replace(/\b(min|max)\(/g, "Math.$1(");
    expect(expression.replace(/Math\.(min|max)/g, "")).toMatch(/^[\d\s+\-*/().,]+$/);
    // the expression is checked above to hold only numbers, arithmetic and Math.min / Math.max
    return Number(new Function(`return ${expression}`)());
}

describe("menu scripts: what they wire up", () => {
    const ui = readFileSync(path.join(clientDir, "src/scripts/ui.ts"), "utf8");
    const setUpUI = bodyOf(ui, /export async function setUpUI\(\)[^{]*/);
    const touchMenu = bodyOf(ui, /function setUpTouchMenu\([^)]*\)[^{]*/);
    const dim = bodyOf(ui, /function dimMenu\([^)]*\)[^{]*/);

    test("setUpUI calls the phone menu and the lobby dialog set-up", () => {
        expect(setUpUI).toMatch(/\n\s*setUpTouchMenu\(marqueeTexts\);/);
        expect(setUpUI).toMatch(/\n\s*setUpLobbyDialog\(\);/);
        // the lobby's close control is set up before its own handler, which may close the lobby at once
        expect(setUpUI.indexOf("setUpLobbyDialog()")).toBeLessThan(setUpUI.indexOf("ui.closeCreateTeam.on(\"click\""));
    });

    test("the lobby dims the menu only through dimMenu, which uses a layer on touch devices", () => {
        expect(bodyOf(setUpUI, /const showLobby = \(\): void =>/)).toMatch(/dimMenu\(true\)/);
        expect(bodyOf(setUpUI, /const backToMenu = \([^)]*\): void =>/)).toMatch(/dimMenu\(false\)/);
        expect(setUpUI).not.toMatch(/brightness\(/);
        expect(dim).toMatch(/toggleClass\("lobby-open", on\)/);
        expect(dim).toMatch(/lobbyFocus\(on\)/);
    });

    test("every button of the menu, the lobby and the end screen gets press feedback", () => {
        const loop = /for \(const element of Array\.from\(document\.querySelectorAll<HTMLElement>\(\[([\s\S]*?)\]\.join\(", "\)\)\)\) bindPress\(element\);/.exec(touchMenu);
        expect(loop).not.toBeNull();
        for (const id of ["#btn-play-solo", "#btn-play-friends", "#btn-customize", "#close-create-team", "#btn-start-game", "#btn-play-again", "#btn-menu"]) {
            expect(loop?.[1]).toContain(`"${id}"`);
        }
    });

    test("Escape and a tap elsewhere close the panels; one thing under the top row at a time", () => {
        expect(touchMenu).toMatch(/if \(event\.key === "Escape"\) openPanel\(undefined\);/);
        const openPanel = bodyOf(touchMenu, /const openPanel = \([^)]*\): void =>/);
        // opening the news or About closes the language list, and the language list closes them
        expect(openPanel).toMatch(/if \(name !== undefined\) closeLanguages\(\);/);
        expect(touchMenu).toMatch(/languageButton\?\.addEventListener\("click", \(\) => \{\s*if \(languageList\?\.classList\.contains\("active"\)\) openPanel\(undefined\);/);
        // their clicks reach the page, which is what closes the language list
        expect(touchMenu).not.toMatch(/(newsButton|aboutButton)\?\.addEventListener\("click", event => \{\s*event\.stopPropagation/);
    });

    test("the news panel is a dialog that takes the focus and gives it back", () => {
        expect(touchMenu).toMatch(/newsPanel\?\.setAttribute\("role", "dialog"\)/);
        expect(touchMenu).toMatch(/newsPanel\?\.setAttribute\("aria-modal", "true"\)/);
        const openPanel = bodyOf(touchMenu, /const openPanel = \([^)]*\): void =>/);
        expect(openPanel).toMatch(/newsClose\?\.focus\(\)/);
        expect(openPanel).toMatch(/newsButton\?\.focus\(\)/);
    });

    test("the menu picture is in the markup for touch devices only, as a small JPEG", () => {
        const html = readFileSync(path.join(clientDir, "index.html"), "utf8");
        expect(html).toMatch(/<source media="\(any-pointer: coarse\)" srcset="\.\/img\/backgrounds\/menu-wide\.jpg"/);
        expect(html).toMatch(/<img id="menu-backdrop-picture" alt=""/);
        const picture = readFileSync(path.join(clientDir, "public/img/backgrounds/menu-wide.jpg"));
        expect([picture[0], picture[1]]).toEqual([0xff, 0xd8]);
        expect(picture.length).toBeLessThan(120_000);
        expect(ui).not.toMatch(/menu-wide\.png|fetchPriority/);
    });

    test("the lobby is a named modal dialog with a close control the keys reach", () => {
        const html = readFileSync(path.join(clientDir, "index.html"), "utf8");
        expect(html).toMatch(/id="create-team-menu" style="display: none" role="dialog" aria-modal="true" aria-labelledby="create-team-title"/);
        expect(html).toMatch(/<h3 id="create-team-title" translation="party_title">/);
        expect(html).toMatch(/id="close-create-team" role="button" tabindex="0"/);
        const lobby = bodyOf(ui, /function setUpLobbyDialog\(\)[^{]*/);
        expect(lobby).toMatch(/setAttribute\("aria-label", translate\("menu_close"\)\)/);
        expect(lobby).toMatch(/event\.key !== "Enter" && event\.key !== " "/);
    });
});

describe("end of a match on a phone: the tiles", () => {
    const manager = readFileSync(path.join(clientDir, "src/scripts/managers/uiManager.ts"), "utf8");

    test("the tiles are what a touch device's card is made of", () => {
        expect(manager).toMatch(/const card = tiles\s*\?\s*html`\s*<div class="game-over-screen go-card">/);
        expect(manager).toMatch(/<div class="go-tiles">\s*\$\{tile\("go_kills", kills\)\}\$\{zombieTile\}/);
    });

    test("a label alone may take two lines, for the languages whose labels are long", () => {
        const label = ["html.touch-device #player-game-over-cards:not(.party) .go-tile span"];
        const vp = { width: 874, height: 295 };
        expect(computed(label, "-webkit-line-clamp", vp)).toBe("2");
        expect(computed(label, "white-space", vp)).toBe("normal");
    });

    test("every label of the tiles is translated in every language", () => {
        const keys = [...manager.matchAll(/\btile\("([a-z_]+)"/g)].map(m => m[1]);
        expect(keys.length).toBeGreaterThanOrEqual(5);
        const dir = path.join(clientDir, "src/translations");
        // the zombie figure is new to this fork: English is its only text so far, in both looks
        for (const file of readdirSync(dir).filter(name => name.endsWith(".hjson"))) {
            const text = readFileSync(path.join(dir, file), "utf8");
            for (const key of keys.filter(key => key !== "go_zombie_kills")) {
                expect(`${file}: ${new RegExp(`^"?${key}"?\\s*:`, "m").test(text)}`).toBe(`${file}: true`);
            }
        }
    });
});

describe("menu on a short phone: a message from the server", () => {
    const shortPhones: [string, Viewport][] = [
        ["iPhone Safari sideways, bars shown", { width: 874, height: 295, safe: { left: 59, right: 59 } }],
        ["the same in a browser without notch insets", { width: 874, height: 295 }],
        ["an Android phone with its browser bar", { width: 740, height: 304 }],
        ["a small phone sideways", { width: 667, height: 320 }],
        ["shortest phone browser", { width: 640, height: 270 }],
        ["a wide short window", { width: 800, height: 330 }]
    ];
    const message = ["#splash-server-message", "html.touch-device #splash-modals #splash-server-message"];

    test.each(shortPhones)("%s: in the left half, clear of the top row, the column and Loadout", (_name, vp) => {
        expect(computed(message, "position", vp)).toBe("fixed");
        const left = lengthAt(computed(message, "left", vp), vp);
        const top = lengthAt(computed(message, "top", vp), vp);
        const width = lengthAt(computed(message, "width", vp), vp);
        const maxHeight = lengthAt(computed(message, "max-height", vp), vp);
        const [insetLeft, insetRight, insetTop, insetBottom] = [inset(vp, "left"), inset(vp, "right"), inset(vp, "top"), inset(vp, "bottom")];

        expect(left).toBe(insetLeft);
        // under the top row (44 px), whatever the number of round buttons in it
        expect(top).toBeGreaterThanOrEqual(insetTop + 44);
        // the column: min(360px, 50%) of the width between the insets, against the right inset
        const between = vp.width - insetLeft - insetRight;
        const columnLeft = vp.width - insetRight - Math.min(360, between / 2);
        expect(left + width).toBeLessThanOrEqual(columnLeft - 8);
        expect(width).toBeGreaterThanOrEqual(200);
        // Loadout (44 px) at the bottom of the left half, which ends 24 px above the bottom inset
        expect(top + maxHeight).toBeLessThanOrEqual(vp.height - insetBottom - 24 - 44 - 8);
        expect(computed(message, "overflow", vp)).toBe("hidden");
        // the character gives the message its place, and Loadout goes to the bottom
        expect(computed(["html.touch-device #splash-ui.has-message #splash-modals #splash-customize #skin-container"], "display", vp)).toBe("none");
        expect(computed(["html.touch-device #splash-ui.has-message #splash-modals #splash-customize"], "justify-content", vp)).toBe("flex-end");
    });
});

describe("party lobby on a phone: the member tags", () => {
    test("the Loading and Reconnecting tags are never set below 12 px", () => {
        const small = decls.filter(d => d.prop === "font-size" && d.selectors.some(s => s.includes("create-team-player-state")) && px(d.value, 99) < 12);
        expect(small.map(d => `${d.selectors.join(", ")}: ${d.value}`)).toEqual([]);
    });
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
