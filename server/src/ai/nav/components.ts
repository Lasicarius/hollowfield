import { NO_STAIR, type NavGrid } from "./navGrid";

/*
    Which grid nodes can reach which, so a search for a goal that cannot be
    reached at all (inside a locked room, on an island, in a shut-in corner) is
    answered at once instead of flooding the whole reachable area first.

    Two nodes have the same component when a walker could get from one to the
    other through doors (and breakable obstacles, for the set built with
    `breaking`), across stairs. The labels are computed once with the grid.

    Steps are not all two-way: a step onto a stair cell can move the walker to
    another layer, and the same step back may not return it. A node beside a stair
    can be left but perhaps never entered, so a plain flood fill would give it a
    label of its own. After the fill, every step that touches a stair cell joins
    the labels at its two ends (a union-find over the labels), so the labels are
    those of the two-way closure of the step graph: they may say "connected" for
    a pair a one-way stair separates, never "not connected" for a pair a walk joins.

    When obstacles change, cells that became passable merge the components around
    them; cells that became blocked are left as they were. Both errors go the same
    way: "different components" is always a safe "no path".
*/
export class Components {
    /** Component label per node, -1 for a node nobody can stand on. */
    private readonly _labels: Int32Array;
    private _parent = new Int32Array(1024);
    private _count = 0;

    /** Milliseconds the first labelling took. */
    readonly buildTime: number;

    /** @param breaking whether breakable obstacles connect (doors always do) */
    constructor(readonly grid: NavGrid, readonly breaking: boolean) {
        const start = performance.now();
        this._labels = new Int32Array(grid.layers.length * grid.cells).fill(-1);
        this._labelAll();
        this._joinStairSteps();
        this.buildTime = performance.now() - start;
    }

    get memoryBytes(): number {
        return this._labels.byteLength + this._parent.byteLength;
    }

    /** Whether two nodes may be connected. False means certainly not. */
    connected(a: number, b: number): boolean {
        const la = this._labels[a];
        const lb = this._labels[b];
        if (la < 0 || lb < 0) return true; // not labelled: no claim
        return this._find(la) === this._find(lb);
    }

    /** Merges components across cells that may have become passable inside the rectangle (cell coordinates). */
    update(x0: number, y0: number, x1: number, y1: number): void {
        const { grid } = this;
        const { width, height, cells, layers } = grid;
        const labels = this._labels;
        // one cell of margin, so the neighbours of the changed cells are joined too
        x0 = Math.max(0, x0 - 1); y0 = Math.max(0, y0 - 1);
        x1 = Math.min(width - 1, x1 + 1); y1 = Math.min(height - 1, y1 + 1);

        for (let li = 0; li < layers.length; li++) {
            const layer = layers[li];
            for (let y = y0; y <= y1; y++) {
                for (let x = x0; x <= x1; x++) {
                    const c = y * width + x;
                    if (!grid.passable(layer, c, true, this.breaking)) continue;
                    const node = li * cells + c;
                    if (labels[node] < 0) labels[node] = this._newLabel();
                    this._forNeighbours(li, c, next => {
                        const ln = labels[next];
                        if (ln < 0) labels[next] = this._find(labels[node]);
                        else this._union(labels[node], ln);
                    });
                }
            }
        }
    }

    private _labelAll(): void {
        const { grid } = this;
        const { cells, layers } = grid;
        const labels = this._labels;
        let queue = new Int32Array(4096);

        for (let li = 0; li < layers.length; li++) {
            const layer = layers[li];
            for (let c = 0; c < cells; c++) {
                const node = li * cells + c;
                if (labels[node] >= 0 || !grid.passable(layer, c, true, this.breaking)) continue;
                const label = this._newLabel();
                labels[node] = label;
                let head = 0;
                let tail = 0;
                queue[tail++] = node;
                while (head < tail) {
                    const n = queue[head++];
                    const nli = Math.floor(n / cells);
                    this._forNeighbours(nli, n - nli * cells, next => {
                        if (labels[next] >= 0) return;
                        labels[next] = label;
                        if (tail === queue.length) {
                            const bigger = new Int32Array(queue.length * 2);
                            bigger.set(queue);
                            queue = bigger;
                        }
                        queue[tail++] = next;
                    });
                }
            }
        }
    }

    /** Joins the labels at both ends of every step that starts or ends on a stair cell. */
    private _joinStairSteps(): void {
        const { grid } = this;
        const { width, height, cells, layers } = grid;
        const labels = this._labels;
        const done = new Uint8Array(cells);
        for (const layer of layers) {
            const stairTo = layer.stairTo;
            for (let c = 0; c < cells; c++) {
                if (stairTo[c] === NO_STAIR) continue;
                const x = c % width;
                const y = (c - x) / width;
                // the stair cell and its four neighbours, on every layer
                for (let d = 0; d < 5; d++) {
                    const nx = d === 1 ? x + 1 : d === 2 ? x - 1 : x;
                    const ny = d === 3 ? y + 1 : d === 4 ? y - 1 : y;
                    if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
                    const nc = ny * width + nx;
                    if (done[nc]) continue;
                    done[nc] = 1;
                    for (let li = 0; li < layers.length; li++) {
                        const node = li * cells + nc;
                        if (labels[node] < 0) continue;
                        this._forNeighbours(li, nc, next => {
                            if (labels[next] >= 0) this._union(labels[node], labels[next]);
                        });
                    }
                }
            }
        }
    }

    /** Calls `fn` with every node one step from (layer index, cell), as the search would step. */
    private _forNeighbours(li: number, cell: number, fn: (node: number) => void): void {
        const { grid } = this;
        const { width, height, cells, layers } = grid;
        const layer = layers[li];
        const x = cell % width;
        const y = (cell - x) / width;
        for (let d = 0; d < 4; d++) {
            const nx = d === 0 ? x + 1 : d === 1 ? x - 1 : x;
            const ny = d === 2 ? y + 1 : d === 3 ? y - 1 : y;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
            const nc = ny * width + nx;
            let nli = li;
            const st = layer.stairTo[nc];
            if (st !== NO_STAIR && st !== layer.layer) {
                const idx = grid.layerIndex(st);
                if (idx === undefined) continue;
                nli = idx;
            }
            if (!grid.passable(layers[nli], nc, true, this.breaking)) continue;
            fn(nli * cells + nc);
        }
    }

    private _newLabel(): number {
        if (this._count === this._parent.length) {
            const bigger = new Int32Array(this._parent.length * 2);
            bigger.set(this._parent);
            this._parent = bigger;
        }
        this._parent[this._count] = this._count;
        return this._count++;
    }

    private _find(label: number): number {
        const parent = this._parent;
        let root = label;
        while (parent[root] !== root) root = parent[root];
        while (parent[label] !== root) {
            const next = parent[label];
            parent[label] = root;
            label = next;
        }
        return root;
    }

    private _union(a: number, b: number): void {
        const ra = this._find(a);
        const rb = this._find(b);
        if (ra !== rb) this._parent[Math.max(ra, rb)] = Math.min(ra, rb);
    }
}
