/**
 * Regenerates the images the web pages need besides the brand icons.
 *
 * Run from `client/` after changing any sprite it uses or the brand colours:
 *
 *     bun vite/plugins/generate-page-images.ts
 *
 * Writes:
 * - `public/img/brand/share.png`: the 1200 x 630 picture shown when a link to the
 *   game is shared (`og:image`). It is composed only from this repository's own
 *   sprites (village ground and trail colours, building roofs, trees, the
 *   survivor and zombie skins, the emblem), so it never contains art from
 *   outside the repository, and it carries no text: the title travels in the
 *   page's own tags;
 * - `public/favicon.ico`: the emblem at 16, 32 and 48 pixels, for browsers and
 *   tools that ask for `/favicon.ico` whatever the page says;
 * - `public/img/backgrounds/menu.jpg`: the main menu draws this picture over its
 *   background colour when the file exists. Until a picture is chosen for it,
 *   it is a plain fill of that same colour, so the menu looks the same and the
 *   request is not a 404;
 * - `public/img/backgrounds/menu-wide.png`: the 1600 x 900 village behind the menu
 *   on phones and tablets, from the same sprites as the share picture.
 *
 * Everything is rasterised with the repository's own sprite packer, the same way
 * `generate-brand-icons.ts` does it. The outputs are committed; the build does
 * not run this script.
 */
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import spritesheetc from "spritesheetc";
import { Brand } from "../../../common/src/brand";
import { Modes } from "../../../common/src/definitions/modes";

const PUBLIC = "public";
const GAME = path.join(PUBLIC, "img/game");

/** Rasterises one SVG document to a PNG file of its own width and height. */
function renderPng(svg: string, output: string): void {
    const work = mkdtempSync(path.join(tmpdir(), "page-image-"));
    const name = path.basename(output, ".png");
    const input = path.join(work, `${name}.svg`);
    writeFileSync(input, svg);
    const [file] = spritesheetc.buildSpritesheets({
        inputs: [input],
        outputDir: work,
        atlasName: name,
        formats: ["png"],
        resolutions: [1],
        allowTrimming: false,
        allowRotation: false,
        padding: 0,
        cache: false
    });
    if (file === undefined) throw new Error(`No PNG written for ${output}`);
    mkdirSync(path.dirname(output), { recursive: true });
    renameSync(file.endsWith(".png") ? file : `${file}.png`, output);
    rmSync(work, { recursive: true, force: true });
}

const round = (n: number): number => Math.round(n * 100) / 100;

// ------------------------------------------------------------------ sprites

interface Sprite {
    readonly href: string
    readonly width: number
    readonly height: number
}

const spriteCache = new Map<string, Sprite>();

/** A sprite file as an embeddable image, with the size the game draws it at (its root width and height). */
function sprite(file: string): Sprite {
    const cached = spriteCache.get(file);
    if (cached) return cached;
    const source = readFileSync(path.join(GAME, file), "utf8");
    const root = /<svg[^>]*>/.exec(source)?.[0] ?? "";
    const width = Number(/\swidth="([\d.]+)"/.exec(root)?.[1]);
    const height = Number(/\sheight="([\d.]+)"/.exec(root)?.[1]);
    if (!(width > 0 && height > 0)) throw new Error(`${file}: root <svg> needs a numeric width and height`);
    const result = { href: `data:image/svg+xml;base64,${Buffer.from(source).toString("base64")}`, width, height };
    spriteCache.set(file, result);
    return result;
}

/** Draws a sprite centred on (x, y), scaled and turned by `angle` degrees, as the game anchors sprites. */
function place(file: string, x: number, y: number, scale = 1, angle = 0): string {
    const { href, width, height } = sprite(file);
    const w = width * scale;
    const h = height * scale;
    return `<g transform="translate(${round(x)} ${round(y)}) rotate(${round(angle)})">`
        + `<image href="${href}" x="${round(-w / 2)}" y="${round(-h / 2)}" width="${round(w)}" height="${round(h)}"/></g>`;
}

/**
 * A player as the game draws one: the body, and the two fists ahead of it at the
 * default fist positions (38, -35) and (38, 35), all turned to face `angle`.
 */
function player(skin: "survivor" | "zombie", x: number, y: number, angle: number, scale: number): string {
    const reach = skin === "zombie" ? 46 : 38;
    const spread = skin === "zombie" ? 30 : 35;
    const radians = angle * Math.PI / 180;
    const fist = (side: number): string => {
        const fx = reach * Math.cos(radians) - side * spread * Math.sin(radians);
        const fy = reach * Math.sin(radians) + side * spread * Math.cos(radians);
        return place(`skins/${skin}_fist.svg`, x + fx * scale, y + fy * scale, scale);
    };
    return fist(-1) + fist(1) + place(`skins/${skin}_base.svg`, x, y, scale, angle);
}

// --------------------------------------------------------------- the picture

const WIDTH = 1200;
const HEIGHT = 630;
const { colors } = Modes.normal;
const INK = "#1c1a17";

/** How much smaller than the sprites' own size everything is drawn, as a zoomed-out camera would. */
const S = 0.55;

function sharePicture(): string {
    const layers: string[] = [];

    // Ground and a dirt trail across it
    layers.push(`<rect width="${WIDTH}" height="${HEIGHT}" fill="${colors.grass}"/>`);
    layers.push(`<path d="M-20 470 C 260 420 420 520 640 470 S 1000 360 1220 400 L 1220 470 C 1000 430 860 540 640 545 S 260 495 -20 545 Z" fill="${colors.trail}"/>`);

    // Roofs: the church at the left edge, the barn at the right, a hay shed and a carport
    layers.push(place("buildings/village_church/village_church_ceiling.svg", 120, 210, 2 * S * 0.62, 90));
    layers.push(place("buildings/barn/barn_ceiling.svg", 1080, 150, S * 0.82, -4));
    layers.push(place("buildings/hay_shed/hay_shed_ceiling_1.svg", 880, 560, S * 0.95, 8));
    layers.push(place("buildings/carport/carport_ceiling.svg", 330, 690, S * 0.55, 0));

    // Survivors on the trail, zombies coming at them out of the trees
    layers.push(player("survivor", 560, 470, -20, S * 1.25));
    layers.push(player("survivor", 650, 520, -15, S * 1.25));
    layers.push(player("survivor", 500, 545, 205, S * 1.25));
    layers.push(player("zombie", 770, 395, 160, S * 1.25));
    layers.push(player("zombie", 830, 470, 185, S * 1.25));
    layers.push(player("zombie", 340, 470, 10, S * 1.25));
    layers.push(player("zombie", 720, 600, 230, S * 1.25));

    // Trees and bushes over everything on the ground, as in the game
    layers.push(place("obstacles/bush/bush.svg", 960, 420, S * 1.1));
    layers.push(place("obstacles/bush/bush.svg", 410, 600, S));
    layers.push(place("obstacles/oak_tree_normal/oak_tree_leaves_1.svg", 300, 40, S * 1.05, 20));
    layers.push(place("obstacles/pine_tree/pine_tree.svg", 840, 40, S * 0.95));
    layers.push(place("obstacles/birch_tree_normal/birch_tree_leaves_1.svg", 1130, 520, S * 0.9, -30));
    layers.push(place("obstacles/oak_tree_normal/oak_tree_leaves_2.svg", 60, 590, S * 0.9, 70));
    layers.push(place("obstacles/pine_tree/pine_tree.svg", 1010, 640, S * 0.8, 40));

    // The emblem in the middle, on a plate of the brand colour with an ink edge
    const emblem = readFileSync(path.join(PUBLIC, "img/brand/emblem.svg"), "utf8").trim();
    const emblemInner = /^<svg[^>]*>([\s\S]*)<\/svg>$/.exec(emblem)?.[1];
    if (emblemInner === undefined) throw new Error("emblem.svg must be one <svg> with a 64 x 64 viewBox");
    const cx = 600;
    const cy = 250;
    const side = 210;
    layers.push(`<circle cx="${cx}" cy="${cy}" r="${side * 0.78}" fill="${Brand.backgroundColor}" stroke="${INK}" stroke-width="10"/>`);
    layers.push(`<g transform="translate(${cx - side / 2} ${cy - side / 2}) scale(${side / 64})">${emblemInner}</g>`);

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">${layers.join("")}</svg>`;
}

renderPng(sharePicture(), path.join(PUBLIC, "img/brand/share.png"));

/**
 * The picture behind the menu on phones and tablets: the village seen from above, wider
 * than the share picture and with nothing in the middle, since the menu draws its own
 * content over it under a dark veil. The edges carry the roofs and trees, so that any
 * phone's crop of it still shows the village; the middle is ground, the trail and a
 * few figures.
 */
function menuPicture(): string {
    const width = 1600;
    const height = 900;
    const layers: string[] = [];
    const s = 0.6;

    layers.push(`<rect width="${width}" height="${height}" fill="${colors.grass}"/>`);
    layers.push(`<path d="M-20 640 C 300 560 560 700 860 610 S 1300 470 1620 520 L 1620 600 C 1320 560 1120 720 860 705 S 300 650 -20 730 Z" fill="${colors.trail}"/>`);
    layers.push(`<path d="M980 -20 C 940 160 1040 300 900 470 L 980 480 C 1110 310 1020 160 1070 -20 Z" fill="${colors.trail}"/>`);

    layers.push(place("buildings/village_church/village_church_ceiling.svg", 150, 250, 2 * s * 0.6, 90));
    layers.push(place("buildings/barn/barn_ceiling.svg", 1450, 200, s * 0.8, -6));
    layers.push(place("buildings/hay_shed/hay_shed_ceiling_1.svg", 1240, 800, s * 1.1, 6));
    layers.push(place("buildings/carport/carport_ceiling.svg", 420, 960, s * 0.55, 0));

    layers.push(place("obstacles/pickup_truck/pickup_truck.svg", 640, 470, s * 0.75, -12));
    layers.push(place("obstacles/hay_bale/hay_bale.svg", 1120, 430, s * 0.8, 20));
    layers.push(place("obstacles/hay_bale/hay_bale.svg", 1185, 500, s * 0.8, -10));
    layers.push(place("obstacles/barrel/barrel.svg", 470, 600, s * 0.8));
    layers.push(place("obstacles/rock/rock_2.svg", 1560, 640, s));
    layers.push(place("obstacles/rock/rock_4.svg", 760, 820, s * 0.9));

    layers.push(player("survivor", 700, 650, -10, s * 1.25));
    layers.push(player("survivor", 790, 700, 10, s * 1.25));
    layers.push(player("survivor", 620, 720, 200, s * 1.25));
    layers.push(player("zombie", 980, 600, 175, s * 1.25));
    layers.push(player("zombie", 1060, 660, 190, s * 1.25));
    layers.push(player("zombie", 940, 330, 120, s * 1.25));
    layers.push(player("zombie", 1320, 560, 185, s * 1.25));
    layers.push(player("zombie", 380, 700, 15, s * 1.25));

    layers.push(place("obstacles/bush/bush.svg", 1010, 160, s * 1.1));
    layers.push(place("obstacles/bush/bush.svg", 540, 830, s));
    layers.push(place("obstacles/bush/bush.svg", 1380, 880, s * 0.9));
    layers.push(place("obstacles/oak_tree_normal/oak_tree_leaves_1.svg", 420, 60, s * 1.05, 20));
    layers.push(place("obstacles/pine_tree/pine_tree.svg", 760, 40, s));
    layers.push(place("obstacles/birch_tree_normal/birch_tree_leaves_1.svg", 1580, 420, s * 0.9, -30));
    layers.push(place("obstacles/oak_tree_normal/oak_tree_leaves_2.svg", 40, 760, s * 0.95, 70));
    layers.push(place("obstacles/pine_tree/pine_tree.svg", 1050, 900, s * 0.85, 40));
    layers.push(place("obstacles/oak_tree_normal/oak_tree_leaves_1.svg", 1230, 20, s * 0.9, -40));

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${layers.join("")}</svg>`;
}

renderPng(menuPicture(), path.join(PUBLIC, "img/backgrounds/menu-wide.png"));

// ------------------------------------------------------------------ favicon

/**
 * An .ico file holding PNG images (supported by every browser in use), one per
 * size, made from the emblem with a transparent background.
 */
function writeFavicon(sizes: readonly number[], output: string): void {
    const emblem = readFileSync(path.join(PUBLIC, "img/brand/emblem.svg"), "utf8").trim();
    const inner = /^<svg[^>]*>([\s\S]*)<\/svg>$/.exec(emblem)?.[1] ?? "";
    const images = sizes.map(size => {
        const work = mkdtempSync(path.join(tmpdir(), "favicon-"));
        const file = path.join(work, `favicon-${size}.png`);
        renderPng(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">${inner}</svg>`, file);
        const png = readFileSync(file);
        rmSync(work, { recursive: true, force: true });
        return { size, png };
    });

    const header = Buffer.alloc(6 + 16 * images.length);
    header.writeUInt16LE(0, 0); // reserved
    header.writeUInt16LE(1, 2); // 1 = icon
    header.writeUInt16LE(images.length, 4);
    let offset = header.length;
    images.forEach(({ size, png }, i) => {
        const entry = 6 + 16 * i;
        header.writeUInt8(size >= 256 ? 0 : size, entry); // width
        header.writeUInt8(size >= 256 ? 0 : size, entry + 1); // height
        header.writeUInt8(0, entry + 2); // no palette
        header.writeUInt8(0, entry + 3); // reserved
        header.writeUInt16LE(1, entry + 4); // colour planes
        header.writeUInt16LE(32, entry + 6); // bits per pixel
        header.writeUInt32LE(png.length, entry + 8);
        header.writeUInt32LE(offset, entry + 12);
        offset += png.length;
    });
    writeFileSync(output, Buffer.concat([header, ...images.map(image => image.png)]));
}

writeFavicon([16, 32, 48], path.join(PUBLIC, "favicon.ico"));

// ------------------------------------------------------- menu background

/**
 * A baseline JPEG of one flat colour, 8 x 8 pixels (the menu stretches it to
 * cover the screen). A single colour needs only the average (DC) value of each
 * of the three colour channels, so the whole encoder is a few lines.
 */
function flatJpeg(hex: string): Buffer {
    const [r, g, b] = [1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16));
    const channels = [
        0.299 * r + 0.587 * g + 0.114 * b,
        128 - 0.168736 * r - 0.331264 * g + 0.5 * b,
        128 + 0.5 * r - 0.418688 * g - 0.081312 * b
    ];

    const bytes: number[] = [];
    const u16 = (n: number): void => {
        bytes.push(n >> 8, n & 0xff);
    };
    const segment = (marker: number, body: number[]): void => {
        bytes.push(0xff, marker);
        u16(body.length + 2);
        bytes.push(...body);
    };

    bytes.push(0xff, 0xd8); // start of image
    segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]); // JFIF, no thumbnail
    segment(0xdb, [0, ...new Array<number>(64).fill(1)]); // quantisation table 0: all ones
    segment(0xc0, [8, 0, 8, 0, 8, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]); // 8 x 8, three channels
    // DC table: twelve 4-bit codes, code k for value size k
    segment(0xc4, [0x00, 0, 0, 0, 12, ...new Array<number>(12).fill(0), ...Array.from({ length: 12 }, (_, k) => k)]);
    // AC table: a single 1-bit code for "end of block"
    segment(0xc4, [0x10, 1, ...new Array<number>(15).fill(0), 0x00]);
    segment(0xda, [3, 1, 0x00, 2, 0x00, 3, 0x00, 0, 63, 0]);

    // Entropy-coded data: per channel, the DC value then "end of block"
    let bits = "";
    for (const value of channels) {
        const dc = Math.round(8 * (value - 128));
        const size = dc === 0 ? 0 : Math.floor(Math.log2(Math.abs(dc))) + 1;
        bits += size.toString(2).padStart(4, "0");
        if (size > 0) bits += (dc > 0 ? dc : dc + (1 << size) - 1).toString(2).padStart(size, "0");
        bits += "0";
    }
    bits = bits.padEnd(Math.ceil(bits.length / 8) * 8, "1");
    for (let i = 0; i < bits.length; i += 8) {
        const byte = Number.parseInt(bits.slice(i, i + 8), 2);
        bytes.push(byte);
        if (byte === 0xff) bytes.push(0);
    }

    bytes.push(0xff, 0xd9); // end of image
    return Buffer.from(bytes);
}

mkdirSync(path.join(PUBLIC, "img/backgrounds"), { recursive: true });
writeFileSync(path.join(PUBLIC, "img/backgrounds/menu.jpg"), flatJpeg(Brand.backgroundColor));

console.log("Share image, favicon.ico and menu background written to", PUBLIC);
