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

    test("elements made for the sheets are hidden on a desktop", () => {
        expect(sheetStyles).toMatch(/html:not\(\.touch-device\) \.sheet-only,\s*html:not\(\.touch-device\) \.sheet-hint \{\s*display: none !important;/);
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

    test("every id the settings and loadout code looks up exists", () => {
        const wanted = new Set<string>();
        for (const file of scriptFiles(join(client, "src/scripts"))) {
            const source = readFileSync(file, "utf8");
            for (const match of source.matchAll(/getElementById\("([\w-]+)"\)/g)) wanted.add(match[1]);
            for (const match of source.matchAll(/\$(?:<[^>]+>)?\("#([\w-]+)"\)/g)) wanted.add(match[1]);
        }
        // only the ids of the two dialogs and what the sheets add: other parts of the page are
        // filled in by script (region list, HUD pieces) and are not this test's concern
        const dialogIds = new Set(Array.from((settings + loadout).matchAll(/\bid="([^"]+)"/g), match => match[1]));
        const looked = [...wanted].filter(id => dialogIds.has(id) || id.startsWith("settings-sheet") || id.startsWith("loadout-sheet") || id === "sheet-language-select");
        expect(looked.length).toBeGreaterThan(40);
        for (const id of looked) expect({ id, exists: ids.has(id) }).toEqual({ id, exists: true });
        for (const id of ["settings-sheet-nav", "settings-sheet-back", "settings-sheet-title", "settings-sheet-build", "sheet-language-select", "loadout-sheet-skin", "loadout-sheet-skin-name", "splash-version", "splash-partners", "splash-version-text"]) {
            expect({ id, exists: ids.has(id) }).toEqual({ id, exists: true });
        }
    });
});
