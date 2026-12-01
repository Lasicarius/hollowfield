import { Layer, ObjectCategory } from "@common/constants";
import { type ModeName } from "@common/definitions/modes";
import { Buildings, VillageFields, VillageStreetLayout, VillageTrackLayout } from "@common/definitions/buildings";
import { Obstacles } from "@common/definitions/obstacles";
import { type Orientation } from "@common/typings";
import { CircleHitbox, RectangleHitbox, type Hitbox } from "@common/utils/hitbox";
import { pickRandomInArray, randomFloat, randomVector } from "@common/utils/random";
import { Vec, type Vector } from "@common/utils/vector";
import { type GameMap } from "../map";
import { type Building } from "../objects/building";
import { type Loot } from "../objects/loot";
import { type Obstacle } from "../objects/obstacle";
import { getLootFromTable, type LootItem } from "../utils/lootHelpers";
import { gasStagesFromTable } from "./gasStages";
import { type MapDefinition } from "./maps";
import { Tuning } from "./tuning";

/*
    The village: one fixed, hand-placed map for small, short matches. Every building, street
    and wreck is placed here, with an explicit orientation, in the same place every match.
    What changes from match to match is the loot, the trees and other filler, where players
    start and where the gas finally closes.

    Coordinates are game units from the map's top-left corner, x to the east and y to the
    south. An orientation turns a building counter-clockwise on screen in quarter turns
    (0 = as drawn, 1 = its south side faces east, 2 = upside down, 3 = its south side faces west).
*/

const SIZE = 1024;
const OCEAN = 72;
const BEACH = 20;
const CENTER = Vec(SIZE / 2, SIZE / 2);

/**
 * The creek runs north to south between the farm and the village and is crossed by one bridge, on
 * the main street. It can be waded, slowly. Its points are exact; it bends only near the map's edge.
 */
const CREEK_X = 257;
const CREEK_BRIDGE = Vec(CREEK_X, SIZE / 2);
const CREEK = {
    width: 5,
    points: [
        Vec(CREEK_X + 30, 36), Vec(CREEK_X + 22, 80), Vec(CREEK_X + 10, 120), Vec(CREEK_X + 2, 160),
        ...Array.from({ length: 17 }, (_, i) => Vec(CREEK_X, 200 + i * 40)),
        Vec(CREEK_X - 4, 880), Vec(CREEK_X - 14, 920), Vec(CREEK_X - 26, 960), Vec(CREEK_X - 34, 988)
    ]
};

/**
 * What a building is for. It decides the loot table its containers and floor spots roll. The last
 * five are for the places outside the core: a cabin or lookout, a camp, a checkpoint or crash
 * site, a storage yard, and a fishing hut or shack.
 */
export type VillageRole =
    | "police" | "clinic" | "garage" | "store" | "church" | "school" | "farm" | "house" | "bunker"
    | "cabin" | "camp" | "military" | "yard" | "shack";

export interface VillageBuildingPlacement {
    readonly idString: string
    readonly role?: VillageRole
    /** The label drawn on the map, if any. */
    readonly label?: string
    readonly position: Vector
    readonly orientation: Orientation
    /** The place outside the core this building belongs to, if any (see `VillageOutskirts`). */
    readonly place?: string
}

export interface VillageObstaclePlacement {
    readonly idString: string
    readonly position: Vector
    /**
     * For obstacles that turn in quarter turns, 0..3; 0 is as drawn (a car pointing east). For
     * obstacles that turn freely (trees, rocks, stumps), an angle in radians.
     */
    readonly rotation: number
    /** The place outside the core this obstacle belongs to, if any. */
    readonly place?: string
    /** For a loot container: the table it always rolls, instead of its place's role. */
    readonly table?: string
}

/**
 * A place outside the village core: a few buildings, wrecks and props that read as one scene,
 * with a loot role. Positions in its lists are relative to its centre, so a place can be moved
 * as a whole by changing `center`.
 */
export interface VillagePlaceSpec {
    /** A short name for checks and tools. */
    readonly name: string
    /** The label drawn on the map, if any. */
    readonly label?: string
    /**
     * Where the label is drawn, relative to the centre (default: at the centre). Labels are
     * moved off the scene they name where they would hide it or run into a neighbour.
     */
    readonly labelAt?: readonly [x: number, y: number]
    readonly center: Vector
    /** Roughly how far the place reaches from its centre, for tools that ask whether someone is there. */
    readonly radius: number
    /** The role its buildings and loot containers roll for; a building may name another. */
    readonly role: VillageRole
    readonly buildings?: ReadonlyArray<readonly [idString: string, x: number, y: number, orientation: Orientation, role?: VillageRole]>
    readonly wrecks?: ReadonlyArray<readonly [idString: string, x: number, y: number, rotation: number]>
    readonly dressing?: ReadonlyArray<readonly [idString: string, x: number, y: number, rotation: number]>
    /** More props, given in map coordinates rather than relative to the centre (rows of fence, graves). */
    readonly mapDressing?: ReadonlyArray<readonly [idString: string, x: number, y: number, rotation: number]>
    /** Spots on the ground where one find is rolled from the role's table every match. */
    readonly floorLoot?: ReadonlyArray<readonly [x: number, y: number]>
    /** Loot containers in the open that always roll a table of their own: the place's rare find. */
    readonly stashes?: ReadonlyArray<readonly [idString: string, x: number, y: number, rotation: number, table: string]>
    /** Spots on the ground that always roll a table of their own, for a rare find lying in the open. */
    readonly rareFloor?: ReadonlyArray<readonly [x: number, y: number, table: string]>
}

export interface VillagePlace {
    readonly name: string
    readonly label?: string
    /** Where the label is drawn, in map coordinates. */
    readonly labelPosition: Vector
    readonly center: Vector
    readonly radius: number
    readonly role: VillageRole
    readonly buildings: readonly VillageBuildingPlacement[]
    readonly wrecks: readonly VillageObstaclePlacement[]
    readonly dressing: readonly VillageObstaclePlacement[]
    readonly stashes: readonly VillageObstaclePlacement[]
    readonly floorLoot: readonly Vector[]
    readonly rareFloor: ReadonlyArray<{ readonly position: Vector, readonly table: string }>
}

/**
 * Small structures: tents, toilets, shipping containers, sheds, open hay sheds, huts and the
 * hunting stand. Zombies are not placed by them as they are by buildings, and bots need not
 * search every one.
 */
const smallStructures = /^(tent_|tent_big_|porta_potty$|outhouse$|container_|truck_container_|shed_|hay_shed_|hunting_stand$|river_hut_)/;
export const isSmallVillageStructure = (idString: string): boolean => smallStructures.test(idString);

/** Turns a place written relative to its centre into map coordinates. */
function makePlace(spec: VillagePlaceSpec): VillagePlace {
    const { name, center } = spec;
    const at = (x: number, y: number): Vector => Vec(center.x + x, center.y + y);
    return {
        name,
        label: spec.label,
        labelPosition: spec.labelAt === undefined ? center : at(...spec.labelAt),
        center,
        radius: spec.radius,
        role: spec.role,
        buildings: (spec.buildings ?? []).map(([idString, x, y, orientation, role]) => ({
            idString, role: role ?? spec.role, position: at(x, y), orientation, place: name
        })),
        wrecks: (spec.wrecks ?? []).map(([idString, x, y, rotation]) => ({ idString, position: at(x, y), rotation, place: name })),
        dressing: [
            ...(spec.dressing ?? []).map(([idString, x, y, rotation]) => ({ idString, position: at(x, y), rotation, place: name })),
            ...(spec.mapDressing ?? []).map(([idString, x, y, rotation]) => ({ idString, position: Vec(x, y), rotation, place: name }))
        ],
        stashes: (spec.stashes ?? []).map(([idString, x, y, rotation, table]) => ({ idString, position: at(x, y), rotation, place: name, table })),
        floorLoot: (spec.floorLoot ?? []).map(([x, y]) => at(x, y)),
        rareFloor: (spec.rareFloor ?? []).map(([x, y, table]) => ({ position: at(x, y), table }))
    };
}

type Prop = readonly [idString: string, x: number, y: number, rotation: number];

/**
 * A straight row of fence pieces from one point to another (map coordinates, along x or y), with
 * the pieces whose index is in `gaps` left out. Each piece is 8.4 units long; they are spread so
 * that neighbours do not quite touch.
 */
function fenceRow(x0: number, y0: number, x1: number, y1: number, gaps: readonly number[] = []): Prop[] {
    const along = Math.hypot(x1 - x0, y1 - y0);
    const pieces = Math.max(1, Math.floor(along / 8.5));
    const out: Prop[] = [];
    for (let i = 0; i < pieces; i++) {
        if (gaps.includes(i)) continue;
        const t = (i + 0.5) / pieces;
        out.push(["fence", x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, x0 === x1 ? 1 : 0]);
    }
    return out;
}

/**
 * A wooden rail fence (the cabin's rails between posts) from a post at (x, y), going east or
 * south for the given number of sections. Each section is a rail and the post at its far end.
 */
function railFence(x: number, y: number, direction: "east" | "south", sections: number): Prop[] {
    const step = 25; // a rail (21.92 units) between two posts (3 units), with a hair to spare
    const dx = direction === "east" ? step : 0;
    const dy = direction === "south" ? step : 0;
    const out: Prop[] = [["park_column", x, y, 0]];
    for (let i = 0; i < sections; i++) {
        out.push(["cabin_fence", x + dx * (i + 0.5), y + dy * (i + 0.5), direction === "east" ? 0 : 1]);
        out.push(["park_column", x + dx * (i + 1), y + dy * (i + 1), 0]);
    }
    return out;
}

/** Loot table of each role, for its floor spots and those of its place. */
export const VillageRoleTables: Record<VillageRole, string> = {
    police: "village_police",
    clinic: "village_clinic",
    garage: "village_garage",
    store: "village_store",
    church: "village_church",
    school: "village_school",
    farm: "village_farm",
    house: "village_house",
    bunker: "village_bunker",
    cabin: "village_cabin",
    camp: "village_camp",
    military: "village_military",
    yard: "village_yard",
    shack: "village_shack"
};

/** Floor spots of some roles roll their own table instead: the bunker's floor holds its gun cache. */
export const VillageFloorTables: Partial<Record<VillageRole, string>> = {
    bunker: "village_bunker_cache"
};

/**
 * The rare finds outside the core: a few fixed containers and floor spots always roll one of
 * these (a hunting rifle at the lookout and in the cabin's stash, a good gun at the checkpoint
 * and in one crate of the yard), on top of the helicopter's gun.
 */
export const VillageRareTables = {
    rifle: "village_rare_rifle",
    military: "village_wreck_helicopter_guns",
    yard: "village_rare_yard"
} as const;

/**
 * The gun list of each role, for its gun cases and gun lockers: the police station's best guns,
 * the bunker's, the school's rifles, the farm's shotguns, hunting guns in the cabin and at the
 * lookout, the helicopter's guns at the military places, and pistols and small submachine guns
 * everywhere else.
 */
export const VillageGunTables: Record<VillageRole, string> = {
    police: "village_police_guns",
    bunker: "village_bunker_guns",
    school: "village_school_guns",
    farm: "village_farm_guns",
    cabin: "village_cabin_guns",
    military: "village_wreck_helicopter_guns",
    clinic: "village_house_guns",
    garage: "village_house_guns",
    store: "village_house_guns",
    church: "village_house_guns",
    house: "village_house_guns",
    camp: "village_house_guns",
    yard: "village_house_guns",
    shack: "village_house_guns"
};

/** How good the clothing in a role's wardrobes and washing machines is. */
export const VillageClothingTables: Record<VillageRole, string> = {
    police: "village_clothing_tactical",
    bunker: "village_clothing_tactical",
    garage: "village_clothing_regular",
    school: "village_clothing_regular",
    military: "village_clothing_regular",
    clinic: "village_clothing_basic",
    store: "village_clothing_basic",
    church: "village_clothing_basic",
    farm: "village_clothing_basic",
    house: "village_clothing_basic",
    cabin: "village_clothing_basic",
    camp: "village_clothing_basic",
    yard: "village_clothing_basic",
    shack: "village_clothing_basic"
};

/**
 * Kinds of furniture. What a piece gives depends on what it is; how good the find is depends on
 * the building it stands in (see `villageFurnitureLoot`).
 */
export type VillageFurniture =
    | "fridge" | "kitchen" | "toilet" | "clothing" | "drawer" | "bed" | "bookshelf" | "office" | "couch" | "rubbish"
    | "gunStorage" | "ammoCrate" | "grenades" | "toolbox" | "vending" | "storage";

/**
 * Which kind each piece of furniture is, by obstacle id. Pieces that hold loot and match none of
 * these are plain storage (boxes and crates). Tables, chairs, televisions, pianos, water coolers
 * and stoves (a stove with a pan on it too) are none of these and give nothing. Beds and couches cannot hold loot by their
 * definitions, but a destroyed obstacle drops whatever it was given, so they are given it here.
 */
const FurnitureKinds: ReadonlyArray<readonly [VillageFurniture, RegExp]> = [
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
    ["gunStorage", /^(gun_case|gun_locker)$/],
    ["ammoCrate", /^ammo_crate$/],
    ["grenades", /^(grenade_box|grenade_crate)$/],
    ["toolbox", /^toolbox$/],
    ["vending", /^vending_machine$/]
];

/**
 * Pieces that keep the loot of their own definition: a gun mount always holds the gun drawn on it,
 * and the named cases hold what their names say (a falchion, a golden pistol, melee weapons). The
 * lighthouse crate is plain storage of its building: its own loot is a flare that calls in an
 * airdrop, more than any building of the village gives.
 */
const keepsOwnLoot = /^(gun_mount_|falchion_case$|aegis_golden_case$|melee_crate$)/;

/** Stoves with a pan on them hold loot by their definitions, but a stove gives nothing in the village. */
export const VillageNoLoot = /^(small_)?pan_stove$/;

/**
 * The kind of a piece of furniture, or undefined for a piece that gives nothing or keeps its own
 * loot.
 */
export function villageFurnitureKind(idString: string, hasLoot: boolean): VillageFurniture | undefined {
    if (keepsOwnLoot.test(idString)) return;
    for (const [kind, ids] of FurnitureKinds) if (ids.test(idString)) return kind;
    return hasLoot ? "storage" : undefined;
}

/** The table each kind of furniture rolls wherever it stands. */
export const VillageFurnitureTables: Record<Exclude<VillageFurniture, "clothing" | "gunStorage" | "storage">, string> = {
    fridge: "village_fridge",
    kitchen: "village_kitchen",
    toilet: "village_toilet",
    drawer: "village_drawer",
    bed: "village_bed",
    bookshelf: "village_bookshelf",
    office: "village_office",
    couch: "village_couch",
    rubbish: "village_scraps",
    ammoCrate: "village_ammo_crate",
    grenades: "village_grenades",
    toolbox: "village_toolbox",
    vending: "village_vending"
};

/**
 * What the plain storage (boxes and crates) of each role holds: mostly the role's own table,
 * seldom empty. A box or crate of the police station or the garage rolls its table once or twice
 * (nearly always twice at the police station), one of the bunker once or twice.
 */
export const VillageStorageTables: Record<VillageRole, string> = {
    police: "village_police_storage",
    bunker: "village_bunker_storage",
    garage: "village_garage_storage",
    clinic: "village_clinic",
    store: "village_store",
    church: "village_church",
    school: "village_school_storage",
    farm: "village_farm_storage",
    house: "village_house_storage",
    cabin: "village_cabin_storage",
    camp: "village_camp_storage",
    military: "village_military_storage",
    yard: "village_yard_storage",
    shack: "village_shack_storage"
};

/**
 * Furniture that holds something else in a building of a role, because of what the building is:
 * the clinic's drawers and shelves are its medicine cabinets, the shelves in the barn hold the
 * farm's tools, and the drawers, shelves, beds and toilets of the bunker and the police station
 * hold supplies (their guns are in the cache, the gun cases, the boxes and the crates, not under a
 * pillow).
 */
export const VillageRoleFurniture: Partial<Record<VillageRole, Partial<Record<VillageFurniture, string>>>> = {
    clinic: { drawer: "village_clinic", bookshelf: "village_clinic" },
    farm: { bookshelf: "village_toolbox" },
    bunker: { drawer: "village_supplies", bed: "village_supplies", bookshelf: "village_supplies", toilet: "village_supplies" },
    police: { drawer: "village_supplies", toilet: "village_supplies" }
};

/**
 * The furniture of a house in the village core, where most players land: its drawers hold a pistol
 * or a piece of clothing more often, and its toilet a pistol, so a house in the core is worth more
 * than the same house outside it.
 */
export const VillageCoreHouseFurniture: Partial<Record<VillageFurniture, string>> = {
    drawer: "village_core_house_drawer",
    toilet: "village_core_house_toilet"
};

/**
 * What a piece of furniture of a kind gives in a building of a role, in the core or outside it.
 * The building supplies the gun list of its gun storage, the quality of its clothing and the table
 * of its plain storage, and may give a kind of furniture a table of its own (`VillageRoleFurniture`,
 * and `VillageCoreHouseFurniture` for a house in the core).
 */
export function villageFurnitureLoot(modeName: ModeName, kind: VillageFurniture, role: VillageRole, inCore = false): LootItem[] {
    const own = (inCore && role === "house" ? VillageCoreHouseFurniture[kind] : undefined) ?? VillageRoleFurniture[role]?.[kind];
    if (own !== undefined) return getLootFromTable(modeName, own);
    switch (kind) {
        case "gunStorage": return getLootFromTable(modeName, VillageGunTables[role]);
        case "clothing": return getLootFromTable(modeName, VillageClothingTables[role]);
        case "storage": return getLootFromTable(modeName, VillageStorageTables[role]);
        default: return getLootFromTable(modeName, VillageFurnitureTables[kind]);
    }
}

/** How many times a building whose every piece came up empty looks again (see `placeBuilding`). */
const LOOK_AGAIN = 20;

const streetOffset = (hitbox: RectangleHitbox): RectangleHitbox => hitbox.transform(CENTER) as RectangleHitbox;

/** Ploughed fields north and south of the farm, in map coordinates. */
const FIELDS = VillageFields.map(({ center, width, height }) => RectangleHitbox.fromRect(width, height, Vec.add(CENTER, center)));

/** The farm's silo. */
const SILO = Vec(150, 210);

/** The farm's barn, on the western edge: its doors open onto the farm track. */
const BARN = { position: Vec(160, 442), orientation: 3 as Orientation };

/** Where the creek's middle is at a given distance down the map. */
function creekX(y: number): number {
    const { points } = CREEK;
    for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        if (y <= b.y) return a.x + (b.x - a.x) * Math.max(0, (y - a.y) / (b.y - a.y));
    }
    return points[points.length - 1].x;
}

/**
 * The places around the core, clockwise from the north-west, then the farm's additions. Every
 * place has at least two ways in and something that can be seen from a distance. The dirt tracks
 * that join them are in `VillageTrackLayout` (common/src/definitions/buildings.ts).
 */
export const VillageOutskirts: readonly VillagePlace[] = [
    // A fishing hut on the east bank of the creek, its plank jetty on the water, and a footbridge
    makePlace({
        name: "creek hut north",
        center: Vec(290, 232),
        radius: 40,
        role: "shack",
        buildings: [
            ["river_hut_1", 0, 0, 2],
            ["small_bridge", -33, -42, 1]
        ],
        dressing: [
            ["lily_pad", -32, 36, 0],
            ["lily_pad", -35, 49, 2],
            ["river_rock", -33, 68, 0],
            ["small_logs_pile", 26, 30, 0]
        ],
        floorLoot: [[-36, -14]]
    }),
    // A hunters' stand where the west lane ends in the north
    makePlace({
        name: "lookout",
        center: Vec(395, 192),
        radius: 30,
        role: "cabin",
        buildings: [
            ["hunting_stand", 0, 0, 0]
        ],
        wrecks: [
            // Abandoned where the west lane gives out
            ["wreck_car_burnt", -35, -17, 1]
        ],
        dressing: [
            ["small_logs_pile", 24, 22, 1],
            ["hatchet_stump", 24, -14, 0],
            ["bush", -22, -26, 0],
            ["bush", 26, 4, 0]
        ],
        // A hunting rifle left on the platform's ladder side
        rareFloor: [[-14, 24, VillageRareTables.rifle]]
    }),
    // A log cabin with its porch and outhouse in a clearing of the north wood
    makePlace({
        name: "cabin",
        label: "Cabin",
        // North-west of the cabin, clear of the crash site's label
        labelAt: [-18, -20],
        center: Vec(488, 210),
        radius: 65,
        role: "cabin",
        buildings: [
            ["cabin", 0, 0, 0]
        ],
        wrecks: [
            // Left on the north track where the cabin's path leaves it
            ["wreck_car_1", -14, 87, 0]
        ],
        dressing: [
            // The fire in the clearing west of the cabin's yard, with stumps to sit on
            ["fire_pit", -70, 50, 0],
            ["stump", -80.4, 44, 0],
            ["stump", -59.6, 44, 0],
            ["stump", -70, 62, 0],
            ["large_logs_pile", 70, 32, 1],
            ["small_logs_pile", -92, 72, 0]
        ],
        // The hunter's stash, in the cabin's own yard by the back wall
        stashes: [["regular_crate", -20, 48, 0, VillageRareTables.rifle]],
        floorLoot: [[-70, 30]]
    }),
    // A small graveyard behind the church: two plots of stones and crosses either side of a path
    // from the gate, set by hand rather than in a grid, in a rail fence open to the south
    makePlace({
        name: "graveyard",
        center: Vec(558, 326),
        radius: 35,
        role: "shack",
        mapDressing: [
            // The north side, with the gate in the middle towards the track
            ...railFence(524, 304, "east", 1),
            ...railFence(567, 304, "east", 1),
            // The sides, their last rails short of the church with no post at the end
            ...railFence(524, 304, "south", 2).slice(1, -1),
            ...railFence(592, 304, "south", 2).slice(1, -1),
            // West plot
            ["grave_cross", 535.5, 311, 0],
            ["grave_cross", 548, 312.5, 0],
            ["gravestone", 534.5, 325, 0],
            ["gravestone", 549, 324, 0],
            ["gravestone", 536, 338.5, 0],
            ["grave_cross", 547.5, 337.5, 0],
            // East plot, its last row one short
            ["gravestone", 567, 312, 0],
            ["grave_cross", 581.5, 311.5, 0],
            ["grave_cross", 568.5, 325.5, 0],
            ["gravestone", 580, 326, 0],
            ["gravestone", 567.5, 338, 0],
            ["urn", 536, 349, 0],
            ["urn", 578, 349, 0],
            ["dormant_oak_tree", 512, 318, 0],
            ["dead_pine_tree", 604, 332, 0],
            ["regular_crate", 612, 352, 0]
        ],
        floorLoot: [[0, 28]]
    }),
    // The helicopter, come down across the east lane in a scorched clearing, with a guard post
    makePlace({
        name: "crash site",
        label: "Crash Site",
        // Below the helicopter, so the map still shows it
        labelAt: [0, 35],
        center: Vec(680, 235),
        radius: 55,
        role: "military",
        buildings: [
            ["village_scorch", 0, 0, 0],
            ["tent_1", -44, -30, 0]
        ],
        wrecks: [
            ["wreck_helicopter", 4, 1, 0]
        ],
        dressing: [
            ["wreck_tail", -34, 16, 0],
            ["wreck_rotor", 22, -22, 0],
            ["sandbags", 0, -53, 0],
            ["sandbags", -11, -45, 1],
            ["sandbags", 11, -45, 1],
            ["ammo_crate", 0, -43, 0],
            ["ammo_crate", -52, -6, 0],
            ["humvee", 42, 33, 0],
            ["dead_pine_tree", -28, 37, 0],
            ["dead_pine_tree", 36, -39, 0],
            ["dormant_oak_tree", 55, -8, 0]
        ],
        floorLoot: [[-30, -12], [26, 30]]
    }),
    // A slate-roofed house on the rise in the north-east, a shed and a fenced yard, the water tower beside it
    makePlace({
        name: "hill house",
        center: Vec(795, 232),
        radius: 55,
        role: "house",
        buildings: [
            ["village_house_slate", 0, 0, 0],
            ["shed_2", 56, 4, 0]
        ],
        dressing: [
            ["water_tower", 50, -48, 0],
            ["barrel", 40, 30, 0]
        ],
        // The yard between the house and the shed, a rail fence on its south side, open by the shed
        mapDressing: railFence(834, 270, "east", 1),
        floorLoot: [[42, 18]]
    }),
    // A roadblock at the east end of the main street, and the queue of cars that never got through
    makePlace({
        name: "checkpoint",
        label: "Checkpoint",
        // Above the queue of cars, and on land: at the centre it ran out over the beach
        labelAt: [-65, -26],
        center: Vec(862, 512),
        radius: 70,
        role: "military",
        buildings: [
            ["container_green_open1", -20, 40, 0],
            ["porta_potty", 4, 53, 0]
        ],
        wrecks: [
            ["wreck_bus", -140, 5, 0],
            ["wreck_car_1", -92, -5, 0],
            ["wreck_van", -62, 6, 0],
            ["wreck_car_burnt", -36, -5, 0],
            ["wreck_car_2", -14, 6, 0]
        ],
        dressing: [
            ["barrier", 12, 0, 0],
            ["sandbags", 3, -24, 0],
            ["sandbags", 3, 24, 0],
            ["m1117", -12, -42, 1]
        ],
        // The guard post's own crate: a good gun, every match
        stashes: [["ammo_crate", -26, -24, 0, VillageRareTables.military]],
        floorLoot: [[-30, -14], [-60, 30]]
    }),
    // A storage yard south of the garage: containers, a lorry, a forklift and an oil tank
    makePlace({
        name: "yard",
        label: "Yard",
        center: Vec(800, 790),
        radius: 60,
        role: "yard",
        buildings: [
            ["container_red_closed", -52, 0, 0],
            ["container_yellow_open1", -34, 0, 0],
            ["container_blue_open2", 34, 0, 0],
            ["container_white_closed", 52, 0, 0],
            // A lorry: its load, a closed shipping container, with the cab in front of it
            ["container_yellow_closed", 0, 48, 1]
        ],
        wrecks: [
            ["wreck_car_2", -80, 0, 1]
        ],
        dressing: [
            ["truck_front", -21, 48, 1],
            ["forklift", 14, -20, 0],
            ["pallet", -14, -16, 0],
            ["oil_tank", -60, 48, 1],
            ["barrel", -12, 16, 0]
        ],
        mapDressing: fenceRow(820, 866, 862, 866),
        // One crate in the yard holds something worth the trip
        stashes: [["regular_crate", 10, 14, 0, VillageRareTables.yard]],
        floorLoot: [[0, 30], [-60, -12]]
    }),
    // Two mobile homes at an angle to each other around a fire pit
    makePlace({
        name: "trailers",
        label: "Trailers",
        center: Vec(620, 800),
        radius: 50,
        role: "house",
        buildings: [
            ["mobile_home", -20, -12, 0],
            ["mobile_home", 32, 18, 1],
            ["porta_potty", -50, 28, 0]
        ],
        wrecks: [
            ["wreck_car_2", 18, -30, 0]
        ],
        dressing: [
            ["fire_pit", -2, 32, 0],
            ["log", -2, 44, 0],
            ["log", -18, 30, 1],
            ["barrel", -2, 2, 0]
        ],
        floorLoot: [[-16, 18], [40, -8]]
    }),
    // An ochre-roofed house south of the core, a shed and a vegetable patch, the van in its drive
    makePlace({
        name: "south house",
        center: Vec(470, 805),
        radius: 50,
        role: "house",
        buildings: [
            ["village_house_ochre", 0, 0, 0],
            ["shed_3", 65, 8, 0]
        ],
        wrecks: [
            ["wreck_van", 48, -36, 0]
        ],
        dressing: [
            ["bush", -52, -4, 0],
            ["bush", -54, 12, 0]
        ],
        // The vegetable patch's rail fence, on two sides
        mapDressing: [...railFence(404, 784, "south", 2), ...railFence(404, 834, "east", 1).slice(1, 2)],
        floorLoot: [[-50, 24]]
    }),
    // A second fishing hut on the creek in the south, with a footbridge over to the camp
    makePlace({
        name: "creek hut south",
        center: Vec(290, 805),
        radius: 40,
        role: "shack",
        buildings: [
            ["river_hut_3", 0, 0, 2],
            // Carries the south track over the creek towards the camp
            ["small_bridge", -33, -47, 1]
        ],
        dressing: [
            ["river_rock", -34, 46, 0],
            ["lily_pad", -30, 34, 0]
        ],
        floorLoot: [[-36, 14]]
    }),
    // A camp in the south-west corner: tents around a fire pit, with log seats
    makePlace({
        name: "camp",
        label: "Camp",
        center: Vec(190, 830),
        radius: 45,
        role: "camp",
        buildings: [
            ["tent_big_2", 5, -22, 0],
            ["tent_1", -28, 12, 1],
            ["tent_2", 32, 18, 0]
        ],
        dressing: [
            ["fire_pit", -1, 15, 0],
            ["log", -1, 3, 0],
            ["stump", -12, 26, 0],
            ["stump", 10, 27, 0],
            ["regular_crate", -26, -14, 0],
            ["bush", -36, -26, 0],
            ["bush", 50, -18, 0],
            ["bush", -4, 38, 0]
        ],
        floorLoot: [[0, 28]]
    }),
    // The farm's additions: the farmhand's trailer, an outhouse, an open hay shed by the silo and the broken-down tractor
    makePlace({
        name: "farm",
        center: Vec(185, 400),
        radius: 90,
        role: "farm",
        buildings: [
            ["mobile_home", 40, -18, 1, "house"],
            ["outhouse", 14, -38, 0],
            // An open hay shed by the silo
            ["hay_shed_4", 10, -228, 0]
        ],
        wrecks: [
            ["wreck_tractor", -35, 112, 0]
        ],
        dressing: [
            ["regular_crate", 16, -230, 0],
            ["hay_bale", -9, -164, 1],
            ["hay_bale", 30, 150, 0]
        ]
    })
];

/**
 * Two scenes in the starting band, in corners that are far from every place: a shipping container
 * washed up in the north-east, with barrels; a burnt-out car run off the road in the south-east.
 */
const BAND_SCENES = {
    northEast: Vec(896, 134),
    southEast: Vec(892, 890)
};

/**
 * Cover along the band where players start, so that no start is on bare grass. Every 50 units
 * or so there is something to hide behind: in turn a natural thing (a rock, driftwood, a rock in
 * a bush) and a small group of things washed up or left behind (a broken run of fence, a barrel
 * with tyres, two barrels and a tyre, fence and a barrel). The pieces are in fixed places; where
 * the creek, a lane, the main street, a field, the silo or a corner scene reaches the band the
 * spot is skipped, as is a spot too close to one already taken or to another fixed prop.
 */
function bandCover(otherProps: readonly Prop[]): Prop[] {
    // Each group is a list of [idString, along, across, turned]: offsets along the band's side and
    // in from it, and whether the piece is turned a quarter from lying along the side.
    type Group = ReadonlyArray<readonly [string, number, number, boolean]>;
    const natural: readonly Group[] = [
        [["rock", 0, 0, false]],
        [["log", 0, 0, false]],
        [["rock", 0, 0, false], ["bush", 6, 4, false]],
        [["log", 0, 0, false], ["rock", 18, 1, false]]
    ];
    const made: readonly Group[] = [
        // A run of fence, one piece fallen out of it
        [["fence", -12.75, 0, false], ["fence", -4.25, 0, false], ["fence", 12.75, 1, false]],
        // A barrel and two tyres
        [["barrel", 0, 0, false], ["tire", 6, 0, false], ["tire", 9.8, 0, false]],
        // Two barrels and a tyre
        [["tire", -6, 0, false], ["barrel", 0, 0, false], ["barrel", 7.8, 1, false]],
        // Two pieces of fence with a barrel against them
        [["fence", -6, 0, false], ["fence", 6, 0, false], ["barrel", 0, 7, false]]
    ];
    const inset = OCEAN + BEACH + 8;
    const near = inset + 10;
    const far = inset + 34;
    const step = 50;
    const out: Prop[] = [];
    const westLane = streetOffset(VillageStreetLayout.westLane).getCenter().x;
    const eastLane = streetOffset(VillageStreetLayout.eastLane).getCenter().x;
    const mainStreet = streetOffset(VillageStreetLayout.main).getCenter().y;
    const { min, max } = Buildings.fromString("barn").spawnHitbox.transform(BARN.position, 1, BARN.orientation).toRectangle();
    const barn = new RectangleHitbox(Vec(min.x - 16, min.y - 16), Vec(max.x + 16, max.y + 16));
    const blocked = (x: number, y: number): boolean =>
        // the creek where it crosses the band
        Math.abs(x - creekX(y)) < 18
        // the lanes and the main street running into the band
        || Math.abs(x - westLane) < 26 || Math.abs(x - eastLane) < 26 || Math.abs(y - mainStreet) < 24
        // the fields and the fences along them, the silo and the scenes in the corners
        || FIELDS.some(({ min, max }) => x > min.x - 18 && x < max.x + 18 && y > min.y - 18 && y < max.y + 18)
        || Math.hypot(x - SILO.x, y - SILO.y) < 34
        || barn.isPointInside(Vec(x, y))
        || Object.values(BAND_SCENES).some(scene => Math.hypot(x - scene.x, y - scene.y) < 33);
    const others = otherProps.map(([, x, y]) => Vec(x, y));
    const taken: Vector[] = [];
    const crowded = (x: number, y: number): boolean =>
        taken.some(p => Math.hypot(p.x - x, p.y - y) < 32) || others.some(p => Math.hypot(p.x - x, p.y - y) < 22);
    let i = 0;
    for (let t = inset + 25; t < SIZE - inset - 10; t += step) {
        for (let side = 0; side < 4; side++) {
            const depth = near + ((i * 13 + side * 7) % (far - near));
            const along = t + ((i * 17 + side * 11) % 14) - 7;
            const [x, y] = [
                [along, depth], [SIZE - depth, along], [SIZE - along, SIZE - depth], [depth, SIZE - along]
            ][side];
            if (blocked(x, y) || crowded(x, y)) continue;
            taken.push(Vec(x, y));
            const group = i % 2 === 0
                ? natural[(i / 2 + side) % natural.length]
                : made[((i - 1) / 2 + side * 3) % made.length];
            // Along the side and in towards the land, for each side
            const [ax, ay, cx, cy] = [[1, 0, 0, 1], [0, 1, -1, 0], [-1, 0, 0, -1], [0, -1, 1, 0]][side];
            const lying = side % 2;
            for (const [idString, a, c, turned] of group) {
                out.push([idString, Math.round((x + ax * a + cx * c) * 4) / 4, Math.round((y + ay * a + cy * c) * 4) / 4, (lying + (turned ? 1 : 0)) % 2]);
            }
        }
        i++;
    }
    return out;
}

/** The dirt tracks in map coordinates. */
const TRACKS = Object.fromEntries(
    Object.entries(VillageTrackLayout).map(([name, hitbox]) => [name, streetOffset(hitbox)])
) as Record<keyof typeof VillageTrackLayout, RectangleHitbox>;

/**
 * A hedge beside a track running east to west, from `from` to `to`: bushes at uneven spacing, a
 * little off a straight line, with a birch and a stump in it and one gap.
 */
function hedge(track: RectangleHitbox, from: number, to: number, side: 1 | -1): Prop[] {
    const spacing = [9, 12, 7, 13, 10, 8, 14, 11];
    const across = [0, 2, -1, 3, 1, -2, 2, 0];
    const line = side > 0 ? track.max.y + 7 : track.min.y - 7;
    const out: Prop[] = [];
    for (let x = from, k = 0; x <= to; x += spacing[k % spacing.length], k++) {
        if (k === 3) continue; // the gap
        const kind = k === 2 ? "birch_tree" : k === 5 ? "stump" : "bush";
        out.push([kind, x, line + side * across[k % across.length], 0]);
    }
    return out;
}

/** Half the length of a fallen log. */
const HALF_LOG = 11.6;

/** Where a track's middle line is, across it. */
const trackMiddle = (track: RectangleHitbox): number => (track.min.y + track.max.y) / 2;

/**
 * The land's fixed props. Cover stands on or right beside the tracks every hundred units or so
 * (a log fallen half across, a rock at the edge), so no track is one long firing lane, and
 * rocks and logs break the long open lines between the woods.
 */
const LAND_PROPS: readonly Prop[] = [
    // Hedges along the north and south tracks
    ...hedge(TRACKS.north, 380, 440, 1),
    ...hedge(TRACKS.south, 380, 432, -1),
    ...hedge(TRACKS.south, 692, 742, -1),
    // On the north track: the cabin's wreck stands on it, and rocks lie at its edge, reaching
    // into it, at the graveyard, the east lane, the crash site and the hill house
    ["rock", 378, trackMiddle(TRACKS.north) - 6, 0],
    ["rock", 580, trackMiddle(TRACKS.north) - 6, 0],
    ["rock", 664, trackMiddle(TRACKS.north) - 5, 0],
    ["rock", 735, trackMiddle(TRACKS.north) + 4, 0],
    ["rock", 790, trackMiddle(TRACKS.north) - 6, 0],
    // On the south track: logs fallen half across it (a log is 23 units long, so one end lies on
    // the middle of the track) and rocks at its edge
    ["log", 392, trackMiddle(TRACKS.south) + HALF_LOG, 1],
    ["rock", 494, trackMiddle(TRACKS.south) - 6, 0],
    ["log", 590, trackMiddle(TRACKS.south) - HALF_LOG, 1],
    ["log", 658, trackMiddle(TRACKS.south) - HALF_LOG, 1],
    ["rock", 722, trackMiddle(TRACKS.south) - 6, 0],
    ["rock", 738, trackMiddle(TRACKS.south) + 3, 0],
    // Fallen logs
    ["log", 380, 258, 1],
    ["log", 712, 852, 0],
    ["log", 428, 860, 0],
    // Crates and barrels by the tracks and lanes
    ["barrel", 326, 284, 0],
    ["barrel", 612, 302, 0],
    ["barrel", 344, 748, 0],
    ["barrel", 657, 775, 0],
    ["barrel", 698, 300, 0],
    ["log", 646, 280, 0],
    ["rock", 300, 713, 0],
    ["rock", 345, 270, 0],
    ["barrel", 420, 767, 0],
    ["rock", 376, 748, 0],
    ["rock", 320, 306, 0],
    ["rock", 345, 317, 0],
    ["rock", 446, 307, 0],
    ["rock", 276, 328, 0],
    ["rock", 238, 478, 0],
    ["rock", 330, 186, 0],
    ["log", 297, 360, 1],
    ["barrel", 695, 790, 0],
    ["barrel", 673, 806, 0],
    ["barrel", 366, 800, 0],
    ["rock", 664, 735, 0],
    ["rock", 226, 694, 0],
    ["rock", 270, 722, 0],
    ["rock", 327, 392, 0],
    ["rock", 372, 320, 0],
    ["log", 510, 849, 0],
    ["rock", 588, 853, 0],
    ["rock", 330, 769, 0],
    ["log", 482, 320, 0],
    // Between the core and the south track, where the land runs open to the east
    ["barrel", 598, 745, 0],
    ["barrel", 748, 743, 0],
    ["log", 818, 742, 0],
    // Breaking the long open lines: by the west lane north of the core, on the creek's banks,
    // between the fields and the creek, and south-west of the core
    ["rock", 340, 206, 0],
    ["rock", 333, 228, 0],
    ["rock", 372, 266, 0],
    ["rock", 302, 335, 0],
    ["rock", 283, 345, 0],
    ["rock", 243, 272, 0],
    ["rock", 271, 566, 0],
    ["log", 245, 640, 1],
    ["rock", 244, 722, 0],
    ["rock", 276, 704, 0],
    ["hay_bale", 200, 692, 0],
    ["rock", 390, 717, 0],
    ["rock", 430, 738, 0],
    // South of the garage, along the edge of the core
    ["rock", 748, 708, 0],
    // In the yard's alley, between the containers and the lorry
    ["barrel", 762, 816.5, 0],
    // Beside the lanes where they run into the starting band
    ["rock", 336, 124, 0],
    ["rock", 386, 128, 0],
    ["rock", 654, 126, 0],
    ["rock", 702, 128, 0],
    ["rock", 612, 118, 0],
    ["rock", 334, 900, 0],
    ["rock", 386, 896, 0],
    ["rock", 656, 898, 0],
    ["rock", 704, 902, 0],
    // Beside the creek where it crosses the starting band
    ["rock", 236, 122, 0],
    ["log", 298, 128, 1],
    ["rock", 222, 902, 0],
    ["log", 278, 898, 1],
    // Cover along the creek between the north field and the bridge
    ["log", 236, 545, 1],
    // Rocks in the creek between the farm and the village
    ["river_rock", 257, 362, 0],
    ["river_rock", 258, 436, 0],
    ["river_rock", 256, 626, 0],
    // Between the west houses and the south-west wood
    ["log", 290, 688, 1],
    ["rock", 322, 738, 0],
    ["log", 338, 792, 0]
];

/**
 * The land between the places: woods, rock outcrops, hedges along the tracks, fallen logs, and
 * the crates and barrels that lie along the routes. Woods and outcrops are areas: which trees and
 * rocks stand where is rolled every match (counts in `Tuning.village.filler`), but a wood is
 * always a wood.
 */
export const VillageLand = {
    /** Woods: an oval of `rx` by `ry` units around `center`; `share` scales the tuning's trees per wood. */
    woods: [
        // Round the cabin's clearing, mostly to its east, up to the meadow west of the crash site
        { name: "north wood", center: Vec(588, 192), rx: 44, ry: 36, share: 1 },
        { name: "north wood, west", center: Vec(420, 262), rx: 14, ry: 26, share: 0.25 },
        // Between the crash site and the hill house
        { name: "north-east wood", center: Vec(752, 178), rx: 58, ry: 22, share: 0.6 },
        // South of the core, between it and the south house
        { name: "south wood", center: Vec(462, 726), rx: 56, ry: 20, share: 0.8 },
        // On the creek's east bank south of the hut, and west of the south house
        { name: "south-west wood", center: Vec(330, 846), rx: 44, ry: 20, share: 0.5 },
        { name: "south-west wood, east", center: Vec(392, 826), rx: 20, ry: 40, share: 0.5 }
    ],
    /** Outcrops: a few rocks within `radius` of each centre. */
    outcrops: [
        { center: Vec(412, 318), radius: 14 },
        { center: Vec(300, 410), radius: 12 },
        { center: Vec(330, 702), radius: 12 },
        { center: Vec(400, 690), radius: 12 },
        { center: Vec(548, 738), radius: 12 },
        { center: Vec(852, 690), radius: 10 },
        { center: Vec(282, 372), radius: 10 },
        { center: Vec(760, 722), radius: 10 }
    ],
    /** Open on purpose, like the fields: the meadow west of the crash site. Nothing is scattered here. */
    open: [
        new RectangleHitbox(Vec(598, 200), Vec(658, 286))
    ],
    /**
     * Kept thin: the random trees, rocks and bushes of the open land are not scattered here. North
     * of the school, any view also holds the school and the police station, so filler there would
     * crowd it past what a client should draw; fixed rocks along the north track give the cover.
     */
    thin: [
        new RectangleHitbox(Vec(636, 220), Vec(844, 340))
    ],
    /** Fixed props: hedges along the tracks, fallen logs, rocks, crates and barrels on the way, cover in the starting band. */
    props: [...LAND_PROPS, ...bandCover(LAND_PROPS)] as readonly Prop[]
};

/**
 * The fixed layout, for this map's generator and for anything else that needs to know where
 * things are (zombie placement, bots, tests).
 */
export const VillageLayout = {
    width: SIZE,
    height: SIZE,
    oceanSize: OCEAN,
    beachSize: BEACH,
    center: CENTER,

    creek: CREEK,
    bridge: CREEK_BRIDGE,

    /** The village core. The gas finally closes on a random point inside it. */
    core: new RectangleHitbox(Vec(340, 340), Vec(840, 700)),

    /** The streets, in map coordinates. None of them blocks anything. */
    streets: {
        main: streetOffset(VillageStreetLayout.main),
        farmTrack: streetOffset(VillageStreetLayout.farmTrack),
        square: streetOffset(VillageStreetLayout.square),
        westLane: streetOffset(VillageStreetLayout.westLane),
        eastLane: streetOffset(VillageStreetLayout.eastLane)
    },

    /**
     * The dirt tracks through the land around the core, in map coordinates. They are drawn with
     * the streets but kept apart from them here, so what reads `streets` (filler margins, where
     * the first zombies stand) is unchanged.
     */
    tracks: TRACKS,

    /** Ploughed fields north and south of the farm, in map coordinates. */
    fields: FIELDS,

    outskirts: VillageOutskirts,
    land: VillageLand,

    buildings: [
        // The church faces the square from the north; the bunker is under it, on the basement layer.
        { idString: "village_church", role: "church", label: "Church", position: Vec(512, 402), orientation: 0 },
        // North of the main street, east of the square: police station, then the school past the east lane.
        { idString: "port_main_office", role: "police", label: "Police Station", position: Vec(620, 440), orientation: 0 },
        { idString: "headquarters", role: "school", label: "School", position: Vec(790, 410), orientation: 0 },
        // South of the main street: the clinic, the general store facing the square, the garage past the east lane.
        { idString: "medical_camp_office", role: "clinic", label: "Clinic", position: Vec(617, 560), orientation: 0 },
        { idString: "warehouse", role: "store", label: "General Store", position: Vec(512, 624), orientation: 0 },
        // The carport is open on one side: turned so that side faces the main street and its wrecks
        { idString: "carport", role: "garage", label: "Garage", position: Vec(785, 592), orientation: 1 },
        // Houses along the west lane and the main street.
        { idString: "red_house", role: "house", position: Vec(416, 445), orientation: 0 },
        { idString: "red_house_v2", role: "house", position: Vec(416, 582), orientation: 0 },
        { idString: "mobile_home", role: "house", position: Vec(309, 470), orientation: 0 },
        { idString: "green_house", role: "house", position: Vec(309, 600), orientation: 1 },
        { idString: "blue_house", role: "house", position: Vec(600, 690), orientation: 3 },
        // The farm, across the creek on the western edge: the barn's doors open onto the farm track,
        // with fields to the north and south of it.
        { idString: "barn", role: "farm", label: "Farm", ...BARN },
        // The only bridge over the creek, carrying the main street
        { idString: "small_bridge", position: CREEK_BRIDGE, orientation: 1 },
        // Streets and fields: ground colour only.
        { idString: "village_streets", position: CENTER, orientation: 0 },
        { idString: "village_fields", position: CENTER, orientation: 0 },
        // The places around the core
        ...VillageOutskirts.flatMap(place => place.buildings),
        // A shipping container washed up in the north-east corner of the starting band
        { idString: "container_white_closed", position: BAND_SCENES.northEast, orientation: 1 }
    ] satisfies readonly VillageBuildingPlacement[] as readonly VillageBuildingPlacement[],

    /**
     * Wrecked vehicles, every one of them (the checks count them): two left in the core, the rest
     * in the scenes of the places around it.
     */
    wrecks: [
        { idString: "wreck_car_burnt", position: Vec(548, 480), rotation: 1 },
        { idString: "wreck_car_2", position: Vec(360, 650), rotation: 1 },
        ...VillageOutskirts.flatMap(place => place.wrecks),
        // Run off the road into the south-east corner of the starting band
        { idString: "wreck_car_burnt", position: BAND_SCENES.southEast, rotation: 1 }
    ] satisfies readonly VillageObstaclePlacement[] as readonly VillageObstaclePlacement[],

    /** Fixed props: the farm's silo and hay, a police barricade, and the props of the places around the core. */
    dressing: [
        { idString: "silo", position: SILO, rotation: 0 },
        { idString: "hay_bale", position: Vec(215, 238), rotation: 0 },
        { idString: "hay_bale", position: Vec(128, 358), rotation: 1 },
        { idString: "hay_bale", position: Vec(150, 610), rotation: 0 },
        { idString: "hay_bale", position: Vec(210, 650), rotation: 1 },
        { idString: "sandbags", position: Vec(600, 372), rotation: 0 },
        { idString: "sandbags", position: Vec(645, 372), rotation: 0 },
        ...VillageOutskirts.flatMap(place => [...place.dressing, ...place.stashes]),
        // Beside the scenes in the corners of the starting band
        { idString: "barrel", position: Vec.add(BAND_SCENES.northEast, Vec(-20, 6)), rotation: 0 },
        { idString: "barrel", position: Vec.add(BAND_SCENES.northEast, Vec(-19, -3)), rotation: 0 },
        { idString: "tire", position: Vec.add(BAND_SCENES.southEast, Vec(-9, 6)), rotation: 0 },
        ...VillageLand.props.map(([idString, x, y, rotation]) => ({ idString, position: Vec(x, y), rotation }))
    ] satisfies readonly VillageObstaclePlacement[] as readonly VillageObstaclePlacement[]
};

/** What was placed for each building and which loot it holds, kept per generated map for checks and tools. */
export interface VillagePlaced {
    readonly placement: VillageBuildingPlacement
    readonly building: Building
    /** Every obstacle the building brought, sub-buildings included. */
    readonly obstacles: Obstacle[]
    /** Furniture given loot for this building, with its kind and the role it rolled for. */
    readonly containers: Array<{ readonly obstacle: Obstacle, readonly kind: VillageFurniture, readonly role: VillageRole }>
    /** Loot lying on the floor, rolled for this building. */
    readonly groundLoot: Array<{ readonly loot: Loot, readonly role: VillageRole }>
}
export const VillageRecords = new WeakMap<GameMap, VillagePlaced[]>();

/** The loot of a place outside the core that does not belong to one of its buildings: crates in the open and finds on the ground. */
export interface VillagePlaceLoot {
    readonly place: VillagePlace
    readonly containers: Obstacle[]
    readonly groundLoot: Loot[]
}
export const VillagePlaceRecords = new WeakMap<GameMap, VillagePlaceLoot[]>();

/**
 * Props in the open that hold loot and are given it as furniture of their place's role: crates roll
 * the role's table, an ammunition crate holds ammunition, a gun case a gun.
 */
const placeContainers = new Set(["regular_crate", "campsite_crate", "ammo_crate", "gun_case"]);

/**
 * Places a building and gives it its loot: every piece of furniture inside it (sub-buildings
 * included) is given loot by its kind and the building's role (`villageFurnitureLoot`), and every
 * floor spot is rolled again from the role's table. Obstacles and floor loot are told apart from
 * the rest of the map by taking a snapshot before placing.
 */
function placeBuilding(map: GameMap, placement: VillageBuildingPlacement): VillagePlaced | undefined {
    const game = map.game;
    const pool = game.grid.pool;
    const before = new Set<unknown>([...pool.getCategory(ObjectCategory.Obstacle), ...pool.getCategory(ObjectCategory.Loot)]);

    const building = map.generateBuilding(placement.idString, placement.position, placement.orientation, Layer.Ground);
    if (!building) return;

    const placed: VillagePlaced = { placement, building, obstacles: [], containers: [], groundLoot: [] };
    for (const object of pool.getCategory(ObjectCategory.Obstacle)) {
        if (!before.has(object)) placed.obstacles.push(object);
    }
    const { role } = placement;
    if (role === undefined) return placed;

    // The church's basement is the bunker
    const roleAt = (layer: number): VillageRole => (role === "church" && layer <= Layer.Basement ? "bunker" : role);
    // Buildings of the places around the core are outside it
    const inCore = placement.place === undefined;

    for (const object of placed.obstacles) {
        const { definition } = object;
        if (VillageNoLoot.test(definition.idString)) {
            object.loot = [];
            continue;
        }
        const kind = villageFurnitureKind(definition.idString, definition.hasLoot === true);
        if (kind === undefined) continue;
        const rolledFor = roleAt(object.layer);
        object.loot = villageFurnitureLoot(game.modeName, kind, rolledFor, inCore);
        placed.containers.push({ obstacle: object, kind, role: rolledFor });
    }

    const floorSpots = new Map<string, { position: Vector, layer: Layer }>();
    for (const loot of pool.getCategory(ObjectCategory.Loot)) {
        if (before.has(loot)) continue;
        floorSpots.set(`${loot.position.x},${loot.position.y},${loot.layer}`, { position: Vec.clone(loot.position), layer: loot.layer });
        game.removeLoot(loot);
    }
    for (const { position, layer } of floorSpots.values()) {
        const spotRole = roleAt(layer);
        for (const item of getLootFromTable(game.modeName, VillageFloorTables[spotRole] ?? VillageRoleTables[spotRole])) {
            const loot = game.addLoot(item.idString, position, layer, { count: item.count, jitterSpawn: false });
            if (loot) placed.groundLoot.push({ loot, role: spotRole });
        }
    }

    // No building with furniture gives nothing: while every piece is empty, a piece picked at random
    // is given its loot again, so what it gives still fits what it is
    const empty = (): boolean => placed.groundLoot.length === 0 && placed.containers.every(({ obstacle }) => obstacle.loot.length === 0);
    for (let i = 0; i < LOOK_AGAIN && placed.containers.length > 0 && empty(); i++) {
        const { obstacle, kind, role: rolledFor } = pickRandomInArray(placed.containers);
        obstacle.loot = villageFurnitureLoot(game.modeName, kind, rolledFor, inCore);
    }

    return placed;
}

/** Radius of a circle around a hitbox's bounding box, plus a margin. */
const clearanceCircle = (hitbox: Hitbox, margin: number, scale = 1): CircleHitbox => {
    const { min, max } = hitbox.toRectangle();
    return new CircleHitbox(Math.hypot(max.x - min.x, max.y - min.y) * scale / 2 + margin);
};



const allStreets = Object.values(VillageLayout.streets);
const allTracks = Object.values(VillageLayout.tracks);

/** True if a circle at `position` comes within `margin` of a street. */
const nearStreet = (position: Vector, radius: number): boolean =>
    allStreets.some(street => street.collidesWith(new CircleHitbox(radius, position)));

/** True if a circle at `position` lies on a dirt track (the tracks are not part of the streets' spawn area). */
const onTrack = (position: Vector, radius: number): boolean =>
    allTracks.some(track => track.collidesWith(new CircleHitbox(radius, position)));

/**
 * Random filler: `count` obstacles of the given kinds at random points from `getPosition`,
 * clear of buildings and other obstacles by `margin` and of the streets by `streetMargin`.
 */
function scatter(
    map: GameMap,
    kinds: readonly string[],
    count: number,
    getPosition: () => Vector,
    margin: number,
    streetMargin: number,
    /** Clearance kept around trees in a wood, as a share of their usual clearance: woods stand closer together. */
    closeness = 1
): number {
    let placed = 0;
    for (let i = 0; i < count; i++) {
        const definition = Obstacles.fromString(pickRandomInArray(kinds));
        const scale = randomFloat(definition.scale?.spawnMin ?? 1, definition.scale?.spawnMax ?? 1);
        const probe = clearanceCircle(definition.spawnHitbox ?? definition.hitbox, margin, scale * closeness);
        const position = map.getRandomPosition(probe, {
            getPosition,
            maxAttempts: 60,
            collides: position => nearStreet(position, probe.radius + streetMargin - margin) || onTrack(position, probe.radius)
        });
        if (!position) continue;
        map.generateObstacle(definition, position, { layer: Layer.Ground, scale });
        placed++;
    }
    return placed;
}

function generateVillage(map: GameMap): void {
    const game = map.game;

    // Late joiners are only let in for a short while: the match is short.
    game.spawnWindow = Tuning.village.joinWindow;

    // Buildings first, with their loot given to their roles
    const records: VillagePlaced[] = [];
    for (const placement of VillageLayout.buildings) {
        const placed = placeBuilding(map, placement);
        if (placed) records.push(placed);
    }
    VillageRecords.set(map, records);

    // Wrecks and fixed dressing. Loot crates of a place roll its role.
    const places = new Map<string, VillagePlaceLoot>(VillageOutskirts.map(place => [place.name, { place, containers: [], groundLoot: [] }]));
    for (const { idString, position, rotation, place, table } of [...VillageLayout.wrecks, ...VillageLayout.dressing]) {
        const obstacle = map.generateObstacle(idString, position, { rotation, layer: Layer.Ground, scale: 1 });
        const record = place === undefined ? undefined : places.get(place);
        if (obstacle === undefined || record === undefined || !placeContainers.has(idString)) continue;
        obstacle.loot = table === undefined
            ? villageFurnitureLoot(game.modeName, villageFurnitureKind(idString, true) ?? "storage", record.place.role)
            : getLootFromTable(game.modeName, table);
        record.containers.push(obstacle);
    }
    for (const record of places.values()) {
        const spots = [
            ...record.place.floorLoot.map(position => ({ position, table: VillageRoleTables[record.place.role] })),
            ...record.place.rareFloor
        ];
        for (const { position, table } of spots) {
            for (const item of getLootFromTable(game.modeName, table)) {
                const loot = game.addLoot(item.idString, position, Layer.Ground, { count: item.count, jitterSpawn: false });
                if (loot) record.groundLoot.push(loot);
            }
        }
    }
    VillagePlaceRecords.set(map, [...places.values()]);

    // Fences along the outer side of the fields
    for (const field of VillageLayout.fields) {
        const x = field.min.x - 4;
        for (let y = field.min.y + 4.2; y < field.max.y - 4; y += 8.6) {
            map.generateObstacle("fence", Vec(x, y), { rotation: 1, layer: Layer.Ground, scale: 1 });
        }
    }

    // Random filler, which keeps clear of everything placed above
    const land = OCEAN + BEACH + 8;
    const landMin = land;

    // A tree line around the edge of the land, inside the band where players start
    const lineInset = landMin + Tuning.village.edgeSpawn.outer + 14;
    const lineLength = SIZE - 2 * lineInset;
    const trees = ["oak_tree", "oak_tree", "pine_tree", "birch_tree"];
    for (let d = 0; d < lineLength * 4; d += Tuning.village.treeLineStep) {
        const side = Math.floor(d / lineLength);
        const t = d % lineLength;
        const along = lineInset + t;
        const point = [
            Vec(along, lineInset),
            Vec(SIZE - lineInset, along),
            Vec(SIZE - along, SIZE - lineInset),
            Vec(lineInset, SIZE - along)
        ][side];
        scatter(map, trees, 1, () => Vec.add(point, randomVector(-6, 6, -6, 6)), 1, 6);
    }

    // Woods, outcrops and a thin scatter over the open land; loot cover inside the village
    const anywhere = (): Vector => {
        // Not on the open ground kept open on purpose; after a few tries, anywhere
        for (let i = 0; i < 8; i++) {
            const p = randomVector(lineInset, SIZE - lineInset, lineInset, SIZE - lineInset);
            if (![...VillageLand.open, ...VillageLand.thin].some(area => area.isPointInside(p))) return p;
        }
        return randomVector(lineInset, SIZE - lineInset, lineInset, SIZE - lineInset);
    };
    const inCore = (): Vector => VillageLayout.core.randomPoint();
    const { filler } = Tuning.village;
    for (const wood of VillageLand.woods) {
        const inWood = (): Vector => {
            // A wood stops at the ground kept open on purpose
            const point = (): Vector => {
                const angle = randomFloat(0, 2 * Math.PI);
                const r = Math.sqrt(Math.random());
                return Vec(wood.center.x + Math.cos(angle) * wood.rx * r, wood.center.y + Math.sin(angle) * wood.ry * r);
            };
            let p = point();
            for (let i = 0; i < 7 && VillageLand.open.some(area => area.isPointInside(p)); i++) p = point();
            return p;
        };
        scatter(map, trees, Math.round(filler.woodTrees * wood.share), inWood, 1.5, 4, 0.35);
    }
    for (const outcrop of VillageLand.outcrops) {
        const near = (): Vector => Vec.add(outcrop.center, randomVector(-outcrop.radius, outcrop.radius, -outcrop.radius, outcrop.radius));
        scatter(map, ["rock"], filler.outcropRocks, near, 0.5, 3);
    }
    scatter(map, trees, filler.openTrees, anywhere, 3, 8);
    scatter(map, ["rock"], filler.rocks, anywhere, 3, 4);
    scatter(map, ["bush"], filler.bushes, anywhere, 2, 3);
    scatter(map, ["regular_crate"], filler.crates, inCore, 3, 3);
    scatter(map, ["barrel"], filler.barrels, inCore, 3, 3);
    scatter(map, ["super_barrel"], filler.superBarrels, inCore, 3, 3);
    scatter(map, ["box"], filler.boxes, inCore, 2, 3);
}

/** Positions of the place labels, as fractions of the map size: labelled buildings, then labelled places around the core. */
const places = [
    ...VillageLayout.buildings.filter(({ label }) => label !== undefined),
    ...VillageOutskirts.filter(({ label }) => label !== undefined).map(({ label, labelPosition }) => ({ label, position: labelPosition }))
].map(({ label, position }) => ({
    name: label as string,
    position: Vec(position.x / SIZE, position.y / SIZE)
}));

export const Village: MapDefinition = {
    width: SIZE,
    height: SIZE,
    oceanSize: OCEAN,
    beachSize: BEACH,
    spawn: {
        mode: "edge",
        inner: Tuning.village.edgeSpawn.inner,
        outer: Tuning.village.edgeSpawn.outer,
        spacing: Tuning.village.edgeSpawn.spacing
    },
    gas: {
        stages: gasStagesFromTable(Tuning.village.gas, Tuning.village.gasStartRadius),
        finalArea: VillageLayout.core,
        finalClearance: Tuning.village.gasFinal.clearance,
        finalAttempts: Tuning.village.gasFinal.attempts
    },
    fixedRivers: [CREEK],
    places,
    exactPlaces: true,
    ai: { zombies: true, bots: true },
    onGenerate(map) {
        generateVillage(map);
    }
};
