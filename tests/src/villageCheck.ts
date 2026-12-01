/**
 * Headless checks for the `village` map. Builds the map in-process (no server, no sockets) and
 * checks what a person would otherwise have to look for in the game.
 *
 *     cd tests && bun src/villageCheck.ts [generation] [loot] [furniture] [gas] [reach] [art] [spawns] [places] [picture] [--out <dir>] [--loot-seeds <n>]
 *
 * With no check named, all of them run. `--out` is where the loot table and the debug picture are
 * written (default: a new temporary folder). Exits with 1 if any check fails.
 *
 * - generation: five seeds; no two ground-level buildings overlap (walls, roofs and the solid
 *   things they bring), no street runs under a roof, everything is on land and inside the map,
 *   nothing sits in a doorway, and the fixed layout is the same every time.
 * - loot: ten matches (`--loot-seeds <n>` for more); loot totalled by building and category;
 *   each building's role holds in every single match, not only in the sum.
 * - furniture: twenty matches (or `--loot-seeds`, if more); what each kind of furniture gives fits
 *   what it is (a fridge only drinks, a gun case always one gun of its building's list, and so
 *   on), how often each kind gives something, the share of the pieces able to hold loot that do
 *   in every house, mobile home, cabin and hut, and no building with furniture gives nothing.
 * - gas: 100 seeds stepped through every stage; nested circles, a final point in the core on open ground.
 * - reach: five seeds; a flood fill of the ground floor reaches both sides of every door.
 * - art: every frame the village's buildings and obstacles can ask for is in the normal sheets.
 * - spawns: 210 edge spawns land in the band, on land, clear of every object, spaced apart.
 * - places: the places around the core; their houses keep all their furniture, their labels do
 *   not run into each other or off the land on a phone's big map, their rare finds lie inside
 *   them, the graveyard is fenced with rails and its graves are not set out on a grid.
 * - picture: a top-down SVG of the generated map (hitboxes, floors, streets, rivers, labels,
 *   doors, spawn band), converted to PNG when `qlmanage` is available.
 */
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { dedupeByFrame, expandManifest, frameName, manifestPath } from "../../client/vite/plugins/art-overlay";
import { GameConstants, GasState, Layer, Layers, ObjectCategory } from "../../common/src/constants";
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
const wanted = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
const runs = (name: string): boolean => wanted.length === 0 || wanted.includes(name);
const seedsIndex = args.indexOf("--loot-seeds");
/** The loot roles are checked in each of these matches; `--loot-seeds <n>` checks seeds 1..n instead. */
const LOOT_SEEDS = Array.from({ length: seedsIndex >= 0 ? Number(args[seedsIndex + 1]) : 10 }, (_, i) => i + 1);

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
    VillageOutskirts: AnyObject[]
    Village: AnyObject
    Tuning: AnyObject
    PacketType: AnyObject
    LootTables: AnyObject
    VillageStorageTables: Record<string, string>
    villageFurnitureKind: (idString: string, hasLoot: boolean) => string | undefined
    VillageNoLoot?: RegExp
}

async function loadServer(): Promise<Server> {
    useTestConfig();
    const { Game } = await import(path.join(SERVER, "game.ts")) as AnyObject;
    const { VillageLayout, VillageRecords, VillageOutskirts, Village, VillageStorageTables, villageFurnitureKind, VillageNoLoot } = await import(path.join(SERVER, "data/villageMap.ts")) as AnyObject;
    const { Tuning } = await import(path.join(SERVER, "data/tuning.ts")) as AnyObject;
    const { LootTables } = await import(path.join(SERVER, "data/lootTables.ts")) as AnyObject;
    const { PacketType } = await import("../../common/src/packets/packet");
    return { Game, VillageLayout, VillageRecords, VillageOutskirts, Village, Tuning, PacketType, LootTables, VillageStorageTables, villageFurnitureKind, VillageNoLoot };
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
    // The layout's own wrecks and props, told from filler of the same kind by where they stand
    const fixedAt = new Set<string>([...server.VillageLayout.wrecks, ...server.VillageLayout.dressing].map((w: AnyObject) => `${w.idString}@${w.position.x},${w.position.y}`));
    const wrecks = objectsOf(game, ObjectCategory.Obstacle)
        .filter(o => fixedAt.has(`${o.definition.idString}@${o.position.x},${o.position.y}`) && o.parentBuilding === undefined)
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

        // 1. Ground-level buildings do not overlap (the bunker under the church is on another layer).
        // A building's footprint is its walls, its roof and every solid thing it brought, yard
        // props included. Pieces drawn on the ground only (streets, tracks, fields, scorched earth)
        // may lie under another building's yard, but no street or track runs under walls or a roof.
        const ground = records.filter(r => r.building.layer === Layer.Ground);
        const footprint = (r: AnyObject): Hitbox[] => [
            ...(r.building.hitbox ? [r.building.hitbox] : []),
            ...(r.building.scopeHitbox ? [r.building.scopeHitbox] : []),
            ...r.obstacles.filter((o: AnyObject) => o.layer === Layer.Ground && !o.definition.noCollisions && !o.definition.invisible).map((o: AnyObject) => o.hitbox)
        ];
        const solid = ground.map(r => ({ r, parts: footprint(r) })).filter(x => x.parts.length > 0 && !x.r.building.definition.bridgeHitbox);
        for (let i = 0; i < solid.length; i++) {
            for (let j = i + 1; j < solid.length; j++) {
                const a = solid[i];
                const b = solid[j];
                if (!a.r.building.spawnHitbox.collidesWith(b.r.building.spawnHitbox)) continue;
                if (a.parts.some(p => b.parts.some(q => p.collidesWith(q)))) {
                    fail(`seed ${seed}: ${a.r.placement.idString} at ${a.r.building.position.x},${a.r.building.position.y} overlaps ${b.r.placement.idString} at ${b.r.building.position.x},${b.r.building.position.y}`);
                }
            }
        }
        const roads: Hitbox[] = [...Object.values(server.VillageLayout.streets), ...Object.values(server.VillageLayout.tracks ?? {})] as Hitbox[];
        for (const { r } of solid) {
            const under = [...(r.building.hitbox ? [r.building.hitbox] : []), ...(r.building.scopeHitbox ? [r.building.scopeHitbox] : [])];
            if (roads.some(road => under.some(h => road.collidesWith(h)))) fail(`seed ${seed}: a street or track runs under the walls or roof of ${r.placement.idString} at ${r.building.position.x},${r.building.position.y}`);
        }
        // Bridges stand on the creek and do not touch another building's footprint
        for (const bridge of ground.filter(r => r.building.definition.bridgeHitbox)) {
            for (const { r } of solid) {
                if (footprint(r).some(h => h.collidesWith(bridge.building.hitbox))) fail(`seed ${seed}: ${r.placement.idString} overlaps the bridge at ${bridge.building.position.x},${bridge.building.position.y}`);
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
        const builtBy = new Map<AnyObject, string>();
        for (const r of records) for (const o of r.obstacles) builtBy.set(o, r.placement.idString);
        let upstreamNotes = 0;
        const obstacles = objectsOf(game, ObjectCategory.Obstacle).filter(o => o.layer === Layer.Ground);
        for (const door of obstacles.filter(o => o.definition.isDoor)) {
            const way = doorway(door);
            for (const o of game.grid.intersectsHitbox(way)) {
                if (!o.isObstacle || o === door || o.layer !== Layer.Ground || o.dead) continue;
                const d = o.definition;
                if (d.isDoor || d.isWall || d.isWindow || d.isStair || d.invisible || d.noCollisions) continue;
                if (!o.hitbox.collidesWith(way)) continue;
                const doorHolder = builtBy.get(door);
                const holder = builtBy.get(o);
                if (holder !== undefined && holder === doorHolder && doorHolder !== "village_church") {
                    upstreamNotes++;
                    continue;
                }
                fail(`seed ${seed}: ${d.idString} (${holder ?? "filler"}) blocks a door of ${doorHolder ?? "?"} at ${door.position.x.toFixed(1)},${door.position.y.toFixed(1)}`);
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
const bestGuns = (t: Tally): number => t["gun S"] + t["gun A"];

/**
 * Loot of one generated match by building: everything inside every obstacle a building brought
 * (beds and couches included, which hold loot without being loot containers by their definitions,
 * and gun mounts) and everything on its floor. The church's basement is counted as the bunker.
 */
function matchLoot(server: Server, seed: number): { tallies: Map<string, Tally>, roles: Map<string, string> } {
    const game = buildGame(server, seed);
    const records: AnyObject[] = server.VillageRecords.get(game.map) ?? [];
    const tallies = new Map<string, Tally>();
    const roles = new Map<string, string>();
    const houseIndex = new Map<string, number>();
    for (const r of records) {
        if (r.placement.role === undefined) continue;
        let name = r.placement.label ?? r.placement.idString;
        if (r.placement.role === "house") {
            const n = houseIndex.get(r.placement.idString) ?? 0;
            houseIndex.set(r.placement.idString, n + 1);
            name = `house ${r.placement.idString}${n ? ` ${n + 1}` : ""}`;
        }
        const isBunker = (layer: number): boolean => r.placement.role === "church" && layer <= Layer.Basement;
        const add = (layer: number, idString: string, count: number): void => {
            const key = isBunker(layer) ? "Bunker" : name;
            if (!tallies.has(key)) tallies.set(key, emptyTally());
            roles.set(key, isBunker(layer) ? "bunker" : r.placement.role);
            tallyItem(tallies.get(key) as Tally, idString, count);
        };
        for (const obstacle of r.obstacles) {
            for (const item of obstacle.loot ?? []) add(obstacle.layer, item.idString, item.count);
        }
        for (const { loot } of r.groundLoot) add(loot.layer, loot.definition.idString, loot.count);
    }
    return { tallies, roles };
}

function checkLoot(server: Server): void {
    console.log(`\n== loot roles (${LOOT_SEEDS.length} matches, each role checked in every match)`);
    const matches = LOOT_SEEDS.map(seed => matchLoot(server, seed));
    const roleOf = new Map<string, string>();
    for (const m of matches) for (const [k, v] of m.roles) roleOf.set(k, v);
    const names = [...roleOf.keys()];
    const at = (i: number, n: string): Tally => matches[i].tallies.get(n) ?? emptyTally();

    const totals = new Map<string, Tally>(names.map(n => [n, emptyTally()]));
    for (let i = 0; i < matches.length; i++) {
        for (const n of names) for (const c of CATEGORIES) (totals.get(n) as Tally)[c] += at(i, n)[c];
    }
    const width = Math.max(...names.map(n => n.length)) + 2;
    const range = (n: string, c: Category): string => {
        const values = matches.map((_, i) => at(i, n)[c]);
        return `${Math.min(...values)}..${Math.max(...values)}`;
    };
    const header = "".padEnd(width) + CATEGORIES.map(c => c.padStart(12)).join("");
    const lines = [
        `Loot by building, summed over ${matches.length} generated matches (inside containers and on the floor)`,
        header,
        ...names.map(n => n.padEnd(width) + CATEGORIES.map(c => String((totals.get(n) as Tally)[c]).padStart(12)).join("")),
        "",
        "Per match, lowest..highest",
        header,
        ...names.map(n => n.padEnd(width) + CATEGORIES.map(c => range(n, c).padStart(12)).join(""))
    ];
    const table = lines.join("\n");
    console.log(table);
    mkdirSync(OUT, { recursive: true });
    writeFileSync(path.join(OUT, "village-loot.txt"), `${table}\n`);

    /** The building must have strictly more than every rival in every match. */
    const mostOf = (n: string, what: string, f: (t: Tally) => number, except: string[] = []): void => {
        const rivals = names.filter(x => x !== n && !except.includes(x));
        let worst = Infinity;
        let worstText = "";
        let lost = 0;
        for (let i = 0; i < matches.length; i++) {
            const mine = f(at(i, n));
            const top = rivals.reduce((b, x) => (f(at(i, x)) > f(at(i, b)) ? x : b), rivals[0]);
            const theirs = f(at(i, top));
            if (mine <= theirs) lost++;
            if (mine - theirs < worst) {
                worst = mine - theirs;
                worstText = `seed ${LOOT_SEEDS[i]}: ${mine} vs ${top} ${theirs}`;
            }
        }
        if (lost === 0) pass(`${n} has the most ${what} in all ${matches.length} matches (closest: ${worstText})`);
        else fail(`${n} should have the most ${what} in every match, but not in ${lost} of ${matches.length} (worst ${worstText})`);
    };

    mostOf("Police Station", "S/A-tier guns", bestGuns);
    mostOf("Police Station", "S/A/B-tier guns", goodGuns);
    mostOf("Bunker", "S/A/B-tier guns of all but the police station", goodGuns, ["Police Station"]);
    mostOf("Bunker", "S/A-tier guns of all but the police station", bestGuns, ["Police Station"]);
    mostOf("Clinic", "healing items", x => x.healing);
    mostOf("Garage", "armor and helmets", x => x.armor);
    mostOf("General Store", "ammunition", x => x["ammo rounds"]);
    mostOf("General Store", "backpacks", x => x.backpacks);
    mostOf("Farm", "shotguns", x => x.shotguns);
    mostOf("Farm", "melee weapons", x => x.melee);
    for (const n of names.filter(x => roleOf.get(x) === "house")) {
        const high = matches.reduce((sum, _, i) => sum + goodGuns(at(i, n)), 0);
        if (high === 0) pass(`${n}: low-tier guns only (${(totals.get(n) as Tally)["gun C"] + (totals.get(n) as Tally)["gun D"]} C/D)`);
        else fail(`${n}: ${high} S/A/B guns in a house`);
    }
}

// ---------------------------------------------------------------------------------------------
// Furniture
// ---------------------------------------------------------------------------------------------

/**
 * What a piece of furniture is, by obstacle id, as the players see it. Plain storage is the boxes
 * and crates listed here; a piece that holds loot by its definition and is none of these is not
 * known to this check and fails it, and a piece of no kind that holds loot fails it too.
 */
const FURNITURE: ReadonlyArray<readonly [string, RegExp]> = [
    ["fridge", /^fridge$/],
    ["kitchen", /^(kitchen_unit_\d|sink2?)$/],
    ["toilet", /^(toilet|used_toilet|porta_potty_toilet_open|porta_potty_toilet_closed)$/],
    ["clothing", /^(washing_machine|cabinet)$/],
    ["drawer", /^(small_drawer|large_drawer)$/],
    ["bed", /^(bed|small_bed)$/],
    ["bookshelf", /^bookshelf$/],
    ["office", /^(desk_left|desk_right|small_desk|filing_cabinet)$/],
    ["couch", /^(couch|couch_part|couch_end_left|couch_end_right|couch_corner|white_small_couch|red_small_couch)$/],
    ["rubbish", /^(trash_can|trash_bag|dumpster|potted_plant)$/],
    ["gun storage", /^(gun_case|gun_locker)$/],
    ["ammo crate", /^ammo_crate$/],
    ["grenades", /^(grenade_box|grenade_crate)$/],
    ["toolbox", /^toolbox$/],
    ["vending", /^vending_machine$/],
    ["gun mount", /^gun_mount_/],
    ["named case", /^(falchion_case|aegis_golden_case|melee_crate)$/],
    ["storage", /^(box|regular_crate|flint_crate|aegis_crate|campsite_crate|lighthouse_crate)$/],
    ["nothing", /^(stove|small_stove|pan_stove|small_pan_stove|large_table|small_table|chair|office_chair|grey_office_chair|tv|piano|water_cooler)$/]
];
/** The kind of a piece; "unknown" for a piece that holds loot by its definition and is of no kind; undefined for any other piece. */
const furnitureOf = (id: string, hasLoot: boolean): string | undefined =>
    FURNITURE.find(([, ids]) => ids.test(id))?.[0] ?? (hasLoot ? "unknown" : undefined);

/** Every item a loot table can give, through the tables it names. */
function itemsOfTable(tables: AnyObject, id: string, into = new Set<string>()): Set<string> {
    const table = tables.normal[id];
    if (table === undefined) throw new Error(`unknown loot table ${id}`);
    const walk = (entry: AnyObject): void => {
        if (Array.isArray(entry)) entry.forEach(walk);
        else if (entry.loot !== undefined) walk(entry.loot);
        else if (entry.table !== undefined) itemsOfTable(tables, entry.table, into);
        else if (entry.item !== undefined) into.add(entry.item);
    };
    walk(table);
    return into;
}

const PISTOLS = new Set(["g19", "cz75a", "m1895"]);
/** The gun list each role's gun cases and lockers draw from, as the tables say it. */
const GUNS_OF: Record<string, (gun: AnyObject) => boolean> = {
    police: g => g.tier <= Tier.B,
    bunker: g => g.tier <= Tier.B,
    school: g => ["ak47", "mpx", "aug", "sks", "g19"].includes(g.idString),
    farm: g => g.ammoType === "12g",
    cabin: g => ["model_37", "stevens_555", "badlander", "blr", "cz600"].includes(g.idString),
    military: g => g.tier <= Tier.B
};
/** Everywhere else: pistols and small submachine guns. */
const houseGun = (g: AnyObject): boolean => ["g19", "cz75a", "m1895", "mp5k", "saf200", "micro_uzi"].includes(g.idString);

/**
 * What each kind of furniture may give, item by item (a gun's own ammunition always comes with it),
 * and how many finds it must give at least and may give at most (not counting a gun's ammunition).
 */
interface Rule {
    readonly fits: (item: AnyObject, role: string) => boolean
    readonly min?: number
    readonly max?: number
}
const is = (type: DefinitionType) => (d: AnyObject): boolean => d.defType === type;
const ammo = is(DefinitionType.Ammo);
const healing = is(DefinitionType.HealingItem);
const pistol = (d: AnyObject): boolean => PISTOLS.has(d.idString);
const gauzeOrTablets = (d: AnyObject): boolean => d.idString === "gauze" || d.idString === "tablets";
const clothing = (d: AnyObject): boolean => d.defType === DefinitionType.Armor || d.defType === DefinitionType.Backpack;
/** A pistol, except in the bunker and the police station, whose guns are in the cache, the gun cases, the boxes and the crates. */
const pistolOf = (d: AnyObject, role: string): boolean => role !== "bunker" && role !== "police" && pistol(d);
const RULES: Record<string, Rule> = {
    "fridge": { fits: d => d.idString === "cola", min: 1, max: 2 },
    "kitchen": { fits: d => ["cola", "gauze", "tablets", "pan"].includes(d.idString), max: 1 },
    "toilet": { fits: (d, role) => ammo(d) || d.idString === "gauze" || pistolOf(d, role), max: 1 },
    "clothing": { fits: clothing, min: 1, max: 2 },
    "drawer": {
        fits: (d, role) => (role === "clinic"
            ? healing(d)
            : ammo(d) || gauzeOrTablets(d) || pistolOf(d, role) || d.idString === "4x_scope" || (role === "house" && clothing(d)))
    },
    "bed": { fits: (d, role) => ammo(d) || gauzeOrTablets(d) || pistolOf(d, role), max: 1 },
    "bookshelf": {
        fits: (d, role) => (role === "clinic"
            ? healing(d)
            : role === "farm" ? d.defType === DefinitionType.Melee : ammo(d) || gauzeOrTablets(d) || pistolOf(d, role) || d.idString === "4x_scope")
    },
    "office": { fits: d => ammo(d) || d.idString === "tablets" || d.defType === DefinitionType.Scope, max: 1 },
    "couch": { fits: d => ammo(d) || d.idString === "gauze" || d.idString === "cola", max: 1 },
    "rubbish": { fits: d => ammo(d) || d.idString === "gauze" || d.idString === "cola", max: 1 },
    "gun storage": { fits: (d, role) => d.defType === DefinitionType.Gun && (GUNS_OF[role] ?? houseGun)(d), min: 1, max: 1 },
    "ammo crate": { fits: ammo, min: 1 },
    "grenades": { fits: is(DefinitionType.Throwable), min: 1, max: 1 },
    "toolbox": { fits: is(DefinitionType.Melee), min: 1, max: 1 },
    "vending": { fits: d => d.idString === "cola", min: 2, max: 3 },
    "nothing": { fits: () => false, max: 0 },
    "none": { fits: () => false, max: 0 },
    "unknown": { fits: () => false, max: 0 }
};
/** At most this share of the pieces of a kind holds a pistol (the clinic's, the barn's and the bunker's pieces aside). */
const PISTOL_SHARE: Record<string, number> = { bookshelf: 0.06, bed: 0.07 };
/** How often a kind gives something, over all its pieces in the matches checked. */
const GIVES: Record<string, readonly [number, number]> = {
    "fridge": [1, 1],
    "clothing": [1, 1],
    "gun storage": [1, 1],
    "ammo crate": [1, 1],
    "grenades": [1, 1],
    "toolbox": [1, 1],
    "vending": [1, 1],
    "kitchen": [0.5, 1],
    "toilet": [0.6, 1],
    "drawer": [0.7, 1],
    "bed": [0.25, 0.55],
    "bookshelf": [0.7, 1],
    "office": [0.55, 1],
    "couch": [0.05, 0.35],
    "rubbish": [0.45, 1],
    "storage": [0.7, 1],
    "nothing": [0, 0]
};
/** Every house, mobile home, cabin and hut: this share of its pieces able to hold loot give something. */
const LEAST_SHARE = 0.6;

/**
 * Furniture gives what it is: checked piece by piece in every match, then how often each kind gives
 * something and the share of giving pieces in each house, mobile home, cabin and hut. A piece is
 * able to hold loot when its definition says so, or when it is a bed or a couch.
 */
function checkFurniture(server: Server): void {
    const seeds = Array.from({ length: Math.max(20, LOOT_SEEDS.length) }, (_, i) => i + 1);
    console.log(`\n== furniture (${seeds.length} matches)`);
    const before = failures;
    const wrong = new Map<string, string[]>();
    const counts = new Map<string, { n: number, giving: number }>();
    const shares = new Map<string, { able: number, giving: number }>();
    const emptyBuildings: string[] = [];
    const pistols = new Map<string, { n: number, pistol: number }>();
    const storageItems = new Map<string, Set<string>>();
    /** Every obstacle id met in a building, and whether it holds loot by its definition. */
    const met = new Map<string, boolean>();
    const storageOf = (role: string): Set<string> => storageItems.get(role)
        ?? storageItems.set(role, itemsOfTable(server.LootTables, server.VillageStorageTables[role])).get(role) as Set<string>;
    for (const seed of seeds) {
        const game = buildGame(server, seed);
        for (const r of server.VillageRecords.get(game.map) ?? []) {
            if (r.placement.role === undefined) continue;
            const where = `${r.placement.idString}${r.placement.place !== undefined ? ` (${r.placement.place})` : ""}`;
            let able = 0;
            let giving = 0;
            for (const o of r.obstacles) {
                const d = o.definition;
                const loot: AnyObject[] = o.loot ?? [];
                met.set(d.idString, d.hasLoot === true);
                const kind = furnitureOf(d.idString, d.hasLoot === true) ?? (loot.length > 0 ? "none" : undefined);
                if (kind === undefined) continue;
                const role = r.placement.role === "church" && o.layer <= Layer.Basement ? "bunker" : r.placement.role;
                const gives = loot.length > 0;
                if ((d.hasLoot === true && kind !== "nothing") || kind === "bed" || kind === "couch") {
                    able++;
                    if (gives) giving++;
                }
                const c = counts.get(kind) ?? counts.set(kind, { n: 0, giving: 0 }).get(kind) as { n: number, giving: number };
                c.n++;
                if (gives) c.giving++;
                const bad = (text: string): void => {
                    const list = wrong.get(kind) ?? wrong.set(kind, []).get(kind) as string[];
                    if (list.length < 3) list.push(`seed ${seed}, ${d.idString} in ${where}: ${text}`);
                    else list.push("");
                };
                if (kind === "gun mount") {
                    const gun = d.idString.replace("gun_mount_", "");
                    if (loot.length === 0 || loot[0].idString !== gun) bad(`holds ${loot.map(i => i.idString).join(", ") || "nothing"}, not its ${gun}`);
                    continue;
                }
                if (kind === "named case") {
                    if (loot.length === 0) bad("holds nothing");
                    if (d.idString === "melee_crate" && loot.some(i => Loots.fromStringSafe(i.idString)?.defType !== DefinitionType.Melee)) bad(`holds ${loot.map(i => i.idString).join(", ")}, not only melee weapons`);
                    continue;
                }
                if (kind === "unknown") {
                    bad("holds loot by its definition but is of no kind this check knows; give it a kind here and in data/villageMap.ts");
                    continue;
                }
                if (kind === "none") {
                    bad(`is of no kind and holds ${loot.map(i => i.idString).join(", ")}`);
                    continue;
                }
                if (PISTOL_SHARE[kind] !== undefined && !["clinic", "farm", "bunker"].includes(role)) {
                    const p = pistols.get(kind) ?? pistols.set(kind, { n: 0, pistol: 0 }).get(kind) as { n: number, pistol: number };
                    p.n++;
                    if (loot.some(i => PISTOLS.has(i.idString))) p.pistol++;
                }
                // Plain storage gives only what its building's storage table can give, and no S-tier gun outside the police station
                const rule: Rule | undefined = kind === "storage"
                    ? { fits: (item, at) => storageOf(at).has(item.idString) && !(item.defType === DefinitionType.Gun && item.tier === Tier.S && at !== "police") }
                    : RULES[kind];
                if (rule === undefined) continue;
                const guns = loot.filter(i => Loots.fromStringSafe(i.idString)?.defType === DefinitionType.Gun);
                const gunAmmo = new Set(guns.map(i => (Loots.fromStringSafe(i.idString) as AnyObject).ammoType));
                // A gun brings two stacks of its own ammunition (one, if it spawns with little), and some a scope
                let ammoToSkip = guns.length * 2;
                const scopesToSkip = guns.map(i => (Loots.fromStringSafe(i.idString) as AnyObject).spawnScope).filter(x => x !== undefined);
                let finds = 0;
                for (const item of loot) {
                    const def = Loots.fromStringSafe(item.idString) as AnyObject;
                    if (def === undefined) {
                        bad(`unknown item ${item.idString}`);
                        continue;
                    }
                    if (def.defType === DefinitionType.Ammo && gunAmmo.has(def.idString) && ammoToSkip > 0 && kind !== "ammo crate") {
                        ammoToSkip--;
                        continue;
                    }
                    const scope = scopesToSkip.indexOf(def.idString);
                    if (scope >= 0) {
                        scopesToSkip.splice(scope, 1);
                        continue;
                    }
                    if (def.idString === "cola" || (def.defType !== DefinitionType.HealingItem && def.defType !== DefinitionType.Throwable)) finds++;
                    else finds += kind === "vending" || kind === "fridge" ? item.count : 1;
                    if (!rule.fits(def, role)) bad(`${item.idString} does not fit a ${kind}${role === r.placement.role ? "" : ` (${role})`}`);
                }
                if (finds < (rule.min ?? 0) || finds > (rule.max ?? Infinity)) bad(`${finds} finds (${loot.map(i => i.idString).join(", ")}), not ${rule.min ?? 0} to ${rule.max ?? "any"}`);
            }
            if (["house", "cabin", "shack"].includes(r.placement.role) && able > 0) {
                const sh = shares.get(where) ?? shares.set(where, { able: 0, giving: 0 }).get(where) as { able: number, giving: number };
                sh.able += able;
                sh.giving += giving;
            }
            if (able > 0 && giving === 0 && r.groundLoot.length === 0) emptyBuildings.push(`seed ${seed}: ${where}`);
        }
    }
    for (const [kind, list] of wrong) {
        const shown = list.filter(x => x !== "");
        fail(`${kind}: ${list.length} pieces give what does not fit, for example ${shown.join("; ")}`);
    }
    for (const [kind] of FURNITURE) {
        if (!wrong.has(kind) && counts.has(kind)) pass(`${kind}: every one of ${counts.get(kind)?.n} pieces gives only what fits it`);
    }
    for (const [kind, [low, high]] of Object.entries(GIVES)) {
        const c = counts.get(kind);
        if (c === undefined) {
            fail(`${kind}: no piece of it in any match`);
            continue;
        }
        const share = c.giving / c.n;
        const text = `${kind}: ${(share * 100).toFixed(0)}% of ${c.n} pieces give something (limit ${(low * 100).toFixed(0)}% to ${(high * 100).toFixed(0)}%)`;
        (share >= low && share <= high ? pass : fail)(text);
    }
    // The server's kinds (data/villageMap.ts) and this check's, for every piece met and every piece
    // this check names: the same
    for (const d of Obstacles.definitions) {
        if (!met.has(d.idString) && FURNITURE.some(([, ids]) => ids.test(d.idString))) met.set(d.idString, d.hasLoot === true);
    }
    const serverNames: Record<string, string> = { gunStorage: "gun storage", ammoCrate: "ammo crate" };
    const differ: string[] = [];
    for (const [id, hasLoot] of met) {
        const mine = furnitureOf(id, hasLoot);
        const raw = server.VillageNoLoot?.test(id) === true ? "nothing" : server.villageFurnitureKind(id, hasLoot);
        const theirs = raw === undefined ? undefined : serverNames[raw] ?? raw;
        const same = theirs === undefined
            ? mine === undefined || mine === "nothing" || mine === "gun mount" || mine === "named case"
            : theirs === mine;
        if (!same) differ.push(`${id}: ${theirs ?? "no kind"} on the server, ${mine ?? "no kind"} here`);
    }
    if (differ.length === 0) pass(`the server gives each of ${met.size} pieces the kind this check gives it`);
    else fail(`${differ.length} pieces are of another kind on the server than here: ${differ.join("; ")}`);
    for (const [kind, limit] of Object.entries(PISTOL_SHARE)) {
        const p = pistols.get(kind);
        if (p === undefined) continue;
        const share = p.pistol / p.n;
        (share <= limit ? pass : fail)(`${kind}: ${(share * 100).toFixed(1)}% of ${p.n} pieces hold a pistol (at most ${(limit * 100).toFixed(0)}%)`);
    }
    for (const [where, { able, giving }] of [...shares].sort()) {
        const share = giving / able;
        const text = `${where}: ${(share * 100).toFixed(0)}% of its ${(able / seeds.length).toFixed(0)} pieces able to hold loot give something (at least ${LEAST_SHARE * 100}%)`;
        (share >= LEAST_SHARE ? pass : fail)(text);
    }
    if (emptyBuildings.length === 0) pass("every building with furniture gives something in every match");
    else fail(`${emptyBuildings.length} buildings with furniture give nothing at all: ${emptyBuildings.slice(0, 6).join("; ")}`);
    if (failures === before) pass("furniture: all checks passed");
}

// ---------------------------------------------------------------------------------------------
// Gas
// ---------------------------------------------------------------------------------------------

/**
 * Steps the gas through every stage, without playing, for many seeds: each circle lies inside the
 * one before, the last one closes on the final point, and that point is in the village core on
 * open ground (no water, and a player standing there touches no wall, roof or blocking obstacle).
 */
function checkGas(server: Server): void {
    const count = 100;
    console.log(`\n== gas (${count} seeds, stepped stage by stage)`);
    const core = server.VillageLayout.core;
    const before = failures;
    const body = 2.25;
    for (let seed = 1; seed <= count; seed++) {
        const game = buildGame(server, 1000 + seed);
        const gas = game.gas;
        const final = gas.finalPosition;
        if (!final) {
            fail(`seed ${seed}: the gas has no final point`);
            continue;
        }
        const circles = [{ x: gas.currentPosition.x, y: gas.currentPosition.y, r: gas.currentRadius }];
        const log = console.log;
        console.log = () => { /* every stage is logged */ };
        try {
            for (let i = 0; i < 64 && gas.stage < gas.stages.length - 1; i++) {
                gas.advanceGasStage();
                if (gas.state === GasState.Waiting) circles.push({ x: gas.newPosition.x, y: gas.newPosition.y, r: gas.newRadius });
            }
        } finally {
            console.log = log;
        }
        for (let i = 1; i < circles.length; i++) {
            const a = circles[i - 1];
            const b = circles[i];
            const gap = Math.hypot(b.x - a.x, b.y - a.y) + b.r - a.r;
            if (gap > 1e-6) fail(`seed ${seed}: circle ${i} pokes ${gap.toFixed(3)} outside the one before`);
        }
        const last = circles[circles.length - 1];
        if (last.r !== 0 || Math.hypot(last.x - final.x, last.y - final.y) > 1e-6) fail(`seed ${seed}: the last circle (${last.x.toFixed(1)},${last.y.toFixed(1)} radius ${last.r}) is not the final point`);
        if (!core.isPointInside(final)) {
            fail(`seed ${seed}: the final point ${final.x.toFixed(1)},${final.y.toFixed(1)} is outside the village core`);
        }
        const probe = new CircleHitbox(body, Vec(final.x, final.y));
        if (game.map.isInWater(final)) fail(`seed ${seed}: the final point is in water`);
        for (const o of game.grid.intersectsHitbox(probe)) {
            if (o.layer !== Layer.Ground) continue;
            const where = `${final.x.toFixed(1)},${final.y.toFixed(1)}`;
            if (o.isBuilding && (o.scopeHitbox?.collidesWith(probe) || o.hitbox?.collidesWith(probe))) fail(`seed ${seed}: the final point ${where} is in or under ${o.definition.idString}`);
            if (o.isObstacle && o.collidable && !o.dead && o.hitbox.collidesWith(probe)) fail(`seed ${seed}: the final point ${where} is inside ${o.definition.idString}`);
        }
    }
    if (failures === before) pass(`${count} seeds: every circle inside the one before, the last on the final point, always in the core and on open ground`);
}

// ---------------------------------------------------------------------------------------------
// Walking
// ---------------------------------------------------------------------------------------------

/**
 * A flood fill of the ground floor on a one-unit grid for a player-sized circle, from the square:
 * both sides of every ground-floor door of a village building can be walked up to, and almost all
 * open land is one connected area.
 */
function checkReach(server: Server): void {
    console.log("\n== walking (flood fill of the ground floor, seeds 1-5)");
    const radius = 2.3;
    for (const seed of SEEDS) {
        const game = buildGame(server, seed);
        const before = failures;
        const size = game.map.width;
        const edge = game.map.oceanSize + game.map.beachSize;
        const blocks = (o: AnyObject): boolean => {
            if (o.dead) return false;
            if (o.isObstacle) return o.layer === Layer.Ground && !o.definition.isDoor && o.collidable && !o.definition.noCollisions;
            if (o.isBuilding) return o.hitbox !== undefined && (o.layer === Layer.Ground || o.definition.collideWithLayers === Layers.All);
            return false;
        };
        const blocked = new Uint8Array(size * size);
        for (let i = 0; i < size; i++) {
            for (let j = 0; j < size; j++) {
                const x = i + 0.5;
                const y = j + 0.5;
                if (x < edge || y < edge || x > size - edge || y > size - edge) {
                    blocked[i * size + j] = 1;
                    continue;
                }
                const body = new CircleHitbox(radius, Vec(x, y));
                for (const o of game.grid.intersectsHitbox(body)) {
                    if (blocks(o) && o.hitbox.collidesWith(body)) {
                        blocked[i * size + j] = 1;
                        break;
                    }
                }
            }
        }
        const seen = new Uint8Array(size * size);
        const start = Math.floor(server.VillageLayout.center.x) * size + Math.floor(server.VillageLayout.center.y);
        const queue = [start];
        seen[start] = 1;
        while (queue.length) {
            const c = queue.pop() as number;
            const i = Math.floor(c / size);
            const j = c % size;
            for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                const ii = i + di;
                const jj = j + dj;
                if (ii < 0 || jj < 0 || ii >= size || jj >= size) continue;
                const k = ii * size + jj;
                if (seen[k] || blocked[k]) continue;
                seen[k] = 1;
                queue.push(k);
            }
        }
        const reached = (x: number, y: number): boolean => {
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    const i = Math.floor(x + dx);
                    const j = Math.floor(y + dy);
                    if (i >= 0 && j >= 0 && i < size && j < size && seen[i * size + j]) return true;
                }
            }
            return false;
        };
        let doors = 0;
        for (const r of server.VillageRecords.get(game.map) ?? []) {
            for (const o of r.obstacles) {
                if (!o.definition.isDoor || o.layer !== Layer.Ground) continue;
                doors++;
                const box = (o.hitbox as Hitbox).toRectangle();
                const cx = (box.min.x + box.max.x) / 2;
                const cy = (box.min.y + box.max.y) / 2;
                const wide = box.max.x - box.min.x > box.max.y - box.min.y;
                const sides = wide ? [[cx, cy - 4], [cx, cy + 4]] : [[cx - 4, cy], [cx + 4, cy]];
                for (const [x, y] of sides) {
                    if (!reached(x, y)) fail(`seed ${seed}: one side of a door of ${r.placement.idString} at ${cx.toFixed(1)},${cy.toFixed(1)} cannot be walked up to`);
                }
            }
        }
        let free = 0;
        let got = 0;
        for (let k = 0; k < size * size; k++) {
            if (blocked[k]) continue;
            free++;
            if (seen[k]) got++;
        }
        const share = got / free;
        if (share < 0.995) fail(`seed ${seed}: only ${(share * 100).toFixed(2)}% of the open land can be walked to from the square`);
        if (failures === before) pass(`seed ${seed}: both sides of all ${doors} ground-floor doors can be walked up to; ${(share * 100).toFixed(2)}% of the open land is connected`);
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
    // Nothing can hit an obstacle nothing collides with, or a stair's invisible collider: no particles
    const unhittable = def.noCollisions === true || (def.isStair === true && def.invisible === true);
    if (!def.noHitEffect && !unhittable) frames.push(...particleFrames(def.frames?.particle ?? `${def.idString}_particle`, def.particleVariations));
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

// ---------------------------------------------------------------------------------------------
// Places around the core
// ---------------------------------------------------------------------------------------------

/**
 * How much of the map a place label covers on a phone's big map (844 x 390, the whole map in the
 * screen's height): the label is 18 pixels high whatever the map's size, so about 26.5 units a
 * letter and 40 units high, measured from screenshots.
 */
const LABEL_UNITS_PER_LETTER = 26.5;
const LABEL_UNITS_HIGH = 40;

function checkPlaces(server: Server): void {
    console.log("\n== places around the core");
    const before = failures;
    const game = buildGame(server, SEEDS[0]);
    const records: AnyObject[] = server.VillageRecords.get(game.map) ?? [];
    const isContainer = (o: AnyObject): boolean => o.definition.hasLoot === true && !o.definition.idString.startsWith("gun_mount");

    // Houses outside the core keep every piece of furniture of the same house in the core
    for (const [outskirts, core] of [["village_house_slate", "red_house"], ["village_house_ochre", "red_house_v2"]]) {
        const a = records.find(r => r.placement.idString === outskirts);
        const b = records.find(r => r.placement.idString === core);
        if (a === undefined || b === undefined) {
            fail(`${outskirts} or ${core} is not on the map`);
            continue;
        }
        const pieces = (r: AnyObject): number => r.obstacles.filter((o: AnyObject) => !o.dead).length;
        const containers = (r: AnyObject): number => r.obstacles.filter(isContainer).length;
        if (pieces(a) !== pieces(b) || containers(a) !== containers(b)) {
            fail(`${outskirts} has ${pieces(a)} pieces (${containers(a)} loot furniture), the same house in the core ${pieces(b)} (${containers(b)})`);
        } else pass(`${outskirts} is as furnished as ${core}: ${pieces(a)} pieces, ${containers(a)} of them loot furniture`);
    }

    // Labels on a phone's big map: clear of each other and on the grass
    const size = server.Village.width as number;
    const grass = (server.Village.oceanSize as number) + (server.Village.beachSize as number);
    const labels = (server.Village.places as AnyObject[]).map(p => {
        const x = p.position.x * size;
        const y = p.position.y * size;
        const half = p.name.length * LABEL_UNITS_PER_LETTER / 2;
        return { name: p.name as string, x0: x - half, x1: x + half, y0: y - LABEL_UNITS_HIGH / 2, y1: y + LABEL_UNITS_HIGH / 2 };
    });
    const outskirtsLabels = new Set(server.VillageOutskirts.map(p => p.label).filter(l => l !== undefined));
    const beforeLabels = failures;
    for (const a of labels) {
        if (!outskirtsLabels.has(a.name)) continue;
        if (a.x0 < grass || a.x1 > size - grass || a.y0 < grass || a.y1 > size - grass) {
            fail(`the label "${a.name}" runs off the land on a phone's big map (${a.x0.toFixed(0)}..${a.x1.toFixed(0)}, ${a.y0.toFixed(0)}..${a.y1.toFixed(0)})`);
        }
        for (const b of labels) {
            if (b === a || (outskirtsLabels.has(b.name) && b.name < a.name)) continue;
            if (a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1) fail(`the labels "${a.name}" and "${b.name}" run into each other on a phone's big map`);
        }
    }
    if (failures === beforeLabels) pass(`${outskirtsLabels.size} labels of places around the core: on the land and clear of every other label on a phone's big map`);

    // A place's rare finds lie inside it, nearer to it than to any other place
    const finds = server.VillageOutskirts.flatMap(p => [
        ...p.stashes.map((s: AnyObject) => ({ place: p, position: s.position })),
        ...p.rareFloor.map((s: AnyObject) => ({ place: p, position: s.position }))
    ]);
    const beforeFinds = failures;
    for (const { place, position } of finds) {
        const own = Math.hypot(position.x - place.center.x, position.y - place.center.y);
        const nearest = server.VillageOutskirts.filter(p => p !== place)
            .map(p => ({ p, d: Math.hypot(position.x - p.center.x, position.y - p.center.y) }))
            .sort((m, n) => m.d - n.d)[0];
        if (own > place.radius) fail(`the ${place.name}'s rare find at ${position.x},${position.y} is ${own.toFixed(0)} units from it, outside its radius ${place.radius}`);
        else if (nearest !== undefined && nearest.d < own) fail(`the ${place.name}'s rare find at ${position.x},${position.y} is nearer the ${nearest.p.name}`);
    }
    if (failures === beforeFinds) pass(`${finds.length} rare finds, each inside its own place and nearer to it than to any other`);

    // The graveyard: a rail fence, graves set by hand
    const graveyard = server.VillageOutskirts.find(p => p.name === "graveyard");
    if (graveyard === undefined) fail("there is no graveyard");
    else {
        const ids = graveyard.dressing.map((d: AnyObject) => d.idString as string);
        const graves = graveyard.dressing.filter((d: AnyObject) => d.idString === "grave_cross" || d.idString === "gravestone");
        const columns = new Set(graves.map((g: AnyObject) => g.position.x.toFixed(1))).size;
        const rows = new Set(graves.map((g: AnyObject) => g.position.y.toFixed(1))).size;
        if (ids.includes("fence")) fail("the graveyard is fenced with wire");
        else if (!ids.includes("cabin_fence")) fail("the graveyard has no rail fence");
        else if (columns < graves.length / 2 || rows < graves.length / 2) fail(`the graveyard's ${graves.length} graves stand on a grid of ${columns} columns and ${rows} rows`);
        else pass(`the graveyard: a rail fence, ${graves.length} graves in ${columns} different columns and ${rows} rows`);
    }

    if (failures === before) pass("places around the core: all checks passed");
}

async function main(): Promise<void> {
    const server = await loadServer();
    if (runs("generation")) checkGeneration(server);
    if (runs("loot")) checkLoot(server);
    if (runs("furniture")) checkFurniture(server);
    if (runs("gas")) checkGas(server);
    if (runs("reach")) checkReach(server);
    if (runs("art")) checkArt(server);
    if (runs("spawns")) checkSpawns(server);
    if (runs("places")) checkPlaces(server);
    if (runs("picture")) picture(server);
    console.log(failures ? `\n${failures} check(s) failed. Output in ${OUT}` : `\nAll village checks passed. Output in ${OUT}`);
    process.exit(failures ? 1 : 0);
}

void main();
