/**
 * Headless checks for the `village` map. Builds the map in-process (no server, no sockets) and
 * checks what a person would otherwise have to look for in the game.
 *
 *     cd tests && bun src/villageCheck.ts [generation] [loot] [art] [spawns] [picture] [--out <dir>]
 *
 * With no check named, all of them run. `--out` is where the loot table and the debug picture are
 * written (default: a new temporary folder). Exits with 1 if any check fails.
 *
 * - generation: five seeds; no two ground-level buildings overlap, everything is on land and
 *   inside the map, nothing sits in a doorway, and the fixed layout is the same every time.
 * - loot: five matches; loot totalled by building and category; each building's role holds.
 * - art: every frame the village's buildings and obstacles can ask for is in the normal sheets.
 * - spawns: 210 edge spawns land in the band, on land, clear of every object, spaced apart.
 * - picture: a top-down SVG of the generated map (hitboxes, floors, streets, rivers, labels,
 *   doors, spawn band), converted to PNG when `qlmanage` is available.
 */
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { dedupeByFrame, expandManifest, frameName, manifestPath } from "../../client/vite/plugins/art-overlay";
import { GameConstants, Layer, ObjectCategory } from "../../common/src/constants";
import { Platform } from "../../common/src/handshake";
import { Buildings, type BuildingDefinition } from "../../common/src/definitions/buildings";
import { Tier } from "../../common/src/definitions/items/guns";
import { Loots } from "../../common/src/definitions/loots";
import { Obstacles, TintedParticles, type ObstacleDefinition } from "../../common/src/definitions/obstacles";
import { CircleHitbox, type Hitbox, HitboxType, RectangleHitbox } from "../../common/src/utils/hitbox";
import { DefinitionType } from "../../common/src/utils/objectDefinitions";
import { Vec, type Vector } from "../../common/src/utils/vector";

// biome-ignore lint/suspicious/noExplicitAny: the server is loaded at run time, so its objects are untyped here
type AnyObject = any;

const SERVER = path.resolve(__dirname, "../../server/src");
const SEEDS = [1, 2, 3, 4, 5];

const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const OUT = outIndex >= 0 ? path.resolve(args[outIndex + 1]) : mkdtempSync(path.join(tmpdir(), "village-"));
const wanted = args.filter((a, i) => !a.startsWith("--") && (outIndex < 0 || i !== outIndex + 1));
const runs = (name: string): boolean => wanted.length === 0 || wanted.includes(name);

let failures = 0;
const fail = (message: string): void => {
    failures++;
    console.log(`  FAIL ${message}`);
};
const pass = (message: string): void => console.log(`  ok   ${message}`);

/** Replaces Math.random with a seeded generator (mulberry32), so a seed gives the same match. */
function seedRandom(seed: number): void {
    let a = seed >>> 0;
    Math.random = () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** A config the server can load without writing anything next to the code. */
function useTestConfig(): void {
    const dir = mkdtempSync(path.join(tmpdir(), "village-config-"));
    const file = path.join(dir, "config.json");
    writeFileSync(file, JSON.stringify({
        hostname: "127.0.0.1",
        port: 18300,
        map: "village",
        teamMode: "solo",
        spawn: { mode: "default" },
        maxPlayersPerGame: 80,
        maxGames: 1,
        region: { id: "test", name: "Test" },
        clientBuild: { file: path.join(dir, "missing-build.json") },
        identitySecret: "village-check",
        matchLog: false
    }));
    process.env.SERVER_CONFIG = file;
    process.env.MATCH_LOG = "off";
}

interface Server {
    Game: AnyObject
    VillageLayout: AnyObject
    VillageRecords: WeakMap<object, AnyObject[]>
    Tuning: AnyObject
    PacketType: AnyObject
}

async function loadServer(): Promise<Server> {
    useTestConfig();
    const { Game } = await import(path.join(SERVER, "game.ts")) as AnyObject;
    const { VillageLayout, VillageRecords } = await import(path.join(SERVER, "data/villageMap.ts")) as AnyObject;
    const { Tuning } = await import(path.join(SERVER, "data/tuning.ts")) as AnyObject;
    const { PacketType } = await import("../../common/src/packets/packet");
    return { Game, VillageLayout, VillageRecords, Tuning, PacketType };
}

/** Builds one village match with a seed, quietly, and stops its tick loop. */
function buildGame(server: Server, seed: number): AnyObject {
    seedRandom(seed);
    const log = console.log;
    console.log = () => { /* the game logs every step of its creation */ };
    try {
        const game = new server.Game(0, 1 /* TeamMode.Solo */, "village", {});
        game.kill();
        return game;
    } finally {
        console.log = log;
    }
}

const objectsOf = (game: AnyObject, category: ObjectCategory): AnyObject[] => [...game.grid.pool.getCategory(category)];

// ---------------------------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------------------------

function landRect(game: AnyObject): RectangleHitbox {
    const map = game.map;
    const pad = map.oceanSize + map.beachSize + Math.min(map.oceanSize + map.beachSize, 8);
    return new RectangleHitbox(Vec(pad, pad), Vec(map.width - pad, map.height - pad));
}

const insideRect = (outer: RectangleHitbox, inner: RectangleHitbox): boolean =>
    inner.min.x >= outer.min.x && inner.min.y >= outer.min.y && inner.max.x <= outer.max.x && inner.max.y <= outer.max.y;

/** The space a door swings through and a player walks through: the door's box, deepened on both sides. */
function doorway(door: AnyObject): RectangleHitbox {
    const box = (door.hitbox as Hitbox).toRectangle();
    const wide = box.max.x - box.min.x > box.max.y - box.min.y;
    const depth = 5;
    return new RectangleHitbox(
        Vec(box.min.x - (wide ? 0 : depth), box.min.y - (wide ? depth : 0)),
        Vec(box.max.x + (wide ? 0 : depth), box.max.y + (wide ? depth : 0))
    );
}

function layoutSignature(game: AnyObject, server: Server): string {
    const records = server.VillageRecords.get(game.map) ?? [];
    const fixed = records.map(r => `${r.placement.idString}@${r.building.position.x},${r.building.position.y}/${r.building.orientation}/${r.building.layer}`);
    const wreckIds = new Set<string>([...server.VillageLayout.wrecks, ...server.VillageLayout.dressing].map((w: AnyObject) => w.idString));
    const wrecks = objectsOf(game, ObjectCategory.Obstacle)
        .filter(o => wreckIds.has(o.definition.idString) && o.parentBuilding === undefined)
        .map(o => `${o.definition.idString}@${o.position.x},${o.position.y}/${o.rotation}`)
        .sort();
    // Upstream interiors pick one of several furniture layouts per match; only where each piece sits is fixed
    const subBuildings = objectsOf(game, ObjectCategory.Building)
        .map(b => `${b.position.x.toFixed(2)},${b.position.y.toFixed(2)}/${b.layer}`)
        .sort();
    return [...fixed, ...wrecks, ...subBuildings].join("\n");
}

function checkGeneration(server: Server): void {
    console.log("\n== generation (seeds 1-5)");
    let reference: string | undefined;
    for (const seed of SEEDS) {
        const game = buildGame(server, seed);
        const records: AnyObject[] = server.VillageRecords.get(game.map) ?? [];
        const before = failures;

        // 1. Ground-level buildings do not overlap (the bunker under the church is on another layer)
        const ground = records.filter(r => r.building.layer === Layer.Ground);
        for (let i = 0; i < ground.length; i++) {
            for (let j = i + 1; j < ground.length; j++) {
                // A bridge carries the street, so the two meet at its ends
                const ids = [ground[i].placement.idString, ground[j].placement.idString];
                const bridgeAndStreet = ids.includes("village_streets") && (ground[i].building.definition.bridgeHitbox || ground[j].building.definition.bridgeHitbox);
                if (!bridgeAndStreet && ground[i].building.spawnHitbox.collidesWith(ground[j].building.spawnHitbox)) {
                    fail(`seed ${seed}: ${ground[i].placement.idString} overlaps ${ground[j].placement.idString}`);
                }
            }
        }

        // 2. Every building and wreck is on land, inside the map and out of the water
        const land = landRect(game);
        const rivers: AnyObject[] = game.map.terrain.rivers;
        const inWater = (hitbox: Hitbox): boolean => rivers.some(r => !r.isTrail && r.waterHitbox?.collidesWith(hitbox));
        for (const r of records) {
            const box = (r.building.spawnHitbox as Hitbox).toRectangle();
            if (!insideRect(land, box)) fail(`seed ${seed}: ${r.placement.idString} is not entirely on land`);
            if (r.building.definition.hitbox && !r.building.definition.bridgeHitbox && inWater(r.building.hitbox)) fail(`seed ${seed}: ${r.placement.idString} stands in water`);
        }
        const wreckIds = new Set<string>(server.VillageLayout.wrecks.map((w: AnyObject) => w.idString));
        const wrecks = objectsOf(game, ObjectCategory.Obstacle).filter(o => wreckIds.has(o.definition.idString));
        if (wrecks.length !== server.VillageLayout.wrecks.length) fail(`seed ${seed}: ${wrecks.length} wrecks placed, expected ${server.VillageLayout.wrecks.length}`);
        for (const w of wrecks) {
            if (!insideRect(land, (w.hitbox as Hitbox).toRectangle())) fail(`seed ${seed}: ${w.definition.idString} is not on land`);
            if (inWater(w.hitbox)) fail(`seed ${seed}: ${w.definition.idString} is in water`);
        }

        // 3. Nothing stands in a doorway. Upstream furniture next to its own building's doors is
        // upstream's design and is only counted; anything else (filler, wrecks, another building,
        // and anything in the church) is a failure.
        const ownerOf = new Map<AnyObject, string>();
        for (const r of records) for (const o of r.obstacles) ownerOf.set(o, r.placement.idString);
        let upstreamNotes = 0;
        const obstacles = objectsOf(game, ObjectCategory.Obstacle).filter(o => o.layer === Layer.Ground);
        for (const door of obstacles.filter(o => o.definition.isDoor)) {
            const way = doorway(door);
            for (const o of game.grid.intersectsHitbox(way)) {
                if (!o.isObstacle || o === door || o.layer !== Layer.Ground || o.dead) continue;
                const d = o.definition;
                if (d.isDoor || d.isWall || d.isWindow || d.isStair || d.invisible || d.noCollisions) continue;
                if (!o.hitbox.collidesWith(way)) continue;
                const doorOwner = ownerOf.get(door);
                const owner = ownerOf.get(o);
                if (owner !== undefined && owner === doorOwner && doorOwner !== "village_church") {
                    upstreamNotes++;
                    continue;
                }
                fail(`seed ${seed}: ${d.idString} (${owner ?? "filler"}) blocks a door of ${doorOwner ?? "?"} at ${door.position.x.toFixed(1)},${door.position.y.toFixed(1)}`);
            }
        }

        // 4. The fixed layout is identical every time
        const signature = layoutSignature(game, server);
        if (reference === undefined) reference = signature;
        else if (signature !== reference) {
            const a = reference.split("\n");
            const b = signature.split("\n");
            const diff = [...b.filter(x => !a.includes(x)).map(x => `+${x}`), ...a.filter(x => !b.includes(x)).map(x => `-${x}`)];
            fail(`seed ${seed}: the fixed layout differs from seed ${SEEDS[0]}: ${diff.slice(0, 6).join(" ")}`);
        }

        if (failures === before) pass(`seed ${seed}: ${records.length} buildings, ${wrecks.length} wrecks, ${obstacles.length} ground obstacles; no overlap, all on land, doorways clear${upstreamNotes ? ` (${upstreamNotes} upstream props beside their own doors)` : ""}, same layout`);
    }
}

// ---------------------------------------------------------------------------------------------
// Loot roles
// ---------------------------------------------------------------------------------------------

const CATEGORIES = ["gun S", "gun A", "gun B", "gun C", "gun D", "shotguns", "healing", "armor", "ammo rounds", "backpacks", "melee", "scopes", "throwables"] as const;
type Category = typeof CATEGORIES[number];
type Tally = Record<Category, number>;
const emptyTally = (): Tally => Object.fromEntries(CATEGORIES.map(c => [c, 0])) as Tally;

function tallyItem(tally: Tally, idString: string, count: number): void {
    const def: AnyObject = Loots.fromStringSafe(idString);
    if (!def) return;
    switch (def.defType) {
        case DefinitionType.Gun: {
            tally[`gun ${Tier[def.tier as Tier]}` as Category] += 1;
            if (def.ammoType === "12g") tally.shotguns += 1;
            break;
        }
        case DefinitionType.HealingItem: tally.healing += count; break;
        case DefinitionType.Armor: tally.armor += 1; break;
        case DefinitionType.Ammo: tally["ammo rounds"] += count; break;
        case DefinitionType.Backpack: tally.backpacks += 1; break;
        case DefinitionType.Melee: tally.melee += 1; break;
        case DefinitionType.Scope: tally.scopes += 1; break;
        case DefinitionType.Throwable: tally.throwables += count; break;
    }
}

const goodGuns = (t: Tally): number => t["gun S"] + t["gun A"] + t["gun B"];

function checkLoot(server: Server): void {
    console.log("\n== loot roles (five matches)");
    const totals = new Map<string, Tally>();
    const roleOf = new Map<string, string>();
    for (const seed of SEEDS) {
        const game = buildGame(server, seed);
        const records: AnyObject[] = server.VillageRecords.get(game.map) ?? [];
        const houseIndex = new Map<string, number>();
        for (const r of records) {
            if (r.placement.role === undefined) continue;
            let name = r.placement.label ?? r.placement.idString;
            if (r.placement.role === "house") {
                const n = houseIndex.get(r.placement.idString) ?? 0;
                houseIndex.set(r.placement.idString, n + 1);
                name = `house ${r.placement.idString}${n ? ` ${n + 1}` : ""}`;
            }
            const add = (key: string, role: string, idString: string, count: number): void => {
                if (!totals.has(key)) totals.set(key, emptyTally());
                roleOf.set(key, role);
                tallyItem(totals.get(key) as Tally, idString, count);
            };
            for (const { obstacle, role } of r.containers) {
                const key = role === "bunker" ? "Bunker" : name;
                for (const item of obstacle.loot) add(key, role === "scraps" ? r.placement.role : role, item.idString, item.count);
            }
            for (const { loot, role } of r.groundLoot) {
                const key = role === "bunker" ? "Bunker" : name;
                add(key, role, loot.definition.idString, loot.count);
            }
        }
    }

    const names = [...totals.keys()];
    const width = Math.max(...names.map(n => n.length)) + 2;
    const lines = [
        `Loot by building, summed over ${SEEDS.length} generated matches (inside containers and on the floor)`,
        "".padEnd(width) + CATEGORIES.map(c => c.padStart(12)).join(""),
        ...names.map(n => n.padEnd(width) + CATEGORIES.map(c => String((totals.get(n) as Tally)[c]).padStart(12)).join(""))
    ];
    const table = lines.join("\n");
    console.log(table);
    mkdirSync(OUT, { recursive: true });
    writeFileSync(path.join(OUT, "village-loot.txt"), `${table}\n`);

    const t = (n: string): Tally => totals.get(n) ?? emptyTally();
    const others = (n: string): string[] => names.filter(x => x !== n);
    const mostOf = (n: string, what: string, f: (t: Tally) => number, except: string[] = []): void => {
        const rivals = others(n).filter(x => !except.includes(x));
        const best = rivals.reduce((m, x) => Math.max(m, f(t(x))), 0);
        const top = rivals.find(x => f(t(x)) === best);
        if (f(t(n)) > best) pass(`${n} has the most ${what}: ${f(t(n))} (next: ${top} ${best})`);
        else fail(`${n} should have the most ${what}: ${f(t(n))}, but ${top} has ${best}`);
    };

    mostOf("Police Station", "S/A/B guns", goodGuns);
    mostOf("Bunker", "S/A/B guns of all but the police station", goodGuns, ["Police Station"]);
    mostOf("Clinic", "healing items", x => x.healing);
    mostOf("Garage", "armor and helmets", x => x.armor);
    mostOf("General Store", "ammunition", x => x["ammo rounds"]);
    mostOf("General Store", "backpacks", x => x.backpacks);
    mostOf("Farm", "shotguns", x => x.shotguns);
    mostOf("Farm", "melee weapons", x => x.melee);
    for (const n of names.filter(x => roleOf.get(x) === "house")) {
        const high = t(n)["gun S"] + t(n)["gun A"] + t(n)["gun B"];
        if (high === 0) pass(`${n}: low-tier guns only (${t(n)["gun C"] + t(n)["gun D"]} C/D)`);
        else fail(`${n}: ${high} S/A/B guns in a house`);
    }
}

// ---------------------------------------------------------------------------------------------
// Art
// ---------------------------------------------------------------------------------------------

const particleFrames = (name: string, variations?: number): string[] => {
    const names = variations ? Array.from({ length: variations }, (_, i) => `${name}_${i + 1}`) : [name];
    return names.map(n => TintedParticles[n]?.base ?? n);
};

function obstacleFrames(d: ObstacleDefinition): string[] {
    const def = d as AnyObject;
    const frames: string[] = [];
    const base = def.frames?.base ?? def.idString;
    if (!def.invisible && !def.wall && !def.graphics) {
        if (def.variations !== undefined) {
            for (let v = 0; v < def.variations; v++) {
                const n = def.isTree && def.leavesVariations ? Math.ceil((v + 1) / def.trunkVariations) : v + 1;
                if (!(def.isTree && !def.trunkVariations)) frames.push(`${base}_${n}`);
                else frames.push(base);
                if (def.frames?.leaves) frames.push(`${def.frames.leaves}_${(def.leavesVariations ? v % def.leavesVariations : v) + 1}`);
            }
        } else {
            frames.push(base);
            if (def.frames?.leaves) frames.push(def.frames.leaves);
        }
        if (!def.indestructible && !def.noResidue) frames.push(def.frames?.residue ?? `${def.idString}_residue`);
        for (const key of ["opened", "activated", "powered"]) if (def.frames?.[key]) frames.push(def.frames[key]);
    }
    if (!def.noHitEffect) frames.push(...particleFrames(def.frames?.particle ?? `${def.idString}_particle`, def.particleVariations));
    return frames;
}

function buildingFrames(def: BuildingDefinition): string[] {
    const d = def as AnyObject;
    const frames: string[] = [];
    for (const image of [...(d.floorImages ?? []), ...(d.ceilingImages ?? [])]) {
        frames.push(image.key);
        if (image.residue) frames.push(image.residue);
        if (image.damaged) frames.push(image.damaged);
    }
    if (d.hitbox) frames.push(...particleFrames(d.particle ?? `${d.idString}_particle`, d.particleVariations));
    if (d.wallsToDestroy !== undefined && d.wallsToDestroy !== Infinity) {
        frames.push(...particleFrames(d.ceilingCollapseParticle ?? `${d.idString}_particle`, d.ceilingCollapseParticleVariations));
    }
    return frames;
}

/** Every building and obstacle a placed building can produce, random choices included. */
function collectDefinitions(id: string, buildings: Set<string>, obstacles: Set<string>): void {
    if (buildings.has(id)) return;
    buildings.add(id);
    const def = Buildings.fromString(id) as AnyObject;
    const ids = (ref: AnyObject): string[] => (typeof ref === "string" ? [ref] : Object.keys(ref)).filter(x => x !== "");
    for (const o of def.obstacles ?? []) {
        for (const x of ids(o.idString)) obstacles.add(x);
        if (o.replaceableBy) obstacles.add(o.replaceableBy);
    }
    for (const s of def.subBuildings ?? []) {
        for (const x of ids(s.idString)) collectDefinitions(x, buildings, obstacles);
        if (s.replaceableBy) collectDefinitions(s.replaceableBy, buildings, obstacles);
    }
}

function checkArt(server: Server): void {
    console.log("\n== art (normal mode sheets)");
    const sheet = new Set(dedupeByFrame(expandManifest(path.relative(path.resolve(__dirname, "../../client"), manifestPath("normal")))).map(frameName));

    const buildings = new Set<string>();
    const obstacles = new Set<string>();
    for (const p of server.VillageLayout.buildings) collectDefinitions(p.idString, buildings, obstacles);
    for (const seed of SEEDS.slice(0, 2)) {
        const game = buildGame(server, seed);
        for (const b of objectsOf(game, ObjectCategory.Building)) collectDefinitions(b.definition.idString, buildings, obstacles);
        for (const o of objectsOf(game, ObjectCategory.Obstacle)) obstacles.add(o.definition.idString);
    }
    obstacles.delete("NullString");

    const missing = new Map<string, string[]>();
    const note = (frame: string, user: string): void => {
        if (sheet.has(frame)) return;
        if (!missing.has(frame)) missing.set(frame, []);
        (missing.get(frame) as string[]).push(user);
    };
    for (const id of buildings) for (const f of buildingFrames(Buildings.fromString(id))) note(f, `building ${id}`);
    for (const id of obstacles) {
        const def = Obstacles.fromStringSafe(id);
        if (!def) {
            fail(`unknown obstacle ${id}`);
            continue;
        }
        for (const f of obstacleFrames(def)) note(f, `obstacle ${id}`);
    }
    if (missing.size === 0) pass(`${buildings.size} buildings and ${obstacles.size} obstacles: every frame is in the normal sheets (${sheet.size} frames)`);
    for (const [frame, users] of missing) fail(`frame ${frame} missing from the normal sheets (${[...new Set(users)].join(", ")})`);
}

// ---------------------------------------------------------------------------------------------
// Edge spawns
// ---------------------------------------------------------------------------------------------

function joinData(server: Server, name: string): AnyObject {
    return {
        type: server.PacketType.Join,
        name,
        isMobile: false,
        skin: Loots.fromString("hazel_jumpsuit"),
        emotes: Array.from({ length: 6 }, () => undefined),
        protocolVersion: GameConstants.protocolVersion,
        platform: Platform.WebDesktop,
        buildId: "bot",
        compatible: true
    };
}

function checkSpawns(server: Server): void {
    console.log("\n== edge spawns (7 matches x 30 players)");
    const { inner, outer, spacing } = server.Tuning.village.edgeSpawn;
    let total = 0;
    let closest = Infinity;
    const before = failures;
    for (let round = 0; round < 7; round++) {
        const game = buildGame(server, 100 + round);
        const pad = landRect(game).min.x;
        const land = landRect(game);
        const band = { near: pad + inner, far: pad + outer };
        const log = console.log;
        console.log = () => { /* joins are logged */ };
        const players: AnyObject[] = [];
        try {
            for (let i = 0; i < 30; i++) {
                const player = game.addPlayer();
                game.activatePlayer(player, joinData(server, `spawn_${i}`));
                players.push(player);
            }
        } finally {
            console.log = log;
        }
        for (const p of players) {
            total++;
            const { x, y } = p.position;
            const depth = Math.min(x, y, game.map.width - x, game.map.height - y);
            if (depth < band.near - 0.01 || depth > band.far + 0.01) fail(`spawn at ${x.toFixed(1)},${y.toFixed(1)} is ${depth.toFixed(1)} from the edge, outside the band ${band.near}..${band.far}`);
            if (!land.isPointInside(p.position) || game.map.isInWater(p.position)) fail(`spawn at ${x.toFixed(1)},${y.toFixed(1)} is in water`);
            const body = new CircleHitbox(2.25, p.position);
            for (const o of game.grid.intersectsHitbox(body)) {
                if ((o.isObstacle || o.isBuilding) && o.layer === Layer.Ground) {
                    const box = o.spawnHitbox ?? o.hitbox;
                    if (box?.collidesWith(body)) fail(`spawn at ${x.toFixed(1)},${y.toFixed(1)} is inside ${o.definition.idString}`);
                }
            }
            for (const q of players) {
                if (q === p) continue;
                const d = Math.hypot(q.position.x - x, q.position.y - y);
                closest = Math.min(closest, d);
            }
        }
    }
    if (closest < spacing) fail(`two of 30 living players spawned ${closest.toFixed(1)} apart, under the spacing of ${spacing}`);
    if (failures === before) pass(`${total} spawns in the band ${inner}..${outer} from the land's edge, on land, clear of objects; closest pair ${closest.toFixed(1)} (spacing ${spacing})`);
}

// ---------------------------------------------------------------------------------------------
// Picture
// ---------------------------------------------------------------------------------------------

const hex = (c: number | string): string => (typeof c === "number" ? `#${c.toString(16).padStart(6, "0")}` : c);

function shape(hitbox: Hitbox, attrs: string): string {
    switch (hitbox.type) {
        case HitboxType.Circle: {
            const h = hitbox as CircleHitbox;
            return `<circle cx="${h.position.x.toFixed(2)}" cy="${h.position.y.toFixed(2)}" r="${h.radius.toFixed(2)}" ${attrs}/>`;
        }
        case HitboxType.Rect: {
            const h = hitbox as RectangleHitbox;
            return `<rect x="${h.min.x.toFixed(2)}" y="${h.min.y.toFixed(2)}" width="${(h.max.x - h.min.x).toFixed(2)}" height="${(h.max.y - h.min.y).toFixed(2)}" ${attrs}/>`;
        }
        case HitboxType.Group:
            return (hitbox as AnyObject).hitboxes.map((h: Hitbox) => shape(h, attrs)).join("");
        case HitboxType.Polygon:
            return `<polygon points="${(hitbox as AnyObject).points.map((p: Vector) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(" ")}" ${attrs}/>`;
    }
    return "";
}

const floorColors: Record<string, string> = { stone: "#9a968a", wood: "#a07a4c", metal: "#7f8a90", grass: "#5f7a3a", sand: "#c8b07a", water: "#3f6672", carpet: "#8a4b3a", log: "#6f5536" };

function obstacleColor(d: AnyObject): string {
    if (d.isDoor) return "#e03020";
    if (d.isWindow) return "#40c0e0";
    if (d.isWall) return "#4a4134";
    if (d.isStair) return "#ff00ff";
    if (d.idString.startsWith("wreck_")) return "#ff8800";
    if (d.isTree || /tree/.test(d.idString)) return "#2f5a24";
    if (/rock/.test(d.idString)) return "#777777";
    if (/bush/.test(d.idString)) return "#6b8a2a";
    if (d.hasLoot) return "#e8c040";
    return "#b0a080";
}

function picture(server: Server): void {
    console.log("\n== picture");
    const game = buildGame(server, 7);
    const map = game.map;
    const W = map.width;
    const H = map.height;
    const parts: string[] = [];
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W * 2}" height="${H * 2}" viewBox="0 0 ${W} ${H}">`);
    parts.push(`<rect width="${W}" height="${H}" fill="#3f6672"/>`);
    const o = map.oceanSize;
    parts.push(`<rect x="${o}" y="${o}" width="${W - 2 * o}" height="${H - 2 * o}" fill="#c8b07a"/>`);
    const land = landRect(game);
    parts.push(shape(land, `fill="#7a8a4a"`));

    // Spawn band and the village core
    const { inner, outer } = server.Tuning.village.edgeSpawn;
    const a = land.min.x + inner;
    const b = land.min.x + outer;
    parts.push(`<path d="M${a} ${a}H${W - a}V${H - a}H${a}ZM${b} ${b}V${H - b}H${W - b}V${b}Z" fill="#ffff00" fill-opacity="0.15" fill-rule="evenodd" stroke="#ffff00" stroke-width="0.6" stroke-dasharray="4 3"/>`);
    parts.push(shape(server.VillageLayout.core, `fill="none" stroke="#ff2020" stroke-width="1.2" stroke-dasharray="8 4"`));

    // Rivers
    for (const r of map.terrain.rivers) {
        if (r.bankHitbox) parts.push(shape(r.bankHitbox, `fill="#8a7a50"`));
        if (r.waterHitbox) parts.push(shape(r.waterHitbox, `fill="#3f6672"`));
    }

    // Ground graphics of buildings (streets, fields), then floors on the ground layer
    const buildings = objectsOf(game, ObjectCategory.Building);
    for (const bld of buildings) {
        for (const g of bld.definition.groundGraphics ?? []) {
            parts.push(shape(g.hitbox.transform(bld.position, 1, bld.orientation), `fill="${hex(g.color)}"`));
        }
    }
    for (const [hitbox, floor] of map.terrain.floors) {
        if (floor.layer !== Layer.Ground) continue;
        parts.push(shape(hitbox, `fill="${floorColors[floor.floorType] ?? "#999"}" fill-opacity="0.55"`));
    }
    for (const bld of buildings) {
        if (bld.layer !== Layer.Ground) continue;
        for (const g of bld.definition.graphics ?? []) {
            parts.push(shape(g.hitbox.transform(bld.position, 1, bld.orientation), `fill="${hex(g.color)}" fill-opacity="0.7"`));
        }
        parts.push(shape(bld.spawnHitbox, `fill="none" stroke="#ffffff" stroke-width="0.5" stroke-dasharray="3 2"`));
        if (bld.ceilingHitbox) parts.push(shape(bld.ceilingHitbox, `fill="#c0b090" fill-opacity="0.25" stroke="#806040" stroke-width="0.4"`));
        if (bld.hitbox) parts.push(shape(bld.hitbox, `fill="#201810"`));
    }
    // The basement layer, drawn as an outline over the rest
    for (const bld of buildings) {
        if (bld.layer >= Layer.Ground) continue;
        if (bld.hitbox) parts.push(shape(bld.hitbox, `fill="#a040ff" fill-opacity="0.8"`));
        if (bld.ceilingHitbox) parts.push(shape(bld.ceilingHitbox, `fill="none" stroke="#a040ff" stroke-width="0.6" stroke-dasharray="2 2"`));
    }

    // Obstacles
    const obstacles = objectsOf(game, ObjectCategory.Obstacle);
    for (const ob of obstacles) {
        if (ob.layer < Layer.Ground) {
            parts.push(shape(ob.hitbox, `fill="#a040ff" fill-opacity="0.5"`));
            continue;
        }
        parts.push(shape(ob.hitbox, `fill="${obstacleColor(ob.definition)}" stroke="#000" stroke-width="0.25"`));
    }
    // Doors: a ring so they can be found
    for (const ob of obstacles.filter(x => x.definition.isDoor && x.layer === Layer.Ground)) {
        parts.push(`<circle cx="${ob.position.x}" cy="${ob.position.y}" r="3.5" fill="none" stroke="#ff2020" stroke-width="0.9"/>`);
    }
    // Ground loot
    for (const l of objectsOf(game, ObjectCategory.Loot)) {
        parts.push(`<circle cx="${l.position.x}" cy="${l.position.y}" r="1.2" fill="${l.layer < 0 ? "#a040ff" : "#ffffff"}"/>`);
    }

    // Labels: building ids and the place names from the map packet
    const records: AnyObject[] = server.VillageRecords.get(map) ?? [];
    for (const r of records) {
        if (r.placement.idString.startsWith("village_s") || r.placement.idString === "village_fields") continue;
        parts.push(`<text x="${r.building.position.x}" y="${r.building.position.y + 4}" font-size="7" font-family="Helvetica" fill="#ffffff" stroke="#000" stroke-width="0.3" text-anchor="middle">${r.placement.idString} o${r.placement.orientation}</text>`);
    }
    for (const place of map._packet.places ?? []) {
        parts.push(`<text x="${place.position.x}" y="${place.position.y - 6}" font-size="11" font-family="Helvetica" font-weight="bold" fill="#ffff80" stroke="#000" stroke-width="0.5" text-anchor="middle">${place.name}</text>`);
    }

    // Edge spawns of one full match
    const log = console.log;
    console.log = () => { /* joins are logged */ };
    try {
        for (let i = 0; i < 30; i++) {
            const p = game.addPlayer();
            game.activatePlayer(p, joinData(server, `pic_${i}`));
            parts.push(`<circle cx="${p.position.x}" cy="${p.position.y}" r="3" fill="#00ffff" stroke="#000" stroke-width="0.5"/>`);
        }
    } finally {
        console.log = log;
    }

    parts.push("</svg>");
    mkdirSync(OUT, { recursive: true });
    const svgFile = path.join(OUT, "village-map.svg");
    writeFileSync(svgFile, parts.join("\n"));
    let png = "";
    if (existsSync("/usr/bin/qlmanage")) {
        try {
            execFileSync("qlmanage", ["-t", "-s", "2000", "-o", OUT, svgFile], { stdio: "ignore" });
            png = ` and ${svgFile}.png`;
        } catch { /* the SVG alone is enough */ }
    }
    pass(`wrote ${svgFile}${png}`);
}

async function main(): Promise<void> {
    const server = await loadServer();
    if (runs("generation")) checkGeneration(server);
    if (runs("loot")) checkLoot(server);
    if (runs("art")) checkArt(server);
    if (runs("spawns")) checkSpawns(server);
    if (runs("picture")) picture(server);
    console.log(failures ? `\n${failures} check(s) failed. Output in ${OUT}` : `\nAll village checks passed. Output in ${OUT}`);
    process.exit(failures ? 1 : 0);
}

void main();
