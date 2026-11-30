import type { HtmlTagDescriptor, Plugin } from "vite";
import { Brand, pageDescription, releaseHost, unfilledBrandSettings } from "../../../common/src/brand";

/**
 * Puts the game's identity from `common/src/brand.ts` into the HTML pages and the
 * web manifest, so renaming the game is a change to that one file.
 *
 * - Replaces `%BRAND_…%` and `%UPSTREAM_…%` placeholders in every HTML entry.
 *   An unknown placeholder fails the build.
 * - Writes the description and share-preview tags of every page. Addresses in
 *   them start with the token `__PUBLIC_URL__`, which the deployment replaces
 *   with its public address when it starts, so one build serves any host.
 *   Every page asks search engines not to index it (`ROBOTS_NOINDEX_TAG`). Only
 *   the deployment knows whether it is the released site, so it removes that
 *   tag when it starts, and only when the host of its public address is
 *   `Brand.domain`. The canonical link is written only when `Brand.domain` is set.
 * - Writes `release-host.txt` (`RELEASE_HOST_FILE`) on every build, which the
 *   deployment reads to know that host.
 * - Prints, on every build, the brand settings that are still empty.
 * - Generates `manifest.json` at build time and serves it in dev.
 *
 * TypeScript code imports `Brand` from `@common/brand` instead.
 */

const PLUGIN_NAME = "vite-brand-plugin";

const MANIFEST_FILE = "manifest.json";

/**
 * Written at the root of every build: `Brand.domain` as a bare lower-case host
 * and a newline, or nothing at all while it is empty. The deployment deletes
 * `ROBOTS_NOINDEX_TAG` only when the host of its public address equals it.
 */
export const RELEASE_HOST_FILE = "release-host.txt";

/** The content of `RELEASE_HOST_FILE`. */
export function releaseHostFile(): string {
    const host = releaseHost();
    return host === "" ? "" : `${host}\n`;
}
const ICON_DIR = "img/brand";

/** Replaced with the public address (scheme and host, no trailing slash) when the deployment starts. */
export const PUBLIC_URL_TOKEN = "__PUBLIC_URL__";

/**
 * Written into every page exactly like this. A deployment whose public host is
 * `Brand.domain` deletes this exact text from the HTML when it starts; every
 * other deployment (staging, tests, a fork) keeps it, so only the released
 * site can be indexed.
 */
export const ROBOTS_NOINDEX_TAG = "<meta name=\"robots\" content=\"noindex\">";

/** The share-preview image: written by `generate-page-images.ts`, committed, 1200 x 630. */
export const SHARE_IMAGE = { path: `${ICON_DIR}/share.png`, width: 1200, height: 630 } as const;

const escapeHtml = (text: string): string => text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const unescapeHtml = (text: string): string => text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

const domain = releaseHost();
const contact = Brand.contact.trim();

/** Text placeholders; their values are HTML-escaped. */
const PLACEHOLDERS: Readonly<Record<string, string>> = {
    BRAND_NAME: Brand.name,
    BRAND_SHORT_NAME: Brand.shortName,
    BRAND_TAGLINE: Brand.tagline,
    BRAND_DESCRIPTION: Brand.description,
    BRAND_PAGE_DESCRIPTION: pageDescription(),
    BRAND_THEME_COLOR: Brand.themeColor,
    BRAND_BACKGROUND_COLOR: Brand.backgroundColor,
    BRAND_REPO_URL: Brand.repoUrl,
    UPSTREAM_NAME: Brand.upstream.name,
    UPSTREAM_REPO_URL: Brand.upstream.repoUrl,
    UPSTREAM_LICENSE: Brand.upstream.license,
    UPSTREAM_LICENSE_URL: Brand.upstream.licenseUrl
};

/** The sentence that tells a reader how to reach whoever runs the game. */
function contactSentence(): string {
    const name = escapeHtml(Brand.name);
    if (contact === "") {
        return `A contact address for the people who run ${name} will be published on this page before the game's public launch.`;
    }
    const href = /^https:\/\//.test(contact) ? contact : `mailto:${contact}`;
    return `You can reach the people who run ${name} at <a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(contact)}</a>.`;
}

/** Placeholders whose values are HTML built here from escaped parts. */
const HTML_PLACEHOLDERS: Readonly<Record<string, string>> = {
    BRAND_CONTACT_SENTENCE: contactSentence(),
    // Nothing at all while the positioning line is empty
    BRAND_POSITIONING_PARAGRAPH: Brand.positioningLine.trim() === "" ? "" : `<p><strong>${escapeHtml(Brand.positioningLine.trim())}</strong></p>`
};

const PLACEHOLDER_PATTERN = /%((?:BRAND|UPSTREAM)_[A-Z0-9_]+)%/g;

export function replaceBrandPlaceholders(html: string, file: string): string {
    const unknown = new Set<string>();
    const result = html.replace(PLACEHOLDER_PATTERN, (match, key: string) => {
        const text = PLACEHOLDERS[key];
        if (text !== undefined) return escapeHtml(text);
        const markup = HTML_PLACEHOLDERS[key];
        if (markup !== undefined) return markup;
        unknown.add(match);
        return match;
    });
    if (unknown.size > 0) {
        throw new Error(`[${PLUGIN_NAME}] ${file}: unknown placeholder(s) ${[...unknown].join(", ")}. Known: ${[...Object.keys(PLACEHOLDERS), ...Object.keys(HTML_PLACEHOLDERS)].join(", ")}`);
    }
    return result;
}

/** The public path of a page: "/" for the main page, "/privacy/" for privacy/index.html. */
function pageDirectory(pagePath: string): string {
    const path = pagePath.startsWith("/") ? pagePath : `/${pagePath}`;
    return path.replace(/index\.html$/, "");
}

/**
 * The description, share-preview, canonical and robots tags of one page.
 * The pages themselves carry only `<title>`; everything else comes from here so
 * that every page says the same thing in the same way.
 */
export function pageMetaTags(pagePath: string, title: string, publicUrl = PUBLIC_URL_TOKEN): HtmlTagDescriptor[] {
    const directory = pageDirectory(pagePath);
    const description = pageDescription();
    const pageUrl = publicUrl + directory;
    const imageUrl = `${publicUrl}/${SHARE_IMAGE.path}`;
    const imageAlt = `${Brand.name}: survivors and zombies in an abandoned village`;
    const meta = (attrs: Record<string, string>): HtmlTagDescriptor => ({ tag: "meta", attrs, injectTo: "head" });

    const tags: HtmlTagDescriptor[] = [
        meta({ name: "description", content: description }),
        meta({ property: "og:type", content: "website" }),
        meta({ property: "og:site_name", content: Brand.name }),
        meta({ property: "og:title", content: title }),
        meta({ property: "og:description", content: description }),
        meta({ property: "og:url", content: pageUrl }),
        meta({ property: "og:image", content: imageUrl }),
        meta({ property: "og:image:type", content: "image/png" }),
        meta({ property: "og:image:width", content: String(SHARE_IMAGE.width) }),
        meta({ property: "og:image:height", content: String(SHARE_IMAGE.height) }),
        meta({ property: "og:image:alt", content: imageAlt }),
        meta({ name: "twitter:card", content: "summary_large_image" }),
        meta({ name: "twitter:title", content: title }),
        meta({ name: "twitter:description", content: description }),
        meta({ name: "twitter:image", content: imageUrl }),
        meta({ name: "twitter:image:alt", content: imageAlt })
    ];
    if (domain !== "") {
        tags.push({ tag: "link", attrs: { rel: "canonical", href: `https://${domain}${directory}` }, injectTo: "head" });
    }
    // Always: one build serves staging and the released site, and only the
    // deployment can tell them apart (see `ROBOTS_NOINDEX_TAG`)
    tags.push(meta({ name: "robots", content: "noindex" }));
    return tags;
}

/** The line every build prints about settings in `common/src/brand.ts` that are still empty. */
export function unfilledSettingsLine(): string {
    const unfilled = unfilledBrandSettings();
    if (unfilled.length === 0) return "Brand settings: all filled in.";
    const effects: string[] = [];
    if (unfilled.includes("POSITIONING_LINE")) effects.push("pages use the default description");
    if (unfilled.includes("DOMAIN")) effects.push("no canonical link, and no deployment can be indexed");
    if (unfilled.includes("DISCORD_URL")) effects.push("no Discord button unless config.js sets discordUrl");
    if (unfilled.includes("CONTACT")) effects.push("the privacy and terms pages say a contact address will be published");
    return `Brand settings not filled in yet (common/src/brand.ts): ${unfilled.join(", ")}. Until then: ${effects.join("; ")}.`;
}

export function buildManifest(): string {
    return JSON.stringify({
        name: Brand.name,
        short_name: Brand.shortName,
        description: Brand.description,
        theme_color: Brand.themeColor,
        background_color: Brand.backgroundColor,
        // Relative, so the same build works wherever it is served from
        id: "./",
        start_url: ".",
        scope: "./",
        display: "fullscreen",
        // Browsers without full screen for an installed app fall back to standalone
        display_override: ["fullscreen", "standalone"],
        orientation: "landscape",
        categories: ["games"],
        icons: [
            { src: `./${ICON_DIR}/icon-192.png`, type: "image/png", sizes: "192x192" },
            { src: `./${ICON_DIR}/icon-512.png`, type: "image/png", sizes: "512x512" },
            { src: `./${ICON_DIR}/emblem.svg`, type: "image/svg+xml", sizes: "any" },
            // Opaque, emblem inside the central safe zone, for Android's adaptive icon shapes
            { src: `./${ICON_DIR}/icon-maskable-512.png`, type: "image/png", sizes: "512x512", purpose: "maskable" }
        ]
    }, null, 2);
}

export function brand(): Plugin {
    // In development the pages are served from the dev server itself
    let devOrigin: string | undefined;

    return {
        name: PLUGIN_NAME,

        configResolved(config) {
            if (config.command === "serve") devOrigin = `http://localhost:${config.server.port ?? 3000}`;
        },

        buildStart() {
            console.log(unfilledSettingsLine());
        },

        transformIndexHtml: {
            // Before Vite's own %ENV% replacement and before other plugins read the page.
            order: "pre",
            handler(html, ctx) {
                const page = replaceBrandPlaceholders(html, ctx.filename);
                const title = unescapeHtml(/<title>([^<]*)<\/title>/.exec(page)?.[1]?.trim() ?? Brand.name);
                return {
                    html: page,
                    tags: pageMetaTags(ctx.path, title, devOrigin)
                };
            }
        },

        configureServer(server) {
            server.middlewares.use((req, res, next) => {
                if (req.url?.split("?")[0] !== `/${MANIFEST_FILE}`) {
                    next();
                    return;
                }
                res.setHeader("Content-Type", "application/manifest+json");
                res.end(buildManifest());
            });
        },

        generateBundle() {
            this.emitFile({ type: "asset", fileName: MANIFEST_FILE, source: buildManifest() });
            this.emitFile({ type: "asset", fileName: RELEASE_HOST_FILE, source: releaseHostFile() });
        }
    };
}
