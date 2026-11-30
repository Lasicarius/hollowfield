/**
 * Prepares a built client for the address it is served at. Run through
 * deploy/prepare-client.sh after every client build and at every start; the
 * container's entrypoint runs it at start.
 *
 *   PUBLIC_URL=https://play.example.com bun deploy/prepare-client.ts [client/dist]
 *   PUBLIC_URL=... bun deploy/prepare-client.ts --origins
 *
 * With a folder it:
 *  - writes config.js, the client's run-time configuration: the API address
 *    (PUBLIC_URL), the web address for invite links (WEB_URL, else PUBLIC_URL),
 *    the community link (DISCORD_URL) and the fallback list of regions
 *    (`regions`: this server, then every entry of REGIONS, as `{ id, apiUrl }`);
 *  - writes every built page from the page as built: PUBLIC_URL in for the
 *    __PUBLIC_URL__ token (canonical links, share cards), the noindex robots
 *    tag removed when the build's release-host.txt names the host of
 *    PUBLIC_URL, and the configuration script tag replaced by the same
 *    configuration inline (one request less before the page can start);
 *  - writes a gzip copy (level 9) and a Brotli copy (quality 11) next to each
 *    file it writes, for NGINX's gzip_static and brotli_static, and removes a
 *    stale one.
 *
 * The pages as built are kept in .html-templates next to the folder, with the
 * build id they came from. A new build (another id in build.json, or a page
 * that still has its token or its configuration tag) replaces them, so a run
 * after a rebuild never puts an old page back, and a second run with the same
 * settings writes the same files.
 *
 * With --origins it prints the default origin allow-list instead: PUBLIC_URL,
 * WEB_URL and the address of every region in REGIONS, comma-separated.
 *
 * Every value is checked before it is written: an address is a scheme, a host
 * and an optional port, nothing else; a value that does not fit is left out
 * with a warning (PUBLIC_URL itself stops the script).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { isRegionId, parseRegions, plainOrigin, type RegionEntry } from "../server/src/utils/regionList";

function env(name: string): string | undefined {
    const value = process.env[name]?.trim();
    return value ? value : undefined;
}

const warn = (text: string): void => console.error(text);

// ---------------------------------------------------------------- settings

const publicUrl = plainOrigin(process.env.PUBLIC_URL ?? "");
if (publicUrl === undefined) {
    warn("PUBLIC_URL must be a plain address such as https://play.example.com (scheme, host, optional port, no path)");
    process.exit(1);
}
const insecureAllowed = process.env.ALLOW_INSECURE === "1";

const webUrl = ((): string => {
    const raw = env("WEB_URL");
    if (raw === undefined) return publicUrl;
    const origin = plainOrigin(raw);
    if (origin === undefined || (!origin.startsWith("https://") && !insecureAllowed)) {
        warn("WEB_URL is not a plain https:// address (scheme, host, optional port, no path); using PUBLIC_URL");
        return publicUrl;
    }
    return origin;
})();

const discordUrl = ((): string | undefined => {
    const raw = env("DISCORD_URL");
    if (raw === undefined) return undefined;
    if (/^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]{0,252}(:[0-9]{1,5})?(\/[A-Za-z0-9._~/-]{0,200})?$/.test(raw)) return raw;
    warn("DISCORD_URL is not a plain https:// address; the Discord link is left out");
    return undefined;
})();

const otherRegions = ((): RegionEntry[] => {
    const raw = env("REGIONS");
    if (raw === undefined) return [];
    const parsed = parseRegions(raw);
    if ("value" in parsed) return parsed.value;
    warn(`REGIONS ignored: ${parsed.problem}`);
    return [];
})();

const ownId = ((): string | undefined => {
    const id = env("REGION_ID") ?? "local";
    if (isRegionId(id)) return id;
    warn("REGION_ID must be 1 to 16 of a-z, 0-9 and -; this server is left out of the fallback region list");
    return undefined;
})();

/** The fallback list: this server first, then the others (without this server's id or address again). */
const fallbackRegions = [
    ...(ownId === undefined ? [] : [{ id: ownId, apiUrl: publicUrl }]),
    ...otherRegions
        .filter(r => r.id !== ownId && r.apiUrl !== publicUrl)
        .map(r => ({ id: r.id, apiUrl: r.apiUrl }))
];

if (process.argv[2] === "--origins") {
    const origins = [publicUrl, webUrl, ...otherRegions.map(r => r.apiUrl)];
    console.log([...new Set(origins)].join(","));
    process.exit(0);
}

// ------------------------------------------------------------ config.js

/**
 * JSON that is also safe inside an inline script: `<` could close the script
 * element, and the two line separators end a line in older JavaScript.
 */
function scriptSafeJson(value: unknown): string {
    return JSON.stringify(value)
        .replace(/</g, "\\u003c")
        .replace(new RegExp(String.fromCharCode(0x2028), "g"), "\\u2028")
        .replace(new RegExp(String.fromCharCode(0x2029), "g"), "\\u2029");
}

const config: Record<string, unknown> = { apiUrl: publicUrl, webUrl };
if (discordUrl !== undefined) config.discordUrl = discordUrl;
config.regions = fallbackRegions;
const configScript = `window.__GAME_CONFIG__ = Object.assign(${scriptSafeJson(config)}, window.__GAME_CONFIG__);`;

const dist = resolve(process.argv[2] ?? join(import.meta.dir, "../client/dist")).replace(/\/+$/, "");
if (!existsSync(dist) || !statSync(dist).isDirectory()) {
    warn(`No built client at ${dist}`);
    process.exit(1);
}

/** Smallest file worth a gzip copy, as NGINX's gzip_min_length in the image */
const gzipMinBytes = 1024;

/** Writes a file, and compressed copies of it when it is large enough (stale copies are removed). */
function writeServed(path: string, content: string): void {
    writeFileSync(path, content);
    const bytes = Buffer.byteLength(content);
    if (bytes >= gzipMinBytes) {
        writeFileSync(`${path}.gz`, gzipSync(content, { level: 9 }));
        writeFileSync(`${path}.br`, brotliCompressSync(content, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }));
    } else {
        rmSync(`${path}.gz`, { force: true });
        rmSync(`${path}.br`, { force: true });
    }
}

writeServed(join(dist, "config.js"), `${configScript}\n`);

// ---------------------------------------------------------------- pages

const robotsTag = "<meta name=\"robots\" content=\"noindex\">";
const publicToken = "__PUBLIC_URL__";
/** The tag the build puts in every page: ./config.js on the main page, ../config.js one folder down */
const configTag = /<script src="(?:\.\/|(?:\.\.\/)+)config\.js"><\/script>/g;

const releaseHost = ((): string => {
    const file = join(dist, "release-host.txt");
    if (!existsSync(file)) return "";
    return (readFileSync(file, "utf8").split("\n")[0] ?? "").replace(/\s/g, "").toLowerCase();
})();
const publicHost = publicUrl.replace(/^[a-z]+:\/\//, "").replace(/:\d+$/, "").toLowerCase();
const indexed = releaseHost !== "" && releaseHost === publicHost;

/** The build id of the client in the folder, or "" when it has none */
const buildId = ((): string => {
    try {
        const parsed = JSON.parse(readFileSync(join(dist, "build.json"), "utf8")) as { buildId?: unknown };
        return typeof parsed.buildId === "string" ? parsed.buildId : "";
    } catch {
        return "";
    }
})();

const templates = join(dirname(dist), ".html-templates");
const templateBuildFile = join(templates, ".build-id");
if (existsSync(templates)) {
    const kept = existsSync(templateBuildFile) ? readFileSync(templateBuildFile, "utf8").trim() : undefined;
    if (kept !== buildId) {
        // Pages kept from another build: the pages in the folder are the new build's
        console.log(`Page templates: a new build (${buildId || "no id"}); the kept pages are replaced`);
        rmSync(templates, { recursive: true, force: true });
    }
}
mkdirSync(templates, { recursive: true });
writeFileSync(templateBuildFile, `${buildId}\n`);

function htmlFiles(folder: string): string[] {
    const found: string[] = [];
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) found.push(...htmlFiles(path));
        else if (entry.isFile() && entry.name.endsWith(".html")) found.push(path);
    }
    return found;
}

let written = 0;
for (const page of htmlFiles(dist)) {
    const template = join(templates, relative(dist, page));
    const current = readFileSync(page, "utf8");
    configTag.lastIndex = 0;
    const asBuilt = current.includes(publicToken) || configTag.test(current);

    let source: string;
    if (asBuilt || (!existsSync(template) && current.includes(robotsTag))) {
        // The page as the build wrote it: keep it as the template
        mkdirSync(dirname(template), { recursive: true });
        writeFileSync(template, current);
        source = current;
    } else if (existsSync(template)) {
        source = readFileSync(template, "utf8");
    } else {
        continue; // nothing in this page depends on where it is served
    }

    // split/join rather than replace: nothing in the values is a pattern
    let content = source.split(publicToken).join(publicUrl);
    if (indexed) content = content.split(robotsTag).join("");
    content = content.replace(configTag, () => `<script>${configScript}</script>`);
    writeServed(page, content);
    written++;
}

console.log(`Web address:     ${webUrl}`);
console.log(`Fallback regions: ${fallbackRegions.map(r => r.id).join(", ") || "none"}`);
console.log(`Discord link:    ${discordUrl ?? "none"}`);
console.log(`Indexing:        ${indexed ? `allowed (${publicHost} is the released host)` : "off (pages keep noindex)"}`);
console.log(`Pages written:   ${written}, configuration inline`);
