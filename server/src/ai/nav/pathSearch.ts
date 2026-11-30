import { Tuning } from "../../data/tuning";
import { Blocker, Ground, NO_STAIR, type NavGrid } from "./navGrid";

/*
    A* over the walkability grid, across layers.

    A node is one cell on one layer: `layerIndex * cells + cell`. A step goes to
    one of the eight neighbouring cells; a diagonal step needs both cells beside it
    to be passable, so a path never cuts a corner. Stepping onto a cell a stair
    touches moves the walker to the layer the stair would put them on (the grid's
    `stairTo`), exactly as `Player.update` does.

    Costs are in units of distance: a step costs its length, times `waterCost` in
    water, plus `doorCost` for a cell under a door and `breakableCost` for a
    cell under a breakable obstacle (only when breaking is allowed).

    The scratch arrays are allocated once per grid (5 bytes per node) and only the
    nodes a search touched are reset afterwards, so a short search is cheap however
    big the map is.
*/

export interface SearchOptions {
    /** Plan through closed doors (they will be opened). Default true. */
    readonly doors?: boolean
    /** Plan through breakable obstacles (they will be broken). Default false. */
    readonly breaking?: boolean
    /** Cells expanded before giving up. Default `Tuning.ai.pathMaxExpansions`. */
    readonly maxExpansions?: number
    /**
     * When the expansion limit is hit, keep the search as it is so `resume` can
     * carry on later (until then this search object cannot run another). Default false.
     */
    readonly keep?: boolean
    /** Doors not to plan through (for example one that would not open). */
    readonly avoidDoors?: ReadonlySet<object>
}

export type SearchResult =
    | { readonly found: true, readonly nodes: number[], readonly expanded: number }
    | {
        readonly found: false
        /** True when every reachable cell was searched: there is certainly no path. False when the expansion limit stopped the search. */
        readonly exhausted: boolean
        readonly expanded: number
    };

/**
 * Whether a walker on layer index `layerIndex` at `fromCell` can step onto
 * `toCell`, a cell where a stair would move it to another layer. The search asks
 * only when the target cell is not passable on the walker's current layer.
 */
export type StairEntryCheck = (layerIndex: number, fromCell: number, toCell: number) => boolean;

const DX = [1, -1, 0, 0, 1, 1, -1, -1];
const DY = [0, 0, 1, -1, 1, -1, 1, -1];
const START = 0x7f;
const CLOSED = 0x80;

export class PathSearch {
    private readonly _g: Float32Array;
    /** Low 7 bits: 0 unvisited, START, or 1 + direction + 8 * parent layer index. Bit 8: closed. */
    private readonly _from: Uint8Array;
    private _touched = new Int32Array(4096);
    private _touchedCount = 0;

    private _heapNode = new Int32Array(1024);
    private _heapF = new Float32Array(1024);
    private _heapSize = 0;

    // the search in progress
    private _active = false;
    private _goal = 0;
    private _gx = 0;
    private _gy = 0;
    private _weight = 1;
    private _doors = true;
    private _breaking = false;
    private _avoidDoors?: ReadonlySet<object>;
    private _expandedTotal = 0;

    /** Expansions done by the last call (`search` or `resume`), for measurements. */
    lastExpanded = 0;

    /** Set by the navigation to check stair entries exactly; without it they are refused. */
    stairEntry?: StairEntryCheck;

    constructor(readonly grid: NavGrid) {
        const n = grid.layers.length * grid.cells;
        this._g = new Float32Array(n).fill(Infinity);
        this._from = new Uint8Array(n);
    }

    get memoryBytes(): number {
        return this._g.byteLength + this._from.byteLength;
    }

    /** Whether a search was kept at its expansion limit and waits for `resume` or `abandon`. */
    get pending(): boolean {
        return this._active;
    }

    /** Cells expanded so far by the kept search, over every call. */
    get expandedTotal(): number {
        return this._expandedTotal;
    }

    /** The layer index and cell a node stands for. */
    split(node: number): { layerIndex: number, cell: number } {
        const cells = this.grid.cells;
        return { layerIndex: Math.floor(node / cells), cell: node % cells };
    }

    /** A* from one node to another. A kept search still pending is abandoned first. */
    search(start: number, goal: number, options: SearchOptions = {}): SearchResult {
        if (this._active) this.abandon();
        const grid = this.grid;
        const { width, cells, cellSize: cs } = grid;
        const startCell = start % cells;
        const goalCell = goal % cells;
        const far = Math.hypot(
            (startCell % width) - goalCell % width,
            Math.floor(startCell / width) - Math.floor(goalCell / width)
        ) * cs > Tuning.ai.pathFarDistance;

        this._active = true;
        this._goal = goal;
        this._gx = goalCell % width;
        this._gy = (goalCell - this._gx) / width;
        this._weight = far ? Tuning.ai.pathHeuristicWeightFar : Tuning.ai.pathHeuristicWeight;
        this._doors = options.doors ?? true;
        this._breaking = options.breaking ?? false;
        this._avoidDoors = options.avoidDoors !== undefined && options.avoidDoors.size > 0 ? options.avoidDoors : undefined;
        this._expandedTotal = 0;

        this._heapSize = 0;
        this._touch(start);
        this._g[start] = 0;
        this._from[start] = START;
        this._push(start, this._h(startCell));

        return this.resume(options.maxExpansions ?? Tuning.ai.pathMaxExpansions, options.keep ?? false);
    }

    /** Drops a kept search. */
    abandon(): void {
        this._reset();
        this._active = false;
    }

    private _h(cell: number): number {
        const width = this.grid.width;
        const x = cell % width;
        const dx = Math.abs(x - this._gx);
        const dy = Math.abs((cell - x) / width - this._gy);
        return (dx > dy ? dx + 0.41421356 * dy : dy + 0.41421356 * dx) * this.grid.cellSize * this._weight;
    }

    /**
     * Carries on with the current search for up to `maxExpansions` more cells. With
     * `keep`, a search that hits the limit stays pending; otherwise it is dropped.
     */
    resume(maxExpansions: number, keep = false): SearchResult {
        if (!this._active) return { found: false, exhausted: false, expanded: 0 };
        const grid = this.grid;
        const { width, height, cells, cellSize: cs, layers } = grid;
        const doors = this._doors;
        const breaking = this._breaking;
        const avoidDoors = this._avoidDoors;
        const goal = this._goal;
        const waterCost = Tuning.ai.waterCost;
        const doorCost = Tuning.ai.doorCost;
        const breakCost = Tuning.ai.breakableCost;
        const diag = cs * Math.SQRT2;

        const g = this._g;
        const from = this._from;

        let expanded = 0;
        let result: SearchResult | undefined;

        while (this._heapSize > 0) {
            const node = this._heap0();
            if (from[node] & CLOSED) {
                this._pop();
                continue;
            }

            if (node === goal) {
                result = { found: true, nodes: this._reconstruct(goal), expanded };
                break;
            }

            if (expanded >= maxExpansions) {
                // the node stays on the heap for a later `resume`
                result = { found: false, exhausted: false, expanded };
                break;
            }
            this._pop();
            from[node] |= CLOSED;
            expanded++;

            const li = Math.floor(node / cells);
            const cell = node - li * cells;
            const layer = layers[li];
            const x = cell % width;
            const y = (cell - x) / width;
            const gNode = g[node];

            for (let d = 0; d < 8; d++) {
                const nx = x + DX[d];
                const ny = y + DY[d];
                if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
                const nc = ny * width + nx;

                if (d >= 4) {
                    // no corner cutting
                    if (
                        !grid.passable(layer, y * width + nx, doors, breaking)
                        || !grid.passable(layer, ny * width + x, doors, breaking)
                    ) continue;
                }

                // A cell a stair touches puts the walker on the stair's layer for it. The
                // engine switches the layer once the body touches the stair, and until then
                // everything on the current layer still blocks it: the cell must be free on
                // both layers, or the exact check (`stairEntry`) must say the body reaches the stair.
                let nli = li;
                const st = layer.stairTo[nc];
                if (st !== NO_STAIR && st !== layer.layer) {
                    const idx = grid.layerIndex(st);
                    if (idx === undefined) continue;
                    nli = idx;
                }
                const target = layers[nli];
                if (!grid.passable(target, nc, doors, breaking)) continue;
                if (
                    nli !== li
                    && !grid.passable(layer, nc, doors, breaking)
                    && !(this.stairEntry?.(li, cell, nc) ?? false)
                ) continue;
                if (avoidDoors !== undefined && (target.blockers[nc] & Blocker.Door) && avoidDoors.has(target.doors.get(nc) as object)) continue;

                const next = nli * cells + nc;
                if (from[next] & CLOSED) continue;

                let cost = d >= 4 ? diag : cs;
                if (target.ground[nc] & Ground.Water) cost *= waterCost;
                const b = target.blockers[nc];
                if (b !== Blocker.None) {
                    if (b & Blocker.Door) cost += doorCost;
                    if (b & Blocker.Break) cost += breakCost;
                }

                const ng = gNode + cost;
                if (ng < g[next]) {
                    if (g[next] === Infinity) this._touch(next);
                    g[next] = ng;
                    from[next] = 1 + d + 8 * li;
                    this._push(next, ng + this._h(nc));
                }
            }
        }

        result ??= { found: false, exhausted: true, expanded };
        this.lastExpanded = expanded;
        this._expandedTotal += expanded;
        if (!(keep && !result.found && !result.exhausted)) this.abandon();
        return result;
    }

    private _heap0(): number {
        return this._heapNode[0];
    }

    private _reconstruct(goal: number): number[] {
        const { width, cells } = this.grid;
        const from = this._from;
        const out: number[] = [];
        let node = goal;
        for (let guard = 0; guard < 1_000_000; guard++) {
            out.push(node);
            const f = from[node] & ~CLOSED;
            if (f === START || f === 0) break;
            const v = f - 1;
            const d = v % 8;
            const parentLi = (v - d) / 8;
            const cell = node % cells;
            const parentCell = cell - DX[d] - DY[d] * width;
            node = parentLi * cells + parentCell;
        }
        return out.reverse();
    }

    private _touch(node: number): void {
        if (this._touchedCount === this._touched.length) {
            const bigger = new Int32Array(this._touched.length * 2);
            bigger.set(this._touched);
            this._touched = bigger;
        }
        this._touched[this._touchedCount++] = node;
    }

    private _reset(): void {
        const g = this._g;
        const from = this._from;
        const touched = this._touched;
        for (let i = 0; i < this._touchedCount; i++) {
            const n = touched[i];
            g[n] = Infinity;
            from[n] = 0;
        }
        this._touchedCount = 0;
        this._heapSize = 0;
    }

    private _push(node: number, f: number): void {
        if (this._heapSize === this._heapNode.length) {
            const nodes = new Int32Array(this._heapNode.length * 2);
            nodes.set(this._heapNode);
            this._heapNode = nodes;
            const fs = new Float32Array(this._heapF.length * 2);
            fs.set(this._heapF);
            this._heapF = fs;
        }
        const heapNode = this._heapNode;
        const heapF = this._heapF;
        let i = this._heapSize++;
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (heapF[parent] <= f) break;
            heapNode[i] = heapNode[parent];
            heapF[i] = heapF[parent];
            i = parent;
        }
        heapNode[i] = node;
        heapF[i] = f;
    }

    private _pop(): number {
        const heapNode = this._heapNode;
        const heapF = this._heapF;
        const top = heapNode[0];
        const size = --this._heapSize;
        if (size > 0) {
            const node = heapNode[size];
            const f = heapF[size];
            let i = 0;
            while (true) {
                let child = 2 * i + 1;
                if (child >= size) break;
                if (child + 1 < size && heapF[child + 1] < heapF[child]) child++;
                if (heapF[child] >= f) break;
                heapNode[i] = heapNode[child];
                heapF[i] = heapF[child];
                i = child;
            }
            heapNode[i] = node;
            heapF[i] = f;
        }
        return top;
    }
}
