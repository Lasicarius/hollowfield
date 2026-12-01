// The settings and loadout dialogs as sheets on touch devices (client/index.html,
// scss/pages/client/sheets-touch.scss, setUpTouchSheets in scripts/ui.ts).
// Checks the markup the scripts and the stylesheet rely on: every element id the client's
// scripts look up exists once, every settings input is either placed in a section or on
// the list of inputs a touch device does not show, and the sections the stylesheet filters on
// are the ones the markup uses.
// Run with `bun test src/settingsSheets.test.ts` from tests/.
import { describe, expect, test } from "@jest/globals";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// run from tests/ (as every test here is)
const client = join(process.cwd(), "../client");
const html = readFileSync(join(client, "index.html"), "utf8");
const sheetStyles = readFileSync(join(client, "src/scss/pages/client/sheets-touch.scss"), "utf8");

function between(text: string, start: string, end: string): string {
    const from = text.indexOf(start);
    const to = text.indexOf(end, from);
    if (from < 0 || to < 0) throw new Error(`markers not found: ${start} .. ${end}`);
    return text.slice(from, to);
}

const settings = between(html, "<!-- Settings menu -->", "<!-- Loadout menu -->");
const loadout = between(html, "<!-- Loadout menu -->", "<!-- Team menu -->");

const SECTIONS = ["sound", "controls", "graphics", "game", "about"];

/** Settings inputs a touch device does not show (keyboard, mouse, desktop rendering, developer readouts, text import). */
const NOT_ON_TOUCH = new Set([
    "render-mode-select", "render-res-select", "toggle-high-res", "toggle-alt-texture-loading", "toggle-antialias",
    "record-res-select", "slider-ui-scale", "toggle-blur-splash", "toggle-leave-warning", "toggle-inout", "toggle-pos",
    "toggle-scope-looping", "toggle-draw-hud"
]);

/** Every settings input with its section: the row that holds it carries data-sheet. */
function inputSections(): Map<string, string | undefined> {
    const result = new Map<string, string | undefined>();
    const inputPattern = /<(?:input|select)\b[^>]*\bid="([^"]+)"/g;
    for (const match of settings.matchAll(inputPattern)) {
        const id = match[1];
        // the nearest enclosing element with data-sheet before it, unless a row closes first
        const before = settings.slice(0, match.index);
        const rowStart = Math.max(before.lastIndexOf('<div class="modal-item'), before.lastIndexOf("<div style="));
        const motion = before.lastIndexOf('<div id="mobile-motion-settings"');
        const rowTag = before.slice(rowStart, before.indexOf(">", rowStart));
        const inMotion = motion > -1 && !before.slice(motion).includes("<!-- These need the page to be reloaded -->");
        const section = /data-sheet="([^"]+)"/.exec(rowTag)?.[1]
            ?? (inMotion ? /data-sheet="([^"]+)"/.exec(before.slice(motion, before.indexOf(">", motion)))?.[1] : undefined);
        result.set(id, section);
    }
    return result;
}

function scriptFiles(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return scriptFiles(path);
        return path.endsWith(".ts") ? [path] : [];
    });
}

describe("settings sheet markup", () => {
    test("every settings input is in a section or on the list of inputs a touch device leaves out", () => {
        const sections = inputSections();
        expect(sections.size).toBeGreaterThan(50);
        for (const [id, section] of sections) {
            if (NOT_ON_TOUCH.has(id)) {
                expect({ id, section }).toEqual({ id, section: undefined });
            } else {
                expect({ id, known: section !== undefined && SECTIONS.includes(section) }).toEqual({ id, known: true });
            }
        }
    });

    test("the controls a phone needs are in their sections", () => {
        const sections = inputSections();
        expect(sections.get("slider-master-volume")).toBe("sound");
        expect(sections.get("slider-joystick-size")).toBe("controls");
        expect(sections.get("slider-hud-size")).toBe("controls");
        expect(sections.get("toggle-haptics")).toBe("controls");
        expect(sections.get("toggle-autopickup")).toBe("controls");
        expect(sections.get("render-quality-select")).toBe("graphics");
        expect(sections.get("toggle-anonymous-player")).toBe("game");
        expect(sections.get("sheet-language-select")).toBe("game");
    });

    test("each section has a button in the list and a filter in the stylesheet", () => {
        for (const section of SECTIONS) {
            expect(settings).toContain(`data-section="${section}"`);
        }
        expect(sheetStyles).toContain("@each $section in sound, controls, graphics, game, about");
    });

    test("the about section links to credits, privacy, terms and the source", () => {
        const about = between(settings, 'id="settings-sheet-about"', "</div>\n        </div>");
        for (const href of ["./credits/", "./privacy/", "./terms/", "%BRAND_REPO_URL%"]) expect(about).toContain(`href="${href}"`);
    });

    test("the language, which reloads the page, is not offered during a match", () => {
        expect(settings).toMatch(/<div class="[^"]*\bsheet-language-row\b[^"]*"[^>]*>\s*<label>\s*<span[^>]*><\/span>\s*<select id="sheet-language-select">/);
        expect(sheetStyles).toMatch(/&\.in-game #settings-tabs \.sheet-language-row \{\s*display: none !important;/);
    });

    test("the hints promise only the haptics the game plays", () => {
        const hint = /"sheet_hint_haptics": "([^"]+)"/.exec(readFileSync(join(client, "src/translations/en.hjson"), "utf8"))?.[1] ?? "";
        expect(hint.length).toBeGreaterThan(0);
        const played = new Set<string>();
        for (const file of scriptFiles(join(client, "src/scripts"))) {
            for (const match of readFileSync(file, "utf8").matchAll(/Haptics\.play\("(\w+)"/g)) played.add(match[1]);
        }
        // words of the hint that name a kind of feedback the game could play
        for (const [word, kind] of [["tap", "tap"], ["kill", "kill"], ["select", "select"], ["hit", "hit"], ["hurt", "hurt"]]) {
            if (new RegExp(`\\b${word}`, "i").test(hint)) expect({ word, played: played.has(kind) }).toEqual({ word, played: true });
        }
    });

    test("elements made for the sheets are hidden on a desktop", () => {
        expect(sheetStyles).toMatch(/html:not\(\.touch-controls\) \.sheet-only,\s*html:not\(\.touch-controls\) \.sheet-hint \{\s*display: none !important;/);
        expect(loadout).toContain('class="sheet-only" id="loadout-sheet-preview"');
    });
});

describe("element ids the scripts look up", () => {
    const ids = new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g), match => match[1]));

    test("no id is used twice in the page", () => {
        const all = Array.from(html.matchAll(/\bid="([^"]+)"/g), match => match[1]);
        const twice = all.filter((id, i) => all.indexOf(id) !== i);
        expect(twice).toEqual([]);
    });

    test("every id the client's scripts look up exists in the page", () => {
        const wanted = new Set<string>();
        for (const file of scriptFiles(join(client, "src/scripts"))) {
            const source = readFileSync(file, "utf8");
            for (const match of source.matchAll(/getElementById\("([\w-]+)"\)/g)) wanted.add(match[1]);
            // $("#a"), $<T>("#a, #b"), addCheckboxListener("#a", …), addSliderListener("#a", …)
            const lookups = /(?:\$|add(?:Checkbox|Slider)Listener)(?:<[^>]+>)?\(\s*["'`]((?:#[\w-]+(?:,\s*)?)+)["'`]/g;
            for (const match of source.matchAll(lookups)) {
                for (const id of match[1].split(/,\s*/)) wanted.add(id.slice(1));
            }
        }
        // made by a script at run time, or looked up by old code that tolerates their absence
        const notInMarkup = new Set(["app-invite-question", "joysticks-containers", "locked-info", "locked-tooltip"]);
        expect(wanted.size).toBeGreaterThan(200);
        const missing = [...wanted].filter(id => !ids.has(id) && !notInMarkup.has(id));
        expect(missing).toEqual([]);
        for (const id of ["settings-sheet-nav", "settings-sheet-back", "settings-sheet-title", "settings-sheet-build", "sheet-language-select", "loadout-sheet-skin", "loadout-sheet-skin-name", "splash-version", "splash-partners", "splash-version-text"]) {
            expect({ id, exists: ids.has(id) }).toEqual({ id, exists: true });
        }
    });
});

describe("the scripts that drive the sheets", () => {
    const ui = readFileSync(join(client, "src/scripts/ui.ts"), "utf8");
    const mobile = readFileSync(join(client, "src/scripts/utils/mobile.ts"), "utf8");

    test("setUpUI sets the sheets up", () => {
        expect(ui).toContain("function setUpTouchSheets(");
        expect(ui).toMatch(/\n {4}setUpTouchSheets\(settingsMenu, customizeMenu\);/);
    });

    test("the two dialogs open and close through the sheet-aware helpers", () => {
        expect(ui).not.toMatch(/(?:settingsMenu|customizeMenu)\.fadeToggle\(/);
        for (const opener of ["#btn-settings", "#btn-settings-game", "#btn-customize"]) {
            const handler = between(ui, `$<HTMLButtonElement>("${opener}").on("click"`, "});");
            expect({ opener, sheetAware: handler.includes("openDialog(") }).toEqual({ opener, sheetAware: true });
        }
        for (const closer of ["#close-settings", "#close-customize"]) {
            const handler = between(ui, `$<HTMLButtonElement>("${closer}").on("click"`, ");\n");
            expect({ closer, sheetAware: handler.includes("closeDialog(") }).toEqual({ closer, sheetAware: true });
        }
    });

    test("inside the app the menu's footer row is not moved into the settings", () => {
        const appPage = between(mobile, "function setUpAppPage(", "\n}\n");
        for (const id of ["splash-version", "splash-partners", "tab-mobile-content", "app-about"]) {
            expect({ id, used: appPage.includes(id) }).toEqual({ id, used: false });
        }
    });
});
