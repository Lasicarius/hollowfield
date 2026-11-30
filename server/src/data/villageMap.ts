import { Layer, ObjectCategory } from "@common/constants";
import { VillageFields, VillageStreetLayout, VillageTrackLayout } from "@common/definitions/buildings";
import { Obstacles } from "@common/definitions/obstacles";
import { type Orientation } from "@common/typings";
import { CircleHitbox, RectangleHitbox, type Hitbox } from "@common/utils/hitbox";
import { pickRandomInArray, randomFloat, randomVector } from "@common/utils/random";
import { Vec, type Vector } from "@common/utils/vector";
import { type GameMap } from "../map";
import { type Building } from "../objects/building";
import { type Loot } from "../objects/loot";
import { type Obstacle } from "../objects/obstacle";
import { getLootFromTable } from "../utils/lootHelpers";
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
}

/**
 * A place outside the village core: a few buildings, wrecks and props that read as one scene,
 * with a loot role. Positions in its lists are relative to its centre, so a place can be moved
 * as a whole by changing `center`.
 */
export interface VillagePlaceSpec {
    /** A short name for checks and tools. */
    readonly name: string
    /** The label drawn on the map at the centre, if any. */
    readonly label?: string
    readonly center: Vector
    /** Roughly how far the place reaches from its centre, for tools that ask whether someone is there. */
    readonly radius: number
    /** The role its buildings and loot containers roll for; a building may name another. */
    readonly role: VillageRole
    readonly buildings?: ReadonlyArray<readonly [idString: string, x: number, y: number, orientation: Orientation, role?: VillageRole]>
    readonly wrecks?: ReadonlyArray<readonly [idString: string, x: number, y: number, rotation: number]>
    readonly dressing?: ReadonlyArray<readonly [idString: string, x: number, y: number, rotation: number]>
    /** Spots on the ground where one find is rolled from the role's table every match. */
    readonly floorLoot?: ReadonlyArray<readonly [x: number, y: number]>
}

export interface VillagePlace {
    readonly name: string
    readonly label?: string
    readonly center: Vector
    readonly radius: number
    readonly role: VillageRole
    readonly buildings: readonly VillageBuildingPlacement[]
    readonly wrecks: readonly VillageObstaclePlacement[]
    readonly dressing: readonly VillageObstaclePlacement[]
    readonly floorLoot: readonly Vector[]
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
        center,
        radius: spec.radius,
        role: spec.role,
        buildings: (spec.buildings ?? []).map(([idString, x, y, orientation, role]) => ({
            idString, role: role ?? spec.role, position: at(x, y), orientation, place: name
        })),
        wrecks: (spec.wrecks ?? []).map(([idString, x, y, rotation]) => ({ idString, position: at(x, y), rotation, place: name })),
        dressing: (spec.dressing ?? []).map(([idString, x, y, rotation]) => ({ idString, position: at(x, y), rotation, place: name })),
        floorLoot: (spec.floorLoot ?? []).map(([x, y]) => at(x, y))
    };
}

type Prop = readonly [idString: string, x: number, y: number, rotation: number];

/** Props given in map coordinates, made relative to a place's centre. */
const relativeTo = (center: Vector, props: readonly Prop[]): Prop[] =>
    props.map(([idString, x, y, rotation]) => [idString, x - center.x, y - center.y, rotation]);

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

/** Loot table for the big containers and floor spots of each role. */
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

/** Small containers (bins, sinks, plants) roll this table whatever the building. */
export const VillageScrapsTable = "village_scraps";
const smallContainers = new Set([
    "trash_can",
    "trash_bag",
    "dumpster",
    "potted_plant",
    "sink",
    "sink2",
    "toilet",
    "used_toilet",
    "washing_machine",
    "vending_machine"
]);

const streetOffset = (hitbox: RectangleHitbox): RectangleHitbox => hitbox.transform(CENTER) as RectangleHitbox;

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
            ["small_logs_pile", 26, 30, 0],
            ["regular_crate", 25, -30, 0]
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
        floorLoot: [[-14, 24]]
    }),
    // A log cabin with its porch and outhouse in a clearing of the north wood
    makePlace({
        name: "cabin",
        label: "Cabin",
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
            ["small_logs_pile", -92, 72, 0],
            ["regular_crate", -88, 26, 0]
        ],
        floorLoot: [[-70, 30]]
    }),
    // A small graveyard behind the church: rows of stones and crosses, fenced on three sides
    makePlace({
        name: "graveyard",
        center: Vec(558, 326),
        radius: 35,
        role: "shack",
        dressing: relativeTo(Vec(558, 326), [
            // The north side, open in the middle towards the track
            ...fenceRow(528, 304, 553, 304),
            ...fenceRow(563, 304, 588, 304),
            ...fenceRow(524, 307, 524, 348),
            ...fenceRow(592, 307, 592, 348),
            ...[0, 1, 2].flatMap(row => [0, 1, 2, 3].map((col): Prop => [
                (row + col) % 2 === 0 ? "grave_cross" : "gravestone",
                536 + col * 14,
                312 + row * 12,
                0
            ])),
            ["urn", 536, 349, 0],
            ["urn", 578, 349, 0],
            ["dormant_oak_tree", 512, 318, 0],
            ["dead_pine_tree", 604, 332, 0],
            ["regular_crate", 612, 352, 0]
        ]),
        floorLoot: [[0, 28]]
    }),
    // The helicopter, come down across the east lane in a scorched clearing, with a guard post
    makePlace({
        name: "crash site",
        label: "Crash Site",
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
            // The yard between the house and the shed, closed to the south but for a gap
            ...relativeTo(Vec(795, 232), fenceRow(832, 270, 866, 270, [1])),
            ["barrel", 40, 30, 0]
        ],
        floorLoot: [[42, 18]]
    }),
    // A roadblock at the east end of the main street, and the queue of cars that never got through
    makePlace({
        name: "checkpoint",
        label: "Checkpoint",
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
            ["m1117", -12, -42, 1],
            ["ammo_crate", -26, -24, 0]
        ],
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
            ...relativeTo(Vec(800, 790), fenceRow(820, 866, 862, 866)),
            ["regular_crate", 10, 14, 0],
            ["barrel", -12, 16, 0]
        ],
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
            ["trash_can", -4, 2, 0],
            ["trash_can", 2, 2, 0]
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
            ...relativeTo(Vec(470, 805), [...fenceRow(404, 780, 404, 830), ...fenceRow(406, 834, 430, 834)]),
            ["bush", -52, -4, 0],
            ["bush", -54, 12, 0]
        ],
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
            ["lily_pad", -30, 34, 0],
            ["regular_crate", 24, 34, 0]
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
 * Cover along the band where players start, so that no start is on bare grass: something every
 * 50 units or so, a natural thing and a thing washed up or left behind in turn. The pieces are in
 * fixed places; where the creek, a lane or a street reaches the band the spot is skipped.
 */
function bandCover(): Prop[] {
    const kinds: ReadonlyArray<readonly [string, number]> = [
        ["rock", 0], ["fence", 0], ["bush", 0], ["tire", 0], ["log", 0], ["barrel", 0], ["rock", 0], ["fence", 0]
    ];
    const inset = OCEAN + BEACH + 8;
    const near = inset + 8;
    const far = inset + 38;
    const step = 50;
    const out: Prop[] = [];
    const blocked = (x: number, y: number): boolean =>
        // the creek near the north and south edges
        (Math.abs(x - 266) < 22 && y < 200) || (Math.abs(x - 248) < 22 && y > 824)
        // the lanes and the main street running into the band
        || Math.abs(x - 360) < 18 || Math.abs(x - 680) < 18 || Math.abs(y - 512) < 20
        // the silo
        || Math.hypot(x - 150, y - 210) < 34;
    let i = 0;
    for (let t = inset + 25; t < SIZE - inset - 10; t += step) {
        for (let side = 0; side < 4; side++) {
            const depth = near + ((i * 13 + side * 7) % (far - near));
            const along = t + ((i * 17 + side * 11) % 14) - 7;
            const [x, y] = [
                [along, depth], [SIZE - depth, along], [SIZE - along, SIZE - depth], [depth, SIZE - along]
            ][side];
            const [idString] = kinds[(i + side * 3) % kinds.length];
            if (!blocked(x, y)) out.push([idString, Math.round(x), Math.round(y), (i + side) % 2]);
        }
        i++;
    }
    return out;
}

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
        { center: Vec(648, 326), radius: 12 },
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
    /** Fixed props: hedges along the tracks, fallen logs, crates and barrels on the way, cover in the starting band. */
    props: [
        // Hedges along the north and south tracks
        ...[0, 1, 2, 3, 4].map((i): Prop => ["bush", 382 + i * 10, 304, 0]),
        ...[0, 1, 2, 3].map((i): Prop => ["bush", 384 + i * 10, 746, 0]),
        ...[0, 1, 2, 3].map((i): Prop => ["bush", 700 + i * 10, 746, 0]),
        // Fallen logs
        ["log", 380, 258, 1],
        ["log", 712, 852, 0],
        ["log", 428, 860, 0],
        // Crates and barrels by the tracks and lanes
        ["barrel", 326, 284, 0],
        ["barrel", 612, 302, 0],
        ["barrel", 344, 748, 0],
        ["barrel", 655, 772, 0],
        ["barrel", 698, 300, 0],
        ["barrel", 588, 281, 0],
        ["log", 646, 280, 0],
        ["rock", 300, 713, 0],
        ["rock", 345, 270, 0],
        ["barrel", 420, 767, 0],
        ["rock", 722, 752, 0],
        ["rock", 500, 748, 0],
        ["rock", 376, 748, 0],
        ["rock", 320, 306, 0],
        ["rock", 345, 317, 0],
        ["rock", 446, 307, 0],
        ["rock", 378, 286, 0],
        ["rock", 276, 328, 0],
        ["rock", 238, 478, 0],
        ["rock", 330, 186, 0],
        ["rock", 790, 284, 0],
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
        ["log", 646, 743, 0],
        ["barrel", 598, 745, 0],
        ["barrel", 748, 743, 0],
        ["log", 818, 742, 0],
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
        ["log", 338, 792, 0],
        ...bandCover()
    ] as readonly Prop[]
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
    tracks: Object.fromEntries(
        Object.entries(VillageTrackLayout).map(([name, hitbox]) => [name, streetOffset(hitbox)])
    ) as Record<keyof typeof VillageTrackLayout, RectangleHitbox>,

    /** Ploughed fields north and south of the farm, in map coordinates. */
    fields: VillageFields.map(({ center, width, height }) => RectangleHitbox.fromRect(width, height, Vec.add(CENTER, center))),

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
        { idString: "barn", role: "farm", label: "Farm", position: Vec(160, 442), orientation: 3 },
        // The only bridge over the creek, carrying the main street
        { idString: "small_bridge", position: CREEK_BRIDGE, orientation: 1 },
        // Streets and fields: ground colour only.
        { idString: "village_streets", position: CENTER, orientation: 0 },
        { idString: "village_fields", position: CENTER, orientation: 0 },
        // The places around the core
        ...VillageOutskirts.flatMap(place => place.buildings)
    ] satisfies readonly VillageBuildingPlacement[] as readonly VillageBuildingPlacement[],

    /**
     * Wrecked vehicles, every one of them (the checks count them): two left in the core, the rest
     * in the scenes of the places around it.
     */
    wrecks: [
        { idString: "wreck_car_burnt", position: Vec(548, 480), rotation: 1 },
        { idString: "wreck_car_2", position: Vec(360, 650), rotation: 1 },
        ...VillageOutskirts.flatMap(place => place.wrecks)
    ] satisfies readonly VillageObstaclePlacement[] as readonly VillageObstaclePlacement[],

    /** Fixed props: the farm's silo and hay, a police barricade, and the props of the places around the core. */
    dressing: [
        { idString: "silo", position: Vec(150, 210), rotation: 0 },
        { idString: "hay_bale", position: Vec(215, 238), rotation: 0 },
        { idString: "hay_bale", position: Vec(128, 358), rotation: 1 },
        { idString: "hay_bale", position: Vec(150, 610), rotation: 0 },
        { idString: "hay_bale", position: Vec(210, 650), rotation: 1 },
        { idString: "sandbags", position: Vec(600, 372), rotation: 0 },
        { idString: "sandbags", position: Vec(645, 372), rotation: 0 },
        ...VillageOutskirts.flatMap(place => place.dressing),
        ...VillageLand.props.map(([idString, x, y, rotation]) => ({ idString, position: Vec(x, y), rotation }))
    ] satisfies readonly VillageObstaclePlacement[] as readonly VillageObstaclePlacement[]
};

/** What was placed for each building and which loot it holds, kept per generated map for checks and tools. */
export interface VillagePlaced {
    readonly placement: VillageBuildingPlacement
    readonly building: Building
    /** Every obstacle the building brought, sub-buildings included. */
    readonly obstacles: Obstacle[]
    /** Containers re-rolled for this building, with the role they rolled for. */
    readonly containers: Array<{ readonly obstacle: Obstacle, readonly role: VillageRole | "scraps" }>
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

/** Props in the open that hold loot and roll their place's role instead of their own table. */
const placeContainers = new Set(["regular_crate", "campsite_crate", "ammo_crate", "gun_case"]);

/**
 * Places a building and gives its loot to its role: every container inside it (sub-buildings
 * included) and every floor spot is rolled again from the role's table. Obstacles and floor
 * loot are told apart from the rest of the map by taking a snapshot before placing.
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

    const floorSpots = new Map<string, { position: Vector, layer: Layer }>();
    for (const object of placed.obstacles) {
        const { definition } = object;
        if (!definition.hasLoot || definition.idString.startsWith("gun_mount")) continue;

        const small = smallContainers.has(definition.idString);
        const rolledFor = small ? "scraps" : roleAt(object.layer);
        object.loot = getLootFromTable(game.modeName, small ? VillageScrapsTable : VillageRoleTables[roleAt(object.layer)]);
        placed.containers.push({ obstacle: object, role: rolledFor });
    }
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
    for (const { idString, position, rotation, place } of [...VillageLayout.wrecks, ...VillageLayout.dressing]) {
        const obstacle = map.generateObstacle(idString, position, { rotation, layer: Layer.Ground, scale: 1 });
        const record = place === undefined ? undefined : places.get(place);
        if (obstacle === undefined || record === undefined || !placeContainers.has(idString)) continue;
        obstacle.loot = getLootFromTable(game.modeName, VillageRoleTables[record.place.role]);
        record.containers.push(obstacle);
    }
    for (const record of places.values()) {
        for (const position of record.place.floorLoot) {
            for (const item of getLootFromTable(game.modeName, VillageRoleTables[record.place.role])) {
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
            if (!VillageLand.open.some(area => area.isPointInside(p))) return p;
        }
        return randomVector(lineInset, SIZE - lineInset, lineInset, SIZE - lineInset);
    };
    const inCore = (): Vector => VillageLayout.core.randomPoint();
    const { filler } = Tuning.village;
    for (const wood of VillageLand.woods) {
        const inWood = (): Vector => {
            const angle = randomFloat(0, 2 * Math.PI);
            const r = Math.sqrt(Math.random());
            return Vec(wood.center.x + Math.cos(angle) * wood.rx * r, wood.center.y + Math.sin(angle) * wood.ry * r);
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
    ...VillageOutskirts.filter(({ label }) => label !== undefined).map(({ label, center }) => ({ label, position: center }))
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
