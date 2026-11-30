/**
 * Sprite list resolution for the image spritesheet plugin.
 *
 * 1. Each mode manifest (`public/img/game/manifests/<mode>.txt`) is expanded into an explicit,
 *    ordered list of SVG files, the same way `spritesheetc` reads manifests.
 * 2. The list is de-duplicated by frame name (file name without extension), keeping the first
 *    occurrence. `spritesheetc` would otherwise pack every duplicate and keep only one frame entry.
 * 3. An optional private art overlay replaces frames by name and adds new frames.
 *
 * This file has no Vite dependency so scripts (for example `tests/src/assetMap.ts`) can reuse it.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import path from "path";

/** `client/` */
export const CLIENT_DIR = path.resolve(__dirname, "../..");
/** Repository root */
export const REPO_ROOT = path.resolve(CLIENT_DIR, "..");
export const MANIFEST_DIR = path.join(CLIENT_DIR, "public", "img", "game", "manifests");

export const frameName = (file: string): string => path.basename(file, path.extname(file));

function listSvgsRecursive(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
        if (!entry.endsWith(".svg")) continue;
        const file = path.join(dir, entry);
        if (statSync(file).isFile()) out.push(file);
    }
    // Sorted, like spritesheetc sorts its inputs, so the result does not depend on the file system.
    return out.sort();
}

/**
 * Expands a manifest into the ordered list of SVG files it names (absolute paths), duplicates included.
 * Lines are paths relative to `client/`; `#` starts a comment line; a line may name an `.svg` file,
 * a directory (searched recursively for `.svg` files) or another `.txt` manifest.
 */
export function expandManifest(manifest: string, baseDir = CLIENT_DIR, seen: string[] = []): string[] {
    const absolute = path.resolve(baseDir, manifest);
    if (seen.includes(absolute)) {
        throw new Error(`Manifest include cycle: ${[...seen, absolute].join(" -> ")}`);
    }
    if (!existsSync(absolute)) throw new Error(`Manifest entry not found: ${manifest}`);

    if (absolute.endsWith(".svg")) return [absolute];
    if (absolute.endsWith(".txt")) {
        const out: string[] = [];
        for (const rawLine of readFileSync(absolute, "utf8").split(/\r?\n/)) {
            if (rawLine.startsWith("#") || rawLine.trim() === "") continue;
            out.push(...expandManifest(rawLine, baseDir, [...seen, absolute]));
        }
        return out;
    }
    if (statSync(absolute).isDirectory()) return listSvgsRecursive(absolute);
    throw new Error(`Unsupported manifest entry: ${manifest}`);
}

/** Keeps the first file for each frame name. */
export function dedupeByFrame(files: readonly string[]): string[] {
    const seen = new Set<string>();
    return files.filter(file => {
        const name = frameName(file);
        if (seen.has(name)) return false;
        seen.add(name);
        return true;
    });
}

export const manifestPath = (sheet: string): string => path.join(MANIFEST_DIR, `${sheet}.txt`);

/**
 * The overlay directory: `ART_OVERLAY_DIR` (absolute, or relative to the repository root) when set,
 * else `<repo root>/art-overlay` when it exists, else none.
 */
export function resolveOverlayDir(env: Record<string, string | undefined> = process.env): string | undefined {
    const configured = env.ART_OVERLAY_DIR?.trim();
    if (configured) {
        const dir = path.resolve(REPO_ROOT, configured);
        if (!existsSync(dir) || !statSync(dir).isDirectory()) {
            throw new Error(`ART_OVERLAY_DIR is set but is not a directory: ${dir}`);
        }
        return dir;
    }
    const fallback = path.join(REPO_ROOT, "art-overlay");
    return existsSync(fallback) && statSync(fallback).isDirectory() ? fallback : undefined;
}

/**
 * Top-level overlay folders that do not hold sprites. `brand/` carries brand files the
 * page itself uses (the studio mark on the loading screen, see `boot-plugin.ts`).
 */
export const NON_SPRITE_DIRS: readonly string[] = ["brand"];

/** Frame name to overlay file. Two overlay files with the same frame name is an error. */
export function scanOverlay(dir: string): Map<string, string> {
    const frames = new Map<string, string>();
    for (const file of listSvgsRecursive(dir)) {
        const top = path.relative(dir, file).split(path.sep)[0];
        if (NON_SPRITE_DIRS.includes(top)) continue;
        const name = frameName(file);
        const existing = frames.get(name);
        if (existing !== undefined) {
            throw new Error(`Art overlay has two files for frame "${name}": ${existing} and ${file}`);
        }
        frames.set(name, file);
    }
    return frames;
}

export interface SvgSize {
    readonly width?: number
    readonly height?: number
}

/** Reads `width` and `height` from the root `<svg>` element, falling back to its `viewBox`. */
export function svgSize(svg: string): SvgSize {
    const root = /<svg\b[^>]*>/i.exec(svg)?.[0];
    if (root === undefined) return {};
    const attr = (name: string): string | undefined =>
        new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(root)?.slice(1).find(v => v !== undefined);
    const num = (value: string | undefined): number | undefined => {
        if (value === undefined) return undefined;
        const n = Number.parseFloat(value);
        return Number.isFinite(n) ? n : undefined;
    };
    let width = num(attr("width"));
    let height = num(attr("height"));
    if (width === undefined || height === undefined) {
        const viewBox = attr("viewBox")?.trim().split(/[\s,]+/).map(Number);
        if (viewBox?.length === 4) {
            width ??= viewBox[2];
            height ??= viewBox[3];
        }
    }
    return { width, height };
}

const formatSize = ({ width, height }: SvgSize): string => `${width ?? "?"}x${height ?? "?"}`;

const sameSize = (a: SvgSize, b: SvgSize): boolean =>
    a.width !== undefined && b.width !== undefined && a.height !== undefined && b.height !== undefined
    && Math.abs(a.width - b.width) < 0.01 && Math.abs(a.height - b.height) < 0.01;

export interface SizeMismatch {
    readonly frame: string
    readonly overlayFile: string
    readonly baseFile: string
    readonly overlaySize: SvgSize
    readonly baseSize: SvgSize
}

export interface ResolvedArt {
    readonly overlayDir: string | undefined
    /** Final ordered file list per sheet, one file per frame, ready for the packer. */
    readonly sheets: ReadonlyMap<string, readonly string[]>
    /** Per sheet, before the overlay is applied (de-duplicated). */
    readonly baseSheets: ReadonlyMap<string, readonly string[]>
    /** Frame name to overlay file, for every overlay file. */
    readonly overlayFrames: ReadonlyMap<string, string>
    readonly replaced: readonly string[]
    readonly added: readonly string[]
    readonly mismatches: readonly SizeMismatch[]
    readonly warnings: readonly string[]
    readonly summary: string
}

export interface ResolveOptions {
    /** Sheet (mode) names to resolve. */
    readonly sheets: readonly string[]
    readonly env?: Record<string, string | undefined>
}

/**
 * Resolves the packer input of every sheet: manifest, de-duplicated, then the overlay applied.
 * Throws on duplicate overlay frames, and on size mismatches when `ART_OVERLAY_STRICT=1`.
 */
export function resolveArt({ sheets, env = process.env }: ResolveOptions): ResolvedArt {
    const baseSheets = new Map<string, string[]>();
    for (const sheet of sheets) {
        baseSheets.set(sheet, dedupeByFrame(expandManifest(manifestPath(sheet))));
    }

    const overlayDir = resolveOverlayDir(env);
    const overlayFrames = overlayDir === undefined ? new Map<string, string>() : scanOverlay(overlayDir);

    // Base file for every frame that appears in at least one sheet.
    const baseFiles = new Map<string, string>();
    for (const files of baseSheets.values()) {
        for (const file of files) {
            const name = frameName(file);
            if (!baseFiles.has(name)) baseFiles.set(name, file);
        }
    }

    const replaced: string[] = [];
    const added: string[] = [];
    const mismatches: SizeMismatch[] = [];
    const warnings: string[] = [];
    for (const [frame, overlayFile] of overlayFrames) {
        const baseFile = baseFiles.get(frame);
        if (baseFile === undefined) {
            added.push(frame);
            continue;
        }
        replaced.push(frame);
        const overlaySize = svgSize(readFileSync(overlayFile, "utf8"));
        const baseSize = svgSize(readFileSync(baseFile, "utf8"));
        if (!sameSize(overlaySize, baseSize)) {
            mismatches.push({ frame, overlayFile, baseFile, overlaySize, baseSize });
            warnings.push(
                `art overlay: "${frame}" is ${formatSize(overlaySize)} but the repository sprite is ${formatSize(baseSize)} `
                + `(${path.relative(REPO_ROOT, overlayFile)} vs ${path.relative(REPO_ROOT, baseFile)}); `
                + "replacements must match size so hitboxes line up"
            );
        }
    }

    const strict = env.ART_OVERLAY_STRICT === "1";
    if (strict && mismatches.length > 0) {
        throw new Error(`ART_OVERLAY_STRICT=1 and ${mismatches.length} size mismatch(es):\n${warnings.join("\n")}`);
    }

    const resolved = new Map<string, string[]>();
    for (const [sheet, files] of baseSheets) {
        const out = files.map(file => overlayFrames.get(frameName(file)) ?? file);
        for (const frame of added) out.push(overlayFrames.get(frame) as string);
        resolved.set(sheet, out);
    }

    const summary = overlayDir === undefined
        ? "art overlay: none, using repository art"
        : `art overlay: ${overlayDir} (${replaced.length} replaced, ${added.length} new, ${mismatches.length} size mismatches)`;

    return {
        overlayDir,
        sheets: resolved,
        baseSheets,
        overlayFrames,
        replaced: replaced.sort(),
        added: added.sort(),
        mismatches,
        warnings,
        summary
    };
}

/**
 * Sheet names selected by `SPRITESHEET_MODES` (comma-separated), or all of `all` when unset.
 * Unknown names are an error.
 */
export function selectedSheets(all: readonly string[], env: Record<string, string | undefined> = process.env): string[] {
    const raw = env.SPRITESHEET_MODES?.trim();
    if (!raw) return [...all];
    const wanted = raw.split(",").map(s => s.trim()).filter(Boolean);
    const unknown = wanted.filter(name => !all.includes(name));
    if (unknown.length > 0) {
        throw new Error(`SPRITESHEET_MODES names unknown mode(s): ${unknown.join(", ")}. Known: ${all.join(", ")}`);
    }
    return all.filter(name => wanted.includes(name));
}
