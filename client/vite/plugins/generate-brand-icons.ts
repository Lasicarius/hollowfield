/**
 * Regenerates every image derived from the brand emblem.
 *
 * Run from `client/` after editing `public/img/brand/emblem.svg`:
 *
 *     bun vite/plugins/generate-brand-icons.ts
 *
 * Writes:
 * - `public/img/brand/icon-192.png` and `icon-512.png` (web manifest, touch icon),
 *   rasterised with the repo's own sprite packer;
 * - the three logo sprites whose IDs are frozen (`suroi_logo`, `suroi_general_chat`,
 *   `bdg_suroi_logo`), keeping each file's own width, height and viewBox so the
 *   sprite sheets and definitions do not change.
 *
 * The outputs are committed; the build does not run this script.
 */
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import spritesheetc from "spritesheetc";

const BRAND_DIR = "public/img/brand";
const EMBLEM = path.join(BRAND_DIR, "emblem.svg");

const emblem = readFileSync(EMBLEM, "utf8").trim();
const inner = /^<svg[^>]*>([\s\S]*)<\/svg>$/.exec(emblem)?.[1];
const viewBox = /viewBox="0 0 (\d+(?:\.\d+)?) \1"/.exec(emblem)?.[1];
if (inner === undefined || viewBox === undefined) {
    throw new Error(`${EMBLEM} must be one square <svg> with viewBox="0 0 N N"`);
}
const emblemSize = Number(viewBox);

// PNG icons: the packer writes a PNG the size of the SVG's width and height.
for (const size of [192, 512]) {
    const work = mkdtempSync(path.join(tmpdir(), "brand-icon-"));
    const input = path.join(work, `icon-${size}.svg`);
    writeFileSync(input, `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${emblemSize} ${emblemSize}">${inner}</svg>`);
    const [file] = spritesheetc.buildSpritesheets({
        inputs: [input],
        outputDir: work,
        atlasName: `icon-${size}`,
        formats: ["png"],
        resolutions: [1],
        allowTrimming: false,
        allowRotation: false,
        padding: 0
    });
    if (file === undefined) throw new Error(`No PNG written for ${size} px`);
    renameSync(file.endsWith(".png") ? file : `${file}.png`, path.join(BRAND_DIR, `icon-${size}.png`));
    rmSync(work, { recursive: true, force: true });
}

// Frozen sprites: same root element, new contents scaled into its viewBox with a margin.
const MARGIN = 0.04;
for (const sprite of [
    "public/img/game/emotes/suroi_logo.svg",
    "public/img/game/emotes/suroi_general_chat.svg",
    "public/img/game/badges/bdg_suroi_logo.svg"
]) {
    const source = readFileSync(sprite, "utf8");
    const width = /<svg[^>]*\swidth="([^"]+)"/.exec(source)?.[1];
    const height = /<svg[^>]*\sheight="([^"]+)"/.exec(source)?.[1];
    const box = /<svg[^>]*\sviewBox="([^"]+)"/.exec(source)?.[1];
    if (width === undefined || height === undefined || box === undefined) {
        throw new Error(`${sprite}: root <svg> needs width, height and viewBox`);
    }
    const [x, y, w, h] = box.trim().split(/[\s,]+/).map(Number);
    const side = Math.min(w, h) * (1 - 2 * MARGIN);
    const scale = side / emblemSize;
    const dx = x + (w - side) / 2;
    const dy = y + (h - side) / 2;
    const round = (n: number): number => Math.round(n * 10000) / 10000;
    writeFileSync(
        sprite,
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${box}"><g transform="translate(${round(dx)} ${round(dy)}) scale(${round(scale)})">${inner}</g></svg>\n`
    );
}

console.log("Brand icons and logo sprites regenerated from", EMBLEM);
