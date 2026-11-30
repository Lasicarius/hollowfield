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
}

export interface VillageObstaclePlacement {
    readonly idString: string
    readonly position: Vector
    /** For obstacles that turn in quarter turns, 0..3; 0 is as drawn (a car pointing east). */
    readonly rotation: number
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
        { idString: "village_fields", position: CENTER, orientation: 0 }
    ] satisfies readonly VillageBuildingPlacement[] as readonly VillageBuildingPlacement[],

    /** Wrecked vehicles: cover on the streets, outside the garage and in the fields. */
    wrecks: [
        { idString: "wreck_car_1", position: Vec(742, 507), rotation: 0 },
        { idString: "wreck_van", position: Vec(838, 517), rotation: 0 },
        { idString: "wreck_car_burnt", position: Vec(548, 480), rotation: 1 },
        { idString: "wreck_car_2", position: Vec(360, 650), rotation: 1 },
        { idString: "wreck_helicopter", position: Vec(700, 830), rotation: 0 }
    ] satisfies readonly VillageObstaclePlacement[] as readonly VillageObstaclePlacement[],

    /** Fixed dressing that is not cover in the streets: the farm's silo, hay and fences, a police barricade. */
    dressing: [
        { idString: "silo", position: Vec(150, 210), rotation: 0 },
        { idString: "hay_bale", position: Vec(215, 238), rotation: 0 },
        { idString: "hay_bale", position: Vec(128, 358), rotation: 1 },
        { idString: "hay_bale", position: Vec(150, 610), rotation: 0 },
        { idString: "hay_bale", position: Vec(210, 650), rotation: 1 },
        { idString: "sandbags", position: Vec(600, 372), rotation: 0 },
        { idString: "sandbags", position: Vec(645, 372), rotation: 0 }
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

/** True if a circle at `position` comes within `margin` of a street. */
const nearStreet = (position: Vector, radius: number): boolean =>
    allStreets.some(street => street.collidesWith(new CircleHitbox(radius, position)));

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
    streetMargin: number
): number {
    let placed = 0;
    for (let i = 0; i < count; i++) {
        const definition = Obstacles.fromString(pickRandomInArray(kinds));
        const scale = randomFloat(definition.scale?.spawnMin ?? 1, definition.scale?.spawnMax ?? 1);
        const probe = clearanceCircle(definition.spawnHitbox ?? definition.hitbox, margin, scale);
        const position = map.getRandomPosition(probe, {
            getPosition,
            maxAttempts: 60,
            collides: position => nearStreet(position, probe.radius + streetMargin - margin)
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

    // Wrecks and fixed dressing
    for (const { idString, position, rotation } of [...VillageLayout.wrecks, ...VillageLayout.dressing]) {
        map.generateObstacle(idString, position, { rotation, layer: Layer.Ground, scale: 1 });
    }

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

    // Woods in the corners, trees and rocks across the open land, cover inside the village
    const anywhere = (): Vector => randomVector(lineInset, SIZE - lineInset, lineInset, SIZE - lineInset);
    const inCore = (): Vector => VillageLayout.core.randomPoint();
    const { filler } = Tuning.village;
    scatter(map, trees, filler.trees, anywhere, 3, 8);
    scatter(map, ["rock"], filler.rocks, anywhere, 3, 4);
    scatter(map, ["bush"], filler.bushes, anywhere, 2, 3);
    scatter(map, ["regular_crate"], filler.crates, inCore, 3, 3);
    scatter(map, ["barrel"], filler.barrels, inCore, 3, 3);
    scatter(map, ["super_barrel"], filler.superBarrels, inCore, 3, 3);
    scatter(map, ["box"], filler.boxes, inCore, 2, 3);
}

/** Positions of the place labels, as fractions of the map size. */
const places = VillageLayout.buildings
    .filter(({ label }) => label !== undefined)
    .map(({ label, position }) => ({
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
