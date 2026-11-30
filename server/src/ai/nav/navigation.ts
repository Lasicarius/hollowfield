import { type Layer } from "@common/constants";
import { RectangleHitbox } from "@common/utils/hitbox";
import { Tuning } from "../../data/tuning";
import { type Game } from "../../game";
import { type Obstacle } from "../../objects/obstacle";
import { GamePlugin } from "../../pluginManager";
import { Components } from "./components";
import { segmentHitsHitbox } from "./geometry";
import { hasLineOfSight } from "./lineOfSight";
import { Blocker, Ground, NavGrid, NO_STAIR, obstacleBlocker, type LayerGrid } from "./navGrid";
import { PathSearch, type SearchOptions } from "./pathSearch";

/*
    Path finding, walking checks and line of sight for computer-controlled players.

    One `Navigation` per game, built once the map exists (after `game_created`):

        const nav = new Navigation(game);       // builds the grids, about 0.1 s for a 1024 map
        const path = nav.findPath(from, to);    // or let a PathFollower do it

    Costs, so a brain can budget:
    - `findPath`: a short path (a house, a street) takes well under a millisecond,
      a path across a big map a few. At most `Tuning.ai.pathsPerTick` per tick are
      meant to be run; `planBudgetLeft()` says whether this tick still has one.
      `PathFollower` respects that budget by itself.
    - `canWalkStraight`: a few microseconds per 10 units of distance.
    - `hasLineOfSight`: a few microseconds; meant for a handful of candidates per decision.
    - `nearestWalkable`, `randomWalkableNear`: cheap for small radii (tens of cells).

    Everything here is in game units and uses the engine's own layers: a point is
    `{ x, y, layer }`. Stairs are handled inside paths; a path's points carry the
    layer the walker is on at each point.

    The grid follows the map as it changes: by default this subscribes to the
    obstacle events (destroyed, damaged, opened or closed, newly placed) and
    redraws only the cells under the obstacle. Pass `{ subscribe: false }` to call
    `obstacleChanged` yourself instead.
*/

export interface NavPoint {
    readonly x: number
    readonly y: number
    readonly layer: Layer
}

export interface NavPath {
    /** Corner points from the start to the goal, each with the layer the walker is on there. */
    readonly points: readonly NavPoint[]
    /** The goal actually used (moved out of a wall or crate if it was in one). */
    readonly goal: NavPoint
    /** Closed doors the path goes through, in order. */
    readonly doors: readonly Obstacle[]
    /** Breakable obstacles the path goes through, in order (only with `breaking: true`). */
    readonly breakables: readonly Obstacle[]
    /** Length in units. */
    readonly length: number
}

export interface PathOptions {
    /** Plan through closed doors that can be opened. Default true. */
    readonly doors?: boolean
    /** Plan through breakable obstacles (crates, barrels, fences) when that is much shorter. Default false. */
    readonly breaking?: boolean
}

export interface NavigationOptions {
    /** Listen to obstacle events and keep the grid up to date. Default true. */
    readonly subscribe?: boolean
}

export class Navigation {
    readonly grid: NavGrid;
    readonly search: PathSearch;
    /** Reachability without breaking anything, and with breaking. */
    readonly components: Components;
    readonly componentsBreaking: Components;

    /** Milliseconds it took to build the grid. */
    readonly buildTime: number;

    private readonly _unreachable = new Map<string, number>();
    private _budgetTick = -1;
    private _budgetUsed = 0;

    constructor(readonly game: Game, options: NavigationOptions = {}) {
        const start = performance.now();
        this.grid = new NavGrid(game);
        this.search = new PathSearch(this.grid);
        this.components = new Components(this.grid, false);
        this.componentsBreaking = new Components(this.grid, true);
        this.buildTime = performance.now() - start;

        if (options.subscribe ?? true) {
            const nav = this;
            game.pluginManager.loadPlugin(class NavigationUpdates extends GamePlugin {
                protected initListeners(): void {
                    this.on("obstacle_did_destroy", ({ obstacle }) => nav.obstacleChanged(obstacle));
                    this.on("obstacle_did_damage", ({ obstacle }) => nav.obstacleChanged(obstacle));
                    this.on("obstacle_did_interact", ({ obstacle }) => nav.obstacleChanged(obstacle));
                    this.on("obstacle_did_generate", obstacle => nav.obstacleChanged(obstacle));
                }
            });
        }
    }

    /** Bytes held by the grid and the search's scratch arrays. */
    get memoryBytes(): number {
        return this.grid.memoryBytes + this.search.memoryBytes + this.components.memoryBytes + this.componentsBreaking.memoryBytes;
    }

    /**
     * Tell the grid an obstacle changed: destroyed, damaged, opened or closed, or
     * newly placed. Cheap: only the cells under the obstacle are redrawn. Called by
     * itself unless the navigation was built with `{ subscribe: false }`.
     */
    obstacleChanged(obstacle: Obstacle): void {
        const rect = this.grid.obstacleChanged(obstacle);
        if (rect) this._updateComponents(rect.x0, rect.y0, rect.x1, rect.y1);
        this._unreachable.clear();

        // A door with an opening delay moves its hitbox later; redraw again then
        const delay = obstacle.definition.isDoor ? obstacle.definition.interactionDelay : undefined;
        if (delay) {
            this.game.addTimeout(() => {
                const later = this.grid.obstacleChanged(obstacle);
                if (later) this._updateComponents(later.x0, later.y0, later.x1, later.y1);
            }, delay + 1);
        }
    }

    private _updateComponents(x0: number, y0: number, x1: number, y1: number): void {
        this.components.update(x0, y0, x1, y1);
        this.componentsBreaking.update(x0, y0, x1, y1);
    }

    /** Whether this tick still has room for a path search (`Tuning.ai.pathsPerTick`). */
    planBudgetLeft(): boolean {
        if (this._budgetTick !== this.game.now) return true;
        return this._budgetUsed < Tuning.ai.pathsPerTick;
    }

    private _spendBudget(): void {
        if (this._budgetTick !== this.game.now) {
            this._budgetTick = this.game.now;
            this._budgetUsed = 0;
        }
        this._budgetUsed++;
    }

    /**
     * A path from one point to another, or `undefined` when there is none (or it
     * would take more than `Tuning.ai.pathMaxExpansions` cells to find). A goal in a
     * wall or a crate is moved to the nearest walkable point within
     * `Tuning.ai.goalSnapRadius`. A "no path" answer is remembered for
     * `Tuning.ai.unreachableMemory` seconds, so asking again is free.
     */
    findPath(from: NavPoint, to: NavPoint, options: PathOptions = {}): NavPath | undefined {
        this._spendBudget();
        const grid = this.grid;
        const allowDoors = options.doors ?? true;
        const allowBreaking = options.breaking ?? false;

        const start = this._snap(from, Math.max(4, grid.cellSize * 2), false);
        const goal = this.nearestWalkable(to);
        if (start === undefined || goal === undefined) return undefined;

        const startGrid = grid.gridFor(start.layer);
        const goalGrid = grid.gridFor(goal.layer);
        if (startGrid === undefined || goalGrid === undefined) return undefined;

        const startCell = grid.cellOf(start.x, start.y);
        const goalCell = grid.cellOf(goal.x, goal.y);
        const startNode = startGrid.index * grid.cells + startCell;
        const goalNode = goalGrid.index * grid.cells + goalCell;

        const key = `${goalNode}:${startGrid.index}:${grid.cellX(start.x) >> 3}:${grid.cellY(start.y) >> 3}:${+allowDoors}${+allowBreaking}`;
        const until = this._unreachable.get(key);
        if (until !== undefined) {
            if (until > this.game.now) return undefined;
            this._unreachable.delete(key);
        }

        const searchOptions: SearchOptions = { doors: allowDoors, breaking: allowBreaking };
        const result = !(allowBreaking ? this.componentsBreaking : this.components).connected(startNode, goalNode)
            ? { found: false as const, exhausted: true, expanded: 0 }
            : startNode === goalNode
            ? { found: true as const, nodes: [startNode], expanded: 0 }
            : this.search.search(startNode, goalNode, searchOptions);

        if (!result.found) {
            if (this._unreachable.size > 2000) this._unreachable.clear();
            this._unreachable.set(key, this.game.now + Tuning.ai.unreachableMemory * 1000);
            return undefined;
        }

        return this._buildPath(result.nodes, from, goal);
    }

    /**
     * Whether a player could walk in a straight line from one point to the other
     * on the same layer without touching anything solid, a closed door, a
     * breakable obstacle or a stair. Water is allowed.
     */
    canWalkStraight(from: NavPoint, to: NavPoint): boolean {
        if (from.layer !== to.layer) return false;
        const layer = this.grid.gridFor(from.layer);
        if (layer === undefined) return false;
        return this._gridRay(layer, from.x, from.y, to.x, to.y, false, false, true)
            && this.bodyClear(from.x, from.y, to.x, to.y, from.layer, this.grid.playerRadius);
    }

    /** Whether `b` can be seen from `a`. See `lineOfSight.ts` for the rules. */
    hasLineOfSight(a: NavPoint, b: NavPoint): boolean {
        return hasLineOfSight(this.game, a.x, a.y, a.layer, b.x, b.y, b.layer);
    }

    /**
     * The point itself if a player fits there, otherwise the centre of the nearest
     * free cell on the same layer within `maxDistance` (default
     * `Tuning.ai.goalSnapRadius`), or `undefined`.
     */
    nearestWalkable(p: NavPoint, maxDistance = Tuning.ai.goalSnapRadius): NavPoint | undefined {
        return this._snap(p, maxDistance);
    }

    /**
     * A random walkable point that can be reached on foot from `p` within `radius`
     * units without changing layer or opening a door. For wandering and spawning.
     */
    randomWalkableNear(p: NavPoint, radius: number): NavPoint | undefined {
        const grid = this.grid;
        const layer = grid.gridFor(p.layer);
        const start = this._snap(p, Tuning.ai.goalSnapRadius);
        if (layer === undefined || start === undefined) return undefined;

        const { width, height } = grid;
        const startCell = grid.cellOf(start.x, start.y);
        const sx = startCell % width;
        const sy = (startCell - sx) / width;
        const reach = Math.ceil(radius / grid.cellSize);
        const reach2 = reach * reach;

        const seen = new Set<number>([startCell]);
        const queue = [startCell];
        let pick = startCell;
        let count = 0;
        for (const c of queue) { // grows while it is walked
            if (grid.free(layer, c) && layer.stairTo[c] === NO_STAIR && (layer.ground[c] & Ground.Void) === 0) {
                // reservoir sampling: every reachable cell equally likely
                if (Math.random() * ++count < 1) pick = c;
            }
            const x = c % width;
            const y = (c - x) / width;
            for (let d = 0; d < 4; d++) {
                const nx = x + (d === 0 ? 1 : d === 1 ? -1 : 0);
                const ny = y + (d === 2 ? 1 : d === 3 ? -1 : 0);
                if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
                const ddx = nx - sx;
                const ddy = ny - sy;
                if (ddx * ddx + ddy * ddy > reach2) continue;
                const nc = ny * width + nx;
                if (seen.has(nc) || !grid.free(layer, nc)) continue;
                seen.add(nc);
                queue.push(nc);
            }
        }

        if (count === 0) return undefined;
        return { x: grid.centerX(pick), y: grid.centerY(pick), layer: p.layer };
    }

    /**
     * Whether a body of `radius` moving from a to b on `layer` touches nothing solid,
     * tested exactly against the real hitboxes. Doors, breakable obstacles and
     * stairs are ignored (the grid takes care of those).
     */
    bodyClear(ax: number, ay: number, bx: number, by: number, layer: Layer, radius: number): boolean {
        const query = new RectangleHitbox(
            { x: Math.min(ax, bx) - radius, y: Math.min(ay, by) - radius },
            { x: Math.max(ax, bx) + radius, y: Math.max(ay, by) + radius }
        );
        for (const object of this.game.grid.intersectsHitbox(query, layer)) {
            if (!object.isObstacle && !object.isBuilding) continue;
            if (!object.collidable || object.hitbox === undefined) continue;
            if (object.isObstacle && (object.definition.isStair || obstacleBlocker(object) !== Blocker.Hard)) continue;
            if (segmentHitsHitbox(ax, ay, bx, by, radius, object.hitbox)) return false;
        }
        return true;
    }

    /** Snaps a point to where a player fits, searching outwards up to `maxDistance` (avoiding floorless cells unless told not to). */
    private _snap(p: NavPoint, maxDistance: number, avoidVoid = true): NavPoint | undefined {
        const voidMask = avoidVoid ? Ground.Void : 0;
        const grid = this.grid;
        const layer = grid.gridFor(p.layer);
        if (layer === undefined) return undefined;

        const cell = grid.cellOf(p.x, p.y);
        if (grid.free(layer, cell) && (layer.ground[cell] & voidMask) === 0 && this.bodyClear(p.x, p.y, p.x, p.y, p.layer, grid.playerRadius)) {
            return { x: p.x, y: p.y, layer: p.layer };
        }

        const { width, height, cellSize: cs } = grid;
        const cx = cell % width;
        const cy = (cell - cx) / width;
        const rings = Math.ceil(maxDistance / cs);
        const max2 = maxDistance * maxDistance;

        let best = -1;
        let bestD = Infinity;
        for (let ring = 0; ring <= rings; ring++) {
            for (let y = cy - ring; y <= cy + ring; y++) {
                if (y < 0 || y >= height) continue;
                const edge = y === cy - ring || y === cy + ring;
                for (let x = cx - ring; x <= cx + ring; x += edge ? 1 : 2 * ring) {
                    if (x < 0 || x >= width) continue;
                    const c = y * width + x;
                    if (!grid.free(layer, c) || (layer.ground[c] & voidMask)) continue;
                    const st = layer.stairTo[c];
                    if (st !== NO_STAIR && st !== layer.layer) continue;
                    const dx = (x + 0.5) * cs - p.x;
                    const dy = (y + 0.5) * cs - p.y;
                    const d = dx * dx + dy * dy;
                    if (d < bestD && d <= max2) {
                        bestD = d;
                        best = c;
                    }
                    if (ring === 0) break;
                }
            }
            // A cell in a later ring can be closer only by less than one cell; one more ring settles it
            if (best !== -1 && ring > 0 && Math.sqrt(bestD) < (ring - 1) * cs) break;
        }

        if (best === -1) return undefined;
        return { x: grid.centerX(best), y: grid.centerY(best), layer: p.layer };
    }

    /**
     * Walks the cells under the line a-b on one layer. Fails on anything solid, on
     * cells outside the layer, on stairs that would change the layer, and on doors,
     * breakables or water unless allowed.
     */
    private _gridRay(
        layer: LayerGrid,
        ax: number, ay: number, bx: number, by: number,
        doors: boolean, breaking: boolean, water: boolean
    ): boolean {
        const grid = this.grid;
        const { width, cellSize: cs } = grid;
        const own = layer.layer;

        const ok = (x: number, y: number): boolean => {
            const c = y * width + x;
            const ground = layer.ground[c];
            if (ground & Ground.Outside) return false;
            if (!water && (ground & Ground.Water)) return false;
            const b = layer.blockers[c];
            if (b !== Blocker.None) {
                if (b & Blocker.Hard) return false;
                if ((b & Blocker.Door) && !doors) return false;
                if ((b & Blocker.Break) && !breaking) return false;
            }
            const st = layer.stairTo[c];
            return st === NO_STAIR || st === own;
        };

        let x = grid.cellX(ax);
        let y = grid.cellY(ay);
        const ex = grid.cellX(bx);
        const ey = grid.cellY(by);
        if (!ok(x, y)) return false;

        const dx = bx - ax;
        const dy = by - ay;
        const stepX = dx > 0 ? 1 : -1;
        const stepY = dy > 0 ? 1 : -1;
        const tDeltaX = dx !== 0 ? Math.abs(cs / dx) : Infinity;
        const tDeltaY = dy !== 0 ? Math.abs(cs / dy) : Infinity;
        let tMaxX = dx !== 0 ? (((dx > 0 ? x + 1 : x) * cs) - ax) / dx : Infinity;
        let tMaxY = dy !== 0 ? (((dy > 0 ? y + 1 : y) * cs) - ay) / dy : Infinity;

        for (let guard = 0; guard < 100000 && (x !== ex || y !== ey); guard++) {
            if (Math.abs(tMaxX - tMaxY) < 1e-9) {
                // through a corner: both side cells must be fine
                if (!ok(x + stepX, y) || !ok(x, y + stepY)) return false;
                x += stepX;
                y += stepY;
                tMaxX += tDeltaX;
                tMaxY += tDeltaY;
            } else if (tMaxX < tMaxY) {
                x += stepX;
                tMaxX += tDeltaX;
            } else {
                y += stepY;
                tMaxY += tDeltaY;
            }
            if (tMaxX > 1 + tDeltaX && tMaxY > 1 + tDeltaY) break;
            if (!ok(x, y)) return false;
        }
        return true;
    }

    /** Turns the searched cells into a few straight legs. */
    private _buildPath(nodes: number[], from: NavPoint, goal: NavPoint): NavPath {
        const grid = this.grid;
        const { cells, layers } = grid;
        const n = nodes.length;

        const px = new Float64Array(n);
        const py = new Float64Array(n);
        const li = new Int32Array(n);
        // running counts of water, door and breakable cells, for "may this shortcut cross X"
        const water = new Int32Array(n + 1);
        const door = new Int32Array(n + 1);
        const brk = new Int32Array(n + 1);

        const doors: Obstacle[] = [];
        const breakables: Obstacle[] = [];

        for (let i = 0; i < n; i++) {
            const node = nodes[i];
            const l = Math.floor(node / cells);
            const c = node - l * cells;
            li[i] = l;
            px[i] = grid.centerX(c);
            py[i] = grid.centerY(c);
            const layer = layers[l];
            const b = layer.blockers[c];
            water[i + 1] = water[i] + ((layer.ground[c] & Ground.Water) ? 1 : 0);
            door[i + 1] = door[i] + ((b & Blocker.Door) ? 1 : 0);
            brk[i + 1] = brk[i] + ((b & Blocker.Break) ? 1 : 0);
            if (b & Blocker.Door) {
                const d = layer.doors.get(c);
                if (d && !doors.includes(d)) doors.push(d);
            }
            if (b & Blocker.Break) {
                const o = layer.breakables.get(c);
                if (o && !breakables.includes(o)) breakables.push(o);
            }
        }
        // the real start and goal instead of their cell centres
        px[0] = from.x;
        py[0] = from.y;
        if (n > 1) {
            px[n - 1] = goal.x;
            py[n - 1] = goal.y;
        }

        const radius = grid.playerRadius;
        const keep: number[] = [];

        const rayOk = (a: number, b: number): boolean => {
            const layer = layers[li[a]];
            return this._gridRay(
                layer, px[a], py[a], px[b], py[b],
                door[b + 1] - door[a] > 0,
                brk[b + 1] - brk[a] > 0,
                water[b + 1] - water[a] > 0
            );
        };

        // legs that pass the grid test but would still brush a corner are split on the cell path
        const exactSplit = (a: number, b: number, out: number[]): void => {
            if (b - a > 1 && !this.bodyClear(px[a], py[a], px[b], py[b], layers[li[a]].layer, radius)) {
                const mid = (a + b) >> 1;
                exactSplit(a, mid, out);
                out.push(mid);
                exactSplit(mid, b, out);
            }
        };

        let runStart = 0;
        while (runStart < n) {
            let runEnd = runStart;
            while (runEnd + 1 < n && li[runEnd + 1] === li[runStart]) runEnd++;

            let anchor = runStart;
            keep.push(anchor);
            while (anchor < runEnd) {
                let best = anchor + 1;
                if (rayOk(anchor, runEnd)) {
                    best = runEnd;
                } else {
                    for (let j = anchor + 2; j < runEnd; j++) {
                        if (rayOk(anchor, j)) best = j;
                        else break;
                    }
                }
                exactSplit(anchor, best, keep);
                keep.push(best);
                anchor = best;
            }
            runStart = runEnd + 1;
        }

        const points: NavPoint[] = [];
        let length = 0;
        for (let k = 0; k < keep.length; k++) {
            const i = keep[k];
            if (k > 0 && keep[k - 1] === i) continue;
            const point = { x: px[i], y: py[i], layer: layers[li[i]].layer };
            const prev = points[points.length - 1];
            if (prev !== undefined) length += Math.hypot(point.x - prev.x, point.y - prev.y);
            points.push(point);
        }
        if (points.length === 1) {
            points.push(goal);
            length = Math.hypot(goal.x - from.x, goal.y - from.y);
        }

        return { points, goal, doors, breakables, length };
    }
}

export { Blocker, Ground, NO_STAIR } from "./navGrid";
