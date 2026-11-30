/**
 * Regenerates docs/ASSET_MAP.csv: one row per sprite frame under client/public/img/game/
 * (plus overlay-only frames when an art overlay is configured).
 *
 *     bun assetMap            (repo root)
 *
 * Frame attribution (`used_by`) imports the real definition lists and applies the naming rules
 * the client uses to turn a definition into frame names; see docs/ART.md, "Frame naming rules".
 */
// Must stay the first import: fixes Math.random before definitions pick their random variants
import "./assetMapSeed";
import { createHash } from "crypto";
import { execFileSync } from "child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs";
import path from "path";
import {
    CLIENT_DIR,
    REPO_ROOT,
    dedupeByFrame,
    expandManifest,
    frameName,
    manifestPath,
    resolveOverlayDir,
    scanOverlay,
    svgSize
} from "../../client/vite/plugins/art-overlay";
import { Badges } from "../../common/src/definitions/badges";
import { Buildings } from "../../common/src/definitions/buildings";
import { Bullets } from "../../common/src/definitions/bullets";
import { Decals } from "../../common/src/definitions/decals";
import { Emotes, getBadgeIdString } from "../../common/src/definitions/emotes";
import { Explosions } from "../../common/src/definitions/explosions";
import { Ammos } from "../../common/src/definitions/items/ammos";
import { Armors, ArmorType } from "../../common/src/definitions/items/armors";
import { Backpacks } from "../../common/src/definitions/items/backpacks";
import { Guns } from "../../common/src/definitions/items/guns";
import { HealingItems, HealType } from "../../common/src/definitions/items/healingItems";
import { Melees } from "../../common/src/definitions/items/melees";
import { Perks } from "../../common/src/definitions/items/perks";
import { Scopes } from "../../common/src/definitions/items/scopes";
import { Skins } from "../../common/src/definitions/items/skins";
import { Throwables } from "../../common/src/definitions/items/throwables";
import { MapIndicators } from "../../common/src/definitions/mapIndicators";
import { MapPings } from "../../common/src/definitions/mapPings";
import { Modes } from "../../common/src/definitions/modes";
import { Obstacles, TintedParticles } from "../../common/src/definitions/obstacles";
import { SyncedParticles } from "../../common/src/definitions/syncedParticles";

const GAME_DIR = path.join(CLIENT_DIR, "public", "img", "game");
const OUT_FILE = path.join(REPO_ROOT, "docs", "ASSET_MAP.csv");
const NOTES_FILE = path.join(REPO_ROOT, "docs", "asset-notes.csv");
const UNREFERENCED_NOTE = "unreferenced or referenced by a pattern not modelled";

const rel = (file: string): string => path.relative(REPO_ROOT, file).split(path.sep).join("/");
const fmt = (n: number): string => String(Math.round(n * 1000) / 1000);
const vec = (v: { x: number, y: number } | undefined): string => (v ? `(${fmt(v.x)},${fmt(v.y)})` : "");

// ---------------------------------------------------------------- frames on disk

function listSvgs(dir: string): string[] {
    return (readdirSync(dir, { recursive: true, encoding: "utf8" }))
        .filter(entry => entry.endsWith(".svg"))
        .map(entry => path.join(dir, entry))
        .filter(file => statSync(file).isFile())
        .sort();
}

// Sheets: shared (included by every mode) and each mode's own additions.
const modeNames = Object.keys(Modes);
const sharedFiles = dedupeByFrame(expandManifest(manifestPath("shared")));
const sharedNames = new Set(sharedFiles.map(frameName));
const sheetsOf = new Map<string, Set<string>>();
const packedFile = new Map<string, string>(); // frame -> the file the packer uses
const addSheet = (name: string, sheet: string): void => {
    let set = sheetsOf.get(name);
    if (set === undefined) sheetsOf.set(name, set = new Set());
    set.add(sheet);
};
for (const file of sharedFiles) {
    addSheet(frameName(file), "shared");
    packedFile.set(frameName(file), file);
}
for (const mode of modeNames) {
    for (const file of dedupeByFrame(expandManifest(manifestPath(mode)))) {
        const name = frameName(file);
        if (!packedFile.has(name)) packedFile.set(name, file);
        if (!sharedNames.has(name)) addSheet(name, mode);
    }
}

const repoFiles = new Map<string, string[]>(); // frame -> every file with that name
for (const file of listSvgs(GAME_DIR)) {
    const name = frameName(file);
    const list = repoFiles.get(name);
    if (list === undefined) repoFiles.set(name, [file]);
    else list.push(file);
}

const overlayDir = resolveOverlayDir();
const overlayFrames = overlayDir === undefined ? new Map<string, string>() : scanOverlay(overlayDir);

const allFrames = new Set([...repoFiles.keys(), ...overlayFrames.keys()]);

// ---------------------------------------------------------------- frame attribution

interface Use {
    readonly ref: string
    readonly placement?: string
    readonly anchor?: string
}
const uses = new Map<string, Use[]>();
const addUse = (frame: string, ref: string, extra: Omit<Use, "ref"> = {}, onlyIfNew = false): boolean => {
    if (!allFrames.has(frame)) return false;
    let list = uses.get(frame);
    if (list === undefined) uses.set(frame, list = []);
    // A deep-scan hit adds nothing when a naming rule already attributed the frame to this definition
    const owner = ref.slice(0, ref.lastIndexOf(":") + 1);
    if (onlyIfNew && list.some(u => u.ref.startsWith(owner))) return true;
    if (!list.some(u => u.ref === ref && u.placement === extra.placement)) list.push({ ref, ...extra });
    return true;
};

/**
 * Attributes `frame` and its variation frames (`<frame>_1`, `<frame>_2`, ...), and resolves
 * tinted-particle aliases (`TintedParticles`, client particleManager) to their base frame.
 */
const attribute = (frame: string, kind: string, id: string, role: string, extra: Omit<Use, "ref"> = {}, onlyIfNew = false): void => {
    const ref = `${kind}:${id}:${role}`;
    addUse(frame, ref, extra, onlyIfNew);
    for (let i = 1; i <= 64; i++) {
        if (!addUse(`${frame}_${i}`, ref, extra, onlyIfNew) && i > 1) break;
    }
    const tinted = (TintedParticles as Record<string, { base: string } | undefined>)[frame];
    if (tinted !== undefined) attribute(tinted.base, kind, id, `${role} (tinted ${frame})`, extra, onlyIfNew);
};

/** Keys whose strings are not frame names even when they happen to equal one (sounds, loot tables). */
const IGNORED_KEY = /sound|audio|loot|table|ambience|music/i;

/**
 * Deep scan: every string inside a definition that names a frame (directly, as a variation base,
 * or as a tinted particle) is attributed, with the key path as the role. Objects shaped like
 * building images (`key` + `position`) also record their placement.
 */
function deepScan(value: unknown, kind: string, id: string, keyPath: string[], seen: Set<unknown>): void {
    if (typeof value === "string") {
        if (keyPath.length === 0 || keyPath.some(k => IGNORED_KEY.test(k))) return;
        const last = keyPath[keyPath.length - 1];
        if (keyPath.length === 1 && (last === "idString" || last === "name")) return;
        const role = keyPath.filter(k => !/^\d+$/.test(k) && k !== "key" && k !== "idString").join(".") || last;
        attribute(value, kind, id, role, {}, true);
        return;
    }
    if (value === null || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
        value.forEach((v, i) => deepScan(v, kind, id, [...keyPath, String(i)], seen));
        return;
    }
    const obj = value as Record<string, unknown>;
    if (typeof obj.key === "string" && typeof obj.position === "object" && obj.position !== null) {
        const listName = keyPath.filter(k => !/^\d+$/.test(k)).join(".") || "image";
        const scale = obj.scale as { x: number, y: number } | undefined;
        const parts = [`${listName} image of ${id} at ${vec(obj.position as { x: number, y: number })}`];
        if (scale) parts.push(`scale ${vec(scale)}`);
        if (typeof obj.rotation === "number" && obj.rotation !== 0) parts.push(`rotation ${fmt(obj.rotation)}`);
        attribute(obj.key, kind, id, listName, { placement: parts.join(" ") });
        if (typeof obj.residue === "string") {
            attribute(obj.residue, kind, id, `${listName}.residue`, {
                placement: `${listName} residue of ${id} at ${vec((obj.residuePosition ?? obj.position) as { x: number, y: number })}`
            });
        }
    }
    for (const [k, v] of Object.entries(obj)) {
        if (k === "hitbox" || k === "spawnHitbox" || k === "ceilingHitbox" || k === "bulletHitbox") continue;
        deepScan(v, kind, id, [...keyPath, k], seen);
    }
}

const scanDefinition = (def: object, kind: string, id: string): void => deepScan(def, kind, id, [], new Set());

// biome-ignore lint/suspicious/noExplicitAny: optional fields differ per definition kind; this script only reads them
type AnyDef = Record<string, any> & { idString: string };
const defs = (list: { definitions: readonly unknown[] }): AnyDef[] => list.definitions as unknown as AnyDef[];

// Obstacles (client/src/scripts/objects/obstacle.ts)
for (const def of defs(Obstacles)) {
    const id = def.idString;
    const frames = (def.frames ?? {}) as Record<string, string | undefined>;
    const isSwivelDoor = def.isDoor && (def.operationStyle ?? "swivel") === "swivel";
    const extra: Omit<Use, "ref"> = isSwivelDoor
        ? { anchor: "(0, 0.5) swivel door: hinge at the left edge (obstacle.ts updateDoor)", placement: `hinge of ${id} at ${vec(def.hingeOffset)}` }
        : {};
    attribute(frames.base ?? id, "obstacle", id, "base", extra);
    attribute(frames.residue ?? `${id}_residue`, "obstacle", id, "residue");
    attribute(frames.particle ?? `${id}_particle`, "obstacle", id, "particle");
    if (frames.leaves) attribute(frames.leaves, "obstacle", id, "leaves");
    for (const key of ["opened", "activated", "powered"]) if (frames[key]) attribute(frames[key], "obstacle", id, key, extra);
    if (def.emitParticle) attribute(def.emitParticle, "obstacle", id, "emitParticle");
    if (def.gunMount?.weapon) attribute(def.gunMount.weapon, "obstacle", id, "gunMount");
    scanDefinition(def, "obstacle", id);
}

// Buildings (objects/building.ts, managers/mapManager.ts)
for (const def of defs(Buildings)) {
    attribute(`${def.idString}_residue`, "building", def.idString, "residue");
    scanDefinition(def, "building", def.idString);
}

// Guns (objects/player.ts updateWeapon, objects/loot.ts)
for (const def of defs(Guns)) {
    const id = def.idString;
    const fists = def.fists ? `; fists L${vec(def.fists.left)} R${vec(def.fists.right)}` : "";
    const image = def.image as { position?: { x: number, y: number }, angle?: number, pivot?: { x: number, y: number }, unloadedWorldImage?: boolean } | undefined;
    const place = image?.position
        ? `world image of ${id} at ${vec(image.position)}${image.angle ? ` angle ${fmt(image.angle)}` : ""}${image.pivot ? ` pivot ${vec(image.pivot)}` : ""}${fists}`
        : undefined;
    attribute(id, "gun", id, "loot");
    attribute(`${id}_world`, "gun", id, "world", { placement: place });
    if (image?.unloadedWorldImage) attribute(`${id}_empty_world`, "gun", id, "world_empty", { placement: place });
    scanDefinition(def, "gun", id);
}

// Melees
for (const def of defs(Melees)) {
    const id = def.idString;
    const image = def.image as { position?: { x: number, y: number }, angle?: number, pivot?: { x: number, y: number }, separateWorldImage?: boolean } | undefined;
    const fists = def.fists?.left ? `; fists L${vec(def.fists.left)} R${vec(def.fists.right)}` : "";
    const place = image?.position
        ? `held image of ${id} at ${vec(image.position)}${image.angle ? ` angle ${fmt(image.angle)}` : ""}${image.pivot ? ` pivot ${vec(image.pivot)}` : ""}${fists}`
        : undefined;
    attribute(id, "melee", id, image?.separateWorldImage ? "loot" : "loot+held", image?.separateWorldImage ? {} : { placement: place });
    if (image?.separateWorldImage) attribute(`${id}_world`, "melee", id, "world", { placement: place });
    attribute(`${id}_used`, "melee", id, "used");
    scanDefinition(def, "melee", id);
}

// Throwables (objects/player.ts, objects/projectile.ts)
for (const def of defs(Throwables)) {
    const id = def.idString;
    const anchor = def.image?.anchor ? `${vec(def.image.anchor)} from image.anchor (projectile.ts)` : undefined;
    for (const suffix of ["", "_halloween"]) {
        attribute(`${id}${suffix}`, "throwable", id, `loot+held${suffix}`);
        for (const key of ["liveImage", "activatedImage", "pinImage", "leverImage"]) {
            const frame = def.animation?.[key] as string | undefined;
            if (frame) attribute(`${frame}${suffix}`, "throwable", id, `${key}${suffix}`, key === "liveImage" || key === "activatedImage" ? { anchor } : {});
        }
        const cooking = def.animation?.cook?.cookingImage as string | undefined;
        if (cooking) attribute(`${cooking}${suffix}`, "throwable", id, `cookingImage${suffix}`);
    }
    scanDefinition(def, "throwable", id);
}

// Skins (objects/player.ts updateFistsAndBody, objects/loot.ts)
for (const def of defs(Skins)) {
    const id = def.idString;
    attribute(def.baseImage ?? `${id}_base`, "skin", id, "base", { placement: "player body at (0,0); loot at (0,-3) scale 0.65 angle 90" });
    attribute(def.fistImage ?? `${id}_fist`, "skin", id, "fist", { placement: "fists at the weapon's fist positions; loot at (±22,20) scale 0.65" });
}

// Armour, backpacks (objects/player.ts updateEquipmentWorldImage)
for (const def of defs(Armors)) {
    const id = def.idString;
    attribute(id, "armor", id, "loot");
    if (def.armorType === ArmorType.Helmet) {
        attribute(`${id}_world`, "armor", id, "world", {
            placement: `helmet at (${def.positionOverride ?? -8},0), downed (${def.positionOverrideDowned ?? 10},0)`
        });
    } else {
        attribute(def.worldImage ?? "vest_world", "armor", id, "world", { placement: "vest at (0,0), tinted with the vest colour" });
    }
}
for (const def of defs(Backpacks)) {
    attribute(def.idString, "backpack", def.idString, "loot");
    attribute(`${def.idString}_world`, "backpack", def.idString, "world", { placement: "backpack at (-35,0) behind the body" });
}

// Simple item lists: loot image is the idString
for (const [list, kind] of [[Ammos, "ammo"], [Scopes, "scope"], [Perks, "perk"]] as const) {
    for (const def of defs(list)) {
        attribute(def.idString, kind, def.idString, "loot");
        scanDefinition(def, kind, def.idString);
    }
}
for (const def of defs(HealingItems)) {
    attribute(def.idString, "healing", def.idString, "loot");
    const particle = def.healType === HealType.Special ? def.idString.toLowerCase() : HealType[def.healType].toLowerCase();
    attribute(`${particle}_particle`, "healing", def.idString, "heal particle");
    scanDefinition(def, "healing", def.idString);
}

// Loot backgrounds (objects/loot.ts Loot.getBackgroundAndScale)
for (const def of defs(Guns)) attribute(`loot_background_gun_${def.ammoType}`, "gun", def.idString, "loot background");
for (const [list, kind, frame] of [
    [Melees, "melee", "loot_background_melee"],
    [HealingItems, "healing", "loot_background_healing"],
    [Armors, "armor", "loot_background_equipment"],
    [Backpacks, "backpack", "loot_background_equipment"],
    [Scopes, "scope", "loot_background_equipment"],
    [Skins, "skin", "loot_background_equipment"],
    [Throwables, "throwable", "loot_background_throwable"]
] as const) {
    for (const def of defs(list)) attribute(frame, kind, def.idString, "loot background");
}
for (const def of defs(Perks)) {
    attribute(def.mechanical ? "loot_background_mechanical_perk" : "loot_background_perk", "perk", def.idString, "loot background");
}

// Emotes, badges, pings, map indicators: frame is the idString
for (const def of defs(Emotes)) attribute(def.idString, "emote", def.idString, "image");
for (const def of defs(Badges)) attribute(getBadgeIdString(def.idString), "badge", def.idString, "image");
for (const def of defs(MapPings)) attribute(def.idString, "map ping", def.idString, "image");
for (const def of defs(MapIndicators)) attribute(def.idString, "indicator", def.idString, "image");

// Decals (objects/decal.ts)
for (const def of defs(Decals)) attribute(def.image ?? def.idString, "decal", def.idString, "image");

// Synced particles (objects/syncedParticle.ts): `frame` plus `_<variant>`
for (const def of defs(SyncedParticles)) {
    if (def.frame) attribute(def.frame, "synced_particle", def.idString, "frame");
    scanDefinition(def, "synced_particle", def.idString);
}

// Explosions (objects/explosion.ts): `_glow_` plus whatever the definition names
for (const def of defs(Explosions)) {
    attribute("_glow_", "explosion", def.idString, "glow");
    scanDefinition(def, "explosion", def.idString);
}

// Bullets (objects/bullet.ts): tracer.image ?? "base_trail"
for (const def of defs(Bullets)) {
    const spins = def.tracer?.spinSpeed !== undefined;
    attribute(def.tracer?.image ?? "base_trail", "bullet", def.idString, "tracer", {
        anchor: spins ? "(0.5, 0.5) spinning tracer (bullet.ts)" : "(1, 0.5) tracer: head at the bullet (bullet.ts)"
    });
}

// Client literals: frames named directly in client code (muzzle_flash, death_marker, indicators ...)
const clientScripts = path.join(CLIENT_DIR, "src", "scripts");
for (const file of readdirSync(clientScripts, { recursive: true, encoding: "utf8" }).filter(f => f.endsWith(".ts") && !f.includes("translations")).sort()) {
    const source = readFileSync(path.join(clientScripts, file), "utf8");
    const where = file.replace(/\.ts$/, "").split(path.sep).join("/");
    for (const match of source.matchAll(/(?<![\w$.])["'`]([A-Za-z0-9_]+)["'`]/g)) {
        const frame = match[1];
        if (!allFrames.has(frame) || /^\d+$/.test(frame)) continue;
        const kind = frame.includes("indicator") ? "indicator" : "hud";
        addUse(frame, `${kind}:${where}:literal`, frame === "muzzle_flash" ? { anchor: "(0, 0.5) (player.ts)" } : {});
    }
}

// ---------------------------------------------------------------- source vs upstream

const gitBlobHash = (data: Buffer): string =>
    createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");

const upstreamByPath = new Map<string, string>();
const upstreamByName = new Map<string, string[]>();
try {
    const listing = execFileSync("git", ["-C", REPO_ROOT, "ls-tree", "-r", "upstream/master", "--", "client/public/img/game"], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024
    });
    for (const line of listing.split("\n")) {
        const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line);
        if (!match || !match[2].endsWith(".svg")) continue;
        upstreamByPath.set(match[2], match[1]);
        const name = frameName(match[2]);
        const list = upstreamByName.get(name);
        if (list === undefined) upstreamByName.set(name, [match[1]]);
        else list.push(match[1]);
    }
} catch {
    console.warn("assetMap: git ls-tree upstream/master failed; `source` will read `unknown`");
}
const sourceOf = (file: string): string => {
    if (upstreamByPath.size === 0) return "unknown";
    const hash = gitBlobHash(readFileSync(file));
    const upstream = upstreamByPath.get(rel(file));
    if (upstream !== undefined) return upstream === hash ? "upstream" : "restyled";
    const byName = upstreamByName.get(frameName(file));
    if (byName === undefined) return "new";
    return byName.includes(hash) ? "upstream" : "restyled";
};

// ---------------------------------------------------------------- notes

function parseCsv(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c === "\"" && text[i + 1] === "\"") { field += "\""; i++; } else if (c === "\"") quoted = false;
            else field += c;
        } else if (c === "\"") quoted = true;
        else if (c === ",") { row.push(field); field = ""; } else if (c === "\n" || c === "\r") {
            if (c === "\r" && text[i + 1] === "\n") i++;
            row.push(field);
            rows.push(row);
            row = [];
            field = "";
        } else field += c;
    }
    if (field !== "" || row.length > 0) { row.push(field); rows.push(row); }
    return rows.filter(r => r.some(f => f.trim() !== ""));
}

const handNotes = new Map<string, string[]>();
if (existsSync(NOTES_FILE)) {
    const [header, ...rows] = parseCsv(readFileSync(NOTES_FILE, "utf8"));
    const idCol = header.indexOf("sprite_id");
    const noteCol = header.indexOf("note");
    if (idCol === -1 || noteCol === -1) throw new Error(`${rel(NOTES_FILE)} needs the columns sprite_id,note`);
    for (const row of rows) {
        const id = row[idCol]?.trim();
        const note = row[noteCol]?.trim();
        if (!id || !note) continue;
        const list = handNotes.get(id);
        if (list === undefined) handNotes.set(id, [note]);
        else list.push(note);
    }
}

// ---------------------------------------------------------------- rows

const COLUMNS = [
    "sprite_id", "file", "category", "sheets", "width_px", "height_px", "anchor",
    "placement", "used_by", "source", "replacement_file", "notes"
] as const;
type Row = Record<typeof COLUMNS[number], string>;

const DEFAULT_ANCHOR = "(0.5, 0.5) SuroiSprite default";
const rows: Row[] = [];
let unreferenced = 0;
for (const frame of allFrames) {
    const candidates = repoFiles.get(frame);
    const overlayFile = overlayFrames.get(frame);
    const file = packedFile.get(frame) ?? candidates?.[0] ?? overlayFile as string;
    const isOverlayOnly = candidates === undefined;
    const size = svgSize(readFileSync(file, "utf8"));
    const frameUses = (uses.get(frame) ?? []).slice().sort((a, b) => a.ref.localeCompare(b.ref));
    const anchors = [...new Set(frameUses.map(u => u.anchor).filter((a): a is string => a !== undefined))].sort();
    const placements = [...new Set(frameUses.map(u => u.placement).filter((p): p is string => p !== undefined))].sort();
    const notes: string[] = [];
    if (frameUses.length === 0) {
        notes.push(UNREFERENCED_NOTE);
        unreferenced++;
    }
    if (candidates !== undefined && candidates.length > 1) {
        notes.push(`also at ${candidates.filter(f => f !== file).map(rel).join(" ")} (not packed: first in manifest order wins)`);
    }
    notes.push(...(handNotes.get(frame) ?? []));

    const sheets = isOverlayOnly
        ? ["all modes (overlay)"]
        : [...(sheetsOf.get(frame) ?? [])].sort((a, b) => (a === "shared" ? -1 : b === "shared" ? 1 : a.localeCompare(b)));

    rows.push({
        sprite_id: frame,
        file: isOverlayOnly ? "" : rel(file),
        category: isOverlayOnly ? "overlay" : rel(file).slice(rel(GAME_DIR).length + 1).split("/")[0].replace(/\.svg$/, "") || "root",
        sheets: sheets.length > 0 ? sheets.join("|") : "none",
        width_px: size.width !== undefined ? fmt(size.width) : "",
        height_px: size.height !== undefined ? fmt(size.height) : "",
        anchor: anchors.length > 0 ? anchors.join("; ") : DEFAULT_ANCHOR,
        placement: placements.join("; "),
        used_by: [...new Set(frameUses.map(u => u.ref))].join("|"),
        source: isOverlayOnly ? "overlay" : sourceOf(file),
        replacement_file: overlayFile !== undefined && overlayDir !== undefined
            ? path.relative(overlayDir, overlayFile).split(path.sep).join("/")
            : "",
        notes: notes.join("; ")
    });
}

rows.sort((a, b) =>
    a.category < b.category ? -1 : a.category > b.category ? 1 : a.sprite_id < b.sprite_id ? -1 : a.sprite_id > b.sprite_id ? 1 : 0
);

const quote = (value: string): string => (/[",\n\r]/.test(value) ? `"${value.replace(/"/g, "\"\"")}"` : value);
const csv = `${[COLUMNS.join(","), ...rows.map(row => COLUMNS.map(col => quote(row[col])).join(","))].join("\n")}\n`;
writeFileSync(OUT_FILE, csv);

const bySource = rows.reduce<Record<string, number>>((acc, r) => ((acc[r.source] = (acc[r.source] ?? 0) + 1), acc), {});
console.log(`assetMap: wrote ${rel(OUT_FILE)}: ${rows.length} frames, ${unreferenced} with empty used_by, `
    + `${rows.filter(r => r.sheets === "none").length} in no sheet, source ${JSON.stringify(bySource)}`
    + (overlayDir ? `, overlay ${overlayDir}` : ", no overlay"));
