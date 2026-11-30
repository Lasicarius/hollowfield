/**
 * Compresses the text files of a built client once, at the highest gzip
 * level and the highest Brotli quality, next to each file (`main-1a2b.js`
 * gets `main-1a2b.js.gz` and `main-1a2b.js.br`), so NGINX can send a copy
 * (`gzip_static on`, `brotli_static on`) instead of compressing every
 * response on the fly at a low level.
 *
 *   bun deploy/precompress.ts client/dist
 *
 * Run after every client build (the image does it when it is built). The pages
 * (`*.html`) and config.js are left out: deploy/prepare-client.ts writes them
 * at start and compresses them itself. Files under 1024 bytes are left out too,
 * as NGINX does (gzip_min_length). Images, fonts and sounds are already
 * compressed and are not touched.
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const dist = process.argv[2];
if (dist === undefined || !statSync(dist, { throwIfNoEntry: false })?.isDirectory()) {
    console.error("Usage: bun deploy/precompress.ts <built client folder>");
    process.exit(1);
}

/** The types NGINX compresses (gzip_types in deploy/nginx.conf.template), by extension */
const textExtensions = [".js", ".mjs", ".css", ".json", ".svg", ".txt", ".webmanifest", ".xml"];
const minBytes = 1024;

let files = 0;
let before = 0;
let after = 0;
let afterBrotli = 0;

function walk(folder: string): void {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) {
            walk(path);
            continue;
        }
        if (!entry.isFile() || !textExtensions.some(extension => entry.name.endsWith(extension))) continue;
        if (relative(dist, path) === "config.js") continue;

        const content = readFileSync(path);
        if (content.byteLength < minBytes) continue;
        const compressed = gzipSync(content, { level: 9 });
        writeFileSync(`${path}.gz`, compressed);
        const brotli = brotliCompressSync(content, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
        writeFileSync(`${path}.br`, brotli);
        files++;
        before += content.byteLength;
        after += compressed.byteLength;
        afterBrotli += brotli.byteLength;
    }
}

walk(dist);
const kb = (bytes: number): string => `${(bytes / 1024).toFixed(0)} KB`;
console.log(`Precompressed ${files} files: ${kb(before)} -> ${kb(after)} (gzip -9), ${kb(afterBrotli)} (Brotli 11)`);
