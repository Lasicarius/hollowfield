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
 * - `public/img/backgrounds/menu-wide.jpg`: the 1600 x 900 village behind the menu
 *   on phones and tablets, from the same sprites as the share picture. It is drawn
 *   under a dark veil, so it is stored as a JPEG of modest quality (about 100 KB
 *   where the PNG was 300 KB), with the small encoder below.
 *
 * Everything is rasterised with the repository's own sprite packer, the same way
 * `generate-brand-icons.ts` does it. The outputs are committed; the build does
 * not run this script.
 */
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";
import spritesheetc from "spritesheetc";
import { Brand } from "../../../common/src/brand";
import { Modes } from "../../../common/src/definitions/modes";

const PUBLIC = "public";
/** JPEG quality of the menu picture on phones and tablets (it sits under a 62% dark veil) */
const MENU_PICTURE_QUALITY = 70;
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

// ------------------------------------------------------------------ JPEG

/** Reads an 8-bit, non-interlaced RGB or RGBA PNG (what the sprite packer writes) as RGB pixels on black. */
function readPng(file: string): { width: number, height: number, rgb: Uint8Array } {
    const data = readFileSync(file);
    let width = 0;
    let height = 0;
    let channels = 0;
    const compressed: Buffer[] = [];
    for (let pos = 8; pos < data.length;) {
        const length = data.readUInt32BE(pos);
        const type = data.toString("ascii", pos + 4, pos + 8);
        const body = data.subarray(pos + 8, pos + 8 + length);
        if (type === "IHDR") {
            width = body.readUInt32BE(0);
            height = body.readUInt32BE(4);
            const [depth, colour, , , interlace] = body.subarray(8, 13);
            if (depth !== 8 || (colour !== 2 && colour !== 6) || interlace !== 0) {
                throw new Error(`${file}: only 8-bit, non-interlaced RGB or RGBA PNGs are read`);
            }
            channels = colour === 6 ? 4 : 3;
        } else if (type === "IDAT") {
            compressed.push(body);
        } else if (type === "IEND") {
            break;
        }
        pos += 12 + length;
    }

    const raw = inflateSync(Buffer.concat(compressed));
    const stride = width * channels;
    const rgb = new Uint8Array(width * height * 3);
    let previous = new Uint8Array(stride);
    for (let y = 0; y < height; y++) {
        const filter = raw[y * (stride + 1)];
        const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
        const current = new Uint8Array(stride);
        for (let x = 0; x < stride; x++) {
            const a = x >= channels ? current[x - channels] : 0;
            const b = previous[x];
            const c = x >= channels ? previous[x - channels] : 0;
            let predicted = 0;
            switch (filter) {
                case 1: predicted = a; break;
                case 2: predicted = b; break;
                case 3: predicted = (a + b) >> 1; break;
                case 4: {
                    const p = a + b - c;
                    const pa = Math.abs(p - a);
                    const pb = Math.abs(p - b);
                    const pc = Math.abs(p - c);
                    predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
                    break;
                }
            }
            current[x] = (line[x] + predicted) & 0xff;
        }
        for (let x = 0; x < width; x++) {
            const alpha = channels === 4 ? current[x * 4 + 3] / 255 : 1;
            for (let k = 0; k < 3; k++) rgb[(y * width + x) * 3 + k] = Math.round(current[x * channels + k] * alpha);
        }
        previous = current;
    }
    return { width, height, rgb };
}

/** The order in which a JPEG stores the 64 coefficients of a block: diagonal by diagonal */
const ZIGZAG: readonly number[] = (() => {
    const order: number[] = [];
    for (let sum = 0; sum < 15; sum++) {
        const cells: number[] = [];
        for (let row = Math.max(0, sum - 7); row <= Math.min(7, sum); row++) cells.push(row * 8 + sum - row);
        // odd diagonals run from the top right down, even ones from the bottom left up
        order.push(...(sum % 2 === 1 ? cells : cells.reverse()));
    }
    return order;
})();

/** The example quantisation tables of the JPEG standard (Annex K), row by row */
const LUMA_TABLE = [
    16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55,
    14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
    18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
    49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99
];
const CHROMA_TABLE = Array.from({ length: 64 }, (_, i) => {
    const corner = [17, 18, 24, 47, 18, 21, 26, 66, 24, 26, 56, 99, 47, 66, 99, 99];
    const row = i >> 3;
    const column = i & 7;
    return row < 4 && column < 4 ? corner[row * 4 + column] : 99;
});

/**
 * An optimal Huffman table for the given symbol counts, limited to 16-bit codes, as the
 * JPEG standard describes it (Annex K.2). Returns the table as stored in the file (code
 * counts per length, then the symbols) and each symbol's code.
 */
function huffmanTable(counts: readonly number[]): { stored: number[], codes: Map<number, { code: number, length: number }> } {
    const frequency = [...counts, 1]; // symbol 256 reserves the all-ones code
    const size = new Array<number>(257).fill(0);
    const next = new Array<number>(257).fill(-1);
    for (;;) {
        let v1 = -1;
        let v2 = -1;
        for (let i = 0; i < 257; i++) {
            if (frequency[i] === 0) continue;
            if (v1 === -1 || frequency[i] <= frequency[v1]) v1 = i;
        }
        for (let i = 0; i < 257; i++) {
            if (frequency[i] === 0 || i === v1) continue;
            if (v2 === -1 || frequency[i] <= frequency[v2]) v2 = i;
        }
        if (v2 === -1) break;
        frequency[v1] += frequency[v2];
        frequency[v2] = 0;
        for (let i = v1; ; i = next[i]) {
            size[i]++;
            if (next[i] === -1) {
                next[i] = v2;
                break;
            }
        }
        for (let i = v2; i !== -1; i = next[i]) size[i]++;
    }

    const bits = new Array<number>(33).fill(0);
    for (const length of size) {
        if (length > 32) throw new Error("JPEG: a Huffman code longer than 32 bits");
        if (length > 0) bits[length]++;
    }
    for (let i = 32; i > 16; i--) {
        while (bits[i] > 0) {
            let j = i - 2;
            while (bits[j] === 0) j--;
            bits[i] -= 2;
            bits[i - 1]++;
            bits[j + 1] += 2;
            bits[j]--;
        }
    }
    let longest = 16;
    while (bits[longest] === 0) longest--;
    bits[longest]--; // the reserved code

    const symbols = Array.from({ length: 256 }, (_, i) => i)
        .filter(i => size[i] > 0)
        .sort((a, b) => size[a] - size[b] || a - b);
    const codes = new Map<number, { code: number, length: number }>();
    let code = 0;
    let index = 0;
    for (let length = 1; length <= 16; length++) {
        for (let n = 0; n < bits[length]; n++) codes.set(symbols[index++], { code: code++, length });
        code <<= 1;
    }
    return { stored: [...bits.slice(1, 17), ...symbols], codes };
}

/**
 * Encodes RGB pixels as a baseline JPEG with 4:2:0 colour and optimal Huffman tables.
 * `quality` follows the usual 1 to 100 scale of the standard's example tables.
 */
function encodeJpeg({ width, height, rgb }: { width: number, height: number, rgb: Uint8Array }, quality: number): Buffer {
    const scale = quality < 50 ? 5000 / quality : 200 - 2 * quality;
    const quantise = (table: readonly number[]): number[] => table.map(q => Math.min(255, Math.max(1, Math.floor((q * scale + 50) / 100))));
    const tables = [quantise(LUMA_TABLE), quantise(CHROMA_TABLE)];

    // Colour planes, the size of whole 16 x 16 blocks, the edge pixels repeated
    const columns = Math.ceil(width / 16);
    const rows = Math.ceil(height / 16);
    const planeWidth = columns * 16;
    const planeHeight = rows * 16;
    const luma = new Float32Array(planeWidth * planeHeight);
    const blue = new Float32Array(planeWidth * planeHeight);
    const red = new Float32Array(planeWidth * planeHeight);
    for (let y = 0; y < planeHeight; y++) {
        for (let x = 0; x < planeWidth; x++) {
            const source = (Math.min(y, height - 1) * width + Math.min(x, width - 1)) * 3;
            const [r, g, b] = [rgb[source], rgb[source + 1], rgb[source + 2]];
            const i = y * planeWidth + x;
            luma[i] = 0.299 * r + 0.587 * g + 0.114 * b;
            blue[i] = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
            red[i] = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
        }
    }

    const cosines = Array.from({ length: 64 }, (_, i) => {
        const [x, u] = [i >> 3, i & 7];
        return Math.cos((2 * x + 1) * u * Math.PI / 16) * (u === 0 ? Math.SQRT1_2 : 1) / 2;
    });
    /** One 8 x 8 block: level shift, DCT, quantisation, in the stored order */
    const block = (sample: (x: number, y: number) => number, table: readonly number[]): Int16Array => {
        const rowsDone = new Float32Array(64);
        for (let y = 0; y < 8; y++) {
            for (let u = 0; u < 8; u++) {
                let sum = 0;
                for (let x = 0; x < 8; x++) sum += (sample(x, y) - 128) * cosines[x * 8 + u];
                rowsDone[y * 8 + u] = sum;
            }
        }
        const out = new Int16Array(64);
        for (let u = 0; u < 8; u++) {
            for (let v = 0; v < 8; v++) {
                let sum = 0;
                for (let y = 0; y < 8; y++) sum += rowsDone[y * 8 + u] * cosines[y * 8 + v];
                out[v * 8 + u] = Math.round(sum / table[v * 8 + u]);
            }
        }
        return Int16Array.from(ZIGZAG, i => out[i]);
    };

    // Every block in file order: per 16 x 16 unit, four of light, then one each of colour
    const blocks: Array<{ data: Int16Array, component: 0 | 1 | 2 }> = [];
    for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
            const left = column * 16;
            const top = row * 16;
            for (const [dx, dy] of [[0, 0], [8, 0], [0, 8], [8, 8]]) {
                blocks.push({ component: 0, data: block((x, y) => luma[(top + dy + y) * planeWidth + left + dx + x], tables[0]) });
            }
            for (const [component, plane] of [[1, blue], [2, red]] as const) {
                blocks.push({
                    component,
                    data: block((x, y) => {
                        const i = (top + 2 * y) * planeWidth + left + 2 * x;
                        return (plane[i] + plane[i + 1] + plane[i + planeWidth] + plane[i + planeWidth + 1]) / 4;
                    }, tables[1])
                });
            }
        }
    }

    const category = (value: number): number => (value === 0 ? 0 : Math.floor(Math.log2(Math.abs(value))) + 1);
    /** The symbols of every block, each with the extra bits that follow it */
    const symbols = (visit: (table: number, symbol: number, extra: number, extraLength: number) => void): void => {
        const previous = [0, 0, 0];
        for (const { data, component } of blocks) {
            const table = component === 0 ? 0 : 1;
            const difference = data[0] - previous[component];
            previous[component] = data[0];
            const size = category(difference);
            visit(table * 2, size, difference < 0 ? difference + (1 << size) - 1 : difference, size);
            let run = 0;
            for (let k = 1; k < 64; k++) {
                const value = data[k];
                if (value === 0) {
                    run++;
                    continue;
                }
                while (run > 15) {
                    visit(table * 2 + 1, 0xf0, 0, 0);
                    run -= 16;
                }
                const bits = category(value);
                visit(table * 2 + 1, (run << 4) | bits, value < 0 ? value + (1 << bits) - 1 : value, bits);
                run = 0;
            }
            if (run > 0) visit(table * 2 + 1, 0x00, 0, 0);
        }
    };

    // First pass: count the symbols of each of the four tables (light DC, light AC, colour DC, colour AC)
    const counts = Array.from({ length: 4 }, () => new Array<number>(256).fill(0));
    symbols((table, symbol) => { counts[table][symbol]++; });
    const huffman = counts.map(huffmanTable);

    const bytes: number[] = [];
    const u16 = (n: number): void => { bytes.push(n >> 8, n & 0xff); };
    const segment = (marker: number, body: readonly number[]): void => {
        bytes.push(0xff, marker);
        u16(body.length + 2);
        bytes.push(...body);
    };
    bytes.push(0xff, 0xd8); // start of image
    segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]); // JFIF, no thumbnail
    tables.forEach((table, id) => segment(0xdb, [id, ...ZIGZAG.map(i => table[i])]));
    segment(0xc0, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
    huffman.forEach(({ stored }, i) => segment(0xc4, [((i & 1) << 4) | (i >> 1), ...stored]));
    segment(0xda, [3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]);

    // Second pass: the entropy-coded data
    let buffer = 0;
    let count = 0;
    const put = (value: number, length: number): void => {
        for (let bit = length - 1; bit >= 0; bit--) {
            buffer = (buffer << 1) | ((value >> bit) & 1);
            if (++count === 8) {
                bytes.push(buffer);
                if (buffer === 0xff) bytes.push(0);
                buffer = 0;
                count = 0;
            }
        }
    };
    symbols((table, symbol, extra, extraLength) => {
        const entry = huffman[table].codes.get(symbol);
        if (entry === undefined) throw new Error(`JPEG: symbol ${symbol} has no code`);
        put(entry.code, entry.length);
        put(extra, extraLength);
    });
    if (count > 0) put(0x7f, 8 - count); // pad the last byte with ones

    bytes.push(0xff, 0xd9); // end of image
    return Buffer.from(bytes);
}

/**
 * The menu picture as a JPEG: flat art under a dark veil loses nothing a player can see at
 * this quality, and the file is a third of the PNG's size.
 */
function writeJpeg(svg: string, output: string, quality: number): void {
    const work = mkdtempSync(path.join(tmpdir(), "page-jpeg-"));
    const png = path.join(work, `${path.basename(output, ".jpg")}.png`);
    renderPng(svg, png);
    writeFileSync(output, encodeJpeg(readPng(png), quality));
    rmSync(work, { recursive: true, force: true });
}

writeJpeg(menuPicture(), path.join(PUBLIC, "img/backgrounds/menu-wide.jpg"), MENU_PICTURE_QUALITY);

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
