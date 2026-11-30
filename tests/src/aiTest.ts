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
        TUNING_EXTRA='{"bots":{"healBelow":40}}' bun src/aiTest.ts duels   # try other values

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
    { name: "doors", what: "a zombie inside a building hits a closed door open to get to a shot outside", tuning: noBots },
    {
        name: "zone",
        what: "zombies trickle in from the edge out of sight, and idle ones follow the zone",
        tuning: {
            match: { targetParticipants: 1 },
            zombies: { trickle: { startAfter: 5, interval: 2, perWave: 1 } },
            village: { gas: [{ wait: 3, shrink: 10, radius: 0.18, dps: 0 }, { wait: 120, shrink: 30, radius: 0.1, dps: 0 }] }
        }
    },
    {
        name: "buildings",
        what: "bots enter and leave every building, and nobody stays stuck (every bot that visits the church wants the bunker)",
        // By default few bots go down, so whether one does in a handful of matches is luck
        tuning: { bots: { enterBunkerChance: 1 } }
    },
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

/** Deep merge of plain objects, for TUNING_EXTRA on top of a check's own tuning. */
function merge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...a };
    for (const [k, v] of Object.entries(b)) {
        const here = out[k];
        out[k] = typeof v === "object" && v !== null && !Array.isArray(v) && typeof here === "object" && here !== null && !Array.isArray(here)
            ? merge(here as Record<string, unknown>, v as Record<string, unknown>)
            : v;
    }
    return out;
}

async function parent(): Promise<void> {
    // Extra tuning for every check, for trying values: TUNING_EXTRA='{"bots":{"healBelow":40}}'
    const extra = JSON.parse(process.env.TUNING_EXTRA ?? "{}") as Record<string, unknown>;
    const wanted = process.argv.slice(2).filter(a => !a.startsWith("-"));
    const run = wanted.length > 0 ? CHECKS.filter(c => wanted.includes(c.name)) : CHECKS;
    let failed = 0;
    let passed = 0;
    for (const check of run) {
        console.log(`== ${check.name}: ${check.what}`);
        const child = Bun.spawn([process.execPath, process.argv[1], "--check", check.name], {
            cwd: process.cwd(),
            env: { ...process.env, TUNING: JSON.stringify(merge(check.tuning ?? {}, extra)) },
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
        /** Players that take no damage at all (zombies, gas or anything else). */
        protect: Set<PlayerT>
    } {
        const record = {
            emotes: [] as Array<{ player: PlayerT, at: number }>,
            deaths: [] as Array<{ player: PlayerT, source: unknown, at: number }>,
            damage: [] as Array<{ player: PlayerT, source: unknown, amount: number, at: number }>,
            winner: undefined as PlayerT | undefined,
            winAt: 0,
            protect: new Set<PlayerT>()
        };
        game.pluginManager.loadPlugin(class TestListener extends GamePlugin {
            protected initListeners(): void {
                this.on("player_did_emote", ({ player }) => { record.emotes.push({ player, at: game.now }); });
                this.on("player_did_die", ({ player, source }) => { record.deaths.push({ player, source, at: game.now }); });
                this.on("player_did_piercing_damaged", ({ player, source, amount }) => { record.damage.push({ player, source, amount, at: game.now }); });
                this.on("player_did_win", player => { record.winner ??= player; record.winAt = game.now; });
                this.on("player_will_piercing_damaged", ({ player, amount }, event) => {
                    if (amount > 0 && record.protect.has(player)) event.cancel();
                });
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

        // ============================================================== 3. chase
        case "chase": {
            const game = newGame(31);
            const brain = brainOf(game);
            const record = listen(game);
            const human = addRealPlayer(game, "walker");
            human.disableInvulnerability();
            run(2);
            const nav = brain.navigation;
            const Z = Tuning.zombies;

            // An idle zombie on open ground with a clear approach and no other zombie near
            let zombie: ReturnType<typeof brain.zombies.get>;
            let from: Vector | undefined;
            for (const z of brain.zombies.values()) {
                const p = z.player;
                if (p.layer !== Layer.Ground || brain.places.placeAt(p.position.x, p.position.y, p.layer) !== undefined) continue;
                for (let a = 0; a < 16 && from === undefined; a++) {
                    const angle = a * Math.PI / 8;
                    const spot = Vec(p.position.x + Math.cos(angle) * 32, p.position.y + Math.sin(angle) * 32);
                    const near = { x: p.position.x + Math.cos(angle) * 12, y: p.position.y + Math.sin(angle) * 12, layer: Layer.Ground };
                    if (!openGround(nav, spot.x, spot.y, Layer.Ground)) continue;
                    if (!nav.canWalkStraight({ x: spot.x, y: spot.y, layer: Layer.Ground }, near)) continue;
                    if (!nav.hasLineOfSight(near, { x: p.position.x, y: p.position.y, layer: Layer.Ground })) continue;
                    let crowded = false;
                    for (const o of brain.zombies.values()) if (o !== z && dist(o.player.position, spot) < Z.sightRange + 15) crowded = true;
                    if (!crowded) from = spot;
                }
                if (from !== undefined) { zombie = z; break; }
            }
            if (zombie === undefined || from === undefined) {
                check("found an idle zombie to walk up to", false);
                break;
            }
            const zp = zombie.player;
            teleport(human, from);
            run(0.5);
            check("the zombie idles while the player is out of its sight range", zombie.state === ZombieState.Idle, `${fmt(dist(zp.position, human.position))} units away`);

            // Walk toward it until it is in sight range, then stand
            let chasedAt: number | undefined;
            const t0 = game.now;
            for (let i = 0; i < 100 && chasedAt === undefined; i++) {
                const d = dist(zp.position, human.position);
                drive(human, d > Z.sightRange - 6 ? Math.atan2(zp.position.y - human.position.y, zp.position.x - human.position.x) : undefined);
                run(0.1);
                if (zombie.state === ZombieState.Chase && zombie.target === human) chasedAt = game.now;
            }
            const sightDistance = dist(zp.position, human.position);
            check("it chases the player once in sight", chasedAt !== undefined, `chase began ${fmt(((chasedAt ?? NaN) - t0) / 1000)} s after the walk began, ${fmt(sightDistance)} units apart`);
            drive(human, undefined);
            let hitAt: number | undefined;
            for (let i = 0; i < 80 && hitAt === undefined; i++) {
                run(0.1);
                if (record.damage.some(d => d.player === human && d.source === zp)) hitAt = game.now;
            }
            check("and hits them", hitAt !== undefined, `first hit ${fmt(((hitAt ?? NaN) - (chasedAt ?? 0)) / 1000)} s after the chase began`);

            // Break line of sight and leave: far away, behind the buildings
            let away: Vector | undefined;
            for (let i = 0; i < 400 && away === undefined; i++) {
                const spot = Vec(150 + Math.random() * 724, 150 + Math.random() * 724);
                if (!openGround(nav, spot.x, spot.y, Layer.Ground)) continue;
                if ([...brain.zombies.values()].every(z => dist(z.player.position, spot) > 60)) away = spot;
            }
            teleport(human, away as Vector);
            human.health = 100;
            const lostAt = game.now;
            let endedAt: number | undefined;
            for (let i = 0; i < 200 && endedAt === undefined; i++) {
                run(0.1);
                if (zombie.state !== ZombieState.Chase) endedAt = game.now;
            }
            const after = ((endedAt ?? NaN) - Math.max(lostAt, zombie.lastSeenAt)) / 1000;
            check(`the chase ends about ${Z.loseSightAfter} s after losing sight`, endedAt !== undefined && Math.abs(after - Z.loseSightAfter) <= 0.5,
                `ended ${fmt(after, 2)} s after the last sighting`);
            const lastSeen = Vec(zombie.lastSeen.x, zombie.lastSeen.y);
            let idleAt: number | undefined;
            for (let i = 0; i < 150 && idleAt === undefined; i++) {
                run(0.1);
                if (zombie.state === ZombieState.Idle) idleAt = game.now;
            }
            // Where it was last seen, or the nearest place a body fits if that was against a wall
            const goal = nav.nearestWalkable({ x: lastSeen.x, y: lastSeen.y, layer: zombie.lastSeen.layer }) ?? zombie.lastSeen;
            check("it walks to where it last saw the player, then idles there",
                idleAt !== undefined && dist(zombie.anchor, goal) <= Tuning.ai.arriveDistance + 1.5,
                `idle ${fmt(((idleAt ?? NaN) - (endedAt ?? 0)) / 1000)} s later, ${fmt(dist(zombie.anchor, goal))} units from the walkable point nearest the last sighting (${fmt(dist(zombie.anchor, lastSeen))} from the sighting itself)`);
            endGame(game);
            break;
        }

        // ============================================================== 4. noise
        case "noise": {
            const game = newGame(41);
            const brain = brainOf(game);
            const record = listen(game);
            const shooter = addRealPlayer(game, "shooter");
            run(3);
            const nav = brain.navigation;
            const Z = Tuning.zombies;
            const zs = [...brain.zombies.values()];

            // A place on a street where no zombie can see the shooter, with many within earshot
            let spot: Vector | undefined;
            let bestCount = -1;
            for (let i = 0; i < 600; i++) {
                const street = brain.places.streets[i % brain.places.streets.length];
                const c = Vec(street.min.x + Math.random() * (street.max.x - street.min.x), street.min.y + Math.random() * (street.max.y - street.min.y));
                if (!openGround(nav, c.x, c.y, Layer.Ground)) continue;
                const here = { x: c.x, y: c.y, layer: Layer.Ground };
                if (zs.some(z => dist(z.player.position, c) < Z.sightRange + 8 && nav.hasLineOfSight({ x: z.player.position.x, y: z.player.position.y, layer: z.player.layer }, here))) continue;
                if (zs.some(z => dist(z.player.position, c) < 15)) continue;
                const n = zs.filter(z => z.player.layer !== Layer.Basement && dist(z.player.position, c) <= Z.noiseRange).length;
                if (n > bestCount) { bestCount = n; spot = c; }
            }
            if (spot === undefined) { check("found a place to shoot from", false); break; }
            teleport(shooter, spot);
            // Kept alive to watch the zombies arrive
            record.protect.add(shooter);
            shooter.inventory.addOrReplaceWeapon(0, "ak47");
            const gun = shooter.inventory.getWeapon(0) as unknown as { ammo: number };
            gun.ammo = 30;
            shooter.inventory.setActiveWeaponIndex(0);
            run(1);
            check("nobody is chasing the shooter before the shot", zs.every(z => z.state === ZombieState.Idle), `${zs.filter(z => z.state !== ZombieState.Idle).length} not idle`);

            const near = zs.filter(z => z.state === ZombieState.Idle && dist(z.player.position, spot as Vector) <= Z.noiseRange
                && (z.player.layer === Layer.Basement) === (shooter.layer === Layer.Basement));
            const far = zs.filter(z => !near.includes(z));
            const startDist = new Map(near.map(z => [z, dist(z.player.position, spot as Vector)]));
            const emotesBefore = record.emotes.length;
            const shotAt = game.now;
            drive(shooter, undefined, true, 0);
            run(0.03);
            drive(shooter, undefined, false, 0);
            run(0.3);
            const shotsFired = 30 - gun.ammo;
            const arrival = new Map<typeof zs[number], number>();
            const reactedFar = new Set<typeof zs[number]>();
            const emoted = new Map<PlayerT, number>();
            for (let i = 0; i < 150; i++) {
                run(0.1);
                for (const z of near) {
                    if (!arrival.has(z) && dist(z.player.position, spot) <= 8) arrival.set(z, (game.now - shotAt) / 1000);
                }
                for (const z of far) if (z.state === ZombieState.Investigate) reactedFar.add(z);
            }
            for (const e of record.emotes.slice(emotesBefore)) if (!emoted.has(e.player)) emoted.set(e.player, (e.at - shotAt) / 1000);
            check("one shot was fired", shotsFired === 1, `${shotsFired}`);
            check(`every idle zombie within ${Z.noiseRange} units showed the emote at once`, near.length > 0 && near.every(z => (emoted.get(z.player) ?? 99) <= 0.15),
                `${near.filter(z => emoted.has(z.player)).length} of ${near.length}`);
            check("each showed it once", near.every(z => record.emotes.slice(emotesBefore).filter(e => e.player === z.player).length === 1));
            check(`all of them reached the shooter within ${Z.noiseMemory} s`, near.every(z => (arrival.get(z) ?? 99) <= Z.noiseMemory),
                `${arrival.size} of ${near.length} arrived`);
            check("none beyond earshot reacted", reactedFar.size === 0 && far.every(z => !emoted.has(z.player)), `${reactedFar.size} reacted`);
            console.log("    zombie  distance  emote s  arrived s");
            for (const z of [...near].sort((a, b) => (startDist.get(a) ?? 0) - (startDist.get(b) ?? 0))) {
                console.log(`    ${String(z.player.id).padStart(6)}  ${fmt(startDist.get(z) ?? 0).padStart(8)}  ${fmt(emoted.get(z.player) ?? NaN, 2).padStart(7)}  ${arrival.has(z) ? fmt(arrival.get(z) ?? 0).padStart(9) : "      not"}`);
            }
            endGame(game);
            break;
        }

        // ============================================================== doors
        case "doors": {
            const game = newGame(61);
            const brain = brainOf(game);
            const record = listen(game);
            const doorHits: Array<{ zombie: PlayerT, door: unknown }> = [];
            game.pluginManager.loadPlugin(class DoorWatch extends GamePlugin {
                protected initListeners(): void {
                    this.on("obstacle_did_interact", ({ obstacle, player }) => {
                        if (player?.isZombie && obstacle.isDoor) doorHits.push({ zombie: player, door: obstacle });
                    });
                }
            });
            const shooter = addRealPlayer(game, "shooter");
            run(3);
            const nav = brain.navigation;
            const zs = [...brain.zombies.values()];
            // A zombie inside a building with its doors shut, and a place outside it within
            // earshot that it cannot see or walk straight to
            let chosen: typeof zs[number] | undefined;
            let spot: Vector | undefined;
            for (const z of zs) {
                const zp = z.player;
                const place = brain.places.placeAt(zp.position.x, zp.position.y, zp.layer);
                if (place === undefined || zp.layer !== Layer.Ground) continue;
                const doors = [...place.building.interactableObstacles].filter(o => o.isDoor);
                if (doors.length === 0 || doors.some(d => d.door?.isOpen)) continue;
                for (let i = 0; i < 300 && spot === undefined; i++) {
                    const a = Math.random() * Math.PI * 2;
                    const r = 25 + Math.random() * 25;
                    const c = Vec(zp.position.x + Math.cos(a) * r, zp.position.y + Math.sin(a) * r);
                    if (!openGround(nav, c.x, c.y, Layer.Ground) || brain.places.placeAt(c.x, c.y, Layer.Ground) !== undefined) continue;
                    const here = { x: c.x, y: c.y, layer: Layer.Ground };
                    if (zs.some(o => dist(o.player.position, c) < Tuning.zombies.sightRange + 8 && nav.hasLineOfSight({ x: o.player.position.x, y: o.player.position.y, layer: o.player.layer }, here))) continue;
                    spot = c;
                }
                if (spot !== undefined) { chosen = z; break; }
            }
            if (chosen === undefined || spot === undefined) { check("found a zombie behind closed doors", false); break; }
            teleport(shooter, spot);
            record.protect.add(shooter);
            shooter.inventory.addOrReplaceWeapon(0, "ak47");
            (shooter.inventory.getWeapon(0) as unknown as { ammo: number }).ammo = 30;
            shooter.inventory.setActiveWeaponIndex(0);
            run(1);
            const from = dist(chosen.player.position, spot);
            drive(shooter, undefined, true, 0);
            run(0.03);
            drive(shooter, undefined, false, 0);
            const shotAt = game.now;
            let arrived: number | undefined;
            for (let i = 0; i < 150 && arrived === undefined; i++) {
                run(0.1);
                if (dist(chosen.player.position, spot) <= 8) arrived = (game.now - shotAt) / 1000;
            }
            const hit = doorHits.some(h => h.zombie === chosen.player);
            check("it hit a door open on its way", hit, `${doorHits.filter(h => h.zombie === chosen.player).length} door hits`);
            check(`and reached the shooter within ${Tuning.zombies.noiseMemory} s`, arrived !== undefined && arrived <= Tuning.zombies.noiseMemory,
                `${fmt(from)} units away in a straight line, arrived after ${fmt(arrived ?? NaN)} s`);
            endGame(game);
            break;
        }

        // ============================================================== trickle and zone
        case "zone": {
            const game = newGame(51);
            const brain = brainOf(game);
            const record = listen(game);
            const humans = [addRealPlayer(game, "one"), addRealPlayer(game, "two")];
            for (const h of humans) record.protect.add(h);
            const T = Tuning.zombies.trickle;
            const known = new Set<PlayerT>();
            const arrivals: Array<{ near: number, seen: boolean }> = [];
            let most = 0;
            run(0.1);
            for (const z of game.livingZombies) known.add(z);
            for (let i = 0; i < 600; i++) {
                run(0.1);
                for (const z of game.livingZombies) {
                    if (known.has(z)) continue;
                    known.add(z);
                    if (game.startedTime === Number.MAX_VALUE) continue;
                    const nav = brain.navigation;
                    const near = Math.min(...humans.map(h => dist(h.position, z.position)));
                    const seen = humans.some(h => nav.hasLineOfSight({ x: h.position.x, y: h.position.y, layer: h.layer }, { x: z.position.x, y: z.position.y, layer: z.layer }));
                    arrivals.push({ near, seen });
                }
                most = Math.max(most, game.livingZombies.size);
            }
            const started = game.startedTime !== Number.MAX_VALUE;
            check("the match started", started);

            const expected = Math.min(Math.floor((60 - 3 - T.startAfter) / T.interval) * T.perWave, Tuning.zombies.maxAlive - Tuning.zombies.initialCount);
            check(`zombies walked in from the edge after ${T.startAfter} s, one wave every ${T.interval} s`, arrivals.length >= expected - 2 && arrivals.length <= expected + 2,
                `${arrivals.length} arrived, about ${expected} expected`);
            check(`each at least ${T.minDistance} units from every real player and out of their sight`,
                arrivals.every(a => a.near >= T.minDistance && !a.seen), `closest ${fmt(Math.min(...arrivals.map(a => a.near)))} units, ${arrivals.filter(a => a.seen).length} in sight`);
            check(`never more than ${Tuning.zombies.maxAlive} alive`, most <= Tuning.zombies.maxAlive, `at most ${most}`);

            const gas = game.gas;
            const inZone = (x: number, y: number): boolean => Math.hypot(x - gas.newPosition.x, y - gas.newPosition.y) <= gas.newRadius + 2;
            const zs = [...brain.zombies.values()];
            const idle = zs.filter(z => z.state === ZombieState.Idle);
            const anchored = idle.filter(z => inZone(z.anchor.x, z.anchor.y)).length;
            if (process.env.AI_DEBUG) for (const z of idle) if (!inZone(z.anchor.x, z.anchor.y)) console.log(`    debug at ${fmt(z.player.position.x)},${fmt(z.player.position.y)} L${z.player.layer} anchor ${fmt(z.anchor.x)},${fmt(z.anchor.y)} L${z.anchor.layer} travelling ${z.travelling} goal ${z.goal ? `${fmt(z.goal.x)},${fmt(z.goal.y)}` : "-"} giveup ${z.follower.lastGiveUp} since ${fmt((game.now - z.stateSince) / 1000)}`);
            const inside = zs.filter(z => inZone(z.player.position.x, z.player.position.y)).length;
            check("idle zombies took anchors inside the next safe zone", anchored >= idle.length * 0.95,
                `${anchored} of ${idle.length} idle, zone radius ${fmt(gas.newRadius)}`);
            check("and most of them are inside it by now", inside >= zs.length * 0.7, `${inside} of ${zs.length} inside`);
            endGame(game);
            break;
        }

        // ============================================================== 5. every building
        case "buildings": {
            const seeds = (process.env.BUILDING_SEEDS ?? "51,52,53,54").split(",").map(Number);
            interface Row { entered: Set<string>, left: Set<string>, stuck: number }
            const rows = new Map<string, Row>();
            const row = (name: string): Row => {
                let r = rows.get(name);
                if (r === undefined) rows.set(name, r = { entered: new Set(), left: new Set(), stuck: 0 });
                return r;
            };
            let stuckBots = 0;
            let stuckZombies = 0;
            let worstStuck = 0;
            const stuckWhere: string[] = [];
            for (const seed of seeds) {
                const game = newGame(seed);
                const brain = brainOf(game);
                addRealPlayer(game, "idle human");
                run(0.1);
                for (const place of brain.places.places) row(place.name);
                const inside = new Map<PlayerT, string>();
                const still = new Map<PlayerT, { x: number, y: number, since: number, counted: boolean }>();
                for (let i = 0; i < 2 * 600 && !game.over; i++) {
                    run(0.5);
                    for (const p of game.livingPlayers) {
                        if (p.socket !== undefined) continue;
                        if (p.isBot) {
                            const place = brain.places.placeAt(p.position.x, p.position.y, p.layer);
                            const was = inside.get(p);
                            const key = `${seed}:${p.name}`;
                            if (place !== undefined && place.name !== was) row(place.name).entered.add(key);
                            if (was !== undefined && place?.name !== was) row(was).left.add(key);
                            if (place === undefined) inside.delete(p); else inside.set(p, place.name);
                        }
                        // Stuck: wanting to walk (and not fighting at arm's length) without moving
                        const wants = p.movement.moving && !p.attacking;
                        const s = still.get(p);
                        if (s === undefined || !wants || Math.hypot(p.position.x - s.x, p.position.y - s.y) > 1) {
                            still.set(p, { x: p.position.x, y: p.position.y, since: game.now, counted: false });
                            continue;
                        }
                        const forSeconds = (game.now - s.since) / 1000;
                        if (forSeconds > 10 && !s.counted) {
                            s.counted = true;
                            const place = brain.places.placeAt(p.position.x, p.position.y, p.layer);
                            if (place !== undefined) row(place.name).stuck++;
                            if (p.isZombie) stuckZombies++; else stuckBots++;
                            stuckWhere.push(`${p.isZombie ? "zombie" : "bot"} at ${fmt(p.position.x, 0)},${fmt(p.position.y, 0)} layer ${p.layer}`);
                        }
                        if (forSeconds > worstStuck) worstStuck = forSeconds;
                    }
                }
                endGame(game);
            }
            console.log("    building              entered by bots   left   stuck events");
            for (const [name, r] of rows) {
                console.log(`    ${name.padEnd(22)}${String(r.entered.size).padStart(15)}${String(r.left.size).padStart(7)}${String(r.stuck).padStart(15)}`);
            }
            const missing = [...rows].filter(([, r]) => r.entered.size === 0 || r.left.size === 0).map(([n]) => n);
            check(`over ${seeds.length} matches bots entered and left every building, the bunker too`, missing.length === 0, missing.length ? `never: ${missing.join(", ")}` : `${rows.size} buildings`);
            check("no bot or zombie stood stuck for more than 10 s", stuckBots + stuckZombies === 0,
                `${stuckBots} bot and ${stuckZombies} zombie events, longest ${fmt(worstStuck)} s${stuckWhere.length ? `: ${stuckWhere.slice(0, 6).join("; ")}` : ""}`);
            break;
        }

        // ============================================================== 6. a whole match
        case "match": {
            const seeds = (process.env.MATCH_SEEDS ?? "61").split(",").map(Number);
            for (const seed of seeds) {
                const game = newGame(seed);
                const brain = brainOf(game);
                const record = listen(game);
                let shots = 0;
                game.pluginManager.loadPlugin(class ShotCount extends GamePlugin {
                    protected initListeners(): void {
                        this.on("inv_item_use", item => { if (item.isGun && item.owner.isBot) shots++; });
                    }
                });
                const human = addRealPlayer(game, "idle human");
                let zombieCounted = false;
                let maxZombies = 0;
                const tasks = new Map<number, number>();
                const t0 = game.now;
                for (let i = 0; i < 9000 && !game.over; i++) {
                    run(0.1);
                    const living = [...game.livingPlayers];
                    if (game.aliveCount !== living.filter(p => !p.isZombie).length) zombieCounted = true;
                    maxZombies = Math.max(maxZombies, game.livingZombies.size);
                    if (i % 10 === 0) for (const b of brain.bots.values()) tasks.set(b.task, (tasks.get(b.task) ?? 0) + 1);
                    if (process.env.AI_DEBUG && i % 300 === 299) {
                        console.log(`    debug t=${fmt((game.now - t0) / 1000, 0)} zombies ${game.livingZombies.size} bots ${brain.bots.size}`);
                        for (const b of brain.bots.values()) {
                            const inv = b.player.inventory;
                            console.log(`      ${b.player.name.padEnd(14)} task ${b.task} hp ${fmt(b.player.health, 0)} w ${inv.weapons.slice(0, 2).map(w => w ? `${w.definition.idString}:${(w as unknown as { ammo: number }).ammo}` : "-").join(",")} act ${inv.activeWeaponIndex} pos ${fmt(b.player.position.x, 0)},${fmt(b.player.position.y, 0)} L${b.player.layer} vest ${inv.vest?.idString ?? "-"} items ${Object.entries(inv.items.asRecord()).filter(([, n]) => n > 0).map(([k, n]) => `${k}:${n}`).join(" ")}`);
                        }
                    }
                }
                const started = game.startedTime === Number.MAX_VALUE ? NaN : game.startedTime;
                const length = (record.winAt - started) / 1000;
                const botDeaths = record.deaths.filter(d => d.player.isBot);
                const by = (f: (d: typeof botDeaths[number]) => boolean): number => botDeaths.filter(f).length;
                const src = (d: { source: unknown }): PlayerT | undefined => (d.source as PlayerT)?.isPlayer ? d.source as PlayerT : undefined;
                const toBots = by(d => src(d)?.isBot === true);
                const toZombies = by(d => src(d)?.isZombie === true);
                const toHumans = by(d => src(d) !== undefined && src(d)?.socket !== undefined);
                const toGas = by(d => d.source === 4);
                const other = botDeaths.length - toBots - toZombies - toHumans - toGas;
                check(`seed ${seed}: the match ran to a winner`, record.winner !== undefined,
                    `winner ${record.winner?.name ?? "none"} (${record.winner?.isBot ? "bot" : "real"}) after ${fmt(length)} s of game time from the start (${Math.floor(length / 60)}:${String(Math.round(length % 60)).padStart(2, "0")})`);
                check(`seed ${seed}: players alive never counted a zombie`, !zombieCounted, `up to ${maxZombies} zombies alive`);
                console.log(`    bot deaths: ${botDeaths.length} (to bots ${toBots}, to zombies ${toZombies}, to the gas ${toGas}, to the human ${toHumans}, other ${other}); `
                    + `zombies killed ${record.deaths.filter(d => d.player.isZombie).length}; bot shots ${shots}; human ${human.dead ? "died" : "survived"}`);
                const names = ["none", "zone", "fight", "heal", "loot", "break", "explore"];
                console.log(`    bot time by task: ${[...tasks].sort((a, b) => a[0] - b[0]).map(([k, n]) => `${names[k]} ${n}`).join(", ")}`);
                void t0;
                endGame(game);
            }
            break;
        }

        // ============================================================== 7. duels
        case "duels": {
            // The stand-in "average human": reacts 0.25 s after the duel begins, aims at the
            // bot's current position (no leading) with a normally distributed error of 4 degrees,
            // redone every tick, and holds the trigger from then on. It stands still.
            const { spawnBot } = await import("../../server/src/ai/participants");
            const n = Number(process.env.DUELS ?? 200);
            const gun = process.env.DUEL_GUN ?? "ak47";
            let human = 0;
            let bot = 0;
            let draws = 0;
            let both = 0;
            const lengths: number[] = [];
            const shotTotals = { bot: 0, human: 0, botHits: 0, humanHits: 0 };
            const botHpLeft: number[] = [];
            const humanHpLeft: number[] = [];
            const gaussT = (): number => Math.sqrt(-2 * Math.log(Math.max(Math.random(), 1e-9))) * Math.cos(2 * Math.PI * Math.random());
            for (let i = 0; i < n; i++) {
                const game = newGame(1000 + i, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const a = quiet(() => spawnBot(game, "Bot", { position: Vec(100, 180), layer: Layer.Ground }));
                // A real player, so the bot thinks at its full rate as it would near a person
                const h = addRealPlayer(game, "Human");
                teleport(h, Vec(120, 180));
                h.disableInvulnerability();
                if (a === undefined) throw new Error("could not create the bot");
                for (const p of [a, h]) {
                    p.inventory.addOrReplaceWeapon(0, gun);
                    const g = p.inventory.getWeapon(0) as unknown as { ammo: number, definition: { capacity: number, ammoType: string } };
                    g.ammo = g.definition.capacity;
                    p.inventory.items.setItem(g.definition.ammoType, g.definition.capacity * 3);
                    p.inventory.setActiveWeaponIndex(0);
                }
                brain.adoptBot(a);
                const rec = listen(game);
                let botShots = 0;
                let humanShots = 0;
                game.pluginManager.loadPlugin(class DuelShots extends GamePlugin {
                    protected initListeners(): void {
                        this.on("inv_item_use", item => { if (item.isGun) { if (item.owner === a) botShots++; else humanShots++; } });
                    }
                });
                const t0 = game.now;
                const tick = 1000 / GameConstants.tps;
                while (!a.dead && !h.dead && game.now - t0 < 30000) {
                    const reacted = game.now - t0 >= 250;
                    const angle = Math.atan2(a.position.y - h.position.y, a.position.x - h.position.x) + gaussT() * 4 * Math.PI / 180;
                    const g = h.inventory.getWeapon(0) as unknown as { ammo: number };
                    if (reacted && g.ammo <= 0) {
                        drive(h, undefined, false, angle, [{ type: InputActions.Reload }]);
                    } else {
                        drive(h, undefined, reacted, reacted ? angle : Math.PI);
                    }
                    run(tick / 1000);
                }
                lengths.push((game.now - t0) / 1000);
                shotTotals.bot += botShots;
                shotTotals.human += humanShots;
                shotTotals.botHits += rec.damage.filter(d => d.source === a && d.player === h).length;
                shotTotals.humanHits += rec.damage.filter(d => d.source === h && d.player === a).length;
                if (h.dead && !a.dead) { bot++; botHpLeft.push(a.health); } else if (a.dead && !h.dead) { human++; humanHpLeft.push(h.health); } else if (a.dead && h.dead) both++; else draws++;
                endGame(game);
            }
            const share = human / n;
            const mean = (xs: number[]): number => xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : NaN;
            console.log(`    ${n} duels at 20 units with ${gun}: human won ${human}, bot won ${bot}, both died ${both}, neither within 30 s ${draws}`);
            console.log(`    shots: bot ${shotTotals.bot} (${shotTotals.botHits} hits), human ${shotTotals.human} (${shotTotals.humanHits} hits)`);
            console.log(`    duel length mean ${fmt(mean(lengths), 2)} s; health left: human ${fmt(mean(humanHpLeft), 0)} when it wins, bot ${fmt(mean(botHpLeft), 0)} when it wins`);
            check("the average human wins clearly more than half", share >= 0.6, `${fmt(share * 100, 0)}%`);
            const hurt = 100 - mean(humanHpLeft);
            check("the bot is not helpless: it wins some, and hurts the human badly in the rest", bot >= n * 0.04 && hurt >= 40,
                `bot wins ${fmt(bot / n * 100, 1)}%, the human loses ${fmt(hurt, 0)} health on average in the duels it wins`);
            break;
        }

        // ============================================================== 8. closing
        case "closing": {
            const wait = Tuning.match.closeWhenEmptyAfter;
            {
                const game = newGame(81);
                const human = addRealPlayer(game, "leaves after the start");
                run(8);
                check("the match started with bots", game.startedTime !== Number.MAX_VALUE && participants(game) === Tuning.match.targetParticipants,
                    `${participants(game)} participants`);
                quiet(() => game.removePlayer(human));
                const leftAt = game.now;
                let overAt: number | undefined;
                for (let i = 0; i < (wait + 5) * 10 && overAt === undefined; i++) {
                    run(0.1);
                    if (game.over) overAt = game.now;
                }
                const after = ((overAt ?? NaN) - leftAt) / 1000;
                check(`the last real player left a started match: it ends ${wait} s later`, overAt !== undefined && Math.abs(after - wait) <= 0.2, `ended after ${fmt(after, 2)} s`);
                endGame(game);
            }
            {
                const game = newGame(82);
                const brain = brainOf(game);
                const human = addRealPlayer(game, "leaves before the start");
                run(2.6);
                const botsThen = [...game.livingPlayers].filter(p => p.isBot).length;
                const zombiesThen = game.livingZombies.size;
                quiet(() => game.removePlayer(human));
                const leftAt = game.now;
                let goneAt: number | undefined;
                let addedAfter = 0;
                for (let i = 0; i < (wait + 5) * 10 && goneAt === undefined; i++) {
                    run(0.1);
                    addedAfter = Math.max(addedAfter, [...game.livingPlayers].filter(p => p.isBot).length - botsThen);
                    if (game.livingPlayers.size === 0 && game.connectedPlayers.size === 0) goneAt = game.now;
                }
                const after = ((goneAt ?? NaN) - leftAt) / 1000;
                check("the only real player left before the start: no more bots arrive",
                    addedAfter <= 0 && game.startedTime === Number.MAX_VALUE, `${botsThen} bots and ${zombiesThen} zombies when they left, ${addedAfter} added after`);
                check(`and the bots and zombies are gone about ${wait} s later`, goneAt !== undefined && after >= wait && after <= wait + 1,
                    `empty ${fmt(after, 2)} s after they left; ${brain.zombies.size + brain.bots.size} still driven`);
                const statsBefore = brain.stats.decisions;
                run(5);
                check("the empty game costs nothing: no decisions, no path finder held",
                    brain.stats.decisions === statsBefore && (brain as unknown as { _nav?: unknown })._nav === undefined);

                const t0 = game.now;
                addRealPlayer(game, "comes later");
                let full: number | undefined;
                let started: number | undefined;
                for (let i = 0; i < 150 && (full === undefined || started === undefined); i++) {
                    run(0.1);
                    if (full === undefined && participants(game) >= Tuning.match.targetParticipants) full = game.now - t0;
                    if (started === undefined && game.startedTime !== Number.MAX_VALUE) started = game.now - t0;
                }
                check("a real player joining afterwards gets a full match again, with zombies",
                    full !== undefined && started !== undefined && started <= 15000 && game.livingZombies.size >= Tuning.zombies.initialCount,
                    `full after ${fmt((full ?? NaN) / 1000)} s, started after ${fmt((started ?? NaN) / 1000)} s, ${game.livingZombies.size} zombies`);
                endGame(game);
            }
            break;
        }

        // ============================================================== 9. cost
        case "cost": {
            const seconds = Number(process.env.COST_SECONDS ?? 120);
            const lines: string[] = [];
            const log = console.log;
            console.log = (...args: unknown[]) => {
                const text = args.map(String).join(" ");
                if (text.includes("ms/tick")) lines.push(text);
            };
            seedRandom(91);
            const game = new Game(0, TeamMode.Solo, "village");
            game.setGameData({ allowJoin: true });
            const brain = brainOf(game);
            const human = addRealPlayer(game, "watcher");
            const record = listen(game);
            record.protect.add(human);
            const samples: Array<{ participants: number, zombies: number }> = [];
            const started = performance.now();
            while (performance.now() - started < seconds * 1000 && !game.over) {
                await Bun.sleep(1000);
                samples.push({ participants: participants(game), zombies: game.livingZombies.size });
            }
            game.kill();
            console.log = log;

            // ms/tick: 1.23 ± 0.45 | max 3.21 | ai 0.12 max 0.98 | over 25 ms budget: 0/200 | ...
            const rows = lines.map(line => {
                const m = /ms\/tick: ([\d.]+) ± [\d.]+ \| max ([\d.]+) \| ai ([\d.]+) max ([\d.]+) \| over [\d.]+ ms budget: (\d+)\/(\d+)/.exec(line);
                return m === null ? undefined : { tick: Number(m[1]), tickMax: Number(m[2]), ai: Number(m[3]), aiMax: Number(m[4]), over: Number(m[5]), of: Number(m[6]) };
            }).filter(r => r !== undefined);
            // The first window holds the start-up (the path finder is built, zombies are placed)
            const steady = rows.slice(1);
            const mean = (xs: number[]): number => xs.reduce((x, y) => x + y, 0) / Math.max(xs.length, 1);
            const avgTick = mean(steady.map(r => r.tick));
            const avgAi = mean(steady.map(r => r.ai));
            const worstTick = Math.max(...steady.map(r => r.tickMax));
            const worstAi = Math.max(...steady.map(r => r.aiMax));
            const over = steady.reduce((n, r) => n + r.over, 0);
            const ticks = steady.reduce((n, r) => n + r.of, 0);
            const peak = samples.reduce((m, s) => Math.max(m, s.participants), 0);
            const peakZ = samples.reduce((m, s) => Math.max(m, s.zombies), 0);
            console.log(`    ${seconds} s real time; participants: peak ${peak}, at the end ${samples.at(-1)?.participants}; zombies: peak ${peakZ}, at the end ${samples.at(-1)?.zombies}`);
            console.log("    window  tick avg  tick max  ai avg  ai max  over budget");
            rows.forEach((r, i) => console.log(`    ${String(i + 1).padStart(6)}${fmt(r.tick, 2).padStart(10)}${fmt(r.tickMax, 2).padStart(10)}${fmt(r.ai, 2).padStart(8)}${fmt(r.aiMax, 2).padStart(8)}  ${r.over}/${r.of}`));
            console.log(`    steady state (after the first window): tick ${fmt(avgTick, 2)} ms + ai ${fmt(avgAi, 2)} ms = ${fmt(avgTick + avgAi, 2)} ms on average; worst tick ${fmt(worstTick, 2)} ms, worst ai ${fmt(worstAi, 2)} ms; over 25 ms: ${over}/${ticks}`);
            console.log(`    start-up window: tick max ${fmt(rows[0]?.tickMax ?? NaN, 2)} ms, ai max ${fmt(rows[0]?.aiMax ?? NaN, 2)} ms; controller: ${brain.stats.decisions} decisions, worst game_tick ${fmt(brain.stats.worstTick, 2)} ms`);
            // One window is 200 ticks: 5 s when every tick starts on time, a little more in practice
            check("tick log windows were read", rows.length >= Math.floor(seconds / 5 * 0.8), `${rows.length} windows`);
            check("30 participants and 40 zombies were in play", peak >= 30 && peakZ >= 40, `${peak} and ${peakZ}`);
            // The deployment host is about 3x slower: keep tick plus ai under 25 / 3 ms on average here, with room to spare
            check("tick plus ai stays well inside the budget here (average under a third of 25 ms, worst under 25 ms)",
                avgTick + avgAi < 25 / 3 && worstTick + worstAi < 25 && over === 0,
                `average ${fmt(avgTick + avgAi, 2)} ms, worst tick plus worst ai ${fmt(worstTick + worstAi, 2)} ms`);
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
