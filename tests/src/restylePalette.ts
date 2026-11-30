/**
 * Palette pass: restyles every sprite under client/public/img/game
 * into the muted autumn palette.
 *
 * The input is always the UPSTREAM version of each file (`git show upstream/master:<path>`),
 * so running this twice produces the same output. Only colour values are rewritten;
 * geometry, width, height and viewBox are left untouched.
 *
 * Skips: files listed in restyleHandEdited.txt (hand-detailed, see docs/asset-notes.csv),
 * files that do not exist upstream, the Suroi logo sprites and the survivor_/zombie_ skins
 * (owned elsewhere).
 *
 * Usage: cd tests && bun src/restylePalette.ts [--dry]
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * CSS named colours. Upstream's sprites use ten of them (gray, silver, gold,
 * green, red, maroon, white, teal, purple, navy); the rest of the basic set is
 * here so a new sprite does not slip through unrecoloured. A name that is not
 * listed is left as it is.
 */
const colorNames: Readonly<Record<string, readonly [number, number, number]>> = {
    black: [0, 0, 0], white: [255, 255, 255], gray: [128, 128, 128], grey: [128, 128, 128],
    silver: [192, 192, 192], red: [255, 0, 0], maroon: [128, 0, 0], yellow: [255, 255, 0],
    olive: [128, 128, 0], lime: [0, 255, 0], green: [0, 128, 0], aqua: [0, 255, 255],
    teal: [0, 128, 128], blue: [0, 0, 255], navy: [0, 0, 128], fuchsia: [255, 0, 255],
    purple: [128, 0, 128], orange: [255, 165, 0], gold: [255, 215, 0], brown: [165, 42, 42]
};

const REPO = path.resolve(__dirname, "../..");
const GAME = "client/public/img/game";
const DRY = process.argv.includes("--dry");

const SKIP_EXACT = new Set([
    `${GAME}/emotes/suroi_logo.svg`,
    `${GAME}/emotes/suroi_general_chat.svg`,
    `${GAME}/badges/bdg_suroi_logo.svg`
]);
const SKIP_PATTERN = /\/skins\/(survivor_|zombie_)[^/]*$/;

const handEdited = new Set(
    fs.readFileSync(path.join(__dirname, "restyleHandEdited.txt"), "utf8")
        .split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#"))
);

// ---------------------------------------------------------------- colour maths

interface HSL { h: number, s: number, l: number } // h 0-360, s/l 0-1

function rgbToHsl(r: number, g: number, b: number): HSL {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return { h: 0, s: 0, l };
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h: number;
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return { h: h * 60, s, l };
}

function hslToHex({ h, s, l }: HSL): string {
    h = ((h % 360) + 360) % 360;
    s = clamp(s, 0, 1); l = clamp(l, 0, 1);
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x]
        : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
    const hex = (v: number): string => Math.round((v + m) * 255).toString(16).padStart(2, "0");
    return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function clamp(v: number, lo: number, hi: number): number { return Math.min(hi, Math.max(lo, v)); }

/** Moves hue `h` a fraction `t` of the shortest way toward `target`. */
function pullHue(h: number, target: number, t: number): number {
    const d = ((target - h + 540) % 360) - 180;
    return (h + d * t + 360) % 360;
}

function inRange(h: number, lo: number, hi: number): boolean {
    return lo <= hi ? h >= lo && h < hi : h >= lo || h < hi;
}

// ---------------------------------------------------------------- classes

type SpriteClass = "deciduous" | "evergreen" | "coded" | "skin" | "world";

const CODED_DIRS = new Set(["loot", "weapons", "equipment", "perks", "projectiles", "trails", "indicators", "emotes", "badges", "particles"]);
const EVERGREEN = /(^|[_/])(pine|spruce|fir|christmas)([_/.]|$)/;
const DECIDUOUS = /tree|bush|leaf|leaves|plant(?!er)|vine|hedge|lily|flower|stump/;

function classify(rel: string): SpriteClass {
    const sub = rel.slice(GAME.length + 1);
    const top = sub.split("/")[0];
    if (CODED_DIRS.has(top)) return "coded";
    if (top === "skins") return "skin";
    if (EVERGREEN.test(sub)) return "evergreen";
    if (DECIDUOUS.test(sub)) return "deciduous";
    return "world";
}

/**
 * Per-species autumn ranges for deciduous greens: [darkHue, lightHue, satMul, lightMul].
 * Darker shades get the lower (rustier) hue, lighter shades the higher (yellower) one.
 */
function speciesOf(rel: string): [number, number, number, number] {
    const n = `${path.basename(path.dirname(rel))}/${path.basename(rel)}`;
    if (/big_oak/.test(n)) return [6, 22, 1.0, 0.95]; // deep red-brown
    if (/birch/.test(n)) return [42, 50, 1.7, 1.2]; // pale straw-yellow
    if (/oak|maple/.test(n)) return [16, 32, 1.45, 1.28]; // rust-orange
    if (/blueberry/.test(n)) return [54, 64, 0.85, 1.05]; // olive
    if (/bush/.test(n)) return [38, 58, 1.0, 1.08]; // olive and ochre
    return [24, 52, 0.85, 0.92];
}

function worldRule(c: HSL): HSL {
    const { h, s, l } = c;
    if (s < 0.08) { // greys
        return { h: 38, s: Math.max(s, 0.06), l: l * 0.96 };
    }
    if (inRange(h, 65, 170)) { // greens
        return { h: pullHue(h, 75, 0.45), s: s * 0.55, l };
    }
    if (inRange(h, 170, 260)) { // blues, cyans
        return { h: pullHue(h, 200, 0.25), s: s * 0.5, l };
    }
    if (inRange(h, 260, 345)) { // purples, pinks
        return { h, s: s * 0.5, l };
    }
    if (inRange(h, 345, 20)) { // reds
        return { h: pullHue(h, 14, 0.5), s: s * 0.72, l: l * 0.9 };
    }
    // oranges, yellows, browns (20-65)
    return { h, s: s * 0.78, l: l * 0.93 };
}

function transform(c: HSL, cls: SpriteClass, rel: string): HSL {
    let out: HSL;
    switch (cls) {
        case "coded":
            out = { h: c.h, s: c.s * 0.82, l: c.l * 0.97 };
            break;
        case "skin":
            out = { h: c.h, s: c.s * 0.8, l: c.l };
            break;
        case "evergreen":
            out = inRange(c.h, 65, 170) && c.s >= 0.08
                ? { h: pullHue(c.h, 110, 0.5), s: c.s * 0.55, l: c.l * 0.85 }
                : worldRule(c);
            break;
        case "deciduous": {
            if (inRange(c.h, 65, 170) && c.s >= 0.08) {
                const [hDark, hLight, sMul, lMul] = speciesOf(rel);
                const t = clamp((c.l - 0.16) / 0.42, 0, 1);
                out = {
                    h: hDark + (hLight - hDark) * t,
                    s: clamp(c.s * sMul, 0.25, 0.6),
                    l: c.l * lMul
                };
            } else if (inRange(c.h, 20, 65) && c.s >= 0.08) { // trunks, branches
                out = { h: c.h, s: c.s * 0.85, l: c.l };
            } else if (/blueberry/.test(rel) && inRange(c.h, 170, 300) && c.s >= 0.08) {
                out = { h: 290, s: c.s * 0.35, l: c.l * 0.85 }; // dull purple berries
            } else {
                out = worldRule(c);
            }
            break;
        }
        default:
            out = worldRule(c);
    }
    if (c.l < 0.2) { // dark outlines: warm, less saturated, same value
        out = { h: pullHue(out.h, 30, 0.5), s: out.s * 0.6, l: c.l };
    } else if (c.l > 0.9) { // near-whites toward bone
        out = { h: 42, s: 0.25, l: Math.min(c.l, cls === "coded" || cls === "skin" ? 0.9 : 0.85) };
    }
    return out;
}

// ---------------------------------------------------------------- parsing

function parseColor(v: string): [number, number, number, string] | undefined {
    // returns r, g, b and an alpha suffix to preserve (for #rrggbbaa)
    let m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(v);
    if (m) {
        let hex = m[1];
        if (hex.length <= 4) hex = [...hex].map(ch => ch + ch).join("");
        return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16), hex.slice(6)];
    }
    m = /^rgba?\(\s*([\d.]+%?)\s*[, ]\s*([\d.]+%?)\s*[, ]\s*([\d.]+%?)\s*(?:[,/]\s*([\d.]+%?)\s*)?\)$/i.exec(v);
    if (m) {
        const ch = (s: string): number => s.endsWith("%") ? parseFloat(s) * 2.55 : parseFloat(s);
        let alpha = "";
        if (m[4] !== undefined) {
            const a = m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
            if (a < 1) alpha = Math.round(a * 255).toString(16).padStart(2, "0");
        }
        return [ch(m[1]), ch(m[2]), ch(m[3]), alpha];
    }
    const named = colorNames[v.toLowerCase()];
    if (named) return [...named, ""];
    return undefined;
}

const COLOR_RE = /(?<![\w-])(fill|stroke|stop-color|flood-color|color)(\s*:\s*|\s*=\s*["']?)(rgba?\([^)]*\)|#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])|[a-zA-Z]+)/g;

function restyle(svg: string, rel: string): string {
    const cls = classify(rel);
    return svg.replace(COLOR_RE, (all, prop: string, sep: string, value: string) => {
        if (/^(none|currentcolor|transparent|inherit|url)$/i.test(value)) return all;
        const rgb = parseColor(value);
        if (!rgb) return all;
        const out = transform(rgbToHsl(rgb[0], rgb[1], rgb[2]), cls, rel);
        return `${prop}${sep}${hslToHex(out)}${rgb[3]}`;
    });
}

// ---------------------------------------------------------------- main

function git(...args: string[]): string {
    const r = spawnSync("git", args, { cwd: REPO, encoding: "utf8", maxBuffer: 1 << 28 });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout;
}

const upstreamFiles = new Set(git("ls-tree", "-r", "--name-only", "upstream/master", GAME).split("\n").filter(Boolean));

function walk(dir: string, out: string[] = []): string[] {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p, out);
        else if (e.name.endsWith(".svg")) out.push(p);
    }
    return out;
}

const stats = { total: 0, written: 0, unchanged: 0, skippedHand: 0, skippedNotUpstream: 0, skippedOwned: 0 };
const byClass: Record<string, number> = {};

for (const abs of walk(path.join(REPO, GAME)).sort()) {
    const rel = path.relative(REPO, abs);
    stats.total++;
    if (SKIP_EXACT.has(rel) || SKIP_PATTERN.test(rel)) { stats.skippedOwned++; continue; }
    if (handEdited.has(rel)) { stats.skippedHand++; continue; }
    if (!upstreamFiles.has(rel)) { stats.skippedNotUpstream++; continue; }

    const upstream = git("show", `upstream/master:${rel}`);
    const result = restyle(upstream, rel);
    const current = fs.readFileSync(abs, "utf8");
    byClass[classify(rel)] = (byClass[classify(rel)] ?? 0) + 1;
    if (current === result) { stats.unchanged++; continue; }
    if (!DRY) fs.writeFileSync(abs, result);
    stats.written++;
}

console.log(stats, byClass);
