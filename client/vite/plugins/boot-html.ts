/**
 * The loading screen's build-time text helpers, kept free of Vite so that tests can load
 * them (see `boot-plugin.ts`).
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveOverlayDir } from "./art-overlay";

const CLIENT_DIR = path.resolve(__dirname, "../..");

/** The placeholder the inline script holds until the build replaces it. */
export const MANIFEST_PLACEHOLDER = "__BOOT_MANIFEST__";

/** The menu's tip line (`marqueeTexts` in `ui.ts`), so both show the same tips. */
export function readTips(source = readFileSync(path.join(CLIENT_DIR, "src/scripts/ui.ts"), "utf8")): string[] {
    const list = /const\s+marqueeTexts\s*=\s*\[([\s\S]*?)\];/.exec(source)?.[1];
    if (list === undefined) return [];
    return [...list.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(match => JSON.parse(`"${match[1]}"`) as string);
}

/**
 * The studio mark prepared for inlining: comments and the XML prolog removed, the part ids
 * turned into `data-part` (the page holds two copies), `extra` added to the root element.
 * Undefined when the file is not an SVG.
 */
export function prepareMark(svg: string, extra: string): string | undefined {
    const body = svg
        .replace(/<\?xml[\s\S]*?\?>/g, "")
        .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<script[\s\S]*?<\/script>/gi, "")
        .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*')/gi, "")
        .trim();
    if (!/^<svg\b/i.test(body)) return undefined;
    return body
        .replace(/\sid="(ab-[a-z]+)"/g, ' data-part="$1"')
        .replace(/^<svg\b/i, `<svg ${extra}`);
}

/** `brand/studio-mark.svg` from the overlay, if there is one. */
export function readStudioMark(env: Record<string, string | undefined> = process.env): string | undefined {
    const dir = resolveOverlayDir(env);
    if (dir === undefined) return undefined;
    const file = path.join(dir, "brand", "studio-mark.svg");
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

const escapeHtml = (text: string): string =>
    text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Fills the tip and mark placeholders of the main page. */
export function fillLoader(html: string, tips: readonly string[], mark: string | undefined): string {
    const small = mark === undefined ? undefined : prepareMark(mark, 'class="boot-mark" focusable="false"');
    const intro = mark === undefined
        ? undefined
        : prepareMark(mark.replace(/\s(role|aria-label)="[^"]*"/g, ""), 'class="boot-intro-mark" aria-hidden="true" focusable="false"');
    // JSON inside a script element: "</" must not end the element early
    const tipsJson = JSON.stringify(tips).replace(/</g, "\\u003c");
    return html
        .replace("<!--boot:tips-->", tipsJson)
        .replace("<!--boot:mark-->", small ?? "")
        .replace("<!--boot:mark-intro-->", intro ?? "")
        .replace("<!--boot:tip-->", escapeHtml(tips[0] ?? ""));
}

/** Stylesheet links become preloads that turn into stylesheets when they arrive. */
export function deferStylesheets(html: string): string {
    return html.replace(
        /<link rel="stylesheet"([^>]*?)\shref="([^"]+\.css)"([^>]*)>/g,
        (_match, before: string, href: string, after: string) =>
            `<link rel="preload" as="style"${before} href="${href}"${after} data-boot-style onload="this.onload=null;this.rel='stylesheet'">`
    );
}
