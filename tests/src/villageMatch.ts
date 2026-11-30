/**
 * Plays a whole `village` match headless with socketless players on a virtual clock, so five
 * minutes of game time take seconds. Checks that the match starts, that every gas circle lies
 * inside the one before it, that the zone closes on a point inside the village core, and that one
 * player wins. Prints the game time the match took.
 *
 *     cd tests && bun src/villageMatch.ts [players=30] [seed=1]
 *
 * The players walk toward the nearest player they can see and shoot it, head for the next safe
 * zone when they are in the gas, and walk round whatever they are stuck on. They are not the real
 * bots; they only make a match end the way one would. The clock starts at a fixed time and
 * Math.random is seeded, so a seed always gives the same match.
 */
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

// biome-ignore lint/suspicious/noExplicitAny: the server is loaded at run time, so its objects are untyped here
type AnyObject = any;

const PLAYERS = Number(process.argv[2] ?? 30);
const SEED = Number(process.argv[3] ?? 1);
const MAX_SECONDS = 900;
const SERVER = path.resolve(__dirname, "../../server/src");

// ---- seeded Math.random and a virtual clock, installed before the game is loaded
{
    let a = SEED >>> 0;
    Math.random = () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
interface Timer { id: number, due: number, fn: (...a: unknown[]) => void, args: unknown[] }
// A fixed start, so that a seed always gives the same match
let clock = 1_700_000_000_000;
const start = clock;
let nextId = 1;
const timers = new Map<number, Timer>();
Date.now = () => clock;
(globalThis as AnyObject).setTimeout = (fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const id = nextId++;
    timers.set(id, { id, due: clock + Math.max(0, ms || 0), fn, args });
    return id;
};
(globalThis as AnyObject).clearTimeout = (id: unknown) => { timers.delete(id as number); };

function useTestConfig(): void {
    const dir = mkdtempSync(path.join(tmpdir(), "village-match-"));
    const file = path.join(dir, "config.json");
    writeFileSync(file, JSON.stringify({
        hostname: "127.0.0.1",
        port: 18301,
        map: "village",
        teamMode: "solo",
        spawn: { mode: "default" },
        maxPlayersPerGame: 80,
        maxGames: 1,
        region: { id: "test", name: "Test" },
        clientBuild: { file: path.join(dir, "missing-build.json") },
        identitySecret: "village-match",
        matchLog: false
    }));
    process.env.SERVER_CONFIG = file;
    process.env.MATCH_LOG = "off";
}

async function main(): Promise<void> {
    useTestConfig();
    const { Game } = await import(path.join(SERVER, "game.ts")) as AnyObject;
    const { GamePlugin } = await import(path.join(SERVER, "pluginManager.ts")) as AnyObject;
    const { VillageLayout } = await import(path.join(SERVER, "data/villageMap.ts")) as AnyObject;
    const { GameConstants, GasState } = await import("../../common/src/constants");
    const { PacketType } = await import("../../common/src/packets/packet");
    const { Platform } = await import("../../common/src/handshake");
    const { Loots } = await import("../../common/src/definitions/loots");

    const log = console.log;
    const quiet = (f: () => void): void => {
        console.log = () => { /* the game logs every join and every stage */ };
        try { f(); } finally { console.log = log; }
    };

    let game: AnyObject;
    quiet(() => { game = new Game(0, 1, "village", {}); });
    game.setGameData({ allowJoin: true });

    const result = { winner: undefined as string | undefined, winTime: 0, deaths: 0, kills: 0, gasDeaths: 0 };
    game.pluginManager.loadPlugin(class extends GamePlugin {
        protected initListeners(): void {
            this.on("player_did_die", ({ source }: AnyObject) => {
                result.deaths++;
                if (source?.isPlayer) result.kills++; else result.gasDeaths++;
            });
            this.on("player_did_win", (p: AnyObject) => {
                result.winner ??= p.name;
                result.winTime = clock - start;
            });
        }
    });

    const players: AnyObject[] = [];
    quiet(() => {
        for (let i = 0; i < PLAYERS; i++) {
            // A socket that goes nowhere makes each of them a real player to the game: a match
            // only starts while a real player is alive, and bots (players with no socket) are not
            const socket = {
                data: { teamID: undefined, autoFill: false, noName: false, isDev: false, lobbyClearing: false, weaponPreset: "" },
                send() { /* nobody is listening */ },
                close() { /* nothing to close */ }
            };
            const p = game.addPlayer(socket as never);
            game.activatePlayer(p, {
                type: PacketType.Join,
                name: `player_${i}`,
                isMobile: false,
                skin: Loots.fromString("hazel_jumpsuit"),
                emotes: Array.from({ length: 6 }, () => undefined),
                protocolVersion: GameConstants.protocolVersion,
                platform: Platform.WebDesktop,
                buildId: "bot",
                compatible: true
            });
            p.inventory.addOrReplaceWeapon(0, "ak47");
            p.inventory.getWeapon(0).ammo = 30;
            p.inventory.items.setItem("762mm", 300);
            players.push(p);
        }
    });

    // Where each player was a second ago, and a way round an obstacle it is stuck on
    const lastSpot = new Map<AnyObject, { x: number, y: number, at: number }>();
    const detour = new Map<AnyObject, { dx: number, dy: number, until: number }>();
    const think = (): void => {
        for (const p of players) {
            if (p.dead) continue;
            // They do not loot, so their spare ammunition is topped up instead; without it the last
            // two can run dry and both die to the gas in the same second, with no winner
            if (p.inventory.items.getItem("762mm") < 60) p.inventory.items.setItem("762mm", 300);
            let nearest: AnyObject;
            let best = 50 * 50;
            for (const o of game.grid.intersectsHitbox(p.screenHitbox ?? p.hitbox)) {
                if (!o.isPlayer || o === p || o.dead) continue;
                const d = (o.position.x - p.position.x) ** 2 + (o.position.y - p.position.y) ** 2;
                if (d < best) { best = d; nearest = o; }
            }
            // Out in the gas, head for the safe zone and only shoot on the way
            const inGas = game.gas.isInGas(p.position);
            const goal = !inGas && nearest ? nearest.position : game.gas.newPosition;
            let dx = goal.x - p.position.x;
            let dy = goal.y - p.position.y;

            // Stuck against a wall for a second: walk a random other way for a while
            const spot = lastSpot.get(p);
            if (!spot || clock - spot.at >= 1000) {
                if (spot && Math.hypot(p.position.x - spot.x, p.position.y - spot.y) < 1 && Math.hypot(dx, dy) > 4) {
                    const angle = Math.random() * Math.PI * 2;
                    detour.set(p, { dx: Math.cos(angle) * 10, dy: Math.sin(angle) * 10, until: clock + 1500 });
                }
                lastSpot.set(p, { x: p.position.x, y: p.position.y, at: clock });
            }
            const way = detour.get(p);
            const aimX = dx;
            const aimY = dy;
            if (way && clock < way.until) {
                dx = way.dx;
                dy = way.dy;
            }

            // A little sideways wander so nobody stays stuck on a wall corner
            const wander = Math.sin(clock / 1500 + p.id) * 4;
            p.processInputs({
                type: PacketType.Input,
                movement: { up: dy < -2 - wander, down: dy > 2 + wander, left: dx < -2 + wander, right: dx > 2 - wander },
                attacking: nearest !== undefined,
                isMobile: false,
                turning: true,
                rotation: Math.atan2(nearest ? nearest.position.y - p.position.y : aimY, nearest ? nearest.position.x - p.position.x : aimX) + (Math.random() - 0.5) * 0.3,
                distanceToMouse: 50,
                pingSeq: 0,
                actions: []
            });
        }
    };

    // Run the clock, recording every new circle
    const circles: Array<{ stage: number, x: number, y: number, r: number }> = [];
    let lastStage = -1;
    let lastThink = 0;
    let failures = 0;
    const fail = (m: string): void => { failures++; log(`  FAIL ${m}`); };

    console.log = () => { /* quiet while the match runs */ };
    try {
        while (clock - start < MAX_SECONDS * 1000 && !game.over) {
            let next: Timer | undefined;
            for (const t of timers.values()) if (!next || t.due < next.due || (t.due === next.due && t.id < next.id)) next = t;
            if (!next) break;
            timers.delete(next.id);
            clock = Math.max(clock, next.due);
            if (clock - lastThink >= 100) { lastThink = clock; think(); }
            next.fn(...next.args);
            if (game.gas.stage !== lastStage) {
                lastStage = game.gas.stage;
                if (game.gas.state === GasState.Waiting) {
                    circles.push({ stage: game.gas.stage, x: game.gas.newPosition.x, y: game.gas.newPosition.y, r: game.gas.newRadius });
                }
            }
        }
    } finally {
        console.log = log;
    }

    log("== village match");
    log(`  ${PLAYERS} players, seed ${SEED}, map ${game.map.width}x${game.map.height}`);
    for (const c of circles) log(`  stage ${String(c.stage).padStart(2)}: circle at ${c.x.toFixed(1)},${c.y.toFixed(1)} radius ${c.r.toFixed(1)}`);

    for (let i = 1; i < circles.length; i++) {
        const a = circles[i - 1];
        const b = circles[i];
        const gap = Math.hypot(b.x - a.x, b.y - a.y) + b.r - a.r;
        if (gap > 0.01) fail(`the circle of stage ${b.stage} pokes ${gap.toFixed(2)} outside the one before it`);
    }
    // The point the zone closes on is chosen when the game is made, so it can be checked whether
    // or not this match lasts until the last circle; when it does, that circle must be on it.
    const core = VillageLayout.core;
    const final = game.gas.finalPosition;
    const closing = circles.find(c => c.r === 0);
    if (circles.length === 0) fail("the gas never started");
    if (!final) fail("the map gave the gas no final point");
    else if (!core.isPointInside(final)) fail(`the zone closes at ${final.x.toFixed(1)},${final.y.toFixed(1)}, outside the village core`);
    else {
        for (const c of circles) {
            if (Math.hypot(c.x - final.x, c.y - final.y) > c.r + 0.01) fail(`the circle of stage ${c.stage} does not contain the final point`);
        }
        if (closing && Math.hypot(closing.x - final.x, closing.y - final.y) > 0.01) {
            fail(`the last circle closes at ${closing.x.toFixed(1)},${closing.y.toFixed(1)}, not on the final point`);
        }
        log(`  ok   the zone closes at ${final.x.toFixed(1)},${final.y.toFixed(1)}, inside the core ${core.min.x},${core.min.y}..${core.max.x},${core.max.y}`
            + `${closing ? " (the match reached that circle)" : " (the match ended before the last circle)"}; every circle inside the one before and around that point`);
    }

    const matchStart = game.startedTime ?? 0;
    if (result.winner === undefined) fail(`no winner after ${((clock - start) / 1000).toFixed(0)} s of game time (alive: ${game.aliveCount})`);
    else {
        const seconds = (result.winTime - (matchStart ? matchStart - start : 0)) / 1000;
        log(`  ok   ${result.winner} won after ${seconds.toFixed(1)} s of game time from the start (${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}); ${result.kills} killed by players, ${result.gasDeaths} by the gas or anything else`);
    }
    log(failures ? `${failures} check(s) failed` : "Village match check passed");
    process.exit(failures ? 1 : 0);
}

void main();
