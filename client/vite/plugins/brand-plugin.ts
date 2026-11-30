import type { HtmlTagDescriptor, Plugin } from "vite";
import { Brand } from "../../../common/src/brand";

/**
 * Puts the game's identity from `common/src/brand.ts` into the HTML pages and the
 * web manifest, so renaming the game is a change to that one file.
 *
 * - Replaces `%BRAND_…%` and `%UPSTREAM_…%` placeholders in every HTML entry.
 *   An unknown placeholder fails the build.
 * - Adds the canonical link and the absolute-URL meta tags only when
 *   `Brand.siteUrl` is set, so no page names a host we do not own.
 * - Generates `manifest.json` at build time and serves it in dev.
 *
 * TypeScript code imports `Brand` from `@common/brand` instead.
 */

const PLUGIN_NAME = "vite-brand-plugin";

const MANIFEST_FILE = "manifest.json";
const ICON_DIR = "img/brand";

const escapeHtml = (text: string): string => text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const siteUrl = Brand.siteUrl.replace(/\/+$/, "");

const PLACEHOLDERS: Readonly<Record<string, string>> = {
    BRAND_NAME: Brand.name,
    BRAND_SHORT_NAME: Brand.shortName,
    BRAND_TAGLINE: Brand.tagline,
    BRAND_DESCRIPTION: Brand.description,
    BRAND_THEME_COLOR: Brand.themeColor,
    BRAND_BACKGROUND_COLOR: Brand.backgroundColor,
    BRAND_SITE_URL: siteUrl,
    BRAND_REPO_URL: Brand.repoUrl,
    UPSTREAM_NAME: Brand.upstream.name,
    UPSTREAM_REPO_URL: Brand.upstream.repoUrl,
    UPSTREAM_LICENSE: Brand.upstream.license,
    UPSTREAM_LICENSE_URL: Brand.upstream.licenseUrl
};

const PLACEHOLDER_PATTERN = /%((?:BRAND|UPSTREAM)_[A-Z0-9_]+)%/g;

export function replaceBrandPlaceholders(html: string, file: string): string {
    const unknown = new Set<string>();
    const result = html.replace(PLACEHOLDER_PATTERN, (match, key: string) => {
        const value = PLACEHOLDERS[key];
        if (value === undefined) {
            unknown.add(match);
            return match;
        }
        return escapeHtml(value);
    });
    if (unknown.size > 0) {
        throw new Error(`[${PLUGIN_NAME}] ${file}: unknown placeholder(s) ${[...unknown].join(", ")}. Known: ${Object.keys(PLACEHOLDERS).join(", ")}`);
    }
    return result;
}

/** Tags that need an absolute URL. Empty when there is no production domain yet. */
function absoluteUrlTags(pagePath: string): HtmlTagDescriptor[] {
    if (siteUrl === "") return [];

    const pageUrl = siteUrl + pagePath.replace(/index\.html$/, "");
    const imageUrl = `${siteUrl}/${ICON_DIR}/icon-512.png`;
    const meta = (attrs: Record<string, string>): HtmlTagDescriptor => ({ tag: "meta", attrs, injectTo: "head" });
    return [
        { tag: "link", attrs: { rel: "canonical", href: pageUrl }, injectTo: "head" },
        meta({ property: "og:url", content: pageUrl }),
        meta({ property: "og:image", content: imageUrl }),
        meta({ name: "twitter:image", content: imageUrl })
    ];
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
    return {
        name: PLUGIN_NAME,

        transformIndexHtml: {
            // Before Vite's own %ENV% replacement and before other plugins read the page.
            order: "pre",
            handler(html, ctx) {
                return {
                    html: replaceBrandPlaceholders(html, ctx.filename),
                    tags: absoluteUrlTags(ctx.path)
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
        }
    };
}
