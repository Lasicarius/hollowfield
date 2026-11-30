/*
    Headless checks of the controller that drives zombies and bots (`server/src/ai/brain.ts`).

    Each check runs in its own child process, so each gets a fresh server module with its own
    tuning (passed in the TUNING environment variable) and its own seed. Game time runs on a
    virtual clock, so minutes of play take seconds, except in the cost check, which runs in real
    time because the virtual clock under-reports the work. A "real player" is a player created
    with a stand-in socket object, so the game counts it as real.

        cd tests && bun src/aiTest.ts               # every check
        cd tests && bun src/aiTest.ts noise duels   # some of them
        COST_SECONDS=30 bun src/aiTest.ts cost       # a shorter cost run (default 120)

    Prints one line per check (and tables for some) and exits non-zero if any check fails.
*/

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHILD = process.argv.indexOf("--check");

interface CheckSpec {
    readonly name: string
    readonly what: string
    /** Tuning overrides for this check. */
    readonly tuning?: Record<string, unknown>
    readonly realTime?: boolean
}

const noBots = { match: { targetParticipants: 1 } };

const CHECKS: readonly CheckSpec[] = [
    { name: "start", what: "a lone real player gets a full match that starts within 15 s; five real players get five fewer bots" },
    { name: "idle", what: "zombies are placed as planned and idle within their wander radius", tuning: noBots },
    { name: "chase", what: "a zombie chases and hits a player in sight, and gives up after losing it", tuning: noBots },
    { name: "noise", what: "a shot pulls in idle zombies within earshot, with the emote, and nobody beyond", tuning: noBots },
    { name: "buildings", what: "bots enter and leave every building, and nobody stays stuck" },
    { name: "match", what: "one idle real player plus bots and zombies play to a winner" },
    { name: "duels", what: "an average human beats a bot clearly more often than not, and the bot wins some" },
    { name: "closing", what: "an empty started match ends; an empty lobby is cleared and refills" },
    {
        name: "cost",
        what: "real time, 30 participants and 40 zombies: tick plus ai",
        tuning: { match: { targetParticipants: 30 }, zombies: { initialCount: 40, maxAlive: 40 } },
        realTime: true
    }
];

// ======================================================================== parent

async function parent(): Promise<void> {
    const wanted = process.argv.slice(2).filter(a => !a.startsWith("-"));
    const run = wanted.length > 0 ? CHECKS.filter(c => wanted.includes(c.name)) : CHECKS;
    let failed = 0;
    let passed = 0;
    for (const check of run) {
        console.log(`== ${check.name}: ${check.what}`);
        const child = Bun.spawn([process.execPath, process.argv[1], "--check", check.name], {
            cwd: process.cwd(),
            env: { ...process.env, TUNING: JSON.stringify(check.tuning ?? {}) },
            stdout: "pipe",
            stderr: "pipe"
        });
        const out = await new Response(child.stdout).text();
        const err = await new Response(child.stderr).text();
        const code = await child.exited;
        process.stdout.write(out);
        const fails = (out.match(/^ {2}FAIL/gm) ?? []).length;
        const oks = (out.match(/^ {2}ok/gm) ?? []).length;
        passed += oks;
        failed += fails;
        if (code !== 0 && fails === 0) {
            failed++;
            console.log(`  FAIL  the check exited with code ${code}`);
            console.log(err.split("\n").slice(-20).join("\n"));
        }
    }
    console.log(`${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
}

// ======================================================================== child

const checkName = CHILD === -1 ? "" : process.argv[CHILD + 1];
const spec = CHECKS.find(c => c.name === checkName) ?? { name: "", what: "", realTime: true };

const dir = mkdtempSync(join(tmpdir(), "ai-test-"));
const configPath = join(dir, "config.json");
writeFileSync(configPath, JSON.stringify({
    hostname: "127.0.0.1",
    port: 18360,
    map: "village",
    teamMode: "solo",
    spawn: { mode: "default" },
    minTeamsToStart: 2,
    maxPlayersPerGame: 80,
    maxGames: 1,
    region: { id: "test", name: "Test" },
    clientBuild: { file: join(dir, "build.json") },
    identitySecret: "ai-test-secret",
    matchLog: false
}));
process.env.SERVER_CONFIG = configPath;
process.env.NODE_ENV = "production";
delete process.env.MATCH_LOG;

// ------------------------------------------------------------------ seeded random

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

// ------------------------------------------------------------------ virtual clock

interface VirtualTimer { readonly id: number, readonly due: number, readonly fn: (...args: unknown[]) => void, readonly args: unknown[] }

let clock = 1_700_000_000_000;
let nextTimerId = 1;
const timers = new Map<number, VirtualTimer>();

if (!spec.realTime) {
    Date.now = () => clock;
    (globalThis as { setTimeout: unknown }).setTimeout = (fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
        const id = nextTimerId++;
        timers.set(id, { id, due: clock + Math.max(0, ms || 0), fn, args });
        return id;
    };
    (globalThis as { clearTimeout: unknown }).clearTimeout = (id: unknown) => { timers.delete(id as number); };
}

/** Runs every timer due in the next `ms` milliseconds of game time, in order. */
function advance(ms: number): void {
    const end = clock + ms;
    for (;;) {
        let next: VirtualTimer | undefined;
        for (const timer of timers.values()) {
            if (next === undefined || timer.due < next.due || (timer.due === next.due && timer.id < next.id)) next = timer;
        }
        if (next === undefined || next.due > end) break;
        timers.delete(next.id);
        clock = Math.max(clock, next.due);
        next.fn(...next.args);
    }
    clock = end;
}

// ------------------------------------------------------------------ reporting

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
    if (!ok) failures++;
    console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const fmt = (n: number, d = 1): string => n.toFixed(d);

async function child(): Promise<void> {
    const { GameConstants, InputActions, Layer, TeamMode } = await import("../../common/src/constants");
    const { Platform } = await import("../../common/src/handshake");
    const { Skins } = await import("../../common/src/definitions/items/skins");
    const { PacketType } = await import("../../common/src/packets/packet");
    const { Vec } = await import("../../common/src/utils/vector");
    const { Game } = await import("../../server/src/game");
    const { GamePlugin } = await import("../../server/src/pluginManager");
    const { Tuning } = await import("../../server/src/data/tuning");
    const { AiPlugin } = await import("../../server/src/ai/brain");
    const { ZombieState } = await import("../../server/src/ai/zombie");
    const { openGround } = await import("../../server/src/ai/placement");

    type GameT = InstanceType<typeof Game>;
    type PlayerT = GameT["livingPlayers"] extends Set<infer P> ? P : never;
    type Vector = ReturnType<typeof Vec>;

    const quiet = <T>(f: () => T): T => {
        const log = console.log;
        console.log = () => { /* the game logs every join */ };
        try { return f(); } finally { console.log = log; }
    };

    let gameId = 0;
    function newGame(seed: number, map = "village"): GameT {
        seedRandom(seed);
        const game = quiet(() => new Game(gameId++, TeamMode.Solo, map));
        game.setGameData({ allowJoin: true });
        return game;
    }
    function endGame(game: GameT): void {
        quiet(() => { game.kill(); advance(100); });
    }
    const run = (seconds: number): void => quiet(() => advance(seconds * 1000));

    function addRealPlayer(game: GameT, name: string): PlayerT {
        const socket = {
            data: { teamID: undefined, autoFill: false, noName: false, isDev: false, lobbyClearing: false, weaponPreset: "" },
            send() { /* nobody is listening */ },
            close() { /* nothing to close */ }
        };
        return quiet(() => {
            const player = game.addPlayer(socket as never);
            if (player === undefined) throw new Error("addPlayer refused a real player");
            game.activatePlayer(player, {
                type: PacketType.Join,
                protocolVersion: GameConstants.protocolVersion,
                platform: Platform.WebDesktop,
                buildId: "test",
                compatible: true,
                name,
                isMobile: true,
                skin: Skins.fromString("survivor"),
                emotes: []
            });
            return player;
        });
    }
    function teleport(player: PlayerT, position: Vector, layer = Layer.Ground): void {
        player.position = Vec.clone(position);
        player.layer = layer;
        player.updateObjects = true;
        player.game.grid.updateObject(player);
        player.setDirty();
    }
    function drive(player: PlayerT, angle: number | undefined, attacking = false, rotation?: number, actions: Array<{ type: number }> = []): void {
        player.processInputs({
            type: PacketType.Input,
            movement: { up: false, down: false, left: false, right: false },
            attacking,
            actions: actions as never,
            pingSeq: 0,
            isMobile: true,
            mobile: { moving: angle !== undefined, angle: angle ?? 0 },
            turning: true,
            rotation: rotation ?? angle ?? player.rotation,
            distanceToMouse: 30
        });
    }
    const brainOf = (game: GameT): InstanceType<typeof AiPlugin> => {
        const brain = AiPlugin.of(game);
        if (brain === undefined) throw new Error("the game has no controller");
        return brain;
    };
    const participants = (game: GameT): number => [...game.livingPlayers].filter(p => !p.isZombie).length;
    const dist = (a: Vector, b: Vector): number => Math.hypot(a.x - b.x, a.y - b.y);

    /** Records plugin events for a game. */
    function listen(game: GameT): {
        emotes: Array<{ player: PlayerT, at: number }>
        deaths: Array<{ player: PlayerT, source: unknown, at: number }>
        damage: Array<{ player: PlayerT, source: unknown, amount: number, at: number }>
        winner?: PlayerT
        winAt: number
    } {
        const record = {
            emotes: [] as Array<{ player: PlayerT, at: number }>,
            deaths: [] as Array<{ player: PlayerT, source: unknown, at: number }>,
            damage: [] as Array<{ player: PlayerT, source: unknown, amount: number, at: number }>,
            winner: undefined as PlayerT | undefined,
            winAt: 0
        };
        game.pluginManager.loadPlugin(class TestListener extends GamePlugin {
            protected initListeners(): void {
                this.on("player_did_emote", ({ player }) => { record.emotes.push({ player, at: game.now }); });
                this.on("player_did_die", ({ player, source }) => { record.deaths.push({ player, source, at: game.now }); });
                this.on("player_did_piercing_damaged", ({ player, source, amount }) => { record.damage.push({ player, source, amount, at: game.now }); });
                this.on("player_did_win", player => { record.winner ??= player; record.winAt = game.now; });
            }
        });
        return record;
    }

    switch (checkName) {
        // ============================================================== 1. start
        case "start": {
            for (const humans of [1, 5]) {
                const game = newGame(11 + humans);
                const t0 = game.now;
                for (let i = 0; i < humans; i++) addRealPlayer(game, `human ${i}`);
                let startedAt: number | undefined;
                let fullAt: number | undefined;
                for (let s = 0; s < 150 && (startedAt === undefined || fullAt === undefined); s++) {
                    run(0.1);
                    if (startedAt === undefined && game.startedTime !== Number.MAX_VALUE) startedAt = game.now - t0;
                    if (fullAt === undefined && participants(game) >= Tuning.match.targetParticipants) fullAt = game.now - t0;
                }
                const bots = [...game.livingPlayers].filter(p => p.isBot).length;
                const names = new Set([...game.livingPlayers].filter(p => p.isBot).map(p => p.name));
                check(
                    `${humans} real player${humans > 1 ? "s" : ""}: ${Tuning.match.targetParticipants} participants and the match started within 15 s`,
                    startedAt !== undefined && fullAt !== undefined && startedAt <= 15000 && fullAt <= 15000,
                    `started at ${fmt((startedAt ?? NaN) / 1000)} s, full at ${fmt((fullAt ?? NaN) / 1000)} s`
                );
                check(`${humans} real player${humans > 1 ? "s" : ""}: ${Tuning.match.targetParticipants - humans} bots, no name twice`,
                    bots === Tuning.match.targetParticipants - humans && names.size === bots, `${bots} bots, ${names.size} names`);
                endGame(game);
            }
            break;
        }

        // ============================================================== 2. idle
        case "idle": {
            const game = newGame(21);
            const brain = brainOf(game);
            const human = addRealPlayer(game, "far away");
            run(2);
            const zs = [...brain.zombies.values()];
            check(`${Tuning.zombies.initialCount} zombies placed after the first real player joined`,
                zs.length === Tuning.zombies.initialCount && game.livingZombies.size === Tuning.zombies.initialCount,
                `${zs.length} driven, ${game.livingZombies.size} alive`);

            const nav = brain.navigation;
            const places = brain.places;
            const P = Tuning.zombies.placement;
            let wet = 0;
            let edge = 0;
            let closest = Infinity;
            let inBunker = 0;
            let inside = 0;
            let onStreet = 0;
            for (const z of zs) {
                const p = z.player;
                if (!openGround(nav, p.position.x, p.position.y, p.layer)) wet++;
                if (!places.awayFromEdge(p.position.x, p.position.y, P.edgeClearance - 1)) edge++;
                // Spacing is kept where they are placed (their anchors); they wander afterwards
                for (const o of zs) if (o !== z) closest = Math.min(closest, dist(o.anchor, z.anchor));
                if (p.layer === Layer.Basement) inBunker++;
                else if (places.placeAt(p.position.x, p.position.y, p.layer) !== undefined) inside++;
                else if (places.streets.some(s => s.isPointInside(p.position))) onStreet++;
            }
            check("none in water, on a stair or off the floor", wet === 0, `${wet}`);
            check("none near the band where players start", edge === 0, `${edge}`);
            check(`placed at least ${P.spacing} units apart`, closest >= P.spacing - 0.01, `closest pair ${fmt(closest)} units`);
            check(`${P.bunker} in the bunker, some inside buildings, some on the streets, the rest just outside`,
                inBunker >= P.bunker && inside >= 3 && onStreet >= 3,
                `bunker ${inBunker}, inside ${inside}, street ${onStreet}, outside ${zs.length - inBunker - inside - onStreet}`);

            // A minute with nobody near
            let worst = 0;
            let notIdle = 0;
            let moved = 0;
            const startPos = new Map(zs.map(z => [z, Vec.clone(z.player.position)]));
            for (let s = 0; s < 60; s++) {
                run(1);
                drive(human, undefined);
                for (const z of zs) {
                    if (z.state !== ZombieState.Idle) notIdle++;
                    worst = Math.max(worst, dist(z.player.position, z.anchor));
                }
            }
            for (const z of zs) if (dist(z.player.position, startPos.get(z) as Vector) > 1) moved++;
            check(`a minute later every zombie still idles within ${Tuning.zombies.wanderRadius} units of its anchor`,
                notIdle === 0 && worst <= Tuning.zombies.wanderRadius + 2, `farthest ${fmt(worst)} units, ${notIdle} samples not idle`);
            check("they shamble about", moved >= zs.length * 0.6, `${moved} of ${zs.length} moved`);
            check(`still ${Tuning.zombies.initialCount} of them`, game.livingZombies.size === Tuning.zombies.initialCount, `${game.livingZombies.size}`);
            endGame(game);
            break;
        }

        default:
            console.log(`  (not written yet: ${checkName})`);
    }
}

if (CHILD === -1) {
    void parent();
} else {
    void child().then(() => process.exit(failures > 0 ? 1 : 0), error => {
        console.error(error);
        process.exit(2);
    });
}
