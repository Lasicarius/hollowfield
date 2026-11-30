/**
 * The start-up side of `index.html`.
 *
 * - Fills the loading screen's tips (the menu's own tip line, read from `ui.ts`) and, when
 *   the private art overlay has one, the studio mark (`brand/studio-mark.svg`, inlined
 *   into the built page only; it never becomes a file of the build or of the repository).
 * - Loads the main page's stylesheets without blocking the first paint, so the inline
 *   loading screen is drawn before them. The page waits for them before showing the menu
 *   (`Boot.stylesReady`).
 * - Writes the boot manifest into the built page: the size of every start-up file (entry
 *   scripts and styles, translations, each sprite sheet image and its data module per mode
 *   and resolution, each sound file) and the content-hashed menu music names. The page
 *   adds up what this device fetches and shows real progress (`utils/boot.ts`).
 *
 * Text files are counted at their gzip size (level 1, what NGINX sends by default),
 * everything else at its size on disk.
 */
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { OutputBundle } from "rollup";
import type { Plugin } from "vite";
import type { BootFile, BootManifest, BootSheetSet } from "../../src/scripts/utils/boot";
import { MENU_MUSIC_PATTERN } from "./audio-spritesheet-plugin";
import { deferStylesheets, fillLoader, MANIFEST_PLACEHOLDER, readStudioMark, readTips } from "./boot-html";

const CLIENT_DIR = path.resolve(__dirname, "../..");

const gzipSize = (data: Buffer): number => gzipSync(data, { level: 1 }).byteLength;

/** Font faces the menu does not draw with (see `buildManifest`). */
export const MENU_SKIPS_FONT = /italic|extrabold|brands/i;

/** Builds the manifest from the written bundle and the main page that references it. */
export function buildManifest(outDir: string, bundle: OutputBundle, html: string): BootManifest {
    const sizeOnDisk = (file: string): number => statSync(path.join(outDir, file)).size;
    const wireSize = (file: string): number => {
        const data = readFileSync(path.join(outDir, file));
        return /\.(js|css|json|svg|txt|html)$/.test(file) ? gzipSize(data) : data.byteLength;
    };
    const fileOf = (f: string): BootFile => ({ f, b: wireSize(f) });

    // Exactly what the page asks for before its scripts run
    const entry = [...new Set(
        [...html.matchAll(/\s(?:src|href)="(?:\.?\/)?((?:scripts|styles)\/[^"]+\.(?:js|css))"/g)].map(match => match[1])
    )].map(fileOf);

    // Web fonts the entry styles declare and the menu draws with. Italic and extra-bold faces
    // and the brand icons are only fetched when something on the page uses them, so they
    // are not counted: a count must never wait for a file that may not come
    const fonts = [...new Set(
        entry.filter(file => file.f.endsWith(".css"))
            .flatMap(file => [...readFileSync(path.join(outDir, file.f), "utf8").matchAll(/url\(["']?(?:\.\.)?\/?(fonts\/[^"')]+\.woff2)["']?\)/g)].map(match => match[1]))
    )].filter(font => !MENU_SKIPS_FONT.test(font) && existsSync(path.join(outDir, font))).map(font => ({ f: font, b: sizeOnDisk(font) }));

    const chunks = Object.values(bundle).filter(item => item.type === "chunk");
    const chunkFor = (moduleId: string): string | undefined =>
        chunks.find(chunk => chunk.facadeModuleId === moduleId)?.fileName;

    const text: BootFile[] = [];
    for (const id of ["virtual:translations-manifest", "virtual:translations-en"]) {
        const file = chunkFor(id);
        if (file !== undefined) text.push(fileOf(file));
    }

    const sheets: Record<string, { low?: BootSheetSet, high?: BootSheetSet }> = {};
    const sounds: Record<string, BootFile> = {};
    for (const chunk of chunks) {
        const id = chunk.facadeModuleId ?? "";
        const sheet = /^virtual:image-spritesheets-(low|high)-res-(.+)$/.exec(id);
        if (sheet !== null) {
            const [, res, mode] = sheet;
            const images = [...new Set([...chunk.code.matchAll(/img\/atlases\/[^"'`\s\\]+?\.(?:webp|png|avif|jpg)/g)].map(match => match[0]))];
            (sheets[mode] ??= {})[res as "low" | "high"] = {
                data: fileOf(chunk.fileName),
                images: images.filter(image => existsSync(path.join(outDir, image))).map(image => ({ f: image, b: sizeOnDisk(image) }))
            };
            continue;
        }
        const sound = /^virtual:audio-spritesheet-(?!importer|no-preload)(.+)$/.exec(id);
        if (sound !== null) {
            const file = /audio\/atlases\/[^"'`\s\\]+?\.mp3/.exec(chunk.code)?.[0];
            if (file !== undefined && existsSync(path.join(outDir, file))) sounds[sound[1]] = { f: file, b: sizeOnDisk(file) };
        }
    }

    const music: Record<string, string> = {};
    for (const item of Object.values(bundle)) {
        if (item.type !== "asset") continue;
        const match = MENU_MUSIC_PATTERN.exec(item.fileName);
        if (match !== null) music[match[1]] = item.fileName;
    }

    return { v: 1, entry, text, fonts, sheets, sounds, music };
}

export function bootLoader(): Plugin[] {
    let outDir = path.join(CLIENT_DIR, "dist");
    const isMainPage = (pagePath: string): boolean => pagePath === "/index.html" || pagePath === "/";

    return [
        {
            name: "boot-loader:fill",
            transformIndexHtml: {
                order: "pre",
                handler(html, ctx) {
                    if (!isMainPage(ctx.path)) return html;
                    const tips = readTips();
                    if (tips.length === 0) console.warn("boot-loader: no tips found in ui.ts (marqueeTexts)");
                    const mark = readStudioMark();
                    if (mark !== undefined) console.log("boot-loader: studio mark from the art overlay inlined");
                    return fillLoader(html, tips, mark);
                }
            }
        },
        {
            name: "boot-loader:build",
            apply: "build",
            configResolved(config) {
                outDir = path.resolve(config.root, config.build.outDir);
            },
            transformIndexHtml: {
                order: "post",
                handler(html, ctx) {
                    return isMainPage(ctx.path) ? deferStylesheets(html) : html;
                }
            },
            writeBundle(_options, bundle) {
                const page = path.join(outDir, "index.html");
                const html = readFileSync(page, "utf8");
                const manifest = buildManifest(outDir, bundle, html);
                const json = JSON.stringify(manifest).replace(/</g, "\\u003c");
                const replaced = html
                    .replace(`"${MANIFEST_PLACEHOLDER}"`, json)
                    .replace(`'${MANIFEST_PLACEHOLDER}'`, json);
                if (replaced === html) throw new Error("boot-loader: the boot manifest placeholder is missing from index.html");
                writeFileSync(page, replaced);
                const kb = (bytes: number): string => `${Math.round(bytes / 1000)} kB`;
                const low = manifest.sheets.normal?.low;
                console.log(
                    `boot-loader: manifest written (entry ${manifest.entry.length} files, ${kb(manifest.entry.reduce((a, f) => a + f.b, 0))}; `
                    + `sheets for ${Object.keys(manifest.sheets).join(", ") || "none"}; normal low-res ${low === undefined ? "absent" : kb(low.images.reduce((a, f) => a + f.b, low.data.b))}; `
                    + `sounds ${Object.keys(manifest.sounds).length}; music ${Object.keys(manifest.music ?? {}).length})`
                );
            }
        }
    ];
}
