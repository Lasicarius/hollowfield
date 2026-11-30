/**
 * Measures how the land of the `village` map is filled, outside the core as much as inside it,
 * and fails when the map drifts back towards empty grass. Builds the map in-process for a few
 * seeds (no server, no sockets), as `villageCheck.ts` does.
 *
 *     cd tests && bun src/villageLand.ts [--seeds 1,2,3,4,5,6] [--root <checkout>] [--json <file>]
 *
 * `--root` measures another checkout of the game (for a before-and-after comparison); the limits
 * are still checked, so an older map is expected to fail them. `--json` writes every figure.
 *
 * What is measured, per seed (each limit must hold in every seed, except the loot, which is
 * rolled again every match and is held to its limits on the mean over the seeds):
 * - empty views: of all phone-sized views (140 x 65 units, the closer scope on a phone) centred
 *   on land outside the core, the share that shows nothing made by people (no building, no
 *   man-made obstacle; trees, rocks, bushes, stumps and fallen logs do not count);
 * - far from everything: the land point farthest from any building or man-made object;
 * - the starting band: every point along the middle of the band where players start has
 *   something made by people within 100 units;
 * - cover: the share of land more than 20 units from anything that stops a bullet (a wall, a
 *   roof, a tree trunk, a rock, a wreck);
 * - open lines: the longest straight line between the tree line inside the starting band and
 *   the core, outside the fields and the ground kept open on purpose (`VillageLayout.land.open`), with nothing that stops a bullet within 8 units of it (an open lane 16 units wide), in eight directions; along
 *   the band itself, where any line beside the beach runs on for ever, every point of its middle
 *   has cover within reach instead;
 * - loot per participant: the finds in loot containers (wrecks left out) and the finds lying on
 *   the floor, divided by the number of participants a match is filled up to; the number of
 *   containers is reported too;
 * - cost: objects in the map packet, and the most objects in any one server-side view
 *   (the 2x scope's square, the largest a player starts with);
 * - fixed objects: no two of the layout's own obstacles overlap or leave a gap between 4.6 and
 *   8 units (wide enough for a player, too narrow for a bot to count on).
 */
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

// biome-ignore lint/suspicious/noExplicitAny: the server is loaded at run time, so its objects are untyped here
type AnyObject = any;

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
};
const ROOT = path.resolve(option("--root") ?? path.resolve(__dirname, "../.."));
const SERVER = path.join(ROOT, "server/src");
const SEEDS = (option("--seeds") ?? "1,2,3,4,5,6").split(",").map(Number);
const JSON_OUT = option("--json");

/** The limits the map must keep. */
const LIMITS = {
    /** Phone views outside the core that show nothing made by people. */
    emptyViewShare: 0.12,
    /** Units from any land point to the nearest building or man-made object. */
    farthestFromMade: 120,
    /** Units from any point of the starting band to the nearest thing made by people. */
    bandToMade: 100,
    /** Land more than 20 units from cover. */
    farFromCoverShare: 0.25,
    /** Longest straight open line between the tree line and the core, outside the fields, in units ("about 150"). */
    openLine: 170,
    /** Units from any point of the middle of the starting band to the nearest cover. */
    bandToCover: 35,
    /**
     * Finds in loot containers per participant, wrecks left out (they give theirs only when
     * broken). Before the places were added: 16.3. Up to a fifth more is allowed, for the loot
     * the places bring; the number of containers itself is only reported (the places' own
     * buildings bring their furniture, so it rises more than the loot in it).
     */
    containerFindsPerParticipant: [14, 19.6],
    /** Floor finds (items lying on the floor, a gun and its ammunition counting as two) per participant. */
    floorFindsPerParticipant: [2, 3],
    /** Objects in the map packet. */
    mapObjects: 2500,
    /** Objects in the densest server-side view. */
    viewObjects: 300
} as const;

const PHONE_VIEW = { w: 140, h: 65 };
const COVER_FAR = 20;
const LINE_CLEARANCE = 8;

let failures = 0;
const fail = (message: string): void => {
    failures++;
    console.log(`  FAIL ${message}`);
};
const pass = (message: string): void => console.log(`  ok   ${message}`);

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

function useTestConfig(): void {
    const dir = mkdtempSync(path.join(tmpdir(), "village-land-"));
    const file = path.join(dir, "config.json");
    writeFileSync(file, JSON.stringify({
        hostname: "127.0.0.1",
        port: 18302,
        map: "village",
        teamMode: "solo",
        spawn: { mode: "default" },
        maxPlayersPerGame: 80,
        maxGames: 1,
        region: { id: "test", name: "Test" },
        clientBuild: { file: path.join(dir, "missing-build.json") },
        identitySecret: "village-land",
        matchLog: false
    }));
    process.env.SERVER_CONFIG = file;
    process.env.MATCH_LOG = "off";
}

/** Obstacles that grow rather than being made: they are cover but not a sign of people. */
const NATURAL = /(^|_)(tree|rock|bush|boulder|lily_pad|stump|log|pebble|reed)(_|$)/;
const isNatural = (d: AnyObject): boolean => d.isTree === true || (NATURAL.test(d.idString) && !/pile|hatchet/.test(d.idString));
/** Ground pieces that cover the whole map and are not a place of their own. */
const WHOLE_MAP = new Set(["village_streets", "village_fields"]);

interface Box { x0: number, y0: number, x1: number, y1: number }
const boxOf = (hitbox: AnyObject): Box => {
    const r = hitbox.toRectangle();
    return { x0: r.min.x, y0: r.min.y, x1: r.max.x, y1: r.max.y };
};

/** A square raster of the map in cells of `step` units. */
class Raster {
    readonly n: number;
    readonly cells: Uint8Array;
    constructor(readonly size: number, readonly step: number) {
        this.n = Math.ceil(size / step);
        this.cells = new Uint8Array(this.n * this.n);
    }

    centre(i: number): number { return (i + 0.5) * this.step; }

    /** Marks every cell whose centre lies inside the hitbox (or inside its box, when `box` is set). */
    mark(hitbox: AnyObject, box = false): void {
        const b = boxOf(hitbox);
        const s = this.step;
        const i0 = Math.max(0, Math.floor(b.x0 / s));
        const i1 = Math.min(this.n - 1, Math.floor(b.x1 / s));
        const j0 = Math.max(0, Math.floor(b.y0 / s));
        const j1 = Math.min(this.n - 1, Math.floor(b.y1 / s));
        for (let j = j0; j <= j1; j++) {
            for (let i = i0; i <= i1; i++) {
                if (box || hitbox.isPointInside({ x: this.centre(i), y: this.centre(j) })) this.cells[j * this.n + i] = 1;
            }
        }
        // Small things still mark the cell they are in
        const ci = Math.min(this.n - 1, Math.max(0, Math.floor((b.x0 + b.x1) / 2 / s)));
        const cj = Math.min(this.n - 1, Math.max(0, Math.floor((b.y0 + b.y1) / 2 / s)));
        this.cells[cj * this.n + ci] = 1;
    }

    /** Distance in units from every cell to the nearest marked cell (two-pass chamfer). */
    distance(): Float32Array {
        const n = this.n;
        const d = new Float32Array(n * n).fill(1e9);
        for (let k = 0; k < n * n; k++) if (this.cells[k]) d[k] = 0;
        const s2 = Math.SQRT2;
        for (let j = 0; j < n; j++) {
            for (let i = 0; i < n; i++) {
                const k = j * n + i;
                if (i > 0) d[k] = Math.min(d[k], d[k - 1] + 1);
                if (j > 0) d[k] = Math.min(d[k], d[k - n] + 1);
                if (i > 0 && j > 0) d[k] = Math.min(d[k], d[k - n - 1] + s2);
                if (i < n - 1 && j > 0) d[k] = Math.min(d[k], d[k - n + 1] + s2);
            }
        }
        for (let j = n - 1; j >= 0; j--) {
            for (let i = n - 1; i >= 0; i--) {
                const k = j * n + i;
                if (i < n - 1) d[k] = Math.min(d[k], d[k + 1] + 1);
                if (j < n - 1) d[k] = Math.min(d[k], d[k + n] + 1);
                if (i < n - 1 && j < n - 1) d[k] = Math.min(d[k], d[k + n + 1] + s2);
                if (i > 0 && j < n - 1) d[k] = Math.min(d[k], d[k + n - 1] + s2);
            }
        }
        for (let k = 0; k < n * n; k++) d[k] *= this.step;
        return d;
    }

    /** Summed-area table, for counting marked cells in a rectangle quickly. */
    sums(): Int32Array {
        const n = this.n;
        const s = new Int32Array((n + 1) * (n + 1));
        for (let j = 0; j < n; j++) {
            let row = 0;
            for (let i = 0; i < n; i++) {
                row += this.cells[j * n + i];
                s[(j + 1) * (n + 1) + i + 1] = s[j * (n + 1) + i + 1] + row;
            }
        }
        return s;
    }
}

interface Figures {
    seed: number
    emptyViewShare: number
    views: number
    farthestFromMade: number
    farthestAt: [number, number]
    bandWorst: number
    bandWorstAt: [number, number]
    farFromCoverShare: number
    openLine: number
    openLineAt: string
    openLineWithCore: number
    bandCoverWorst: number
    bandCoverWorstAt: [number, number]
    containers: number
    containersOutsideCore: number
    floorFinds: number
    floorFindsOutsideCore: number
    floorItems: number
    participants: number
    containersPerParticipant: number
    containerItems: number
    containerItemsNoWrecks: number
    containerItemsOutsideCore: number
    floorFindsPerParticipant: number
    mapObjects: number
    viewObjects: number
    viewObjectsAt: [number, number]
    obstacles: number
    buildings: number
    trees: number
    badGaps: string[]
}

async function main(): Promise<void> {
    useTestConfig();
    const { Game } = await import(path.join(SERVER, "game.ts")) as AnyObject;
    const { VillageLayout } = await import(path.join(SERVER, "data/villageMap.ts")) as AnyObject;
    const { Tuning } = await import(path.join(SERVER, "data/tuning.ts")) as AnyObject;
    const { ObjectCategory, Layer } = await import(path.join(ROOT, "common/src/constants.ts")) as AnyObject;
    const { RectangleHitbox } = await import(path.join(ROOT, "common/src/utils/hitbox.ts")) as AnyObject;
    const { Vec } = await import(path.join(ROOT, "common/src/utils/vector.ts")) as AnyObject;

    const core: Box = boxOf(VillageLayout.core);
    // The fields and any ground the layout keeps open on purpose
    const fields: Box[] = [...VillageLayout.fields, ...(VillageLayout.land?.open ?? [])].map(boxOf);
    const inBox = (b: Box, x: number, y: number): boolean => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1;
    const fixedIds = new Set<string>([...VillageLayout.wrecks, ...VillageLayout.dressing].map((o: AnyObject) => `${o.idString}@${o.position.x},${o.position.y}`));

    const all: Figures[] = [];
    console.log(`== village land (${ROOT === path.resolve(__dirname, "../..") ? "this checkout" : ROOT}, seeds ${SEEDS.join(", ")})`);
    for (const seed of SEEDS) {
        seedRandom(seed);
        const log = console.log;
        console.log = () => { /* the game logs every step of its creation */ };
        let game: AnyObject;
        try {
            game = new Game(0, 1 /* TeamMode.Solo */, "village", {});
            game.kill();
        } finally {
            console.log = log;
        }
        const map = game.map;
        const size: number = map.width;
        const pad = map.oceanSize + map.beachSize + Math.min(map.oceanSize + map.beachSize, 8);
        const land: Box = { x0: pad, y0: pad, x1: size - pad, y1: size - pad };
        const water = (x: number, y: number): boolean => map.isInWater({ x, y });

        const obstacles: AnyObject[] = [...game.grid.pool.getCategory(ObjectCategory.Obstacle)];
        const buildings: AnyObject[] = [...game.grid.pool.getCategory(ObjectCategory.Building)];
        const loots: AnyObject[] = [...game.grid.pool.getCategory(ObjectCategory.Loot)];

        // ---- what is made by people, and what is cover
        const made = new Raster(size, 2);
        const cover = new Raster(size, 2);
        for (const b of buildings) {
            if (b.layer !== Layer.Ground || WHOLE_MAP.has(b.definition.idString)) continue;
            const shape = b.scopeHitbox ?? b.hitbox ?? b.spawnHitbox;
            made.mark(shape);
            if (b.scopeHitbox) cover.mark(b.scopeHitbox);
            if (b.hitbox) cover.mark(b.hitbox);
        }
        let trees = 0;
        for (const o of obstacles) {
            const d = o.definition;
            if (o.layer !== Layer.Ground || d.invisible || o.dead) continue;
            if (d.isTree) trees++;
            if (!isNatural(d) && !d.isWall && !d.isDoor && !d.isWindow) made.mark(o.hitbox);
            if (!d.noCollisions && !d.noBulletCollision) cover.mark(o.hitbox);
        }

        // ---- empty phone views outside the core
        const sums = made.sums();
        const n1 = made.n + 1;
        const countIn = (x0: number, y0: number, x1: number, y1: number): number => {
            const i0 = Math.max(0, Math.floor(x0 / 2));
            const j0 = Math.max(0, Math.floor(y0 / 2));
            const i1 = Math.min(made.n, Math.ceil(x1 / 2));
            const j1 = Math.min(made.n, Math.ceil(y1 / 2));
            return sums[j1 * n1 + i1] - sums[j0 * n1 + i1] - sums[j1 * n1 + i0] + sums[j0 * n1 + i0];
        };
        let views = 0;
        let empty = 0;
        for (let y = land.y0; y <= land.y1; y += 8) {
            for (let x = land.x0; x <= land.x1; x += 8) {
                if (inBox(core, x, y) || water(x, y)) continue;
                views++;
                if (countIn(x - PHONE_VIEW.w / 2, y - PHONE_VIEW.h / 2, x + PHONE_VIEW.w / 2, y + PHONE_VIEW.h / 2) === 0) empty++;
            }
        }

        // ---- distance from land to anything made by people
        const dMade = made.distance();
        const onLand = (i: number, j: number): boolean => {
            const x = made.centre(i);
            const y = made.centre(j);
            return inBox(land, x, y) && !water(x, y);
        };
        let farthest = 0;
        let farthestAt: [number, number] = [0, 0];
        for (let j = 0; j < made.n; j += 2) {
            for (let i = 0; i < made.n; i += 2) {
                if (!onLand(i, j)) continue;
                const d = dMade[j * made.n + i];
                if (d > farthest) {
                    farthest = d;
                    farthestAt = [made.centre(i), made.centre(j)];
                }
            }
        }

        // ---- the starting band
        const { inner, outer } = Tuning.village.edgeSpawn;
        const depth = pad + (inner + outer) / 2;
        let bandWorst = 0;
        let bandWorstAt: [number, number] = [0, 0];
        for (let t = depth; t <= size - depth; t += 10) {
            for (const [x, y] of [[t, depth], [size - depth, t], [t, size - depth], [depth, t]]) {
                const d = dMade[Math.floor(y / 2) * made.n + Math.floor(x / 2)];
                if (d > bandWorst) {
                    bandWorst = d;
                    bandWorstAt = [x, y];
                }
            }
        }

        // ---- far from cover
        const dCover = cover.distance();
        let landCells = 0;
        let farCells = 0;
        for (let j = 0; j < cover.n; j++) {
            for (let i = 0; i < cover.n; i++) {
                if (!onLand(i, j)) continue;
                landCells++;
                if (dCover[j * cover.n + i] > COVER_FAR) farCells++;
            }
        }

        // ---- the longest straight open line
        const longestLine = (skipCore: boolean): { length: number, at: string } => {
            let best = 0;
            let at = "";
            // The tree line stands 14 units inside the band
            const inside = pad + outer + 14;
            const breaks = (x: number, y: number): boolean => {
                if (x < inside || y < inside || x > size - inside || y > size - inside) return true;
                if (fields.some(f => inBox(f, x, y))) return true;
                if (skipCore && inBox(core, x, y)) return true;
                return dCover[Math.floor(y / 2) * cover.n + Math.floor(x / 2)] <= LINE_CLEARANCE;
            };
            for (let a = 0; a < 8; a++) {
                const angle = a * Math.PI / 8;
                const dx = Math.cos(angle);
                const dy = Math.sin(angle);
                // Lines 4 units apart, each walked in steps of 2 units across the whole map
                const nx = -dy;
                const ny = dx;
                for (let off = -size; off <= size; off += 4) {
                    const ox = size / 2 + nx * off;
                    const oy = size / 2 + ny * off;
                    let run = 0;
                    let runStart: [number, number] = [0, 0];
                    for (let s = -size; s <= size; s += 2) {
                        const x = ox + dx * s;
                        const y = oy + dy * s;
                        if (x < 0 || y < 0 || x >= size || y >= size || breaks(x, y)) {
                            run = 0;
                            continue;
                        }
                        if (run === 0) runStart = [x, y];
                        run += 2;
                        if (run > best) {
                            best = run;
                            at = `${runStart[0].toFixed(0)},${runStart[1].toFixed(0)} to ${x.toFixed(0)},${y.toFixed(0)}`;
                        }
                    }
                }
            }
            return { length: best, at };
        };
        let bandCoverWorst = 0;
        let bandCoverWorstAt: [number, number] = [0, 0];
        for (let t = depth; t <= size - depth; t += 5) {
            for (const [x, y] of [[t, depth], [size - depth, t], [t, size - depth], [depth, t]]) {
                if (water(x, y)) continue;
                const d = dCover[Math.floor(y / 2) * cover.n + Math.floor(x / 2)];
                if (d > bandCoverWorst) {
                    bandCoverWorst = d;
                    bandCoverWorstAt = [x, y];
                }
            }
        }
        const line = longestLine(true);
        const lineWithCore = longestLine(false);

        // ---- loot per participant
        const participants = Tuning.match.targetParticipants as number;
        const containers = obstacles.filter(o => o.definition.hasLoot && !o.dead);
        const itemsIn = (list: AnyObject[]): number => list.reduce((n, o) => n + (o.loot ?? []).length, 0);
        const notWrecks = containers.filter(o => !o.definition.idString.startsWith("wreck_"));
        const spots = new Map<string, AnyObject>();
        for (const l of loots) spots.set(`${l.position.x.toFixed(1)},${l.position.y.toFixed(1)},${l.layer}`, l);
        const finds = [...spots.values()];

        // ---- cost
        const mapObjects = map._packet.objects.length;
        let viewObjects = 0;
        let viewObjectsAt: [number, number] = [0, 0];
        for (let y = land.y0; y <= land.y1; y += 16) {
            for (let x = land.x0; x <= land.x1; x += 16) {
                const count = game.grid.intersectsHitbox(RectangleHitbox.fromRect(208, 208, Vec(x, y))).size;
                if (count > viewObjects) {
                    viewObjects = count;
                    viewObjectsAt = [x, y];
                }
            }
        }

        // ---- the layout's own obstacles: no overlap, no squeeze
        const fixed = obstacles.filter(o => o.parentBuilding === undefined && fixedIds.has(`${o.definition.idString}@${o.position.x},${o.position.y}`)
            && !o.definition.noCollisions && o.layer === Layer.Ground);
        const walls = buildings.filter(b => b.layer === Layer.Ground && b.hitbox !== undefined && !WHOLE_MAP.has(b.definition.idString));
        const badGaps: string[] = [];
        const gap = (a: AnyObject, b: AnyObject): number => {
            try {
                const record = a.distanceTo?.(b);
                if (record !== undefined && typeof record.distance === "number") return record.distance;
            } catch {
                // Not every pair of hitbox shapes can measure its distance: fall back to their boxes
            }
            const p = boxOf(a);
            const q = boxOf(b);
            const dx = Math.max(0, p.x0 - q.x1, q.x0 - p.x1);
            const dy = Math.max(0, p.y0 - q.y1, q.y0 - p.y1);
            return Math.hypot(dx, dy);
        };
        const boxGap = (a: AnyObject, b: AnyObject): number => {
            const p = boxOf(a);
            const q = boxOf(b);
            const dx = Math.max(0, p.x0 - q.x1, q.x0 - p.x1);
            const dy = Math.max(0, p.y0 - q.y1, q.y0 - p.y1);
            return Math.hypot(dx, dy);
        };
        const name = (o: AnyObject): string => `${o.definition.idString} at ${o.position.x.toFixed(0)},${o.position.y.toFixed(0)}`;
        for (let i = 0; i < fixed.length; i++) {
            const a = fixed[i];
            for (let j = i + 1; j < fixed.length; j++) {
                const b = fixed[j];
                if (boxGap(a.hitbox, b.hitbox) >= 8) continue;
                if (a.hitbox.collidesWith(b.hitbox)) {
                    badGaps.push(`${name(a)} overlaps ${name(b)}`);
                    continue;
                }
                const g = boxGap(a.hitbox, b.hitbox);
                if (g > 4.6 && g < 8 && gap(a.hitbox, b.hitbox) > 4.6) badGaps.push(`${name(a)} and ${name(b)} leave a ${g.toFixed(1)}-unit gap`);
            }
            for (const w of walls) {
                if (boxGap(a.hitbox, w.hitbox) >= 8) continue;
                if (a.hitbox.collidesWith(w.hitbox)) badGaps.push(`${name(a)} overlaps the walls of ${w.definition.idString}`);
                else {
                    const g = boxGap(a.hitbox, w.hitbox);
                    if (g > 4.6 && g < 8) badGaps.push(`${name(a)} leaves a ${g.toFixed(1)}-unit gap to ${w.definition.idString}`);
                }
            }
        }

        const f: Figures = {
            seed,
            emptyViewShare: empty / views,
            views,
            farthestFromMade: farthest,
            farthestAt,
            bandWorst,
            bandWorstAt,
            farFromCoverShare: farCells / landCells,
            openLine: line.length,
            openLineAt: line.at,
            openLineWithCore: lineWithCore.length,
            bandCoverWorst,
            bandCoverWorstAt,
            containers: containers.length,
            containersOutsideCore: containers.filter(o => !inBox(core, o.position.x, o.position.y)).length,
            floorFinds: finds.length,
            floorFindsOutsideCore: finds.filter(l => !inBox(core, l.position.x, l.position.y)).length,
            floorItems: loots.length,
            participants,
            containersPerParticipant: containers.length / participants,
            containerItems: itemsIn(containers),
            containerItemsNoWrecks: itemsIn(notWrecks),
            containerItemsOutsideCore: itemsIn(containers.filter(o => !inBox(core, o.position.x, o.position.y))),
            floorFindsPerParticipant: loots.length / participants,
            mapObjects,
            viewObjects,
            viewObjectsAt,
            obstacles: obstacles.length,
            buildings: buildings.length,
            trees,
            badGaps
        };
        all.push(f);

        const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;
        console.log(`\n-- seed ${seed}`);
        const limit = (ok: boolean, text: string): void => (ok ? pass(text) : fail(text));
        limit(f.emptyViewShare <= LIMITS.emptyViewShare, `${pct(f.emptyViewShare)} of ${views} phone views outside the core show nothing made by people (limit ${pct(LIMITS.emptyViewShare)})`);
        limit(f.farthestFromMade <= LIMITS.farthestFromMade, `the land point farthest from anything made by people is ${f.farthestFromMade.toFixed(0)} units away, at ${f.farthestAt.map(v => v.toFixed(0)).join(",")} (limit ${LIMITS.farthestFromMade})`);
        limit(f.bandWorst <= LIMITS.bandToMade, `every point of the starting band has something made by people within ${f.bandWorst.toFixed(0)} units; worst at ${f.bandWorstAt.map(v => v.toFixed(0)).join(",")} (limit ${LIMITS.bandToMade})`);
        limit(f.farFromCoverShare <= LIMITS.farFromCoverShare, `${pct(f.farFromCoverShare)} of the land is more than ${COVER_FAR} units from cover (limit ${pct(LIMITS.farFromCoverShare)})`);
        limit(f.openLine <= LIMITS.openLine, `longest straight open line between the tree line and the core, outside the fields: ${f.openLine} units, ${f.openLineAt} (limit ${LIMITS.openLine}; ${f.openLineWithCore} through the core)`);
        limit(f.bandCoverWorst <= LIMITS.bandToCover, `every point along the middle of the starting band has cover within ${f.bandCoverWorst.toFixed(0)} units; worst at ${f.bandCoverWorstAt.map(v => v.toFixed(0)).join(",")} (limit ${LIMITS.bandToCover})`);
        const perHead = f.containerItemsNoWrecks / participants;
        pass(`${f.containers} loot containers (${f.containersPerParticipant.toFixed(2)} per participant), ${f.containersOutsideCore} outside the core; they hold ${f.containerItems} finds, ${f.containerItemsOutsideCore} outside the core; without the wrecks ${perHead.toFixed(1)} per participant`);
        pass(`${f.floorItems} floor finds at ${f.floorFinds} spots, ${f.floorFindsOutsideCore} spots outside the core: ${f.floorFindsPerParticipant.toFixed(2)} per participant`);
        limit(f.mapObjects < LIMITS.mapObjects, `${f.mapObjects} objects in the map packet (limit ${LIMITS.mapObjects}); ${f.obstacles} obstacles, ${f.buildings} buildings, ${f.trees} trees in all`);
        limit(f.viewObjects <= LIMITS.viewObjects, `at most ${f.viewObjects} objects in one view, at ${f.viewObjectsAt.join(",")} (limit ${LIMITS.viewObjects})`);
        limit(f.badGaps.length === 0, f.badGaps.length === 0 ? `${fixed.length} fixed obstacles: none overlaps another or a wall, no gap between 4.6 and 8 units` : `fixed obstacles: ${f.badGaps.join("; ")}`);
    }

    // Loot is rolled again every match: its limits hold for the mean over the seeds
    const mean = (f: (x: Figures) => number): number => all.reduce((sum, x) => sum + f(x), 0) / all.length;
    const inside = mean(x => x.containerItemsNoWrecks / x.participants);
    const floor = mean(x => x.floorFindsPerParticipant);
    console.log(`\n-- loot, mean of ${all.length} seeds`);
    const within = (v: number, [lo, hi]: readonly number[]): boolean => v >= lo && v <= hi;
    (within(inside, LIMITS.containerFindsPerParticipant) ? pass : fail)(`${inside.toFixed(2)} finds in loot containers per participant, wrecks left out (limit ${LIMITS.containerFindsPerParticipant.join(" to ")})`);
    (within(floor, LIMITS.floorFindsPerParticipant) ? pass : fail)(`${floor.toFixed(2)} floor finds per participant (limit ${LIMITS.floorFindsPerParticipant.join(" to ")})`);
    console.log(`  (${mean(x => x.containersPerParticipant).toFixed(2)} loot containers per participant, wrecks included)`);

    if (JSON_OUT !== undefined) writeFileSync(JSON_OUT, JSON.stringify(all, null, 1));
    console.log(failures ? `\n${failures} limit(s) not met.` : "\nAll land limits met.");
    process.exit(failures ? 1 : 0);
}

void main();
