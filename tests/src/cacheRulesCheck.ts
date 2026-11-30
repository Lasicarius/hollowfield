/*
    Checks the caching rules of deploy/nginx.conf.template against a built
    client: every file the rules cache for a year must have a content hash in
    its name, the run-time files must never be stored, and everything else is
    revalidated. A hashed file outside the year-long rule is listed (it works,
    it is only revalidated more than it needs).

    The locations are read from the template itself, so a change there is
    checked as it is. NGINX is not run: this checks which location each path
    falls in, the way NGINX picks among regular-expression locations (the
    first that matches, in order) before the catch-all `location /`.

    Run with: cd tests && bun src/cacheRulesCheck.ts [built client folder]
    (default: client/dist; build it first with SPRITESHEET_MODES=normal bun build:client)
    Exits non-zero if any check fails.
*/

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
    if (ok) {
        passed++;
        console.log(`  ok    ${name}`);
    } else {
        failed++;
        console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
    }
}

const template = readFileSync(resolve(__dirname, "../../deploy/nginx.conf.template"), "utf8");

/** The regular-expression locations of the template with the Cache-Control each sets, in order */
const locations: Array<{ pattern: RegExp, cache: string }> = [];
for (const match of template.matchAll(/location ~ (\S+) \{([^}]*)\}/g)) {
    const cache = /add_header Cache-Control "([^"]+)"/.exec(match[2])?.[1];
    if (cache !== undefined) locations.push({ pattern: new RegExp(match[1]), cache });
}
const fallback = /location \/ \{[^}]*add_header Cache-Control "([^"]+)"/.exec(template)?.[1] ?? "(none)";

function cacheFor(path: string): string {
    return locations.find(location => location.pattern.test(path))?.cache ?? fallback;
}

const immutable = "public, max-age=31536000, immutable";

/**
 * Whether a file name carries a content hash: the build names hashed files
 * `<name>-<hash>.<ext>` (eight characters from Vite, eight hexadecimal digits
 * for the sound atlases, sixteen for the sprite sheets, which may be followed
 * by a sheet number).
 */
function isHashed(path: string): boolean {
    const name = path.split("/").at(-1) ?? "";
    const stem = name.replace(/(\.[a-z0-9]+)+$/i, "");
    return /-[A-Za-z0-9_-]{8}$/.test(stem) || /-[0-9a-f]{8,}(-\d+)?$/.test(stem);
}

console.log(`Locations in the template: ${locations.map(l => `${l.pattern.source} -> ${l.cache}`).join("; ")}; otherwise ${fallback}\n`);

console.log("Paths the rules must place");
const expectations: [string, string][] = [
    ["/index.html", "no-cache"],
    ["/", "no-cache"],
    ["/privacy/index.html", "no-cache"],
    ["/config.js", "no-store"],
    ["/build.json", "no-store"],
    ["/scripts/main-DHl4yk4e.js", immutable],
    ["/styles/main-AbCdEf12.css", immutable],
    ["/fonts/Inter-Bold-BOs3KVhN.woff2", immutable],
    ["/img/atlases/normal@0.5x-9231f7b1419ed69c-1.webp", immutable],
    ["/audio/atlases/normal-38b6dde9.mp3", immutable],
    // Menu music moved under the hashed assets, by either route the build has
    ["/assets/menu_music-Bx3kQ9aZ.mp3", immutable],
    ["/audio/atlases/menu-1a2b3c4d.mp3", immutable],
    ["/audio/music/menu_music.mp3", "no-cache"],
    ["/img/brand/share.png", "no-cache"],
    ["/manifest.json", "no-cache"],
    ["/release-host.txt", "no-cache"],
    ["/config.js.gz", "no-cache"]
];
for (const [path, expected] of expectations) {
    check(`${path}: ${expected}`, cacheFor(path) === expected, `got ${cacheFor(path)}`);
}

// The start script may inline the run-time configuration ahead of a page's
// <meta charset>, pushing it past the first 1024 bytes a browser scans for it,
// so the encoding has to come with the response's Content-Type
console.log("\nEncoding");
const httpBlock = /\nhttp \{([\s\S]*?)\n {4}server \{/.exec(template)?.[1] ?? "";
check("pages are sent with charset=utf-8 in their Content-Type (charset utf-8 in the http block)",
    /^\s*charset utf-8;/m.test(httpBlock));

const dist = resolve(process.argv[2] ?? resolve(__dirname, "../../client/dist"));
if (!existsSync(dist) || !statSync(dist).isDirectory()) {
    console.log(`\nNo built client at ${dist}: the files of a real build were not checked.`);
} else {
    console.log(`\nEvery file of the build in ${dist}`);
    const files: string[] = [];
    const walk = (folder: string): void => {
        for (const entry of readdirSync(folder, { withFileTypes: true })) {
            const path = join(folder, entry.name);
            if (entry.isDirectory()) walk(path);
            else if (entry.isFile()) files.push(`/${relative(dist, path)}`);
        }
    };
    walk(dist);

    const cachedUnhashed = files.filter(path => cacheFor(path) === immutable && !isHashed(path.replace(/\.(gz|br)$/, "")));
    check(`no file cached for a year lacks a content hash (${files.filter(p => cacheFor(p) === immutable).length} files)`,
        cachedUnhashed.length === 0, cachedUnhashed.slice(0, 10).join(", "));

    const runtime = files.filter(path => /^\/(config\.js|build\.json)$/.test(path));
    check("config.js and build.json are never stored", runtime.every(path => cacheFor(path) === "no-store"), runtime.join(", "));

    const pages = files.filter(path => path.endsWith(".html"));
    check(`every page is revalidated (${pages.length} pages)`, pages.length > 0 && pages.every(path => cacheFor(path) === "no-cache"));

    const unknown = files.filter(path => ![immutable, "no-store", "no-cache"].includes(cacheFor(path)));
    check("every file falls under one of the three rules", unknown.length === 0, unknown.slice(0, 10).join(", "));

    const hashedRevalidated = files.filter(path => cacheFor(path) === "no-cache" && isHashed(path) && !path.endsWith(".gz"));
    console.log(hashedRevalidated.length === 0
        ? "        (no hashed file is left to revalidation)"
        : `        (hashed files only revalidated, which is safe: ${hashedRevalidated.slice(0, 8).join(", ")}${hashedRevalidated.length > 8 ? ", ..." : ""})`);

    const music = files.filter(path => /menu_music|\/music\//.test(path));
    console.log(`        (menu music in this build: ${music.map(path => `${path} -> ${cacheFor(path) === immutable ? "immutable" : cacheFor(path)}`).join(", ") || "none"})`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
