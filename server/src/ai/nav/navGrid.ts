import { GameConstants, Layer, ObjectCategory } from "@common/constants";
import { CircleHitbox, HitboxType, RectangleHitbox, type Hitbox } from "@common/utils/hitbox";
import { adjacentOrEquivLayer, adjacentOrEqualLayer } from "@common/utils/layer";
import { resolveStairInteraction } from "@common/utils/math";
import { FloorNames } from "@common/utils/terrain";
import { type Orientation } from "@common/typings";
import { type Vector } from "@common/utils/vector";
import { Tuning } from "../../data/tuning";
import { type Game } from "../../game";
import { type Building } from "../../objects/building";
import { type Obstacle } from "../../objects/obstacle";

/*
    The walkability grid.

    The map is cut into square cells of `Tuning.ai.pathCellSize` units. For every
    layer a player can stand on there is one byte per cell saying what is in the
    way of a player whose centre stands on the cell's centre:

    - nothing (walkable),
    - something solid (`Hard`): a wall, a tree, a locked door, the map edge,
    - a door that can be opened (`Door`): a closed one, or the leaf of an open one,
    - something that can be broken (`Break`): a crate, a barrel, a fence.

    A second byte holds what the ground is (`Water` slows a player) and whether the
    cell is outside the area a player on that layer can be in (`Outside`).

    "In the way" means exactly what `Player.update` collides with: obstacles and
    buildings that are `collidable`, on a layer that `adjacentOrEquivLayer`
    accepts for the player's layer, whose hitbox touches a circle of the player's
    radius (plus `Tuning.ai.pathClearance`). Stairs are not obstacles to walking:
    they change the walker's layer, which the third array records (`stairTo`), so
    the path search can follow a player from the street down into a bunker.

    Layers with stairs on them (the odd layers) only exist inside the stairs. A
    player leaving a stair sideways would stay on the stair layer, so those cells
    are `Outside` for the odd layers and the search never plans it.
*/

/** What blocks a cell; several can be set at once. */
export const enum Blocker {
    None = 0,
    Hard = 1,
    Door = 2,
    Break = 4
}

/** What the ground of a cell is. */
export const enum Ground {
    Dry = 0,
    Water = 1,
    Outside = 2,
    /**
     * A basement or upper-floor cell with no floor under it. Walkable (the engine
     * does not stop anyone there), but not a place to send someone: snapping and
     * random points avoid it.
     */
    Void = 4
}

/** `stairTo` value of a cell that no stair touches. */
export const NO_STAIR = 127;

export class LayerGrid {
    /** {@link Blocker} bits per cell. */
    readonly blockers: Uint8Array;
    /** {@link Ground} bits per cell. */
    readonly ground: Uint8Array;
    /** The layer a player on this layer ends up on when standing on the cell, or {@link NO_STAIR}. */
    readonly stairTo: Int8Array;
    /** The door behind each `Door` cell. */
    readonly doors = new Map<number, Obstacle>();
    /** The breakable obstacle behind each `Break` cell. */
    readonly breakables = new Map<number, Obstacle>();

    constructor(readonly layer: Layer, readonly index: number, cells: number) {
        this.blockers = new Uint8Array(cells);
        this.ground = new Uint8Array(cells);
        this.stairTo = new Int8Array(cells).fill(NO_STAIR);
    }
}

/** How an obstacle counts for walking. */
export function obstacleBlocker(obstacle: Obstacle): Blocker {
    const def = obstacle.definition;
    if (obstacle.door !== undefined) {
        const door = obstacle.door;
        // An open leaf in the way can be swung shut and opened again the other way, so
        // it counts as a door too.
        if (
            door.locked
            || (def as { automatic?: boolean }).automatic
            || def.interactOnlyFromSide !== undefined
        ) return Blocker.Hard;
        return Blocker.Door;
    }
    if (
        !def.indestructible
        && !def.impenetrable
        && !def.isWall
        && def.material !== "tree"
        && obstacle.maxHealth <= Tuning.ai.breakableMaxHealth
    ) return Blocker.Break;
    return Blocker.Hard;
}

/** A rectangle of cells, inclusive. */
export interface CellRect { readonly x0: number, readonly y0: number, readonly x1: number, readonly y1: number }

export class NavGrid {
    readonly cellSize: number;
    readonly width: number;
    readonly height: number;
    readonly cells: number;
    /** Body radius used to judge cells, with the clearance added. */
    readonly bodyRadius: number;
    /** The player's own radius. */
    readonly playerRadius = GameConstants.player.radius;

    /** Grids in search order; `layerIndex` maps a layer to its position here. */
    readonly layers: LayerGrid[] = [];
    private readonly _layerIndex = new Map<Layer, number>();

    /** Every stair on the map. */
    readonly stairs: Obstacle[] = [];

    /** Cell rectangle each obstacle was last drawn into, so a change can clear it. */
    private readonly _drawn = new Map<number, CellRect>();

    private readonly _probe = new CircleHitbox(0);

    constructor(readonly game: Game) {
        const cs = this.cellSize = Tuning.ai.pathCellSize;
        this.width = Math.ceil(game.map.width / cs);
        this.height = Math.ceil(game.map.height / cs);
        this.cells = this.width * this.height;
        this.bodyRadius = this.playerRadius + Tuning.ai.pathClearance;

        const obstacles = game.grid.pool.getCategory(ObjectCategory.Obstacle);
        const buildings = game.grid.pool.getCategory(ObjectCategory.Building);

        // Which layers exist
        const present = new Set<Layer>([Layer.Ground]);
        for (const obstacle of obstacles) {
            if (obstacle.definition.isStair) {
                this.stairs.push(obstacle);
                present.add(obstacle.layer);
                present.add(obstacle.layer - 1);
                present.add(obstacle.layer + 1);
            } else if (obstacle.layer % 2 === 0) {
                present.add(obstacle.layer);
            }
        }
        for (const building of buildings) {
            if (building.layer % 2 === 0) present.add(building.layer);
        }

        for (const layer of [...present].sort((a, b) => a - b)) {
            if (layer < Layer.Basement || layer > Layer.Upstairs) continue;
            // An odd layer is only useful where a stair is
            if (layer % 2 !== 0 && !this.stairs.some(s => s.layer === layer)) continue;
            this._layerIndex.set(layer, this.layers.length);
            this.layers.push(new LayerGrid(layer, this.layers.length, this.cells));
        }

        this._buildGround();
        this._buildStairs();

        for (const building of buildings) this._drawObject(building, undefined);
        for (const obstacle of obstacles) {
            if (!obstacle.definition.isStair) this._drawObject(obstacle, undefined);
        }
    }

    layerIndex(layer: Layer): number | undefined {
        return this._layerIndex.get(layer);
    }

    gridFor(layer: Layer): LayerGrid | undefined {
        const i = this._layerIndex.get(layer);
        return i === undefined ? undefined : this.layers[i];
    }

    cellX(x: number): number {
        const c = Math.floor(x / this.cellSize);
        return c < 0 ? 0 : c >= this.width ? this.width - 1 : c;
    }

    cellY(y: number): number {
        const c = Math.floor(y / this.cellSize);
        return c < 0 ? 0 : c >= this.height ? this.height - 1 : c;
    }

    cellOf(x: number, y: number): number {
        return this.cellY(y) * this.width + this.cellX(x);
    }

    centerX(cell: number): number {
        return (cell % this.width + 0.5) * this.cellSize;
    }

    centerY(cell: number): number {
        return (Math.floor(cell / this.width) + 0.5) * this.cellSize;
    }

    /** Whether a player could stand on the cell (doors and breakables count as passable only when allowed). */
    passable(grid: LayerGrid, cell: number, allowDoors: boolean, allowBreaking: boolean): boolean {
        if (grid.ground[cell] & Ground.Outside) return false;
        const b = grid.blockers[cell];
        if (b === Blocker.None) return true;
        if (b & Blocker.Hard) return false;
        if ((b & Blocker.Door) && !allowDoors) return false;
        if ((b & Blocker.Break) && !allowBreaking) return false;
        return true;
    }

    /** Whether the cell is plainly free: no blocker at all and inside the layer. */
    free(grid: LayerGrid, cell: number): boolean {
        return grid.blockers[cell] === Blocker.None && (grid.ground[cell] & Ground.Outside) === 0;
    }

    /**
     * Redraws everything in the cells an obstacle covers, after it was destroyed,
     * damaged (it shrinks), opened or closed, or newly placed. Only the cells under
     * the obstacle's old and new hitboxes are touched.
     */
    obstacleChanged(obstacle: Obstacle): CellRect | undefined {
        if (obstacle.definition.isStair) return undefined;

        let rect = this._cellRect(this._boundsOf(obstacle));
        const old = this._drawn.get(obstacle.id);
        if (old) rect = union(rect, old);
        if (obstacle.door) {
            rect = union(rect, this._cellRect(obstacle.door.closedHitbox.toRectangle()));
            rect = union(rect, this._cellRect(obstacle.door.openHitbox.toRectangle()));
            if (obstacle.door.openAltHitbox) rect = union(rect, this._cellRect(obstacle.door.openAltHitbox.toRectangle()));
        }
        this.redrawCells(rect);
        return rect;
    }

    /** Clears the cells in the rectangle and draws every object touching it again. */
    redrawCells(rect: CellRect): void {
        const { width } = this;
        for (const grid of this.layers) {
            for (let y = rect.y0; y <= rect.y1; y++) {
                for (let x = rect.x0; x <= rect.x1; x++) {
                    const c = y * width + x;
                    if (grid.blockers[c] !== Blocker.None) {
                        grid.blockers[c] = Blocker.None;
                        grid.doors.delete(c);
                        grid.breakables.delete(c);
                    }
                }
            }
        }

        const cs = this.cellSize;
        const query = new RectangleHitbox(
            { x: rect.x0 * cs - this.bodyRadius, y: rect.y0 * cs - this.bodyRadius },
            { x: (rect.x1 + 1) * cs + this.bodyRadius, y: (rect.y1 + 1) * cs + this.bodyRadius }
        );
        for (const object of this.game.grid.intersectsHitbox(query)) {
            if (object.isBuilding || (object.isObstacle && !object.definition.isStair)) {
                this._drawObject(object, rect);
            }
        }
    }

    private _boundsOf(object: Obstacle | Building): RectangleHitbox {
        return (object.hitbox ?? object.spawnHitbox).toRectangle();
    }

    private _cellRect(r: RectangleHitbox): CellRect {
        const m = this.bodyRadius;
        return {
            x0: this.cellX(r.min.x - m),
            y0: this.cellY(r.min.y - m),
            x1: this.cellX(r.max.x + m),
            y1: this.cellY(r.max.y + m)
        };
    }

    /** Draws one obstacle or building into every layer it blocks, limited to `clip` if given. */
    private _drawObject(object: Obstacle | Building, clip: CellRect | undefined): void {
        const hitbox = object.hitbox;
        if (!object.collidable || hitbox === undefined) {
            if (object.isObstacle) this._drawn.delete(object.id);
            return;
        }

        const blocker = object.isObstacle ? obstacleBlocker(object) : Blocker.Hard;
        let drawnRect: CellRect | undefined;

        for (const grid of this.layers) {
            if (!adjacentOrEquivLayer(object, grid.layer)) continue;
            const r = this._drawHitbox(grid, hitbox, blocker, object.isObstacle ? object : undefined, clip);
            if (r) drawnRect = drawnRect ? union(drawnRect, r) : r;
        }

        if (object.isObstacle && drawnRect !== undefined) {
            this._drawn.set(object.id, this._cellRect(hitbox.toRectangle()));
        }
    }

    private _drawHitbox(
        grid: LayerGrid,
        hitbox: Hitbox,
        blocker: Blocker,
        source: Obstacle | undefined,
        clip: CellRect | undefined
    ): CellRect | undefined {
        if (hitbox.type === HitboxType.Group) {
            let out: CellRect | undefined;
            for (const child of hitbox.hitboxes) {
                const r = this._drawHitbox(grid, child, blocker, source, clip);
                if (r) out = out ? union(out, r) : r;
            }
            return out;
        }

        let rect = this._cellRect(hitbox.toRectangle());
        if (clip) {
            rect = {
                x0: Math.max(rect.x0, clip.x0),
                y0: Math.max(rect.y0, clip.y0),
                x1: Math.min(rect.x1, clip.x1),
                y1: Math.min(rect.y1, clip.y1)
            };
            if (rect.x0 > rect.x1 || rect.y0 > rect.y1) return undefined;
        }

        const { width, cellSize: cs } = this;
        const probe = this._probe;
        probe.radius = this.bodyRadius;
        const blockers = grid.blockers;

        for (let y = rect.y0; y <= rect.y1; y++) {
            const cy = (y + 0.5) * cs;
            for (let x = rect.x0; x <= rect.x1; x++) {
                const c = y * width + x;
                probe.position.x = (x + 0.5) * cs;
                probe.position.y = cy;
                if (!probe.collidesWith(hitbox)) continue;
                blockers[c] |= blocker;
                if (source !== undefined) {
                    if (blocker === Blocker.Door) grid.doors.set(c, source);
                    else if (blocker === Blocker.Break) grid.breakables.set(c, source);
                }
            }
        }
        return rect;
    }

    /**
     * Water and the map's edge, from the terrain. Done once. Asking the terrain about
     * every cell is slow (two polygon tests each), so the ocean comes from a scanline
     * fill of the beach outline, and `getFloor` itself is asked only where a river or
     * a building floor could change the answer.
     */
    private _buildGround(): void {
        const { width, height, cells, cellSize: cs, playerRadius: r } = this;
        const mapW = this.game.map.width;
        const mapH = this.game.map.height;
        const terrain = this.game.map.terrain;
        const pos = { x: 0, y: 0 };

        // Building floors win over everything, the first one added where they overlap
        // (as in `getFloor`): 0 none, 1 dry, 2 water, per layer
        const floorOf = new Map<number, Uint8Array>();
        for (const [hitbox, { layer, floorType }] of terrain.floors) {
            let arr = floorOf.get(layer);
            if (arr === undefined) floorOf.set(layer, arr = new Uint8Array(cells));
            const rect = hitbox.toRectangle();
            const x0 = this.cellX(rect.min.x), x1 = this.cellX(rect.max.x);
            const y0 = this.cellY(rect.min.y), y1 = this.cellY(rect.max.y);
            const value = floorType === FloorNames.Water ? 2 : 1;
            for (let y = y0; y <= y1; y++) {
                pos.y = (y + 0.5) * cs;
                for (let x = x0; x <= x1; x++) {
                    const c = y * width + x;
                    if (arr[c] !== 0) continue;
                    pos.x = (x + 0.5) * cs;
                    if (hitbox.isPointInside(pos)) arr[c] = value;
                }
            }
        }

        // Land is inside the beach outline; inside it, river water is water
        const inside = new Uint8Array(cells);
        this._fillPolygon(terrain.beachHitbox.points, inside, 1);
        for (const river of terrain.rivers) {
            if (river.waterHitbox) this._fillPolygon(river.waterHitbox.points, inside, 2, inside);
        }

        for (const grid of this.layers) {
            const ground = grid.ground;
            const odd = grid.layer % 2 !== 0;
            const ground0 = grid.layer === Layer.Ground;
            const floors = floorOf.get(grid.layer);
            for (let y = 0; y < height; y++) {
                pos.y = (y + 0.5) * cs;
                for (let x = 0; x < width; x++) {
                    const c = y * width + x;
                    pos.x = (x + 0.5) * cs;
                    if (odd || pos.x < r || pos.y < r || pos.x > mapW - r || pos.y > mapH - r) {
                        ground[c] = Ground.Outside;
                        continue;
                    }
                    const floor = floors?.[c] ?? 0;
                    if (floor !== 0) {
                        if (floor === 2) ground[c] = Ground.Water;
                    } else if (!ground0) {
                        ground[c] = Ground.Void;
                    } else if (inside[c] !== 1) {
                        ground[c] = Ground.Water; // the ocean, or a river
                    }
                }
            }
        }
    }

    /**
     * Even-odd scanline fill of a polygon at cell centres: sets `value` in `out`
     * (only where `within` is non-zero, if given).
     */
    private _fillPolygon(points: readonly Vector[], out: Uint8Array, value: number, within?: Uint8Array): void {
        const { width, height, cellSize: cs } = this;
        let minY = Infinity, maxY = -Infinity;
        for (const p of points) {
            if (p.y < minY) minY = p.y;
            if (p.y > maxY) maxY = p.y;
        }
        const crossings: number[] = [];
        const yStart = Math.max(0, Math.floor(minY / cs - 0.5));
        const yEnd = Math.min(height - 1, Math.ceil(maxY / cs));
        for (let y = yStart; y <= yEnd; y++) {
            const cy = (y + 0.5) * cs;
            crossings.length = 0;
            for (let i = 0, n = points.length; i < n; i++) {
                const a = points[i];
                const b = points[(i + 1) % n];
                if ((a.y <= cy) !== (b.y <= cy)) {
                    crossings.push(a.x + (cy - a.y) / (b.y - a.y) * (b.x - a.x));
                }
            }
            crossings.sort((p, q) => p - q);
            for (let k = 0; k + 1 < crossings.length; k += 2) {
                const x0 = Math.max(0, Math.ceil(crossings[k] / cs - 0.5));
                const x1 = Math.min(width - 1, Math.floor(crossings[k + 1] / cs - 0.5));
                for (let x = x0; x <= x1; x++) {
                    const c = y * width + x;
                    if (within === undefined || within[c] !== 0) out[c] = value;
                }
            }
        }
    }

    /**
     * For each stair, the layer a player standing on each cell it touches is put on,
     * computed with the engine's own `resolveStairInteraction`.
     */
    private _buildStairs(): void {
        const { width, cellSize: cs } = this;
        const probe = new CircleHitbox(this.playerRadius);

        for (const stair of this.stairs) {
            if (stair.hitbox.type !== HitboxType.Rect) continue;
            const stairHitbox = stair.hitbox;
            const rect = this._cellRect(stairHitbox);
            const own = this.gridFor(stair.layer);

            for (let y = rect.y0; y <= rect.y1; y++) {
                for (let x = rect.x0; x <= rect.x1; x++) {
                    const c = y * width + x;
                    probe.position.x = (x + 0.5) * cs;
                    probe.position.y = (y + 0.5) * cs;
                    if (!probe.collidesWith(stairHitbox)) continue;

                    const to = resolveStairInteraction(
                        stair.definition,
                        stair.rotation as Orientation,
                        stairHitbox,
                        stair.layer,
                        probe.position
                    );
                    for (const grid of this.layers) {
                        if (!adjacentOrEqualLayer(stair.layer, grid.layer)) continue;
                        grid.stairTo[c] = to;
                    }
                    // The stair layer exists on the stair itself
                    if (own) {
                        own.ground[c] = this.gridFor(Layer.Ground)?.ground[c] === Ground.Water ? Ground.Water : Ground.Dry;
                    }
                }
            }
        }
    }

    /**
     * Bytes held by the grid (not counting the search's scratch arrays). The door
     * and breakable maps are estimated at 80 bytes an entry, about what a `Map`
     * entry costs in the engines this runs on.
     */
    get memoryBytes(): number {
        let entries = 0;
        for (const grid of this.layers) entries += grid.doors.size + grid.breakables.size;
        return this.layers.length * this.cells * 3 + entries * 80;
    }
}

function union(a: CellRect, b: CellRect): CellRect {
    return {
        x0: Math.min(a.x0, b.x0),
        y0: Math.min(a.y0, b.y0),
        x1: Math.max(a.x1, b.x1),
        y1: Math.max(a.y1, b.y1)
    };
}
