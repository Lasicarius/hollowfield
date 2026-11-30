/*
    Path finding and movement test for computer-controlled players.

    Builds games in this process (no sockets, no ports) on a virtual clock, creates
    socketless players and walks them with `PathFollower` through the real engine:
    real `Player.update`, real collisions, real doors and stairs.

    Usage, from tests/:

        bun src/navTest.ts                         the buildings and the scenario checks
        bun src/navTest.ts buildings [ids...]      each building on its own (singleBuilding:<id>)
        bun src/navTest.ts map <map> [ids...]      every building of a map (for example the village)
        bun src/navTest.ts pairs [map] [count] [seeds...]
                                                   random walks across a map (default normal, 200),
                                                   river and bridge crossings, basement to upper
                                                   floor walks; with seeds, once per seed
        bun src/navTest.ts checks                  the scenario checks below and the timings
        bun src/navTest.ts all                     buildings, checks and pairs on four seeds

    For each building: finds a walkable point in every room (from the ceilings, the
    floors on every layer and the loot-bearing obstacles), starts a player outside,
    walks it to each point and back out, and prints one line. Exits non-zero on any
    failure. Points behind locked doors are reported as skipped.

    Environment: NAV_SEED (number) makes a run repeatable.
*/

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// A const enum, inlined: importing it here loads nothing that reads the clock
import { InputActions } from "../../common/src/constants";
import type { Layer as LayerEnum, ObjectCategory as ObjectCategoryEnum, TeamMode as TeamModeEnum } from "../../common/src/constants";
import type { InputData } from "../../common/src/packets/inputPacket";
import type { Hitbox } from "../../common/src/utils/hitbox";
import type { NavPath, Navigation as NavigationClass, NavPoint } from "../../server/src/ai/nav/navigation";
import type { FollowStep, PathFollower as PathFollowerClass } from "../../server/src/ai/nav/pathFollower";
import type { Game as GameClass } from "../../server/src/game";
import type { Building } from "../../server/src/objects/building";
import type { Obstacle } from "../../server/src/objects/obstacle";
import type { Player } from "../../server/src/objects/player";

// ---------------------------------------------------------------- virtual clock
// Installed before the game is imported: the tick loop, gun fire and melee hits
// all run on setTimeout, and Date.now is the game's clock.

interface VirtualTimer { readonly due: number, readonly seq: number, readonly fn: (...args: unknown[]) => void, readonly args: unknown[] }
let clock = Date.now();
let timerSeq = 1;
const timers = new Map<number, VirtualTimer>();
const realNow = Date.now.bind(Date);

Date.now = () => clock;
const fakeSetTimeout = (fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]): number => {
    const id = timerSeq++;
    timers.set(id, { due: clock + Math.max(0, ms || 0), seq: id, fn, args });
    return id;
};
(globalThis as unknown as { setTimeout: typeof fakeSetTimeout }).setTimeout = fakeSetTimeout;
(globalThis as unknown as { clearTimeout: (id: number) => void }).clearTimeout = (id: number) => { timers.delete(id); };

/** Runs every timer due up to `until`, in order. */
function runUntil(until: number): void {
    while (true) {
        let next: [number, VirtualTimer] | undefined;
        for (const entry of timers) {
            const t = entry[1];
            if (t.due <= until && (next === undefined || t.due < next[1].due || (t.due === next[1].due && t.seq < next[1].seq))) next = entry;
        }
        if (next === undefined) break;
        timers.delete(next[0]);
        clock = Math.max(clock, next[1].due);
        next[1].fn(...next[1].args);
    }
    clock = until;
}

// Repeatable randomness when asked for
function seed(n: number): void {
    let s = n >>> 0 || 1;
    Math.random = () => {
        s ^= s << 13; s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5; s >>>= 0;
        return s / 4294967296;
    };
}
const seedEnv = process.env.NAV_SEED;
if (seedEnv !== undefined) seed(Number(seedEnv));

// ---------------------------------------------------------------- server config

const root = resolve(__dirname, "../..");
const tempDir = mkdtempSync(join(tmpdir(), "navtest-"));
const configPath = join(tempDir, "config.json");
writeFileSync(configPath, JSON.stringify({
    hostname: "127.0.0.1",
    port: 18340,
    map: "normal",
    teamMode: "solo",
    spawn: { mode: "fixed" },
    gas: { disabled: true },
    minTeamsToStart: 1000,
    maxPlayersPerGame: 200,
    maxGames: 1,
    region: { id: "test", name: "Test" },
    clientBuild: { file: join(tempDir, "no-build.json") },
    identitySecret: "nav-test-secret",
    matchLog: false
}));
process.env.SERVER_CONFIG = configPath;
process.on("exit", () => rmSync(tempDir, { recursive: true, force: true }));

// Quiet the game's own log lines
const realLog = console.log;
let quiet = true;
console.log = (...args: unknown[]) => {
    if (quiet && args.some(a => typeof a === "string" && a.includes("[Game "))) return;
    realLog(...args);
};

// Loaded in `load()`, after the clock and the config are in place
let Game: typeof GameClass;
let TeamMode: typeof TeamModeEnum;
let Layer: typeof LayerEnum;
let ObjectCategory: typeof ObjectCategoryEnum;
let GameConstants: typeof import("../../common/src/constants").GameConstants;
let PacketType: typeof import("../../common/src/packets/packet").PacketType;
let Platform: typeof import("../../common/src/handshake").Platform;
let Skins: typeof import("../../common/src/definitions/items/skins").Skins;
let Navigation: typeof NavigationClass;
let PathFollower: typeof PathFollowerClass;
let Tuning: typeof import("../../server/src/data/tuning").Tuning;

async function load(): Promise<void> {
    ({ Game } = await import(`${root}/server/src/game`) as { Game: typeof GameClass });
    ({ TeamMode, Layer, ObjectCategory, GameConstants } = await import(`${root}/common/src/constants`) as {
        TeamMode: typeof TeamModeEnum
        Layer: typeof LayerEnum
        ObjectCategory: typeof ObjectCategoryEnum
        GameConstants: typeof import("../../common/src/constants").GameConstants
    });
    ({ PacketType } = await import(`${root}/common/src/packets/packet`) as typeof import("../../common/src/packets/packet"));
    ({ Platform } = await import(`${root}/common/src/handshake`) as typeof import("../../common/src/handshake"));
    ({ Skins } = await import(`${root}/common/src/definitions/items/skins`) as typeof import("../../common/src/definitions/items/skins"));
    ({ Navigation } = await import(`${root}/server/src/ai/nav/navigation`) as { Navigation: typeof NavigationClass });
    ({ PathFollower } = await import(`${root}/server/src/ai/nav/pathFollower`) as { PathFollower: typeof PathFollowerClass });
    ({ Tuning } = await import(`${root}/server/src/data/tuning`) as typeof import("../../server/src/data/tuning"));
}

// ---------------------------------------------------------------- helpers

const DECISION_MS = 100;

let currentGame: GameClass | undefined;

function newGame(map: string, scale?: number): { game: GameClass, nav: NavigationClass } {
    currentGame?.kill();
    timers.clear();
    const game = new Game(0, TeamMode.Solo, map, scale === undefined ? {} : { scale });
    currentGame = game;
    const nav = new Navigation(game);
    return { game, nav };
}

function makePlayer(game: GameClass, name: string): Player {
    const player = game.addPlayer();
    if (player === undefined) throw new Error("addPlayer refused");
    game.activatePlayer(player, {
        type: PacketType.Join,
        name,
        isMobile: true,
        skin: Skins.fromString("hazel_jumpsuit"),
        emotes: Array.from({ length: 6 }, () => undefined),
        protocolVersion: GameConstants.protocolVersion,
        platform: Platform.WebDesktop,
        buildId: "bot",
        compatible: true
    });
    player.disableInvulnerability();
    return player;
}

function place(player: Player, p: NavPoint): void {
    player.position = { x: p.x, y: p.y };
    player.layer = p.layer;
    player.updateObjects = true;
    player.game.grid.updateObject(player);
    player.setDirty();
}

function sendStep(player: Player, s: FollowStep, attack?: Obstacle): void {
    // face the nearest point of what is being hit
    let angle = s.angle;
    if (attack) {
        const r = attack.hitbox.toRectangle();
        const tx = Math.min(Math.max(player.position.x, r.min.x), r.max.x);
        const ty = Math.min(Math.max(player.position.y, r.min.y), r.max.y);
        angle = Math.atan2(ty - player.position.y, tx - player.position.x);
    }
    const input: InputData = {
        type: PacketType.Input,
        movement: { up: false, down: false, left: false, right: false },
        attacking: attack !== undefined,
        isMobile: true,
        // keep pushing forward while hitting, so the body follows a shrinking crate
        mobile: { moving: s.angle !== undefined, angle: s.angle ?? 0 },
        turning: true,
        rotation: angle ?? player.rotation,
        distanceToMouse: 4,
        pingSeq: 0,
        actions: s.doorInReach ? [{ type: InputActions.Interact }] : []
    } as InputData;
    player.processInputs(input);
}

interface WalkResult {
    readonly ok: boolean
    readonly seconds: number
    readonly reason: string
    readonly doors: number
    readonly waterSeconds: number
}

const fmt = (n: number, d = 1): string => n.toFixed(d);
const where = (p: { x: number, y: number }, layer: number): string => `(${fmt(p.x)}, ${fmt(p.y)}) layer ${layer}`;

/** What is right next to a player, for failure reports. */
function nearby(game: GameClass, player: Player): string {
    const names = new Set<string>();
    const probe = player.hitbox.clone();
    (probe as { radius: number }).radius += 1.5;
    for (const o of game.grid.intersectsHitbox(probe, player.layer)) {
        if ((o.isObstacle || o.isBuilding) && o.hitbox?.collidesWith(probe)) {
            names.add(`${o.definition.idString}${o.isObstacle && o.door ? (o.door.isOpen ? "(open)" : "(closed)") : ""}@${o.layer}`);
        }
    }
    return names.size ? [...names].join(", ") : "nothing";
}

/** Walks several players at once; each gets its own goal. Returns one result per player. */
function walkMany(
    game: GameClass,
    walkers: ReadonlyArray<{ readonly player: Player, readonly follower: PathFollowerClass, readonly goal: NavPoint, readonly limit: number }>,
    breakBlockers = false
): WalkResult[] {
    const start = clock;
    const results: Array<WalkResult | undefined> = walkers.map(() => undefined);
    const doors = walkers.map(() => new Set<Obstacle>());
    const water = walkers.map(() => 0);
    for (const w of walkers) w.follower.setGoal(w.goal);

    while (results.some(r => r === undefined)) {
        runUntil(clock + DECISION_MS);
        const elapsed = (clock - start) / 1000;
        walkers.forEach((w, i) => {
            if (results[i] !== undefined) return;
            const { player, follower } = w;
            if (player.dead) {
                results[i] = { ok: false, seconds: elapsed, reason: `died at ${where(player.position, player.layer)}`, doors: doors[i].size, waterSeconds: water[i] };
                return;
            }
            if (player.floor === "water") water[i] += DECISION_MS / 1000;
            const s = follower.step(game.now);
            if (s.arrived) {
                results[i] = { ok: true, seconds: elapsed, reason: "", doors: doors[i].size, waterSeconds: water[i] };
                sendStep(player, { arrived: true, unreachable: false, waiting: false, doorInReach: false, blockerInReach: false });
                return;
            }
            if (s.unreachable || elapsed > w.limit) {
                results[i] = {
                    ok: false,
                    seconds: elapsed,
                    reason: `${s.unreachable ? `gave up (${follower.lastGiveUp})` : "timed out"} at ${where(player.position, player.layer)} next to ${nearby(game, player)}`
                        + `, goal ${where(w.goal, w.goal.layer)}`,
                    doors: doors[i].size,
                    waterSeconds: water[i]
                };
                follower.setGoal(undefined);
                sendStep(player, { arrived: false, unreachable: true, waiting: false, doorInReach: false, blockerInReach: false });
                return;
            }
            if (s.doorInReach && s.door) doors[i].add(s.door);
            if (process.env.NAV_DEBUG && breakBlockers) realLog(`t ${fmt(elapsed)} pos ${where(player.position, player.layer)} angle ${s.angle?.toFixed(2)} blocker ${s.blocker?.definition.idString}@${s.blocker ? where(s.blocker.position, 0) : ""} hp ${s.blocker?.health} reach ${s.blockerInReach} active ${player.activeItem.definition.idString} touch ${(follower as unknown as { _breakableTouching: (a: number, b: number, c: number, d: number) => Obstacle | undefined })._breakableTouching(player.position.x, player.position.y, player.layer, s.angle ?? 0)?.position.x} crates ${[...game.grid.pool.getCategory(ObjectCategory.Obstacle)].filter(o => o.definition.idString === "regular_crate").map(o => `${fmt(o.position.x)},${fmt(o.position.y)}:${o.health}:${o.dead}`).join(" ")}`);
            // hold the attack while something breakable is within reach; the engine repeats the swing
            sendStep(player, s, breakBlockers && s.blockerInReach ? s.blocker : undefined);
        });
    }
    return results as WalkResult[];
}

function walk(game: GameClass, player: Player, follower: PathFollowerClass, goal: NavPoint, limit: number, breakBlockers = false): WalkResult {
    return walkMany(game, [{ player, follower, goal, limit }], breakBlockers)[0];
}

function rectsOf(hitbox: Hitbox): Hitbox[] {
    return "hitboxes" in hitbox ? [...hitbox.hitboxes] : [hitbox];
}

// ---------------------------------------------------------------- buildings

interface Site {
    readonly top: Building
    readonly members: Building[]
}

/** Top-level buildings with their sub-buildings (ground floors, basements, upper floors). */
function sites(game: GameClass, only: readonly string[]): Site[] {
    const buildings = [...game.grid.pool.getCategory(ObjectCategory.Building)];
    const subIds = new Set<string>();
    for (const b of buildings) {
        for (const sub of b.definition.subBuildings ?? []) {
            if (typeof sub.idString === "string") subIds.add(sub.idString);
            else for (const id of Object.keys(sub.idString)) subIds.add(id);
            if (sub.replaceableBy) {
                if (typeof sub.replaceableBy === "string") subIds.add(sub.replaceableBy);
                else for (const id of Object.keys(sub.replaceableBy)) subIds.add(id);
            }
        }
    }
    const tops = buildings.filter(b => !subIds.has(b.definition.idString) && (only.length === 0 || only.includes(b.definition.idString)));
    const taken = new Set<Building>(tops);
    return tops.map(top => {
        const members = [top];
        const area = top.spawnHitbox.toRectangle();
        for (const b of buildings) {
            if (taken.has(b)) continue;
            const c = b.spawnHitbox.toRectangle();
            const cx = (c.min.x + c.max.x) / 2;
            const cy = (c.min.y + c.max.y) / 2;
            if (cx >= area.min.x - 1 && cx <= area.max.x + 1 && cy >= area.min.y - 1 && cy <= area.max.y + 1) {
                members.push(b);
                taken.add(b);
            }
        }
        return { top, members };
    });
}

/** A walkable point in each room: ceilings, floors per layer, loot-bearing obstacles. */
function roomPoints(game: GameClass, nav: NavigationClass, site: Site): NavPoint[] {
    const candidates: NavPoint[] = [];
    const members = new Set(site.members);
    for (const b of site.members) {
        if (b.layer % 2 !== 0) continue;
        if (b.scopeHitbox) {
            for (const r of rectsOf(b.scopeHitbox)) {
                const c = r.getCenter();
                candidates.push({ x: c.x, y: c.y, layer: b.layer });
            }
        }
    }
    for (const o of game.grid.pool.getCategory(ObjectCategory.Obstacle)) {
        if (o.parentBuilding === undefined || !members.has(o.parentBuilding) || o.layer % 2 !== 0) continue;
        if (o.definition.hasLoot) candidates.push({ x: o.position.x, y: o.position.y, layer: o.layer });
    }
    for (const [hitbox, floor] of game.map.terrain.floors) {
        if (floor.layer % 2 !== 0 || floor.layer === Layer.Ground) continue; // basements and upper floors
        const c = hitbox.getCenter();
        for (const b of site.members) {
            if (b.layer === floor.layer && b.spawnHitbox.isPointInside(c)) {
                candidates.push({ x: c.x, y: c.y, layer: floor.layer });
                break;
            }
        }
    }

    const out: NavPoint[] = [];
    const g = nav.grid;
    for (const c of candidates) {
        // a point on a stair is a stairwell, walked through on the way down or up
        if (g.gridFor(c.layer)?.stairTo[g.cellOf(c.x, c.y)] !== 127) continue;
        const p = nav.nearestWalkable(c, 7);
        if (p === undefined) continue;
        if (out.some(q => q.layer === p.layer && Math.hypot(q.x - p.x, q.y - p.y) < 9)) continue;
        out.push(p);
    }
    return out;
}

/** A walkable ground point just outside the site, on the side with the most room. */
function outsidePoint(nav: NavigationClass, site: Site): NavPoint | undefined {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const b of site.members) {
        const r = b.spawnHitbox.toRectangle();
        minX = Math.min(minX, r.min.x); minY = Math.min(minY, r.min.y);
        maxX = Math.max(maxX, r.max.x); maxY = Math.max(maxY, r.max.y);
    }
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    for (const [x, y] of [[cx, maxY + 6], [cx, minY - 6], [minX - 6, cy], [maxX + 6, cy], [maxX + 6, maxY + 6]]) {
        const p = nav.nearestWalkable({ x, y, layer: Layer.Ground }, 12);
        if (p) return p;
    }
    return undefined;
}

/** Whether a goal can be planned to once every locked door is unlocked (it is in a locked room). */
function behindLockedDoor(game: GameClass, nav: NavigationClass, from: NavPoint, to: NavPoint): boolean {
    const locked: Obstacle[] = [];
    for (const o of game.grid.pool.getCategory(ObjectCategory.Obstacle)) {
        if (o.door?.locked) {
            locked.push(o);
            o.door.locked = false;
            nav.obstacleChanged(o);
        }
    }
    const found = wayExists(nav, from, to) || wayExists(nav, from, to, true);
    for (const o of locked) {
        if (o.door) o.door.locked = true;
        nav.obstacleChanged(o);
    }
    return found && locked.length > 0;
}

/**
 * Cells reachable from a point on its own layer through doors and breakable obstacles,
 * up to 60: a small number means a spot shut in by furniture or walls that no player
 * can reach either.
 */
function pocketSize(nav: NavigationClass, p: NavPoint): number {
    const g = nav.grid;
    const lg = g.gridFor(p.layer);
    if (lg === undefined) return 0;
    const start = g.cellOf(p.x, p.y);
    const seen = new Set([start]);
    const queue = [start];
    for (let i = 0; i < queue.length && queue.length < 60; i++) {
        const c = queue[i];
        const x = c % g.width;
        for (const n of [c + 1, c - 1, c + g.width, c - g.width]) {
            if (Math.abs((n % g.width) - x) > 1 || n < 0 || n >= g.cells || seen.has(n)) continue;
            seen.add(n);
            if (g.passable(lg, n, true, true) || lg.stairTo[n] !== 127) queue.push(n);
        }
    }
    return queue.length;
}

interface SiteReport { readonly ok: boolean, readonly line: string }

/** Whether an unlimited search finds a way (doors allowed; breaking only if asked). */
function fullSearchFinds(nav: NavigationClass, a: NavPoint, b: NavPoint, breaking = false): boolean {
    const g = nav.grid;
    const sa = nav.nearestWalkable(a, 4) ?? a;
    const sb = nav.nearestWalkable(b) ?? b;
    const la = g.gridFor(sa.layer);
    const lb = g.gridFor(sb.layer);
    if (la === undefined || lb === undefined) return false;
    return nav.search.search(la.index * g.cells + g.cellOf(sa.x, sa.y), lb.index * g.cells + g.cellOf(sb.x, sb.y), { maxExpansions: 1e7, breaking }).found;
}

/** Whether there is a way: found by `findPath`, or too long for it but found by an unlimited search. */
function wayExists(nav: NavigationClass, a: NavPoint, b: NavPoint, breaking = false): boolean {
    return nav.findPath(a, b, { breaking }) !== undefined || (nav.lastNoPath === "tooLong" && fullSearchFinds(nav, a, b, breaking));
}

function testSite(game: GameClass, nav: NavigationClass, site: Site): SiteReport {
    const id = site.top.definition.idString;
    const start = outsidePoint(nav, site);
    if (start === undefined) return { ok: false, line: `FAIL ${id}: no walkable point outside` };
    const goals = roomPoints(game, nav, site);

    const player = makePlayer(game, "walker");
    place(player, start);
    runUntil(clock + 50);
    const follower = new PathFollower(nav, player);

    const failures: string[] = [];
    const skipped: string[] = [];
    let reached = 0;
    let seconds = 0;
    let doors = 0;
    let broke = 0;
    const layers = new Set<number>();

    // nearest-first tour
    const remaining = [...goals];
    let here: NavPoint = start;
    while (remaining.length) {
        remaining.sort((a, b) => Math.hypot(a.x - here.x, a.y - here.y) + 40 * Math.abs(a.layer - here.layer)
            - Math.hypot(b.x - here.x, b.y - here.y) - 40 * Math.abs(b.layer - here.layer));
        const goal = remaining.shift() as NavPoint;
        const from: NavPoint = { x: player.position.x, y: player.position.y, layer: player.layer };
        let breaking = false;
        // too long for one search is fine (the follower carries the search on), unless there is no way at all
        if (!wayExists(nav, from, goal)) {
            if (wayExists(nav, from, goal, true)) {
                // only through a crate, a barrel or a fence: hit it
                breaking = true;
                broke++;
            } else {
                const pocket = pocketSize(nav, goal);
                if (behindLockedDoor(game, nav, from, goal)) skipped.push(`${where(goal, goal.layer)} locked`);
                else if (pocket < 60) skipped.push(`${where(goal, goal.layer)} enclosed (${pocket} cells)`);
                else failures.push(`no path to ${where(goal, goal.layer)}`);
                continue;
            }
        }
        follower.options = { breaking };
        const r = walk(game, player, follower, goal, 40, breaking);
        follower.options = {};
        seconds += r.seconds;
        doors += r.doors;
        if (r.ok) {
            reached++;
            layers.add(goal.layer);
            here = goal;
        } else {
            failures.push(r.reason);
        }
    }

    let out = walk(game, player, follower, start, 60);
    if (!out.ok && broke > 0) {
        // A walker that broke through furniture to reach a corner may break its way back out
        follower.options = { breaking: true };
        const again = walk(game, player, follower, start, 60, true);
        follower.options = {};
        out = { ...again, seconds: out.seconds + again.seconds, doors: out.doors + again.doors };
    }
    seconds += out.seconds;
    doors += out.doors;
    if (!out.ok) failures.push(`coming out: ${out.reason}`);

    game.removePlayer(player);
    const planned = goals.length - skipped.length;
    const ok = failures.length === 0;
    const line = `${ok ? "PASS" : "FAIL"} ${id.padEnd(22)} rooms ${reached}/${planned}`
        + `${skipped.length ? ` (+${skipped.length} skipped: ${skipped.join("; ")})` : ""}`
        + ` layers [${[...layers].sort((a, b) => a - b).join(",")}] came out ${out.ok ? "yes" : "NO"}`
        + ` doors used ${doors}${broke ? `, ${broke} reached by breaking through` : ""}, game time ${fmt(seconds)} s`
        + (failures.length ? `\n      ${failures.join("\n      ")}` : "");
    return { ok, line };
}

const DEFAULT_BUILDINGS = [
    "red_house", "red_house_v2", "green_house", "blue_house", "blue_house_special", "mobile_home", "shed_1",
    "port_main_office", "warehouse", "headquarters", "barn", "carport", "medical_camp_office", "small_bunker",
    "armory_barracks"
];

function testBuildings(ids: readonly string[]): boolean {
    let allOk = true;
    realLog(`Buildings, each on its own map (singleBuilding:<id>), walked through the engine:`);
    for (const id of ids) {
        const t = realNow();
        const { game, nav } = newGame(`singleBuilding:${id}`);
        const found = sites(game, [id]);
        if (found.length === 0) {
            realLog(`FAIL ${id}: not on the map`);
            allOk = false;
            continue;
        }
        for (const site of found) {
            const r = testSite(game, nav, site);
            allOk &&= r.ok;
            realLog(`${r.line}  (wall ${realNow() - t} ms)`);
        }
    }
    return allOk;
}

function testMapBuildings(map: string, ids: readonly string[]): boolean {
    const { game, nav } = newGame(map);
    let allOk = true;
    realLog(`Buildings on ${map}:`);
    for (const site of sites(game, ids)) {
        const r = testSite(game, nav, site);
        allOk &&= r.ok;
        realLog(r.line);
    }
    return allOk;
}

// ---------------------------------------------------------------- random walks across a map

function randomFreePoint(nav: NavigationClass, layer: number, onFloor = false): NavPoint {
    const g = nav.grid;
    const lg = g.gridFor(layer as LayerEnum);
    if (lg === undefined) throw new Error("no such layer");
    // 1 water, 4 no floor (a basement or upper-floor cell outside every building)
    const mask = onFloor ? 5 : 1;
    for (;;) {
        const c = Math.floor(Math.random() * g.cells);
        if (g.free(lg, c) && lg.stairTo[c] === 127 && (lg.ground[c] & mask) === 0) {
            return { x: g.centerX(c), y: g.centerY(c), layer: layer as LayerEnum };
        }
    }
}

function waterCellsOnLine(nav: NavigationClass, a: NavPoint, b: NavPoint): number {
    const g = nav.grid;
    const lg = g.gridFor(Layer.Ground);
    if (lg === undefined) return 0;
    const steps = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / g.cellSize);
    let n = 0;
    for (let i = 0; i <= steps; i++) {
        const c = g.cellOf(a.x + (b.x - a.x) * i / steps, a.y + (b.y - a.y) * i / steps);
        if (lg.ground[c] & 1) n++;
    }
    return n;
}

function testPairs(map: string, count: number): boolean {
    const { game, nav } = newGame(map);
    realLog(`Random walks on ${map} (${game.map.width}x${game.map.height}): ${count} pairs anywhere on the ground, then 5 across a river`);

    const batch = 25;
    let planned = 0, arrived = 0, noPath = 0, falseNoPath = 0, longOnes = 0, onlyFullSearch = 0;
    let gameSeconds = 0;
    const failures: string[] = [];
    const lengths: number[] = [];

    const runBatch = (pairs: [NavPoint, NavPoint][], label: string): Array<WalkResult & { start: NavPoint, goal: NavPoint }> => {
        const walkers: Array<{ player: Player, follower: PathFollowerClass, start: NavPoint, goal: NavPoint, limit: number }> = [];
        for (const [a, b] of pairs) {
            const path = nav.findPath(a, b);
            const g = nav.grid;
            const sa = (g.gridFor(a.layer)?.index ?? 0) * g.cells + g.cellOf(a.x, a.y);
            const sb = (g.gridFor(b.layer)?.index ?? 0) * g.cells + g.cellOf(b.x, b.y);
            // too long for one search: the follower carries the search on; walk it too,
            // unless an unlimited search shows there is no way at all
            let tooLong = path === undefined && nav.lastNoPath === "tooLong";
            if (tooLong && !nav.search.search(sa, sb, { maxExpansions: 1e7 }).found) {
                tooLong = false;
                onlyFullSearch++;
            }
            if (path === undefined && !tooLong) {
                noPath++;
                // a "no path" must be true: an unlimited search finds none either
                if (nav.search.search(sa, sb, { maxExpansions: 1e7 }).found) {
                    falseNoPath++;
                    failures.push(`${where(a, a.layer)} -> ${where(b, b.layer)}: no path (${nav.lastNoPath}), although an unlimited search finds one`);
                }
                continue;
            }
            planned++;
            if (tooLong) longOnes++;
            const length = path?.length ?? 3 * Math.hypot(b.x - a.x, b.y - a.y);
            if (path !== undefined) lengths.push(length);
            const player = makePlayer(game, label);
            place(player, a);
            walkers.push({ player, follower: new PathFollower(nav, player), start: a, goal: b, limit: 30 + length / 10 });
        }
        runUntil(clock + 50);
        const results = walkMany(game, walkers).map((r, i) => ({ ...r, start: walkers[i].start, goal: walkers[i].goal }));
        results.forEach((r, i) => {
            gameSeconds += r.seconds;
            if (r.ok) arrived++;
            else failures.push(`${where(walkers[i].start, walkers[i].start.layer)} -> ${where(walkers[i].goal, walkers[i].goal.layer)}: ${r.reason}`);
            game.removePlayer(walkers[i].player);
        });
        return results;
    };

    for (let done = 0; done < count; done += batch) {
        const pairs: [NavPoint, NavPoint][] = [];
        for (let i = 0; i < Math.min(batch, count - done); i++) {
            pairs.push([randomFreePoint(nav, Layer.Ground), randomFreePoint(nav, Layer.Ground)]);
        }
        runBatch(pairs, "pair");
    }

    const sorted = [...lengths].sort((a, b) => a - b);
    realLog(`  planned ${planned} (${longOnes} too long for one search), no path ${noPath} (${falseNoPath} of them wrong, ${onlyFullSearch} known only from a full search), arrived ${arrived}/${planned}, planned path length median ${fmt(sorted[sorted.length >> 1] ?? 0, 0)} max ${fmt(sorted[sorted.length - 1] ?? 0, 0)}, game time ${fmt(gameSeconds, 0)} s`);
    for (const f of failures) realLog(`  FAIL ${f}`);
    const pairsOk = failures.length === 0;

    // across a river: the straight line crosses water, neither end is in it
    let riverOk = true;
    if (game.map.terrain.rivers.length) {
        const riverPairs: [NavPoint, NavPoint][] = [];
        for (let tries = 0; riverPairs.length < 5 && tries < 20000; tries++) {
            const a = randomFreePoint(nav, Layer.Ground);
            const angle = Math.random() * Math.PI * 2;
            const d = 60 + Math.random() * 120;
            const bGuess = { x: a.x + Math.cos(angle) * d, y: a.y + Math.sin(angle) * d, layer: Layer.Ground };
            const b = nav.nearestWalkable(bGuess, 4);
            if (b === undefined) continue;
            const g = nav.grid;
            const lg = g.gridFor(Layer.Ground);
            if (lg === undefined || (lg.ground[g.cellOf(b.x, b.y)] & 1)) continue;
            if (waterCellsOnLine(nav, a, b) >= 8) riverPairs.push([a, b]);
        }
        const before = { arrived, failures: failures.length };
        const results = runBatch(riverPairs, "river");
        results.forEach(r => {
            const { start: a, goal: b } = r;
            realLog(`  river ${where(a, 0)} -> ${where(b, 0)}: ${r.ok ? "arrived" : "FAILED"} in ${fmt(r.seconds)} s, ${fmt(r.waterSeconds)} s of it in water (straight line ${waterCellsOnLine(nav, a, b)} water cells)`);
        });
        // over a bridge: from one end to the other along its long side
        const bridgePairs: [NavPoint, NavPoint][] = [];
        for (const b of game.grid.pool.getCategory(ObjectCategory.Building)) {
            if (bridgePairs.length >= 3 || !b.definition.idString.includes("bridge") || b.layer !== Layer.Ground) continue;
            const r = b.spawnHitbox.toRectangle();
            const long = r.max.x - r.min.x > r.max.y - r.min.y;
            const cx = (r.min.x + r.max.x) / 2;
            const cy = (r.min.y + r.max.y) / 2;
            const a = nav.nearestWalkable(long ? { x: r.min.x - 8, y: cy, layer: Layer.Ground } : { x: cx, y: r.min.y - 8, layer: Layer.Ground }, 10);
            const c = nav.nearestWalkable(long ? { x: r.max.x + 8, y: cy, layer: Layer.Ground } : { x: cx, y: r.max.y + 8, layer: Layer.Ground }, 10);
            if (a && c) bridgePairs.push([a, c]);
        }
        const bridgeResults = runBatch(bridgePairs, "bridge");
        bridgeResults.forEach(r => {
            const { start: a, goal: b } = r;
            realLog(`  bridge ${where(a, 0)} -> ${where(b, 0)}: ${r.ok ? "arrived" : "FAILED"} in ${fmt(r.seconds)} s, ${fmt(r.waterSeconds)} s of it in water (straight line ${waterCellsOnLine(nav, a, b)} water cells)`);
        });
        riverOk = failures.length === before.failures;
        void before.arrived;
    }

    // between floors: from a basement to an upper floor and back, through the ground
    let layersOk = true;
    const lower = nav.grid.gridFor(Layer.Basement);
    const upper = nav.grid.gridFor(Layer.Upstairs);
    if (lower !== undefined && upper !== undefined) {
        const floorPairs: [NavPoint, NavPoint][] = [];
        for (let k = 0; k < 400 && floorPairs.length < 12; k++) {
            const [la, lb] = k % 2 ? [Layer.Basement, Layer.Upstairs] : [Layer.Upstairs, Layer.Basement];
            const a = randomFreePoint(nav, la, true);
            const b = randomFreePoint(nav, lb, true);
            if (nav.findPath(a, b) || nav.lastNoPath === "tooLong") floorPairs.push([a, b]);
        }
        const before = failures.length;
        const results = runBatch(floorPairs, "floors");
        const ok = results.filter(r => r.ok).length;
        realLog(`  basement <-> upper floor: ${ok}/${results.length} arrived`);
        for (const f of failures.slice(before)) realLog(`  FAIL ${f}`);
        layersOk = failures.length === before;
    }
    return pairsOk && riverOk && layersOk;
}

// ---------------------------------------------------------------- scenario checks and timings

function check(name: string, ok: boolean, detail: string): boolean {
    realLog(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
    return ok;
}

function checkDoor(): boolean {
    const { game, nav } = newGame("singleBuilding:shed_1");
    const site = sites(game, ["shed_1"])[0];
    const start = outsidePoint(nav, site) as NavPoint;
    const inside = nav.nearestWalkable({ ...site.top.position, layer: Layer.Ground }, 6) as NavPoint;
    const door = [...game.grid.pool.getCategory(ObjectCategory.Obstacle)].find(o => o.door !== undefined) as Obstacle;
    const player = makePlayer(game, "door");
    place(player, start);
    const follower = new PathFollower(nav, player);
    follower.setGoal(inside);
    let reported = false;
    let openedAt = -1;
    const t0 = clock;
    for (let i = 0; i < 300; i++) {
        runUntil(clock + DECISION_MS);
        const s = follower.step(game.now);
        if (s.door === door) reported = true;
        if (s.arrived) break;
        sendStep(player, s);
        if (door.door?.isOpen && openedAt < 0) openedAt = (clock - t0) / 1000;
    }
    const arrived = Math.hypot(player.position.x - inside.x, player.position.y - inside.y) < 3;
    return check("closed door", reported && openedAt >= 0 && arrived,
        `reported ${reported}, opened after ${fmt(openedAt)} s, walked through and arrived ${arrived}`);
}

function checkCrate(): boolean {
    const { game, nav } = newGame("singleBuilding:warehouse");
    const site = sites(game, ["warehouse"])[0];
    // The warehouse is open at both short ends; block one end with crates
    const wh = site.top;
    const r = wh.hitbox?.toRectangle() ?? wh.spawnHitbox.toRectangle();
    const tall = r.max.y - r.min.y > r.max.x - r.min.x;
    const endA = tall ? { x: wh.position.x, y: r.max.y } : { x: r.max.x, y: wh.position.y };
    const outsideA = nav.nearestWalkable({ x: endA.x + (tall ? 0 : 12), y: endA.y + (tall ? 12 : 0), layer: Layer.Ground }, 6) as NavPoint;
    const insideA = nav.nearestWalkable({ x: endA.x - (tall ? 0 : 12), y: endA.y - (tall ? 12 : 0), layer: Layer.Ground }, 8) as NavPoint;

    const before = nav.findPath(outsideA, insideA);
    // clear whatever is in the doorway first, then put crates across it
    const crates: Obstacle[] = [];
    for (const dx of [-6, 0, 6]) {
        const pos = tall ? { x: endA.x + dx, y: endA.y } : { x: endA.x, y: endA.y + dx };
        const crate = game.map.generateObstacle("regular_crate", pos, { layer: Layer.Ground, rotation: 0 });
        if (crate) crates.push(crate);
    }
    const blocked = nav.findPath(outsideA, insideA);
    const t = performance.now();
    for (const crate of crates) crate.damage({ amount: Infinity, source: undefined as never });
    const updateMs = performance.now() - t;
    const after = nav.findPath(outsideA, insideA);
    const shortBefore = before?.length ?? Infinity;
    // blocked: either the long way round the other end, or no way at all if the layout fills that end
    const ok = before !== undefined && after !== undefined
        && (blocked === undefined || blocked.length > shortBefore + 20) && after.length < shortBefore + 5;
    let walkOk = false;
    if (after) {
        const player = makePlayer(game, "crate");
        place(player, outsideA);
        walkOk = walk(game, player, new PathFollower(nav, player), insideA, 20).ok;
    }
    return check("crate in a doorway", ok && walkOk,
        `path ${fmt(shortBefore)} units, with ${crates.length} crates across the opening ${fmt(blocked?.length ?? -1)} (-1: no way in),`
        + ` after breaking them ${fmt(after?.length ?? -1)} (grid update ${fmt(updateMs, 2)} ms), walked ${walkOk}`);
}

function checkBreakThrough(): boolean {
    const { game, nav } = newGame("singleBuilding:warehouse");
    const site = sites(game, ["warehouse"])[0];
    const wh = site.top;
    const r = wh.hitbox?.toRectangle() ?? wh.spawnHitbox.toRectangle();
    const tall = r.max.y - r.min.y > r.max.x - r.min.x;
    const endA = tall ? { x: wh.position.x, y: r.max.y } : { x: r.max.x, y: wh.position.y };
    const endB = tall ? { x: wh.position.x, y: r.min.y } : { x: r.min.x, y: wh.position.y };
    const outside = nav.nearestWalkable({ x: endA.x + (tall ? 0 : 12), y: endA.y + (tall ? 12 : 0), layer: Layer.Ground }, 6) as NavPoint;
    const inside = nav.nearestWalkable({ x: endA.x - (tall ? 0 : 12), y: endA.y - (tall ? 12 : 0), layer: Layer.Ground }, 8) as NavPoint;
    // block both ends: only breaking gets in
    for (const end of [endA, endB]) {
        for (const dx of [-6, 0, 6]) {
            game.map.generateObstacle("regular_crate", tall ? { x: end.x + dx, y: end.y } : { x: end.x, y: end.y + dx }, { layer: Layer.Ground, rotation: 0 });
        }
    }
    const none = nav.findPath(outside, inside);
    const player = makePlayer(game, "breaker");
    place(player, outside);
    player.inventory.addOrReplaceWeapon(2, "fists");
    const follower = new PathFollower(nav, player);
    follower.options = { breaking: true };
    const res = walk(game, player, follower, inside, 40, true);
    return check("breaking through", none === undefined && res.ok,
        `no path without breaking ${none === undefined}; with breaking allowed the walker hit the crates and got in: ${res.ok} in ${fmt(res.seconds)} s${res.ok ? "" : ` (${res.reason})`}`);
}

function checkTwoWalkers(): boolean {
    const { game, nav } = newGame("singleBuilding:warehouse");
    const site = sites(game, ["warehouse"])[0];
    // open ground beside the building
    const out = outsidePoint(nav, site) as NavPoint;
    const center = nav.nearestWalkable({ x: out.x, y: out.y + 30, layer: Layer.Ground }, 8) as NavPoint;
    const results: string[] = [];
    let ok = true;
    // players do not push each other: two bodies one unit apart stay so while standing
    const p1 = makePlayer(game, "one");
    const p2 = makePlayer(game, "two");
    place(p1, center);
    place(p2, { ...center, x: center.x + 1 });
    runUntil(clock + 200);
    const apart = Math.hypot(p1.position.x - p2.position.x, p1.position.y - p2.position.y);
    for (const [dx, dy] of [[25, 0], [0, 25]]) {
        const a = nav.nearestWalkable({ x: center.x - dx, y: center.y - dy, layer: Layer.Ground }, 8) as NavPoint;
        const b = nav.nearestWalkable({ x: center.x + dx, y: center.y + dy, layer: Layer.Ground }, 8) as NavPoint;
        place(p1, a);
        place(p2, b);
        const [r1, r2] = walkMany(game, [
            { player: p1, follower: new PathFollower(nav, p1), goal: center, limit: 20 },
            { player: p2, follower: new PathFollower(nav, p2), goal: center, limit: 20 }
        ]);
        const d1 = Math.hypot(p1.position.x - center.x, p1.position.y - center.y);
        const d2 = Math.hypot(p2.position.x - center.x, p2.position.y - center.y);
        ok &&= r1.ok && r2.ok && d1 <= Tuning.ai.arriveDistance + 0.5 && d2 <= Tuning.ai.arriveDistance + 0.5;
        results.push(`${r1.ok ? "arrived" : r1.reason} ${fmt(r1.seconds)} s at ${fmt(d1, 2)} / ${r2.ok ? "arrived" : r2.reason} ${fmt(r2.seconds)} s at ${fmt(d2, 2)}`);
    }
    game.removePlayer(p1);
    game.removePlayer(p2);
    return check("two walkers, same point, opposite sides", ok,
        `${results.join("; ")} units from it (players do not collide with each other: two bodies placed 1 unit apart are ${fmt(apart, 2)} apart after 0.2 s, so this only shows both get there)`);
}

function checkMovingGoal(): boolean {
    const { game, nav } = newGame("singleBuilding:red_house");
    const site = sites(game, ["red_house"])[0];
    const start = outsidePoint(nav, site) as NavPoint;
    const chaser = makePlayer(game, "chaser");
    const runner = makePlayer(game, "runner");
    place(chaser, start);
    const inside = nav.nearestWalkable({ ...site.top.position, layer: Layer.Ground }, 8) as NavPoint;
    place(runner, inside);
    const follower = new PathFollower(nav, chaser);
    const runFollower = new PathFollower(nav, runner);
    const far = nav.nearestWalkable({ x: start.x + 60, y: start.y + 30, layer: Layer.Ground }, 10) as NavPoint;
    runFollower.setGoal(far);
    let caught = -1;
    let plans = 0;
    let lastPath: NavPath | undefined;
    for (let i = 0; i < 400 && caught < 0; i++) {
        runUntil(clock + DECISION_MS);
        // the runner walks out of the house at 60% speed
        const rs = runFollower.step(game.now);
        if (i % 5 < 3) sendStep(runner, rs);
        else sendStep(runner, { arrived: true, unreachable: false, waiting: false, doorInReach: false, blockerInReach: false });
        follower.setGoal({ x: runner.position.x, y: runner.position.y, layer: runner.layer });
        const s = follower.step(game.now);
        if (follower.path !== lastPath) {
            plans++;
            lastPath = follower.path;
        }
        if (Math.hypot(chaser.position.x - runner.position.x, chaser.position.y - runner.position.y) < 6) caught = i / 10;
        sendStep(chaser, s);
    }
    return check("moving goal", caught >= 0, `caught the runner after ${fmt(caught)} s with ${plans} path changes`);
}

function stats(values: number[]): string {
    const s = [...values].sort((a, b) => a - b);
    const q = (p: number): number => s[Math.min(s.length - 1, Math.floor(s.length * p))];
    return `median ${fmt(q(0.5) * 1000, 0)} us, p95 ${fmt(q(0.95) * 1000, 0)} us, worst ${fmt(s[s.length - 1] * 1000, 0)} us`;
}

function timings(): boolean {
    realLog("Timings (this machine; budget assumes a server about 3x slower):");
    for (const [map, scale] of [["normal", 1024 / 1632], ["normal", undefined]] as const) {
        const { game, nav } = newGame(map, scale);
        const label = `${map} ${game.map.width}x${game.map.height}`;
        // build again to time it warm
        const t0 = performance.now();
        const again = new Navigation(game, { subscribe: false });
        const build = performance.now() - t0;
        realLog(`  ${label}: grid build ${fmt(build, 0)} ms (first ${fmt(nav.buildTime, 0)} ms), layers [${nav.grid.layers.map(l => l.layer).join(",")}],`
            + ` grid ${fmt(nav.grid.memoryBytes / 1048576)} MB + search scratch ${fmt(nav.search.memoryBytes / 1048576)} MB`
            + ` + reachability ${fmt((nav.components.memoryBytes + nav.componentsBreaking.memoryBytes) / 1048576)} MB = ${fmt(nav.memoryBytes / 1048576)} MB`);
        // warm up the JIT before measuring
        for (let i = 0; i < 200; i++) nav.findPath(randomFreePoint(nav, Layer.Ground), randomFreePoint(nav, Layer.Ground));
        void again;

        const g = nav.grid;
        const local: number[] = [];
        const wide: number[] = [];
        const expandedWide: number[] = [];
        let failedLocal = 0, failedWide = 0;
        let slowest = 0;
        let slowLocal = "";
        for (let i = 0; i < 1000; i++) {
            const a = randomFreePoint(nav, Layer.Ground);
            const near = nav.nearestWalkable({ x: a.x + (Math.random() - 0.5) * 160, y: a.y + (Math.random() - 0.5) * 160, layer: Layer.Ground }, 6) ?? randomFreePoint(nav, Layer.Ground);
            let t = performance.now();
            const lp = nav.findPath(a, near);
            if (lp === undefined) failedLocal++;
            local.push(performance.now() - t);
            if (local[local.length - 1] > slowest) {
                slowest = local[local.length - 1];
                slowLocal = `${fmt(slowest, 2)} ms, ${lp ? `found, length ${fmt(lp.length, 0)}` : "no path"}, ${nav.lastExpanded} cells expanded`;
            }
            const b = randomFreePoint(nav, Layer.Ground);
            t = performance.now();
            if (nav.findPath(a, b) === undefined) failedWide++;
            wide.push(performance.now() - t);
            expandedWide.push(nav.lastExpanded);
        }
        realLog(`  ${label}: 1000 paths within 80 units: ${stats(local)} (${failedLocal} without a path; slowest: ${slowLocal})`);
        realLog(`  ${label}: 1000 paths between random points anywhere: ${stats(wide)} (${failedWide} without a path, median ${[...expandedWide].sort((a, b) => a - b)[500]} cells expanded)`);

        const los: number[] = [];
        let seen = 0;
        for (let i = 0; i < 10000; i++) {
            const a = randomFreePoint(nav, Layer.Ground);
            const b = { x: a.x + (Math.random() - 0.5) * 80, y: a.y + (Math.random() - 0.5) * 80, layer: Layer.Ground };
            const t = performance.now();
            if (nav.hasLineOfSight(a, b)) seen++;
            los.push(performance.now() - t);
        }
        realLog(`  ${label}: 10000 line-of-sight checks up to 57 units: ${stats(los)} (${seen} clear)`);

        const straight: number[] = [];
        for (let i = 0; i < 10000; i++) {
            const a = randomFreePoint(nav, Layer.Ground);
            const b = { x: a.x + (Math.random() - 0.5) * 60, y: a.y + (Math.random() - 0.5) * 60, layer: Layer.Ground };
            const t = performance.now();
            nav.canWalkStraight(a, b);
            straight.push(performance.now() - t);
        }
        realLog(`  ${label}: 10000 canWalkStraight up to 42 units: ${stats(straight)}`);
        void g;
    }
    return true;
}

function checkSight(): boolean {
    // Through a wall no, through a doorway yes, ground to basement no
    const { game, nav } = newGame("singleBuilding:small_bunker");
    const site = sites(game, ["small_bunker"])[0];
    const basement = site.members.find(b => b.layer === Layer.Basement);
    const stair = [...game.grid.pool.getCategory(ObjectCategory.Obstacle)].find(o => o.definition.isStair);
    if (basement === undefined || stair === undefined) return check("line of sight", false, "no basement or stair in small_bunker");
    const room = basement.position;
    const above = { x: room.x, y: room.y, layer: Layer.Ground };
    const below = { x: room.x, y: room.y + 2, layer: Layer.Basement };
    const throughFloor = nav.hasLineOfSight(above, below);
    const sameRoom = nav.hasLineOfSight({ ...below, x: below.x - 8 }, { ...below, x: below.x + 8 });
    return check("line of sight", !throughFloor && sameRoom,
        `ground over the bunker sees the basement room: ${throughFloor} (should be false); across the basement room: ${sameRoom} (should be true)`);
}

// ---------------------------------------------------------------- checks against past failures

/** A new follower, or one that was not stepped for a while, heads for the first corner it can walk straight to, not past the corners. */
function checkFirstStep(): boolean {
    const { game, nav } = newGame("normal");
    let bad = 0, tried = 0;
    const details: string[] = [];
    const player = makePlayer(game, "first");
    for (let i = 0; i < 60; i++) {
        const a = randomFreePoint(nav, Layer.Ground);
        const b = randomFreePoint(nav, Layer.Ground);
        const path = nav.findPath(a, b);
        if (path === undefined || path.points.length < 4) continue;
        tried++;
        place(player, a);
        runUntil(clock + 50);
        const f = new PathFollower(nav, player);
        f.setGoal(b);
        f.step(game.now);
        const at = f.path?.points[f.index];
        // skipped corners must be ones already reached (within a cell of the start) or cut by a straight walk
        const skipped = f.path?.points.slice(1, f.index) ?? [];
        const fine = at !== undefined && (
            skipped.every(p => Math.hypot(p.x - a.x, p.y - a.y) <= nav.grid.cellSize)
            || nav.canWalkStraight({ x: player.position.x, y: player.position.y, layer: player.layer }, at)
        );
        // and once more after a jump to another place, as after a respawn: a new path from there
        let c = randomFreePoint(nav, Layer.Ground);
        while (Math.hypot(c.x - a.x, c.y - a.y) < 50) c = randomFreePoint(nav, Layer.Ground);
        place(player, c);
        runUntil(clock + DECISION_MS);
        const s2 = f.step(game.now);
        const at2 = f.path?.points[f.index];
        const skipped2 = f.path?.points.slice(1, f.index) ?? [];
        // (waiting is fine too: the path search was too long for one go and carries on;
        // so is "unreachable": there is no way from the new place)
        const fine2 = ((s2.waiting || s2.unreachable) && f.path === undefined) || at2 !== undefined && f.path !== undefined && Math.hypot(f.path.points[0].x - c.x, f.path.points[0].y - c.y) < 1 && (
            skipped2.every(p => Math.hypot(p.x - c.x, p.y - c.y) <= nav.grid.cellSize)
            || nav.canWalkStraight({ x: c.x, y: c.y, layer: Layer.Ground }, at2)
        );
        if (!fine || !fine2) {
            if (process.env.NAV_DEBUG) realLog(JSON.stringify({ a, b, c, s2, p0: f.path?.points[0], p1: f.path?.points[1], pos: player.position, layer: player.layer, idx: f.index, len: f.path?.points.length }));
            bad++;
            if (details.length < 3) details.push(`${where(a, 0)} -> ${where(b, 0)}: ${fine ? "after the jump" : "at the start"} heading for corner ${f.index} of ${f.path?.points.length}`);
        }
    }
    return check("first step heads for a corner in reach", bad === 0 && tried > 20,
        `${tried - bad}/${tried} fresh followers walk to their first corner (or one in straight reach), and after a jump plan again from where they are${details.length ? `; ${details.join("; ")}` : ""}`);
}

/**
 * Every step the search may take onto a stair really changes the layer in the
 * engine: a player put on the step's first cell and walked towards the second ends
 * up on the stair's layer. The normal map has a cargo ship whose hull stands between
 * the ground and its stair.
 */
function checkStairSteps(): boolean {
    let tested = 0, bad = 0, refused = 0, refusedButWorks = 0;
    const details: string[] = [];
    const maps = ["normal", ...["blue_house_special", "small_bunker", "barn", "headquarters"].map(id => `singleBuilding:${id}`)];
    for (const map of maps) {
    if (map === "normal") seed(99);
    const { game, nav } = newGame(map);
    const g = nav.grid;
    const { width, cells } = g;
    const player = makePlayer(game, "stairs");
    const search = nav.search as unknown as { stairEntry?: (li: number, a: number, b: number) => boolean };
    for (const lg of g.layers) {
        if (lg.layer % 2 !== 0) continue;
        for (let c = 0; c < cells; c++) {
            const to = lg.stairTo[c];
            if (to === 127 || to === lg.layer) continue;
            const target = g.gridFor(to as LayerEnum);
            if (target === undefined || !g.passable(target, c, false, false)) continue;
            for (const d of [1, -1, width, -width]) {
                const a = c - d;
                if (a < 0 || a >= cells || !g.free(lg, a) || lg.stairTo[a] !== 127) continue;
                // the same rule as the search, doors and crates aside
                const allowed = g.passable(lg, c, false, false) || (search.stairEntry?.(lg.index, a, c) ?? false);
                if (allowed) tested++;
                else refused++;
                const from = { x: g.centerX(a), y: g.centerY(a), layer: lg.layer };
                place(player, from);
                runUntil(clock + 50);
                const angle = Math.atan2(g.centerY(c) - from.y, g.centerX(c) - from.x);
                let changed = false;
                for (let k = 0; k < 6 && !changed; k++) {
                    sendStep(player, { angle, arrived: false, unreachable: false, waiting: false, doorInReach: false, blockerInReach: false });
                    runUntil(clock + 50);
                    if (player.layer !== lg.layer) changed = true;
                }
                if (!allowed) {
                    if (changed) {
                        refusedButWorks++;
                        if (details.length < 4) details.push(`${map}: refused ${where(from, from.layer)} towards ${where({ x: g.centerX(c), y: g.centerY(c) }, to)}, which works`);
                    }
                } else if (!changed) {
                    bad++;
                    if (details.length < 4) details.push(`${map}: ${where(from, from.layer)} towards ${where({ x: g.centerX(c), y: g.centerY(c) }, to)} stayed on ${player.layer} at ${where(player.position, player.layer)} next to ${nearby(game, player)}`);
                }
            }
        }
    }
    game.removePlayer(player);
    }
    return check("steps onto stairs change the layer", bad === 0 && tested > 20,
        `${tested - bad}/${tested} stair steps the search may take change the layer in the engine; of ${refused} it refuses, ${refusedButWorks} would have worked${details.length ? `; ${details.join("; ")}` : ""}`);
}

/** The reachability labels never call two nodes apart that one step joins (in either direction), around every stair. */
function checkLabels(): boolean {
    let checked = 0, bad = 0;
    const details: string[] = [];
    for (const map of ["normal", "singleBuilding:blue_house_special", "singleBuilding:headquarters", "singleBuilding:barn"]) {
        const { nav } = newGame(map);
        const g = nav.grid;
        const { width, height, cells } = g;
        for (const lg of g.layers) {
            for (let c = 0; c < cells; c++) {
                if (lg.stairTo[c] === 127) continue;
                const x = c % width;
                const y = (c - x) / width;
                for (const [nx, ny] of [[x, y], [x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
                    if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
                    const nc = ny * width + nx;
                    for (const from of g.layers) {
                        if (!g.passable(from, nc, true, false)) continue;
                        const node = from.index * cells + nc;
                        for (const [mx, my] of [[nx + 1, ny], [nx - 1, ny], [nx, ny + 1], [nx, ny - 1]]) {
                            if (mx < 0 || my < 0 || mx >= width || my >= height) continue;
                            const mc = my * width + mx;
                            const st = from.stairTo[mc];
                            const toGrid = st === 127 || st === from.layer ? from : g.gridFor(st as LayerEnum);
                            if (toGrid === undefined || !g.passable(toGrid, mc, true, false)) continue;
                            const next = toGrid.index * cells + mc;
                            checked++;
                            if (!nav.components.connected(node, next) || !nav.components.connected(next, node)) {
                                bad++;
                                if (details.length < 3) details.push(`${map} (${g.centerX(nc)}, ${g.centerY(nc)}) layer ${from.layer} -> layer ${toGrid.layer}`);
                            }
                        }
                    }
                }
            }
        }
    }
    return check("reachability labels around stairs", bad === 0 && checked > 1000,
        `${checked - bad}/${checked} single steps around stairs labelled connected both ways${details.length ? `; ${details.join("; ")}` : ""}`);
}

/** A goal too far for one search: findPath says "too long" (and does not remember it); a follower's search carries on over its next decisions and it gets there. */
function checkTooLong(): boolean {
    seed(23);
    const { game, nav } = newGame("normal");
    const saved = Tuning.ai.pathMaxExpansions;
    (Tuning.ai as { pathMaxExpansions: number }).pathMaxExpansions = 1500;
    try {
        let a: NavPoint | undefined, b: NavPoint | undefined;
        for (let k = 0; k < 200; k++) {
            const p = randomFreePoint(nav, Layer.Ground);
            const q = randomFreePoint(nav, Layer.Ground);
            const d = Math.hypot(p.x - q.x, p.y - q.y);
            if (d < 250 || d > 400) continue;
            if (nav.findPath(p, q) === undefined && nav.lastNoPath === "tooLong") {
                a = p;
                b = q;
                break;
            }
        }
        if (a === undefined || b === undefined) return check("goal too far for one search", false, "found no pair to try");
        nav.findPath(a, b);
        const again = nav.lastExpanded;
        const reason = nav.lastNoPath;
        const player = makePlayer(game, "far");
        place(player, a);
        runUntil(clock + 50);
        const res = walk(game, player, new PathFollower(nav, player), b, 120);
        return check("goal too far for one search", reason === "tooLong" && again > 0 && res.ok,
            `with a limit of 1500 cells ${where(a, 0)} -> ${where(b, 0)} is "${reason}", asked again it searched again (${again} cells); a follower carried the search on: ${res.ok ? `arrived in ${fmt(res.seconds)} s` : res.reason}`);
    } finally {
        (Tuning.ai as { pathMaxExpansions: number }).pathMaxExpansions = saved;
    }
}

/** 75 followers given fresh goals and all stepped in the same tick: the planning budget serves them in turn. */
function checkCrowd(): boolean {
    seed(5);
    const { game, nav } = newGame("normal");
    const ws: Array<{ player: Player, f: PathFollowerClass, firstMove: number }> = [];
    for (let i = 0; i < 75; i++) {
        const player = makePlayer(game, "crowd");
        place(player, randomFreePoint(nav, Layer.Ground));
        ws.push({ player, f: new PathFollower(nav, player), firstMove: -1 });
    }
    runUntil(clock + 50);
    for (const w of ws) w.f.setGoal(randomFreePoint(nav, Layer.Ground));
    let worst = 0;
    for (let round = 0; round < 60; round++) {
        runUntil(clock + DECISION_MS);
        const t = performance.now();
        for (const w of ws) {
            const s = w.f.step(game.now);
            // moving, or answered without moving (no way there, or already there)
            if (w.firstMove < 0 && (s.angle !== undefined || s.unreachable || s.arrived)) w.firstMove = round;
            sendStep(w.player, s);
        }
        worst = Math.max(worst, performance.now() - t);
    }
    const fm = ws.map(w => w.firstMove).sort((a, b) => a - b);
    const never = fm.filter(x => x < 0).length;
    const max = fm[fm.length - 1];
    // two slots a tick, a few short searches per slot: the whole crowd within about a second
    return check("a crowd plans in turn", never === 0 && max <= 12,
        `75 fresh followers stepped in one tick each decision: decisions until moving (or told there is no way) median ${fm[37]}, last ${max} (${never} never answered); slowest decision round ${fmt(worst, 1)} ms`);
}

/** A door the brain never opens: the follower stops trying within a few seconds instead of standing there. */
function checkDoorNeverOpened(): boolean {
    const { game, nav } = newGame("singleBuilding:shed_1");
    const site = sites(game, ["shed_1"])[0];
    const start = outsidePoint(nav, site) as NavPoint;
    const inside = nav.nearestWalkable({ ...site.top.position, layer: Layer.Ground }, 6) as NavPoint;
    const player = makePlayer(game, "nodoor");
    place(player, start);
    runUntil(clock + 50);
    const follower = new PathFollower(nav, player);
    follower.setGoal(inside);
    const t0 = clock;
    let result = "timed out";
    for (let i = 0; i < 200; i++) {
        runUntil(clock + DECISION_MS);
        const s = follower.step(game.now);
        if (s.arrived) { result = "arrived"; break; }
        if (s.unreachable) { result = `gave up (${follower.lastGiveUp})`; break; }
        // never interact
        sendStep(player, { ...s, doorInReach: false });
    }
    const seconds = (clock - t0) / 1000;
    return check("a door that never opens", result.startsWith("gave up") && seconds < Tuning.ai.doorWaitTime + 6,
        `${result} after ${fmt(seconds)} s`);
}

/** Smoothed legs keep the body clear of walls, solid obstacles and (when not breaking) crates, checked against the real hitboxes every 0.25 units. */
function checkLegs(): boolean {
    let legs = 0, bad = 0, worst = 0;
    const details: string[] = [];
    for (const map of ["normal", "singleBuilding:headquarters", "singleBuilding:port_main_office", "singleBuilding:blue_house_special"]) {
        const { game, nav } = newGame(map);
        const g = nav.grid;
        const player = makePlayer(game, "legs");
        const probe = player.hitbox.clone() as { radius: number, position: { x: number, y: number } } & Hitbox;
        const overlap = (x: number, y: number, layer: number, r: number): string | undefined => {
            probe.radius = r;
            probe.position.x = x;
            probe.position.y = y;
            for (const o of game.grid.intersectsHitbox(probe, layer as LayerEnum)) {
                if (!(o.isObstacle || o.isBuilding) || !o.collidable || !o.hitbox) continue;
                if (o.isObstacle && (o.definition.isStair || o.door !== undefined)) continue;
                if (o.hitbox.collidesWith(probe)) return o.definition.idString;
            }
            return undefined;
        };
        const evenLayers = g.layers.filter(l => l.layer % 2 === 0);
        for (let i = 0; i < (map === "normal" ? 200 : 120); i++) {
            const la = evenLayers[Math.floor(Math.random() * evenLayers.length)].layer;
            const lb = evenLayers[Math.floor(Math.random() * evenLayers.length)].layer;
            const p = nav.findPath(randomFreePoint(nav, la, true), randomFreePoint(nav, lb, true));
            if (!p) continue;
            for (let k = 1; k < p.points.length; k++) {
                const u = p.points[k - 1], v = p.points[k];
                if (u.layer !== v.layer) continue;
                legs++;
                const n = Math.max(2, Math.ceil(Math.hypot(v.x - u.x, v.y - u.y) / 0.25));
                let legWorst = 0, what = "";
                for (let st = 1; st < n; st++) {
                    const x = u.x + (v.x - u.x) * st / n, y = u.y + (v.y - u.y) * st / n;
                    const hit = overlap(x, y, u.layer, g.playerRadius - 0.25);
                    if (hit === undefined) continue;
                    // how deep
                    let lo = 0, hi = g.playerRadius - 0.25;
                    for (let it = 0; it < 12; it++) {
                        const m = (lo + hi) / 2;
                        if (overlap(x, y, u.layer, m) !== undefined) hi = m; else lo = m;
                    }
                    const depth = g.playerRadius - hi;
                    if (depth > legWorst) { legWorst = depth; what = `${hit} at ${where({ x, y }, u.layer)}`; }
                }
                worst = Math.max(worst, legWorst);
                if (legWorst > 0.25) {
                    bad++;
                    if (details.length < 3) details.push(`${map}: ${fmt(legWorst, 2)} into ${what}`);
                }
            }
        }
        game.removePlayer(player);
    }
    return check("smoothed legs keep clear", bad === 0 && legs > 500,
        `${legs - bad}/${legs} legs never bring the body more than 0.25 units into a wall, a solid obstacle or a crate (worst ${fmt(worst, 2)})${details.length ? `; ${details.join("; ")}` : ""}`);
}

// ---------------------------------------------------------------- main

function scenarioChecks(): boolean[] {
    return [
        checkDoor(), checkCrate(), checkBreakThrough(), checkTwoWalkers(), checkMovingGoal(), checkSight(),
        checkFirstStep(), checkStairSteps(), checkLabels(), checkTooLong(), checkCrowd(), checkDoorNeverOpened(), checkLegs()
    ];
}

async function main(): Promise<void> {
    await load();
    const [mode = "default", ...rest] = process.argv.slice(2);
    const t0 = realNow();
    let ok = true;

    switch (mode) {
        case "buildings":
            ok = testBuildings(rest.length ? rest : DEFAULT_BUILDINGS);
            break;
        case "map":
            ok = testMapBuildings(rest[0] ?? "normal", rest.slice(1));
            break;
        case "pairs": {
            const seeds = rest.slice(2).map(Number);
            if (seeds.length === 0) {
                ok = testPairs(rest[0] ?? "normal", Number(rest[1] ?? 200));
            } else {
                for (const n of seeds) {
                    realLog(`Seed ${n}`);
                    seed(n);
                    ok = testPairs(rest[0] ?? "normal", Number(rest[1] ?? 200)) && ok;
                }
            }
            break;
        }
        case "checks":
            ok = [...scenarioChecks(), timings()].every(Boolean);
            break;
        case "default":
            ok = testBuildings(DEFAULT_BUILDINGS);
            ok = scenarioChecks().every(Boolean) && ok;
            break;
        case "all":
            ok = testBuildings(DEFAULT_BUILDINGS);
            ok = scenarioChecks().every(Boolean) && ok;
            for (const n of [11, 23, 99, 31337]) {
                realLog(`Seed ${n}`);
                seed(n);
                ok = testPairs("normal", 200) && ok;
            }
            break;
        default:
            realLog(`Unknown mode ${mode}`);
            ok = false;
    }

    currentGame?.kill();
    quiet = false;
    realLog(`${ok ? "ALL PASSED" : "SOME FAILED"} (${fmt((realNow() - t0) / 1000)} s wall time)`);
    process.exit(ok ? 0 : 1);
}

void main();
