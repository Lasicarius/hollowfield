import { Layer, ObjectCategory } from "@common/constants";
import { type Hitbox, type RectangleHitbox } from "@common/utils/hitbox";
import { randomFloat } from "@common/utils/random";
import { Tuning } from "../data/tuning";
import { isSmallVillageStructure, VillageLayout, VillageRecords, type VillageRole } from "../data/villageMap";
import { type Game } from "../game";
import { type Building } from "../objects/building";
import { type MutablePoint } from "./agent";
import { Ground, NO_STAIR, type Navigation } from "./nav/navigation";

/*
    Where things are, for the controller: the buildings bots explore, the bunker,
    and the places the first zombies are put.

    On the village the buildings come from the map's own records. On any other
    map with `ai` set, every building with a roof (a scope hitbox) counts.
*/

/** A building a bot can go into. */
export interface Place {
    readonly name: string
    readonly building: Building
    /** The area inside, on the building's own layer. */
    readonly inside: Hitbox
    readonly layer: Layer
    readonly role?: VillageRole
    /**
     * How likely the first zombies are to be placed just outside it, against 1 for an ordinary
     * building: lower for the houses of the places around the village core, 0 for small structures.
     */
    readonly zombieWeight: number
}

/** Roles of the buildings large enough to hold a zombie or two inside. */
const largeRoles = new Set<VillageRole>(["church", "police", "school", "clinic", "store", "farm"]);

export class MapPlaces {
    readonly places: Place[] = [];
    /** The bunker under the church, if the map has one. */
    readonly bunker?: Place;
    /** The church, whose stairs lead down to the bunker. */
    readonly church?: Place;
    /** Streets as rectangles; empty on maps that do not name them. */
    readonly streets: RectangleHitbox[] = [];
    /** Inner edge of the band where players start, in units from the map's edge. */
    readonly edgeBand: number;

    constructor(readonly game: Game) {
        const map = game.map;
        const spawn = map.mapDef.spawn;
        this.edgeBand = map.mapDef.oceanSize + map.mapDef.beachSize + 8 + (spawn?.mode === "edge" ? spawn.outer : 0);

        const records = VillageRecords.get(map);
        if (records !== undefined) {
            for (const { placement, building } of records) {
                if (building.scopeHitbox === undefined) continue;
                this.places.push({
                    name: placement.label ?? placement.idString,
                    building,
                    inside: building.scopeHitbox,
                    layer: building.layer,
                    role: placement.role,
                    zombieWeight: isSmallVillageStructure(placement.idString)
                        ? 0
                        : placement.place === undefined ? 1 : Tuning.zombies.placement.outskirtsWeight
                });
            }
            this.streets.push(...Object.values(VillageLayout.streets));
        } else {
            for (const building of game.grid.pool.getCategory(ObjectCategory.Building)) {
                if (building.scopeHitbox === undefined || building.layer !== Layer.Ground) continue;
                this.places.push({ name: building.definition.idString, building, inside: building.scopeHitbox, layer: building.layer, zombieWeight: 1 });
            }
        }

        this.church = this.places.find(p => p.role === "church");
        if (this.church !== undefined) {
            // The bunker is a building of its own on the basement layer, under the church
            const churchArea = this.church.building.spawnHitbox;
            for (const building of game.grid.pool.getCategory(ObjectCategory.Building)) {
                if (building.layer !== Layer.Basement || building.scopeHitbox === undefined) continue;
                if (!churchArea.collidesWith(building.scopeHitbox)) continue;
                this.bunker = { name: "bunker", building, inside: building.scopeHitbox, layer: Layer.Basement, role: "bunker", zombieWeight: 0 };
                break;
            }
            if (this.bunker !== undefined) this.places.push(this.bunker);
        }
    }

    /** Whether the point is far enough in from the band where players start. */
    awayFromEdge(x: number, y: number, clearance: number): boolean {
        const m = this.edgeBand + clearance;
        const { width, height } = this.game.map;
        return x >= m && y >= m && x <= width - m && y <= height - m;
    }

    /** The place whose inside holds the point on that layer, if any. */
    placeAt(x: number, y: number, layer: Layer): Place | undefined {
        for (const place of this.places) {
            if (place.layer === Layer.Basement ? layer !== Layer.Basement : layer === Layer.Basement) continue;
            if (place.inside.isPointInside({ x, y })) return place;
        }
        return undefined;
    }

    /** A random walkable point inside a place, or undefined after a few tries. */
    pointInside(nav: Navigation, place: Place, tries = 12): MutablePoint | undefined {
        const { min, max } = place.inside.toRectangle();
        for (let i = 0; i < tries; i++) {
            const x = randomFloat(min.x, max.x);
            const y = randomFloat(min.y, max.y);
            if (!place.inside.isPointInside({ x, y })) continue;
            const p = nav.nearestWalkable({ x, y, layer: place.layer }, 2);
            if (p === undefined || !place.inside.isPointInside(p)) continue;
            if (!openGround(nav, p.x, p.y, p.layer)) continue;
            return { x: p.x, y: p.y, layer: p.layer };
        }
        return undefined;
    }
}

/** A cell a player stands on normally: no water, a floor under it, not on a stair. */
export function openGround(nav: Navigation, x: number, y: number, layer: Layer): boolean {
    const grid = nav.grid;
    const lg = grid.gridFor(layer);
    if (lg === undefined) return false;
    const c = grid.cellOf(x, y);
    return grid.free(lg, c)
        && (lg.ground[c] & (Ground.Water | Ground.Void | Ground.Outside)) === 0
        && lg.stairTo[c] === NO_STAIR;
}

/**
 * Picks the places for the first zombies: a few in the bunker, a share inside the larger
 * buildings, a share on the streets, the rest just outside a building (chosen by its
 * `zombieWeight`, so small structures never and outlying houses seldom); none in water,
 * none near the band where players start, none close to a real player, all spaced apart.
 */
export function planZombieSpots(places: MapPlaces, nav: Navigation, count: number, avoid: readonly MutablePoint[]): MutablePoint[] {
    const P = Tuning.zombies.placement;
    const spots: MutablePoint[] = [];
    const spacing2 = P.spacing * P.spacing;
    const clear2 = P.playerClearance * P.playerClearance;

    const acceptable = (p: MutablePoint): boolean => {
        if (!places.awayFromEdge(p.x, p.y, P.edgeClearance)) return false;
        if (!openGround(nav, p.x, p.y, p.layer)) return false;
        for (const s of spots) {
            if ((s.x - p.x) ** 2 + (s.y - p.y) ** 2 < spacing2) return false;
        }
        for (const a of avoid) {
            if ((a.x - p.x) ** 2 + (a.y - p.y) ** 2 < clear2) return false;
        }
        return true;
    };
    const snap = (x: number, y: number, layer: Layer): MutablePoint | undefined => {
        const p = nav.nearestWalkable({ x, y, layer }, 2);
        return p === undefined ? undefined : { x: p.x, y: p.y, layer: p.layer };
    };
    const tryPlace = (make: () => MutablePoint | undefined, tries = 40): boolean => {
        for (let i = 0; i < tries; i++) {
            const p = make();
            if (p !== undefined && acceptable(p)) {
                spots.push(p);
                return true;
            }
        }
        return false;
    };

    const outsidePlaces = places.places.filter(p => p.layer === Layer.Ground && p.zombieWeight > 0);
    const insidePlaces = outsidePlaces.filter(p => p.role === undefined || largeRoles.has(p.role));
    const pick = <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)];
    const totalWeight = outsidePlaces.reduce((sum, p) => sum + p.zombieWeight, 0);
    /** A building to stand by, the larger weights more often. */
    const pickWeighted = (): Place => {
        let r = Math.random() * totalWeight;
        for (const p of outsidePlaces) {
            r -= p.zombieWeight;
            if (r < 0) return p;
        }
        return outsidePlaces[outsidePlaces.length - 1];
    };

    const nearBuilding = (): MutablePoint | undefined => {
        if (outsidePlaces.length === 0) return undefined;
        const place = pickWeighted();
        const { min, max } = place.building.spawnHitbox.toRectangle();
        const d = randomFloat(2, P.nearBuilding);
        // A point on a rectangle d units outside the building's footprint
        const w = max.x - min.x + 2 * d;
        const h = max.y - min.y + 2 * d;
        let t = Math.random() * 2 * (w + h);
        let x: number;
        let y: number;
        if (t < w) { x = min.x - d + t; y = min.y - d; } else if ((t -= w) < h) { x = max.x + d; y = min.y - d + t; } else if ((t -= h) < w) { x = max.x + d - t; y = max.y + d; } else { t -= w; x = min.x - d; y = max.y + d - t; }
        const p = snap(x, y, Layer.Ground);
        // Outside means outside every building
        return p !== undefined && places.placeAt(p.x, p.y, p.layer) === undefined ? p : undefined;
    };
    const onStreet = (): MutablePoint | undefined => {
        if (places.streets.length === 0) return nearBuilding();
        const street = pick(places.streets);
        const p = snap(randomFloat(street.min.x, street.max.x), randomFloat(street.min.y, street.max.y), Layer.Ground);
        return p !== undefined && places.placeAt(p.x, p.y, p.layer) === undefined ? p : undefined;
    };
    const inside = (): MutablePoint | undefined => insidePlaces.length === 0 ? undefined : places.pointInside(nav, pick(insidePlaces), 4);
    const anywhere = (): MutablePoint | undefined => {
        const { width, height } = places.game.map;
        return snap(randomFloat(0, width), randomFloat(0, height), Layer.Ground);
    };

    const bunker = places.bunker;
    const inBunker = bunker === undefined ? 0 : Math.min(P.bunker, count);
    for (let i = 0; i < inBunker && bunker !== undefined; i++) tryPlace(() => places.pointInside(nav, bunker, 4));

    const rest = count - spots.length;
    const nInside = Math.round(rest * P.insideShare);
    const nStreet = Math.round(rest * P.streetShare);
    for (let i = 0; i < nInside; i++) if (!tryPlace(inside)) tryPlace(nearBuilding);
    for (let i = 0; i < nStreet; i++) if (!tryPlace(onStreet)) tryPlace(nearBuilding);
    while (spots.length < count) {
        if (!tryPlace(nearBuilding) && !tryPlace(anywhere, 200)) break;
    }
    return spots;
}
