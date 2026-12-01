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
        MATCH_DEATHS=1 MATCH_SEEDS=61,62 bun src/aiTest.ts match     # list every death in the matches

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
        what: "bots enter and leave every building (huts included; tents, toilets, containers and sheds need not all be searched), and nobody stays stuck (every bot that visits the church wants the bunker)",
        // By default few bots go down, so whether one does in a handful of matches is luck
        tuning: { bots: { enterBunkerChance: 1 } }
    },
    { name: "match", what: "one idle real player plus bots and zombies play to a winner" },
    { name: "gunless", what: "a bot without a gun ignores a far armed enemy and loots and heals; it backs off a near one and answers a hit" },
    { name: "brawl", what: "unarmed bots start fist fights only when they are brawlers" },
    {
        name: "shadow",
        what: "a bot without a gun is not blinded by someone it leaves alone standing nearer; a hit is answered from beyond its sight range, and while still being shot it keeps backing away",
        tuning: { match: { targetParticipants: 1 }, zombies: { initialCount: 0 } }
    },
    {
        name: "answer",
        what: "a punch from a bot that was hitting something else is not answered; one from a real player, or from a bot fighting this one, is",
        tuning: { match: { targetParticipants: 1 }, zombies: { initialCount: 0 } }
    },
    {
        name: "botsight",
        what: "a bot notices another bot only at close range unless hit by it, and a real player at its full sight range",
        tuning: { match: { targetParticipants: 1 }, zombies: { initialCount: 0 } }
    },
    {
        name: "endgame",
        what: "in the last circle the bots spread over what is left of it instead of gathering on one point",
        tuning: {
            match: { targetParticipants: 8 },
            zombies: { initialCount: 0, trickle: { startAfter: 1000 } },
            village: { gas: [{ wait: 5, shrink: 10, radius: 0.12, dps: 0 }, { wait: 3, shrink: 40, radius: 0, dps: 0 }] }
        }
    },
    {
        name: "crowd",
        what: "bots do not crowd one crate, and never swing their fists while someone else is in reach of them",
        tuning: { bots: { brawlChance: 0 } }
    },
    { name: "blocker", what: "a bot holding a loaded gun punches through a crate in its way without flipping weapons; one that takes no damage is given up, an explosive one never punched" },
    {
        name: "sight",
        what: "a bot outside a building notices someone inside only up close, or after being hit by them; in the open, or for a zombie, distance alone counts",
        tuning: { match: { targetParticipants: 1 }, zombies: { initialCount: 0 } }
    },
    {
        name: "loot",
        what: "opening a door never picks up loot instead; a gun swap takes the gun meant; a bot with two empty guns takes another",
        tuning: { match: { targetParticipants: 1 }, zombies: { initialCount: 0 } }
    },
    { name: "errors", what: "an exception in one agent's decision or in the controller's own work does not stop the match" },
    { name: "limits", what: "sight checks per look are capped and far bots do not use them up, a refused or failing bot join is handled, sight and walk checks reuse their points" },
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
    const unknown = wanted.filter(name => !CHECKS.some(c => c.name === name));
    if (unknown.length > 0) {
        console.error(`Unknown check${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`);
        console.error(`The checks are: ${CHECKS.map(c => c.name).join(", ")}`);
        process.exit(2);
    }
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
    const { GameConstants, InputActions, Layer, ObjectCategory, TeamMode } = await import("../../common/src/constants");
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
    const { isSmallVillageStructure } = await import("../../server/src/data/villageMap");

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
        deaths: Array<{ player: PlayerT, source: unknown, weapon?: string, at: number }>
        damage: Array<{ player: PlayerT, source: unknown, amount: number, at: number }>
        winner?: PlayerT
        winAt: number
        /** Win events in all: a match names exactly one winner in solo mode. */
        wins: number
        /** Players that take no damage at all (zombies, gas or anything else). */
        protect: Set<PlayerT>
    } {
        const record = {
            emotes: [] as Array<{ player: PlayerT, at: number }>,
            deaths: [] as Array<{ player: PlayerT, source: unknown, weapon?: string, at: number }>,
            damage: [] as Array<{ player: PlayerT, source: unknown, amount: number, at: number }>,
            winner: undefined as PlayerT | undefined,
            winAt: 0,
            wins: 0,
            protect: new Set<PlayerT>()
        };
        game.pluginManager.loadPlugin(class TestListener extends GamePlugin {
            protected initListeners(): void {
                this.on("player_did_emote", ({ player }) => { record.emotes.push({ player, at: game.now }); });
                this.on("player_did_die", ({ player, source, weaponUsed }) => {
                    const weapon = (weaponUsed as { definition?: { idString?: string } } | undefined)?.definition?.idString;
                    record.deaths.push({ player, source, weapon, at: game.now });
                });
                this.on("player_did_piercing_damaged", ({ player, source, amount }) => { record.damage.push({ player, source, amount, at: game.now }); });
                this.on("player_did_win", player => { record.winner ??= player; record.winAt = game.now; record.wins++; });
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

            // The bunker and the surface: with the default setting a shot below is heard below
            // (in the bunker and on its stairs) and not on the surface, and the other way round
            const bunker = brain.places.bunker;
            if (bunker === undefined) { check("the map has a bunker", false); endGame(game); break; }
            const down = brain.places.pointInside(nav, bunker, 40);
            if (down === undefined) { check("found a point in the bunker", false); endGame(game); break; }
            const three = zs.filter(z => !z.player.dead).slice(0, 3);
            const [inBunker, onStairs, above] = three;
            const place = (z: typeof zs[number], layer: number): void => {
                teleport(z.player, Vec(down.x + 4 * (three.indexOf(z) - 1), down.y), layer);
                z.idleHere(game.now);
            };
            const shoot = (at: Vector, layer: number): Map<typeof zs[number], { alerted: boolean, layer: number }> => {
                const alerts = new Map(three.map(z => [z, z.alerts]));
                for (const z of three) place(z, z === inBunker ? Layer.Basement : z === onStairs ? Layer.ToBasement : Layer.Ground);
                teleport(shooter, at, layer);
                gun.ammo = 30;
                const layers = new Map(three.map(z => [z, z.player.layer]));
                drive(shooter, undefined, true, 0);
                run(0.03);
                drive(shooter, undefined, false, 0);
                run(0.1);
                return new Map(three.map(z => [z, { alerted: z.alerts > (alerts.get(z) ?? 0), layer: layers.get(z) ?? NaN }]));
            };
            const fromBelow = shoot(Vec(down.x, down.y + 3), Layer.Basement);
            run(Z.noiseMemory + 1);
            const fromAbove = shoot(Vec(down.x, down.y + 3), Layer.Ground);
            const said = (m: typeof fromBelow): string => three.map(z => `${z === inBunker ? "bunker" : z === onStairs ? "stairs" : "surface"} (layer ${m.get(z)?.layer}) ${m.get(z)?.alerted ? "heard" : "not"}`).join(", ");
            check(`noiseReachesBunker ${Z.noiseReachesBunker}: a shot in the bunker is heard in it and on its stairs, not on the surface`,
                Z.noiseReachesBunker || (fromBelow.get(inBunker)?.alerted === true && fromBelow.get(onStairs)?.alerted === true && fromBelow.get(above)?.alerted === false),
                said(fromBelow));
            check("and a shot on the surface by none below", Z.noiseReachesBunker || (fromAbove.get(above)?.alerted === true && fromAbove.get(inBunker)?.alerted === false && fromAbove.get(onStairs)?.alerted === false),
                said(fromAbove));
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
                    // The way out must be through a door, and short: some buildings (the barn)
                    // also have openings without one, and a zombie in them need not open anything
                    const from = { x: zp.position.x, y: zp.position.y, layer: zp.layer };
                    const way = nav.findPath(from, here);
                    if (way === undefined || way.doors.length === 0 || way.length > 80 || nav.findPath(from, here, { doors: false }) !== undefined) continue;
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
            interface Row { entered: Set<string>, left: Set<string>, stuck: number, required: boolean }
            const rows = new Map<string, Row>();
            const row = (name: string): Row => {
                let r = rows.get(name);
                if (r === undefined) rows.set(name, r = { entered: new Set(), left: new Set(), stuck: 0, required: true });
                return r;
            };
            // Buildings of the same kind are told apart by where they stand
            const nameOf = (place: { name: string, building: { position: { x: number, y: number } } }): string =>
                place.name === "bunker" || /^[A-Z]/.test(place.name) ? place.name : `${place.name} ${Math.round(place.building.position.x)},${Math.round(place.building.position.y)}`;
            let stuckBots = 0;
            let stuckZombies = 0;
            // Punching the air: the attack held at an obstacle whose health does not drop for 3 s
            let airContainer = 0;
            let airBlocker = 0;
            let punchSamples = 0;
            let worstStuck = 0;
            const stuckWhere: string[] = [];
            for (const seed of seeds) {
                const game = newGame(seed);
                const brain = brainOf(game);
                addRealPlayer(game, "idle human");
                run(0.1);
                // Every house, hut, cabin, trailer and core building must be searched; the small
                // structures of the places (tents, toilets, containers, sheds, the stand) are reported only
                for (const place of brain.places.places) {
                    const id = place.building.definition.idString as string;
                    if (isSmallVillageStructure(id) && !id.startsWith("river_hut_")) row(nameOf(place)).required = false;
                    else row(nameOf(place));
                }
                const inside = new Map<PlayerT, string>();
                const still = new Map<PlayerT, { x: number, y: number, since: number, counted: boolean }>();
                const punching = new Map<PlayerT, { o: unknown, hp: number, since: number, counted: boolean }>();
                for (let i = 0; i < 2 * 600 && !game.over; i++) {
                    run(0.5);
                    for (const p of game.livingPlayers) {
                        if (p.socket !== undefined) continue;
                        if (p.isBot) {
                            const place = brain.places.placeAt(p.position.x, p.position.y, p.layer);
                            const was = inside.get(p);
                            const key = `${seed}:${p.name}`;
                            const here = place === undefined ? undefined : nameOf(place);
                            if (here !== undefined && here !== was) row(here).entered.add(key);
                            if (was !== undefined && here !== was) row(was).left.add(key);
                            if (here === undefined) inside.delete(p); else inside.set(p, here);

                            const agent = brain.bots.get(p);
                            const o = agent?.hitting;
                            const t = punching.get(p);
                            if (agent === undefined || o === undefined || o.dead || !p.attacking) {
                                punching.delete(p);
                            } else {
                                punchSamples++;
                                if (t === undefined || t.o !== o || o.health < t.hp) {
                                    punching.set(p, { o, hp: o.health, since: game.now, counted: false });
                                } else if (!t.counted && game.now - t.since >= 3000) {
                                    t.counted = true;
                                    if (agent.task === 5) airContainer++; else airBlocker++;
                                }
                            }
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
                            if (place !== undefined) row(nameOf(place)).stuck++;
                            if (p.isZombie) stuckZombies++; else stuckBots++;
                            stuckWhere.push(`${p.isZombie ? "zombie" : "bot"} at ${fmt(p.position.x, 0)},${fmt(p.position.y, 0)} layer ${p.layer}`);
                        }
                        if (forSeconds > worstStuck) worstStuck = forSeconds;
                    }
                }
                endGame(game);
            }
            console.log("    building                 entered by bots   left   stuck events");
            for (const [name, r] of rows) {
                console.log(`    ${(r.required ? name : `(${name})`).padEnd(25)}${String(r.entered.size).padStart(15)}${String(r.left.size).padStart(7)}${String(r.stuck).padStart(15)}`);
            }
            const required = [...rows].filter(([, r]) => r.required);
            const missing = required.filter(([, r]) => r.entered.size === 0 || r.left.size === 0).map(([n]) => n);
            const small = [...rows].filter(([, r]) => !r.required);
            const smallSeen = small.filter(([, r]) => r.entered.size > 0).length;
            check(`over ${seeds.length} matches bots entered and left every building and hut, the bunker too`, missing.length === 0,
                `${missing.length ? `never: ${missing.join(", ")}` : `${required.length} buildings`}; small structures entered: ${smallSeen} of ${small.length}`);
            check("no bot held the attack at a loot container whose health did not drop for 3 s", airContainer === 0,
                `${airContainer} episodes (${punchSamples} samples punching an obstacle)`);
            check("nor at an obstacle in its way", airBlocker === 0, `${airBlocker} episodes`);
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
                // Participants alive every 30 s of game time from the start
                const pace: string[] = [];
                let nextMark = 30;
                const clockText = (s: number): string => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
                for (let i = 0; i < 9000 && !game.over; i++) {
                    run(0.1);
                    if (game.startedTime !== Number.MAX_VALUE && (game.now - game.startedTime) / 1000 >= nextMark) {
                        pace.push(`${clockText(nextMark)} ${participants(game)}`);
                        nextMark += 30;
                    }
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
                const length = ((record.wins > 0 ? record.winAt : game.now) - started) / 1000;
                const botDeaths = record.deaths.filter(d => d.player.isBot);
                const by = (f: (d: typeof botDeaths[number]) => boolean): number => botDeaths.filter(f).length;
                const src = (d: { source: unknown }): PlayerT | undefined => (d.source as PlayerT)?.isPlayer ? d.source as PlayerT : undefined;
                const toBots = by(d => src(d)?.isBot === true);
                const toZombies = by(d => src(d)?.isZombie === true);
                const toHumans = by(d => src(d) !== undefined && src(d)?.socket !== undefined);
                const toGas = by(d => d.source === 4);
                const other = botDeaths.length - toBots - toZombies - toHumans - toGas;
                // Over with nobody named (the last ones died together), or not over at all: a failure
                check(`seed ${seed}: the match ran to a winner`, game.over && record.wins === 1 && record.winner !== undefined && !record.winner.dead && !record.winner.isZombie,
                    `${game.over ? "over" : "not over"}, ${record.wins} win(s), ${game.aliveCount} alive; winner ${record.winner === undefined ? "none" : `${record.winner.name} (${record.winner.isBot ? "bot" : "real"})`} after ${fmt(length)} s of game time from the start (${Math.floor(length / 60)}:${String(Math.round(length % 60)).padStart(2, "0")})`);
                check(`seed ${seed}: players alive never counted a zombie`, !zombieCounted, `up to ${maxZombies} zombies alive`);
                console.log(`    bot deaths: ${botDeaths.length} (to bots ${toBots}, to zombies ${toZombies}, to the gas ${toGas}, to the human ${toHumans}, other ${other}); `
                    + `zombies killed ${record.deaths.filter(d => d.player.isZombie).length}; bot shots ${shots}; human ${human.dead ? "died" : "survived"}`);
                const lastBot = botDeaths.reduce((t, d) => Math.max(t, d.at), 0);
                const humanWon = record.winner === human;
                const fistKills = record.deaths.filter(d => !d.player.isZombie && d.weapon === "fists" && src(d) !== undefined && src(d)?.isZombie !== true && d.at - started <= 60000).length;
                console.log(`    alive: ${pace.join(", ")}; killed by fists in the first 60 s ${fistKills}; last bot died ${lastBot > 0 ? clockText((lastBot - started) / 1000) : "-"} from the start; the real player ${humanWon ? "won" : "did not win"}`);
                if (process.env.MATCH_DEATHS) {
                    // Every death of a participant, in order: when, who, by whom and with what
                    for (const d of record.deaths) {
                        if (d.player.isZombie) continue;
                        const killer = src(d);
                        const by = killer === undefined ? (d.source === 4 ? "the gas" : `source ${String(d.source)}`)
                            : `${killer.isZombie ? "a zombie" : killer.isBot ? `bot ${killer.name}` : "the real player"}${d.weapon ? ` with ${d.weapon}` : ""}`;
                        console.log(`      ${clockText((d.at - started) / 1000).padStart(5)}  ${d.player.isBot ? "bot" : "real"} ${d.player.name} killed by ${by}`);
                    }
                }
                const names = ["none", "zone", "fight", "heal", "loot", "break", "explore"];
                console.log(`    bot time by task: ${[...tasks].sort((a, b) => a[0] - b[0]).map(([k, n]) => `${names[k]} ${n}`).join(", ")}`);
                void t0;
                endGame(game);
            }
            break;
        }

        // ============================================================== a bot without a gun
        case "gunless": {
            const { spawnBot } = await import("../../server/src/ai/participants");
            const game = newGame(101, "lootTest");
            quiet(() => game.pluginManager.loadPlugin(AiPlugin));
            const brain = brainOf(game);
            const record = listen(game);
            const b = quiet(() => spawnBot(game, "Bot", { position: Vec(120, 150), layer: Layer.Ground }));
            if (b === undefined) throw new Error("could not create the bot");
            const h = addRealPlayer(game, "Armed");
            teleport(h, Vec(120, 190));
            record.protect.add(h);
            h.inventory.addOrReplaceWeapon(0, "ak47");
            h.inventory.setActiveWeaponIndex(0);
            const bot = brain.adoptBot(b);
            const gear = (): number => (b.inventory.vest?.level ?? 0) + (b.inventory.helmet?.level ?? 0) + b.inventory.backpack.level;
            const gearBefore = gear();
            let fight = 0;
            let noticed = false;
            for (let i = 0; i < 40; i++) {
                run(0.1);
                if (bot.task === 2) fight++;
                if (bot.enemy === h) noticed = true;
            }
            check("an armed enemy 40 units away: it sees them, does not back away, and loots", noticed && fight === 0 && gear() > gearBefore,
                `${fight} decisions fighting, gear level ${gearBefore} -> ${gear()}, ${fmt(dist(b.position, h.position))} units apart`);

            // Heals with that enemy in view, 40 units away
            teleport(h, Vec(b.position.x, b.position.y + 40 > 220 ? b.position.y - 40 : b.position.y + 40));
            b.health = 40;
            b.inventory.items.setItem("gauze", 3);
            let healing = 0;
            for (let i = 0; i < 50; i++) {
                run(0.1);
                if (bot.task === 3 && bot.enemy === h) healing++;
            }
            check("and heals with them in view", healing > 0 && b.health > 40, `${healing} samples healing with them noticed, health ${fmt(b.health, 0)}`);

            // An armed enemy 20 units away: backs away
            b.health = 100;
            teleport(h, Vec(b.position.x, b.position.y + 20));
            run(0.05);
            const d0 = dist(b.position, h.position);
            let backing = 0;
            for (let i = 0; i < 15; i++) {
                run(0.1);
                if (bot.task === 2) backing++;
            }
            const d1 = dist(b.position, h.position);
            check(`an armed enemy closer than ${Tuning.bots.fleeRange} units: it backs away`, backing > 0 && d1 > d0 + 3, `${fmt(d0)} -> ${fmt(d1)} units`);

            // A hit from a far armed enemy: backs away. The enemy stands 42 units away toward the
            // middle of the map, so the bot has room to back away from them
            const toMiddle = Math.atan2(128 - b.position.y, 128 - b.position.x);
            teleport(h, Vec(b.position.x + Math.cos(toMiddle) * 42, b.position.y + Math.sin(toMiddle) * 42));
            run(0.3);
            const before = bot.task;
            const dHit = dist(b.position, h.position);
            bot.hitBy(h, game.now);
            // Only samples beyond fleeRange count: nearer, the distance alone makes it back away,
            // hit or not; and the first sample fighting them must come before it gets that near
            let answered = 0;
            let firstAt: number | undefined;
            for (let i = 0; i < 20; i++) {
                run(0.1);
                if (bot.task !== 2 || bot.enemy !== h) continue;
                const d = dist(b.position, h.position);
                firstAt ??= d;
                if (d > Tuning.bots.fleeRange) answered++;
            }
            const dEnd = dist(b.position, h.position);
            check("hit by that far enemy: it takes notice (backs away)",
                before !== 2 && dHit > Tuning.bots.fleeRange && firstAt !== undefined && firstAt > Tuning.bots.fleeRange && answered >= 5 && dEnd > dHit,
                `task ${before} before the hit, first sample backing away at ${fmt(firstAt ?? NaN)} units, ${answered} samples beyond ${Tuning.bots.fleeRange} units, ${fmt(dHit)} -> ${fmt(dEnd)} units apart`);
            endGame(game);
            break;
        }

        // ============================================================== fist fights between unarmed bots
        case "brawl": {
            const { spawnBot } = await import("../../server/src/ai/participants");
            const result: Record<string, { damage: number, punches: number }> = {};
            for (const chance of [0, 1]) {
                Tuning.bots.brawlChance = chance;
                const game = newGame(110 + chance, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const record = listen(game);
                const a = quiet(() => spawnBot(game, "One", { position: Vec(125, 200), layer: Layer.Ground }));
                const c = quiet(() => spawnBot(game, "Two", { position: Vec(131, 200), layer: Layer.Ground }));
                if (a === undefined || c === undefined) throw new Error("could not create the bots");
                const h = addRealPlayer(game, "Watcher");
                teleport(h, Vec(200, 60));
                record.protect.add(h);
                brain.adoptBot(a);
                brain.adoptBot(c);
                let punches = 0;
                for (let i = 0; i < 200; i++) {
                    run(0.1);
                    if (a.attacking || c.attacking) punches++;
                }
                const damage = record.damage.filter(d => (d.player === a && d.source === c) || (d.player === c && d.source === a)).reduce((n, d) => n + d.amount, 0);
                result[chance] = { damage, punches };
                endGame(game);
            }
            check("brawlChance 0: two unarmed bots 6 units apart leave each other alone for 20 s", result[0].damage === 0,
                `${fmt(result[0].damage, 0)} damage between them, ${result[0].punches} samples punching`);
            check("brawlChance 1: they fight", result[1].damage > 0, `${fmt(result[1].damage, 0)} damage between them`);
            break;
        }

        // ============================================================== something breakable in the way
        case "blocker": {
            const { spawnBot } = await import("../../server/src/ai/participants");
            const game = newGame(102, "lootTest");
            quiet(() => game.pluginManager.loadPlugin(AiPlugin));
            const brain = brainOf(game);
            const record = listen(game);
            const C = Vec(180, 190);
            const b = quiet(() => spawnBot(game, "Bot", { position: C, layer: Layer.Ground }));
            if (b === undefined) throw new Error("could not create the bot");
            const h = addRealPlayer(game, "Watcher");
            teleport(h, Vec(120, 190));
            record.protect.add(h);
            b.inventory.addOrReplaceWeapon(0, "ak47");
            const gun = b.inventory.getWeapon(0) as unknown as { ammo: number, definition: { capacity: number, ammoType: string } };
            gun.ammo = gun.definition.capacity;
            b.inventory.items.setItem(gun.definition.ammoType, 90);
            b.inventory.setActiveWeaponIndex(0);
            // The crates are not loot containers to it (the list is made before they exist): only in the way
            void brain.containers;
            const crates: unknown[] = [];
            for (const dx of [-1, 0, 1]) {
                for (const dy of [-1, 0, 1]) {
                    if (dx === 0 && dy === 0) continue;
                    crates.push(game.map.generateObstacle("regular_crate", Vec(C.x + dx * 9.2, C.y + dy * 9.2), { rotation: 0, layer: Layer.Ground, scale: 1 }));
                }
            }
            const bot = brain.adoptBot(b);
            // Bots plan around breakable things by default; this one may plan through them, so the
            // only way out of the box of crates is through one
            bot.follower.options = { breaking: true };
            (bot as unknown as { _wanderPoint?: { x: number, y: number, layer: number } })._wanderPoint = { x: C.x + 45, y: C.y, layer: Layer.Ground };
            let switches = 0;
            let last = b.inventory.activeWeaponIndex;
            let outAt: number | undefined;
            const t0 = game.now;
            for (let i = 0; i < 400 && outAt === undefined; i++) {
                run(0.025);
                if (b.inventory.activeWeaponIndex !== last) { switches++; last = b.inventory.activeWeaponIndex; }
                if (dist(b.position, C) > 14) outAt = (game.now - t0) / 1000;
            }
            for (let i = 0; i < 40; i++) {
                run(0.025);
                if (b.inventory.activeWeaponIndex !== last) { switches++; last = b.inventory.activeWeaponIndex; }
            }
            check("boxed in by crates with a loaded gun: out within 6 s, at most two weapon switches",
                outAt !== undefined && outAt <= 6 && switches <= 2,
                `out after ${fmt(outAt ?? NaN)} s, ${switches} switches, holding slot ${b.inventory.activeWeaponIndex} at the end`);

            // Two weapon requests in one decision (in play the blocker and the upkeep never meet
            // in one decision, so this asks the bot directly): only the first is sent
            {
                const priv = bot as unknown as { _requested: number, _equip: (slot: number) => void, actions: Array<{ type: number, slot?: number }> };
                b.inventory.setActiveWeaponIndex(0);
                priv.actions.length = 0;
                priv._requested = -1;
                priv._equip(1);
                priv._equip(2);
                const sent = priv.actions.filter(a => a.type === InputActions.EquipItem).map(a => a.slot);
                priv.actions.length = 0;
                check("two weapon requests in one decision: only the first is sent", sent.length === 1 && sent[0] === 1, `slots sent ${sent.join(", ") || "none"}`);
            }
            endGame(game);

            /** A bot boxed in by eight obstacles of one kind, which plans through them to a point outside. */
            const boxIn = (seed: number, kind: string, onDamage: (o: unknown, by: unknown) => void): { game: GameT, b: PlayerT, bot: ReturnType<typeof brain.adoptBot>, box: unknown[] } => {
                const game = newGame(seed, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const record = listen(game);
                game.pluginManager.loadPlugin(class Unbreakable extends GamePlugin {
                    protected initListeners(): void {
                        this.on("obstacle_will_damage", ({ obstacle, source }, event) => {
                            if (!box.includes(obstacle)) return;
                            onDamage(obstacle, source);
                            event.cancel();
                        });
                    }
                });
                const b = quiet(() => spawnBot(game, "Bot", { position: C, layer: Layer.Ground }));
                if (b === undefined) throw new Error("could not create the bot");
                const h = addRealPlayer(game, "Watcher");
                teleport(h, Vec(120, 190));
                record.protect.add(h);
                const box: unknown[] = [];
                for (const dx of [-1, 0, 1]) {
                    for (const dy of [-1, 0, 1]) {
                        if (dx === 0 && dy === 0) continue;
                        box.push(game.map.generateObstacle(kind, Vec(C.x + dx * 9.2, C.y + dy * 9.2), { rotation: 0, layer: Layer.Ground, scale: 1 }));
                    }
                }
                const bot = brain.adoptBot(b);
                bot.follower.options = { breaking: true };
                (bot as unknown as { _wanderPoint?: { x: number, y: number, layer: number } })._wanderPoint = { x: C.x + 45, y: C.y, layer: Layer.Ground };
                return { game, b, bot, box };
            };

            // Crates that take no damage: each is given up hitGiveUp seconds after the punching starts
            {
                let blows = 0;
                const { game, b, bot } = boxIn(124, "regular_crate", () => { blows++; });
                let episode: { o: unknown, since: number } | undefined;
                let longest = 0;
                let episodes = 0;
                for (let i = 0; i < 400; i++) {
                    run(0.025);
                    const o = bot.hitting;
                    if (o === undefined || !b.attacking) { episode = undefined; continue; }
                    if (episode === undefined || episode.o !== o) { episode = { o, since: game.now }; episodes++; }
                    longest = Math.max(longest, (game.now - episode.since) / 1000);
                }
                check(`crates in its way that take no damage: each is punched for at most ${Tuning.bots.hitGiveUp} s + 1 s, then given up`,
                    episodes > 0 && blows > 0 && longest <= Tuning.bots.hitGiveUp + 1,
                    `${episodes} episodes of punching, ${blows} blows, the longest ${fmt(longest)} s`);
                endGame(game);
            }

            // Explosive barrels in its way: never punched
            {
                let blows = 0;
                // Decisions in which the path finder reported a barrel in reach in its way
                let inReach = 0;
                const { game, b, bot, box } = boxIn(125, "barrel", (_o, by) => { if (by === b) blows++; });
                const agent = bot as unknown as { step: (now: number) => { blockerInReach: boolean, blocker?: unknown } };
                const step = agent.step.bind(bot);
                agent.step = (now: number) => {
                    const s = step(now);
                    if (s.blockerInReach && box.includes(s.blocker)) inReach++;
                    return s;
                };
                run(6);
                check("explosive barrels in its way: never punched", blows === 0 && inReach > 0,
                    `${blows} blows on a barrel; ${inReach} decisions with a barrel in reach in its way`);
                endGame(game);
            }
            break;
        }

        // ============================================================== sight into buildings
        case "sight": {
            const { spawnBot, spawnZombie } = await import("../../server/src/ai/participants");
            const game = newGame(104);
            const brain = brainOf(game);
            const human = addRealPlayer(game, "inside");
            run(1);
            const nav = brain.navigation;
            const places = brain.places;
            const pt = (v: Vector): { x: number, y: number, layer: number } => ({ x: v.x, y: v.y, layer: Layer.Ground });
            // A point inside a building, and points outside it in view of it, far and near
            const find = (min: number, max: number): { inside: Vector, outside: Vector } | undefined => {
                for (let i = 0; i < 4000; i++) {
                    const place = places.places[i % places.places.length];
                    if (place.layer !== Layer.Ground) continue;
                    const inside = places.pointInside(nav, place, 2);
                    if (inside === undefined) continue;
                    const a = Math.random() * Math.PI * 2;
                    const r = min + Math.random() * (max - min);
                    const o = Vec(inside.x + Math.cos(a) * r, inside.y + Math.sin(a) * r);
                    if (!openGround(nav, o.x, o.y, Layer.Ground) || places.placeAt(o.x, o.y, Layer.Ground) !== undefined) continue;
                    if (!nav.hasLineOfSight(pt(o), inside)) continue;
                    return { inside: Vec(inside.x, inside.y), outside: o };
                }
                return undefined;
            };
            const far = find(Tuning.bots.sightIntoBuildings + 5, 35);
            const near = find(5, Tuning.bots.sightIntoBuildings - 1);
            if (far === undefined || near === undefined) { check("found places to look into a building from", false); break; }
            const b = quiet(() => spawnBot(game, "Looker", { position: far.outside, layer: Layer.Ground }));
            if (b === undefined) throw new Error("could not create the bot");
            const bot = brain.adoptBot(b);
            const look = (from: Vector, at: Vector): boolean => {
                teleport(b, from);
                teleport(human, at);
                bot.decide(game.now);
                return bot.enemy === human;
            };
            const seenFar = look(far.outside, far.inside);
            check(`someone inside a building ${fmt(dist(far.outside, far.inside))} units away, in line of sight through an opening: not noticed`,
                !seenFar && brain.canSee(b, human), `line of sight ${brain.canSee(b, human)}`);
            const seenNear = look(near.outside, near.inside);
            check(`the same at ${fmt(dist(near.outside, near.inside))} units: noticed`, seenNear);
            bot.hitBy(human, game.now);
            const seenAfterHit = look(far.outside, far.inside);
            check("far again, but they have just hit the bot: noticed", seenAfterHit);
            run(Tuning.bots.hitMemory + 0.5);
            // Both in the open, as far apart: noticed (the rule is about roofs, not distance)
            let open: Vector | undefined;
            for (let i = 0; i < 4000 && open === undefined; i++) {
                const a = Math.random() * Math.PI * 2;
                const r = Tuning.bots.sightIntoBuildings + 5 + Math.random() * 20;
                const o = Vec(far.outside.x + Math.cos(a) * r, far.outside.y + Math.sin(a) * r);
                if (!openGround(nav, o.x, o.y, Layer.Ground) || places.placeAt(o.x, o.y, Layer.Ground) !== undefined) continue;
                if (nav.hasLineOfSight(pt(far.outside), pt(o))) open = o;
            }
            const seenOpen = open !== undefined && look(far.outside, open);
            check(`both in the open, ${open === undefined ? "no spot found" : `${fmt(dist(far.outside, open))} units apart`}: noticed`, seenOpen);
            // A zombie outside looks into the building as before: the rule is for bots only
            const zfar = find(Tuning.bots.sightIntoBuildings + 2, Tuning.zombies.sightRange - 2);
            const z = zfar === undefined ? undefined : quiet(() => spawnZombie(game, { position: zfar.outside, layer: Layer.Ground }));
            if (zfar === undefined || z === undefined) {
                check("a zombie outside a building, someone inside beyond the bots' limit: noticed", false, "no spot found");
            } else {
                const zombie = brain.adoptZombie(z);
                teleport(b, Vec(far.outside.x + 200 < 900 ? far.outside.x + 200 : far.outside.x - 200, far.outside.y));
                teleport(z, zfar.outside);
                teleport(human, zfar.inside);
                zombie.decide(game.now);
                check(`a zombie outside a building, someone inside ${fmt(dist(zfar.outside, zfar.inside))} units away: noticed (the rule is for bots)`,
                    zombie.target === human && brain.canSee(z, human), `target ${zombie.target?.name ?? "none"}`);
            }
            endGame(game);
            break;
        }

        // ============================================================== loot and the interact action
        case "loot": {
            const { spawnBot } = await import("../../server/src/ai/participants");
            const { Loots } = await import("../../common/src/definitions/loots");
            const arm = (p: PlayerT, slot: number, id: string, loaded: boolean, reserve: number): void => {
                p.inventory.addOrReplaceWeapon(slot, id);
                const g = p.inventory.getWeapon(slot) as unknown as { ammo: number, definition: { capacity: number, ammoType: string } };
                g.ammo = loaded ? g.definition.capacity : 0;
                p.inventory.items.setItem(g.definition.ammoType, reserve);
            };
            const guns = (p: PlayerT): string => [0, 1].map(i => p.inventory.weapons[i]?.definition.idString ?? "-").join(",");
            interface Priv { _place?: unknown, _placePoint?: unknown, _nextScan: number, _looking: boolean }

            // 1. A closed door with a gun it does not want lying nearer than the door
            {
                const game = newGame(105);
                const brain = brainOf(game);
                const human = addRealPlayer(game, "far away");
                run(1);
                const nav = brain.navigation;
                const places = brain.places;
                let setup: { place: typeof places.places[number], door: { position: Vector, door?: { isOpen: boolean } }, outside: Vector, inside: Vector } | undefined;
                for (const place of places.places) {
                    if (place.layer !== Layer.Ground || setup !== undefined) continue;
                    for (const door of place.building.interactableObstacles) {
                        if (!door.isDoor || door.door === undefined || door.door.isOpen || door.door.locked || door.layer !== Layer.Ground) continue;
                        for (let a = 0; a < 16 && setup === undefined; a++) {
                            const ang = a * Math.PI / 8;
                            const out = Vec(door.position.x + Math.cos(ang) * 4.5, door.position.y + Math.sin(ang) * 4.5);
                            const inn = nav.nearestWalkable({ x: door.position.x - Math.cos(ang) * 6, y: door.position.y - Math.sin(ang) * 6, layer: Layer.Ground }, 2);
                            if (inn === undefined || places.placeAt(inn.x, inn.y, Layer.Ground) !== place) continue;
                            if (!openGround(nav, out.x, out.y, Layer.Ground) || places.placeAt(out.x, out.y, Layer.Ground) !== undefined) continue;
                            setup = { place, door: door as never, outside: out, inside: Vec(inn.x, inn.y) };
                        }
                        if (setup !== undefined) break;
                    }
                }
                if (setup === undefined) { check("found a closed door to walk through", false); endGame(game); break; }
                teleport(human, Vec(setup.outside.x + 150 < 900 ? setup.outside.x + 150 : setup.outside.x - 150, setup.outside.y));
                const b = quiet(() => spawnBot(game, "Doorman", { position: setup.outside, layer: Layer.Ground }));
                if (b === undefined) throw new Error("could not create the bot");
                arm(b, 0, "aks74u", true, 60);
                arm(b, 1, "m16a2", true, 60);
                b.inventory.setActiveWeaponIndex(0);
                const toDoor = Math.atan2(setup.door.position.y - b.position.y, setup.door.position.x - b.position.x);
                const decoy = game.addLoot(Loots.fromString("g19"), Vec(b.position.x + Math.cos(toDoor) * 1.5, b.position.y + Math.sin(toDoor) * 1.5), Layer.Ground, { pushVel: 0, jitterSpawn: false }) as unknown as { dead: boolean } | undefined;
                const bot = brain.adoptBot(b);
                const priv = bot as unknown as Priv;
                priv._place = setup.place;
                priv._placePoint = { x: setup.inside.x, y: setup.inside.y, layer: Layer.Ground };
                priv._looking = false;
                priv._nextScan = Infinity;
                const before = guns(b);
                let changed = "";
                let opened = false;
                let inside = false;
                for (let i = 0; i < 60; i++) {
                    run(0.1);
                    if (guns(b) !== before && changed === "") changed = guns(b);
                    if (setup.door.door?.isOpen) opened = true;
                    if (places.placeAt(b.position.x, b.position.y, b.layer) === setup.place) inside = true;
                }
                check("going through a closed door with an unwanted gun lying nearer: the guns stay as they were",
                    changed === "" && decoy !== undefined && !decoy.dead,
                    `guns ${before}${changed ? ` -> ${changed}` : ""}; door opened ${opened}, bot got inside ${inside}`);
                endGame(game);
            }

            // 2. Swapping a gun: the one picked up is the one it went for, not another lying nearer
            {
                const game = newGame(106, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const h = addRealPlayer(game, "Watcher");
                teleport(h, Vec(60, 220));
                const b = quiet(() => spawnBot(game, "Swapper", { position: Vec(150, 200), layer: Layer.Ground }));
                if (b === undefined) throw new Error("could not create the bot");
                arm(b, 0, "aks74u", true, 60);
                arm(b, 1, "m16a2", true, 60);
                b.inventory.setActiveWeaponIndex(0);
                // The decoy lies just short of the gun it wants: when the bot is in reach of that
                // gun, the decoy is nearer and the loot action would take it
                game.addLoot(Loots.fromString("g19"), Vec(155.5, 200), Layer.Ground, { pushVel: 0, jitterSpawn: false });
                game.addLoot(Loots.fromString("acr"), Vec(157, 200), Layer.Ground, { pushVel: 0, jitterSpawn: false });
                brain.adoptBot(b);
                // Every gun it held on the way: taking the decoy and then swapping it for the gun
                // wanted still ends with the right guns
                const held = new Set<string>();
                for (let i = 0; i < 160; i++) {
                    run(0.025);
                    for (const id of guns(b).split(",")) held.add(id);
                }
                const g = guns(b);
                check("swapping guns, with a worse gun lying nearer: it takes the one it went for, and never the other", g.includes("acr") && !held.has("g19"),
                    `guns ${g}; held on the way ${[...held].join(",")}`);
                endGame(game);
            }

            // 3. Two guns and no ammunition for either: it takes another gun, and keeps it
            {
                const game = newGame(107, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const h = addRealPlayer(game, "Watcher");
                teleport(h, Vec(60, 220));
                const b = quiet(() => spawnBot(game, "Empty", { position: Vec(150, 170), layer: Layer.Ground }));
                if (b === undefined) throw new Error("could not create the bot");
                arm(b, 0, "aks74u", false, 0);
                arm(b, 1, "m16a2", false, 0);
                b.inventory.setActiveWeaponIndex(2);
                game.addLoot(Loots.fromString("acr"), Vec(157, 170), Layer.Ground, { pushVel: 0, jitterSpawn: false });
                // Ammunition for neither of its guns lying beside it, as loot often does
                game.addLoot(Loots.fromString("9mm"), Vec(157.5, 171), Layer.Ground, { pushVel: 0, jitterSpawn: false, count: 30 });
                brain.adoptBot(b);
                let tookAt: number | undefined;
                const t0 = game.now;
                const before = guns(b).split(",");
                for (let i = 0; i < 40 && tookAt === undefined; i++) {
                    run(0.1);
                    if (guns(b).includes("acr")) tookAt = (game.now - t0) / 1000;
                }
                // Ammunition for the gun it dropped: that gun, lying at its feet, is now the best one
                // to have, and only the memory of having just dropped it keeps the bot from going back
                const droppedId = before.find(id => !guns(b).split(",").includes(id));
                const { Guns } = await import("../../common/src/definitions/items/guns");
                if (droppedId !== undefined) b.inventory.items.setItem(Guns.fromString(droppedId).ammoType, 30);
                const lying = (): boolean => [...game.grid.pool.getCategory(ObjectCategory.Loot)].some(l => !l.dead && l.definition.idString === droppedId);
                const lyingBefore = lying();
                run(6);
                check("two guns without ammunition, a gun with other ammunition beside it: it picks up the gun, and does not swap it back, even given ammunition for the one it dropped",
                    tookAt !== undefined && guns(b).includes("acr") && droppedId !== undefined && lyingBefore && lying(),
                    `took it after ${fmt(tookAt ?? NaN)} s, dropped ${droppedId ?? "nothing"}; guns 6 s later ${guns(b)}, the dropped gun ${lying() ? "still lying there" : "gone"}`);
                endGame(game);
            }
            break;
        }

        // ============================================================== exceptions
        case "errors": {
            const game = newGame(103);
            const brain = brainOf(game);
            const record = listen(game);
            const human = addRealPlayer(game, "idle human");
            const logged: string[] = [];
            const runLogged = (seconds: number): void => {
                const log = console.log;
                const error = console.error;
                // Errors go to standard error
                console.log = console.error = (...args: unknown[]) => {
                    const text = args.map(String).join(" ");
                    if (text.includes("AI controller")) logged.push(text);
                };
                try { advance(seconds * 1000); } finally {
                    console.log = log;
                    console.error = error;
                }
            };
            runLogged(12);
            interface Decider { decide: (now: number) => void, player: PlayerT, nextDecision: number }
            // In the order the controller goes through them, the failing one first, so that the
            // others in the same pass are the ones that must still decide
            const order = (brain as unknown as { _agents: Decider[] })._agents;
            const agents = [...order];
            const victim = agents.find(a => !a.player.dead) ?? agents[0];
            agents.splice(agents.indexOf(victim), 1);
            agents.unshift(victim);
            let thrown = 0;
            victim.decide = () => { thrown++; throw new Error("test: a decision that fails"); };
            const decidedBy = new Set<Decider>();
            // Agents that decided in the pass in which the failing one failed first
            let firstFailTick = -1;
            const inFailingPass = new Set<Decider>();
            for (const agent of agents.slice(1)) {
                const own = agent.decide.bind(agent);
                agent.decide = (now: number) => {
                    decidedBy.add(agent);
                    if (brain.stats.ticks === firstFailTick) inFailingPass.add(agent);
                    own(now);
                };
            }
            // Everyone is due on the next pass, the failing one first in it
            const ownFail = victim.decide;
            victim.decide = (now: number) => {
                if (firstFailTick < 0) firstFailTick = brain.stats.ticks;
                ownFail(now);
            };
            const dueTogether = agents.length - agents.filter(a => a.player.dead || a.player.disconnected).length;
            for (const agent of order) agent.nextDecision = 0;
            for (let i = 0; i < 40 && !(firstFailTick >= 0 && brain.stats.ticks > firstFailTick); i++) runLogged(0.025);
            // The controller's own work fails once too
            const inner = brain as unknown as { _population: (now: number) => void };
            const population = inner._population.bind(brain);
            let populationThrown = false;
            inner._population = (now: number) => {
                if (!populationThrown) { populationThrown = true; throw new Error("test: population work that fails"); }
                population(now);
            };
            // And hearing, once
            const ears = brain as unknown as { _hearShots: (now: number) => void };
            const hearing = ears._hearShots.bind(brain);
            let hearingThrown = false;
            ears._hearShots = (now: number) => {
                if (!hearingThrown) { hearingThrown = true; throw new Error("test: hearing that fails"); }
                hearing(now);
            };
            const ticks0 = brain.stats.ticks;
            const now0 = game.now;
            let victimActive = 0;
            let victimSamples = 0;
            for (let i = 0; i < 9000 && !game.over; i++) {
                runLogged(0.1);
                if (!victim.player.dead && thrown > 0) {
                    victimSamples++;
                    if (victim.player.movement.moving || victim.player.attacking) victimActive++;
                }
            }
            const elapsed = (game.now - now0) / 1000;
            const tickRate = (brain.stats.ticks - ticks0) / elapsed;
            check("every failure was caught and counted", thrown > 10 && populationThrown && hearingThrown && brain.stats.errors === thrown + 2,
                `${thrown} failed decisions + 1 failed population step + 1 failed hearing step, ${brain.stats.errors} counted`);
            // A stack frame is a line of its own that starts with "at " and names this file
            check("the first was logged with its stack, then one line per hundred",
                logged.length >= 1 && logged[0].includes("test: ") && /\n\s+at .*aiTest\.ts/.test(logged[0]) && logged.length <= 1 + Math.floor(brain.stats.errors / 100),
                `${logged.length} log lines; the first: ${logged[0]?.split("\n")[0].slice(0, 110) ?? "none"}`);
            check("in the pass where the first agent's decision failed, every other agent due still decided",
                firstFailTick >= 0 && dueTogether > 5 && inFailingPass.size === dueTogether - 1,
                `${inFailingPass.size} of the ${dueTogether - 1} others due decided in that pass`);
            check("the game kept ticking and the others kept deciding",tickRate > 35 && decidedBy.size >= (agents.length - 1) * 0.9,
                `${fmt(tickRate)} ticks a second over ${fmt(elapsed, 0)} s, ${decidedBy.size} of ${agents.length - 1} others decided`);
            check("the failing agent was given a neutral input (no walking, no attack)", victimSamples > 0 && victimActive === 0,
                `${victimActive} of ${victimSamples} samples walking or attacking`);
            check("and the match still ended with a winner", game.over && record.winner !== undefined && !record.winner.dead,
                `${record.winner === undefined ? `no winner, ${game.aliveCount} alive` : `winner ${record.winner.name}`} after ${fmt(elapsed, 0)} s; the human ${human.dead ? "died" : "survived"}`);
            endGame(game);
            break;
        }

        // ============================================================== limits and reuse
        case "limits": {
            const { spawnBot } = await import("../../server/src/ai/participants");
            {
                Tuning.match.targetParticipants = 1;
                Tuning.zombies.initialCount = 0;
                const game = newGame(108);
                const brain = brainOf(game);
                const human = addRealPlayer(game, "viewer");
                run(1);
                const nav = brain.navigation;
                // Ten participants in range, none in sight
                const hidden: Vector[] = [];
                for (let i = 0; i < 20000 && hidden.length < 10; i++) {
                    const a = Math.random() * Math.PI * 2;
                    const r = 10 + Math.random() * 35;
                    const c = Vec(human.position.x + Math.cos(a) * r, human.position.y + Math.sin(a) * r);
                    if (!openGround(nav, c.x, c.y, Layer.Ground)) continue;
                    if (nav.hasLineOfSight({ x: human.position.x, y: human.position.y, layer: human.layer }, { x: c.x, y: c.y, layer: Layer.Ground })) continue;
                    hidden.push(c);
                }
                const others = hidden.map((c, i) => quiet(() => spawnBot(game, `Hidden ${i}`, { position: c, layer: Layer.Ground }))).filter(p => p !== undefined);
                for (const [i, p] of others.entries()) teleport(p, hidden[i]);
                const sight = nav as unknown as { hasLineOfSight: (a: object, b: object) => boolean, canWalkStraight: (a: object, b: object) => boolean };
                const losOwn = sight.hasLineOfSight.bind(nav);
                const walkOwn = sight.canWalkStraight.bind(nav);
                let calls = 0;
                const losArgs = new Set<object>();
                const walkArgs = new Set<object>();
                sight.hasLineOfSight = (a, b) => { calls++; losArgs.add(a); losArgs.add(b); return losOwn(a, b); };
                sight.canWalkStraight = (a, b) => { walkArgs.add(a); walkArgs.add(b); return walkOwn(a, b); };
                const seen = brain.nearestVisibleParticipant(human, 50);
                check(`${others.length} participants in range, none in sight: at most ${Tuning.ai.sightChecks} sight checks`,
                    seen === undefined && others.length >= 8 && calls <= Tuning.ai.sightChecks, `${calls} checks`);

                // The same two point objects for every sight and straight-walk check
                losArgs.clear();
                for (const other of others) brain.canSee(human, other);
                const losCanSee = losArgs.size;
                const b = quiet(() => spawnBot(game, "Mover", { position: Vec(human.position.x + 3, human.position.y), layer: Layer.Ground }));
                if (b === undefined) throw new Error("could not create the bot");
                const bot = brain.adoptBot(b) as unknown as { _clear: (a: number, d: number) => boolean, _backAway: (e: PlayerT, now: number) => void, _scan: (now: number) => void };
                for (let i = 0; i < 8; i++) bot._clear(i, 3);
                for (let i = 0; i < 4; i++) bot._backAway(human, game.now);
                // Guns it wants, within its loot range but out of its sight and farther than the
                // 3 units at which it takes loot without a sight check: every look uses its checks.
                // The bot stands inside a building, the guns lie outside its walls
                const { Loots } = await import("../../common/src/definitions/loots");
                // pointInside picks a random point, so the spot found while choosing the room is kept
                let spot: ReturnType<typeof brain.places.pointInside> | undefined;
                for (const place of brain.places.places) {
                    if (place.layer !== Layer.Ground) continue;
                    spot = brain.places.pointInside(nav, place, 2);
                    if (spot !== undefined) break;
                }
                if (spot !== undefined) teleport(b, Vec(spot.x, spot.y));
                const at = { x: b.position.x, y: b.position.y, layer: b.layer };
                let guns = 0;
                for (let i = 0; i < 20000 && guns < 12; i++) {
                    const a = Math.random() * Math.PI * 2;
                    const r = 5 + Math.random() * (Tuning.bots.lootRange - 7);
                    const c = Vec(b.position.x + Math.cos(a) * r, b.position.y + Math.sin(a) * r);
                    if (!openGround(nav, c.x, c.y, Layer.Ground) || losOwn(at, { x: c.x, y: c.y, layer: Layer.Ground })) continue;
                    if (game.addLoot(Loots.fromString("ak47"), c, Layer.Ground, { pushVel: 0, jitterSpawn: false }) !== undefined) guns++;
                }
                losArgs.clear();
                calls = 0;
                for (let i = 0; i < 4; i++) bot._scan(game.now);
                check("sight and straight-walk checks reuse their points (canSee, _clear, _backAway, _scan)",
                    losCanSee <= 2 && walkArgs.size <= 2 && losArgs.size <= 2 && calls > 0,
                    `distinct points: canSee ${losCanSee}, walking ${walkArgs.size}, loot sight ${losArgs.size} over ${calls} checks`);
                check(`${guns} wanted guns in range, none in sight: at most ${Tuning.ai.sightChecks} sight checks per look for loot`,
                    guns >= 8 && calls > 0 && calls <= 4 * Tuning.ai.sightChecks, `${calls} checks over 4 looks`);
                sight.hasLineOfSight = losOwn;
                sight.canWalkStraight = walkOwn;
                endGame(game);
                Tuning.match.targetParticipants = 20;
                Tuning.zombies.initialCount = 35;
            }
            {
                // The game refuses three bots: the fill makes up for them. No zombies, which join
                // through the same event and come first: the refusals must fall on bots
                Tuning.zombies.initialCount = 0;
                const game = newGame(109);
                let connects = 0;
                let refused = 0;
                game.pluginManager.loadPlugin(class Refuse extends GamePlugin {
                    protected initListeners(): void {
                        this.on("player_will_connect", event => {
                            connects++;
                            if (connects >= 2 && connects <= 4) { refused++; event.cancel(); }
                        });
                    }
                } as never);
                addRealPlayer(game, "alone");
                let fullAt: number | undefined;
                const t0 = game.now;
                for (let i = 0; i < 150 && fullAt === undefined; i++) {
                    run(0.1);
                    if (participants(game) >= Tuning.match.targetParticipants) fullAt = (game.now - t0) / 1000;
                }
                check(`${refused} bots refused by the game: the match still fills to ${Tuning.match.targetParticipants} within 15 s`,
                    refused === 3 && game.livingZombies.size === 0 && fullAt !== undefined && fullAt <= 15,
                    `full after ${fmt(fullAt ?? NaN)} s, ${participants(game)} participants, ${game.livingZombies.size} zombies`);
                endGame(game);
                Tuning.zombies.initialCount = 35;
            }
            {
                // Ten bots between botSightRange and a real player in plain sight: they are not
                // candidates at all, so they do not use up the look before the player is reached
                const game = newGame(118, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const O = Vec(90, 170);
                const human = addRealPlayer(game, "far human");
                teleport(human, Vec(O.x + 40, O.y));
                const b = quiet(() => spawnBot(game, "Viewer", { position: O, layer: Layer.Ground }));
                if (b === undefined) throw new Error("could not create the bot");
                b.inventory.addOrReplaceWeapon(0, "ak47");
                const gun = b.inventory.getWeapon(0) as unknown as { ammo: number, definition: { capacity: number, ammoType: string } };
                gun.ammo = gun.definition.capacity;
                b.inventory.items.setItem(gun.definition.ammoType, 90);
                b.inventory.setActiveWeaponIndex(0);
                const crowd: PlayerT[] = [];
                for (let i = 0; i < 10; i++) {
                    const a = Math.PI * (0.6 + 0.08 * i);
                    const r = Tuning.bots.botSightRange + 2 + i;
                    const p = quiet(() => spawnBot(game, `Far ${i}`, { position: Vec(O.x + Math.cos(a) * r, O.y + Math.sin(a) * r), layer: Layer.Ground }));
                    if (p !== undefined) crowd.push(p);
                }
                const bot = brain.adoptBot(b);
                for (const [i, p] of crowd.entries()) {
                    const a = Math.PI * (0.6 + 0.08 * i);
                    const r = Tuning.bots.botSightRange + 2 + i;
                    teleport(p, Vec(O.x + Math.cos(a) * r, O.y + Math.sin(a) * r));
                }
                bot.decide(game.now);
                check(`${crowd.length} bots between ${Tuning.bots.botSightRange} and ${Tuning.bots.botSightRange + 12} units, a real player 40 units away in sight: the player is noticed`,
                    crowd.length === 10 && bot.enemy === human, `noticed ${bot.enemy?.name ?? "nobody"}`);
                endGame(game);
            }
            {
                // Bot joins that throw: retried once per fill interval, and the zombies keep coming
                Tuning.match.targetParticipants = 60;
                Tuning.zombies.initialCount = 3;
                const trickle = Tuning.zombies.trickle as { startAfter: number, interval: number, perWave: number };
                const saved = { ...trickle };
                trickle.startAfter = 5;
                trickle.interval = 2;
                trickle.perWave = 1;
                const game = newGame(119);
                const brain = brainOf(game);
                const t0 = game.now;
                const activate = game.activatePlayer.bind(game);
                (game as unknown as { activatePlayer: typeof activate }).activatePlayer = (p, packet) => {
                    if (p.socket === undefined && !p.isZombie && game.now - t0 > 4000) throw new Error("test: a bot join that fails");
                    return activate(p, packet);
                };
                (game as unknown as { error: () => void }).error = () => { /* the failures are expected */ };
                addRealPlayer(game, "alone");
                const log = console.log;
                console.log = () => { /* one line per hundred failures */ };
                try {
                    advance(10000);
                    const errors0 = brain.stats.errors;
                    const zombies0 = game.livingZombies.size;
                    advance(10000);
                    const errors = brain.stats.errors - errors0;
                    const zombies = game.livingZombies.size - zombies0;
                    console.log = log;
                    const most = Math.ceil(10 / Tuning.match.botFillInterval) + 1;
                    check(`bot joins that throw: at most one try per ${Tuning.match.botFillInterval} s, and zombies still trickle in`,
                        game.allowJoin && errors > 0 && errors <= most && zombies > 0,
                        `${errors} failures in 10 s (at most ${most}), ${zombies} zombies more, joins open ${game.allowJoin}`);
                } finally {
                    console.log = log;
                }
                Object.assign(trickle, saved);
                Tuning.match.targetParticipants = 20;
                Tuning.zombies.initialCount = 35;
                endGame(game);
            }
            break;
        }

        // ============================================================== a crowd at one crate
        case "crowd": {
            const { spawnBot } = await import("../../server/src/ai/participants");
            const fistDamage = (record: ReturnType<typeof listen>, among: Set<PlayerT>): number => record.damage
                .filter(d => among.has(d.player) && among.has(d.source as PlayerT)).reduce((n, d) => n + d.amount, 0);

            // Four unarmed bots around one crate
            {
                const game = newGame(121, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const record = listen(game);
                const C = Vec(150, 180);
                const crate = game.map.generateObstacle("regular_crate", C, { rotation: 0, layer: Layer.Ground, scale: 1 });
                if (crate === undefined) throw new Error("could not place the crate");
                const h = addRealPlayer(game, "Watcher");
                teleport(h, Vec(150, 230));
                record.protect.add(h);
                const bots = new Set<PlayerT>();
                const agents: ReturnType<typeof brain.adoptBot>[] = [];
                for (let i = 0; i < 4; i++) {
                    const a = i * Math.PI / 2;
                    const b = quiet(() => spawnBot(game, `Crowd ${i}`, { position: Vec(C.x + Math.cos(a) * 9, C.y + Math.sin(a) * 9), layer: Layer.Ground }));
                    if (b === undefined) throw new Error("could not create a bot");
                    bots.add(b);
                    agents.push(brain.adoptBot(b));
                }
                let brokenAt: number | undefined;
                // Bots going for the crate (or punching it) at once: the claims allow one. (The
                // number of claims cannot show this: there is one claim per container.)
                let atOnce = 0;
                const goers = new Set<unknown>();
                const t0 = game.now;
                for (let i = 0; i < 300; i++) {
                    run(0.1);
                    const now = agents.filter(a => (a as unknown as { _container?: unknown })._container === crate || a.hitting === crate);
                    atOnce = Math.max(atOnce, now.length);
                    for (const a of now) goers.add(a);
                    if (brokenAt === undefined && crate.dead) brokenAt = (game.now - t0) / 1000;
                }
                const hurt = fistDamage(record, bots);
                // This shows the claims at work (one bot at the crate at a time), not the swing rule
                check(`brawlChance ${Tuning.bots.brawlChance}: four unarmed bots at one crate take turns (one at a time), hurt nobody with their fists in 30 s, and the crate is broken`,
                    hurt === 0 && brokenAt !== undefined && atOnce === 1,
                    `${fmt(hurt, 0)} fist damage between them, crate broken after ${fmt(brokenAt ?? NaN)} s, at most ${atOnce} bot(s) going for it at once (${goers.size} in all), ${agents.reduce((n, a) => n + a.swingsHeld, 0)} swings held back`);
                endGame(game);
            }

            // The same crowd without the claims (as at an obstacle in the way or a zombie, where there
            // are none): the swing rule alone must keep them from hitting each other
            {
                const game = newGame(121, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                (brain as unknown as { claimedByOther: () => boolean }).claimedByOther = () => false;
                const record = listen(game);
                const C = Vec(150, 180);
                const crate = game.map.generateObstacle("regular_crate", C, { rotation: 0, layer: Layer.Ground, scale: 1 });
                if (crate === undefined) throw new Error("could not place the crate");
                const h = addRealPlayer(game, "Watcher");
                teleport(h, Vec(150, 230));
                record.protect.add(h);
                const bots = new Set<PlayerT>();
                const agents: ReturnType<typeof brain.adoptBot>[] = [];
                for (let i = 0; i < 4; i++) {
                    const a = i * Math.PI / 2;
                    const b = quiet(() => spawnBot(game, `Crowd ${i}`, { position: Vec(C.x + Math.cos(a) * 9, C.y + Math.sin(a) * 9), layer: Layer.Ground }));
                    if (b === undefined) throw new Error("could not create a bot");
                    bots.add(b);
                    agents.push(brain.adoptBot(b));
                }
                let atOnce = 0;
                for (let i = 0; i < 120 && !crate.dead; i++) {
                    run(0.025);
                    atOnce = Math.max(atOnce, agents.filter(a => a.hitting === crate).length);
                }
                const hurt = fistDamage(record, bots);
                check("the same four without claims, punching the crate side by side: they still hurt nobody with their fists",
                    hurt === 0 && atOnce >= 2,
                    `${fmt(hurt, 0)} fist damage between them, up to ${atOnce} punching it at once, crate ${crate.dead ? "broken" : "whole"}, ${agents.reduce((n, a) => n + a.swingsHeld, 0)} swings held back`);
                endGame(game);
            }

            // A bystander inside the reach of a bot breaking a crate: the swing waits for them to leave
            {
                const game = newGame(122, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const record = listen(game);
                const C = Vec(150, 180);
                const crate = game.map.generateObstacle("regular_crate", C, { rotation: 0, layer: Layer.Ground, scale: 1 });
                if (crate === undefined) throw new Error("could not place the crate");
                const h = addRealPlayer(game, "Watcher");
                teleport(h, Vec(150, 230));
                record.protect.add(h);
                const b = quiet(() => spawnBot(game, "Puncher", { position: Vec(C.x - 9, C.y), layer: Layer.Ground }));
                const by = quiet(() => spawnBot(game, "Bystander", { position: Vec(C.x - 9, C.y - 12), layer: Layer.Ground }));
                if (b === undefined || by === undefined) throw new Error("could not create the bots");
                const bot = brain.adoptBot(b);
                // Kept beside the puncher, a little toward the crate: inside the fist's reach
                const place = (): void => {
                    const a = Math.atan2(C.y - b.position.y, C.x - b.position.x) - Math.PI / 3;
                    teleport(by, Vec(b.position.x + Math.cos(a) * 3.2, b.position.y + Math.sin(a) * 3.2));
                };
                // Shorter than bots.hitGiveUp, after which it would leave the crate for another
                for (let i = 0; i < 60; i++) {
                    place();
                    run(0.025);
                }
                const onBystander = record.damage.filter(d => d.player === by && d.source === b).length;
                const healthBefore = crate.health;
                check("a bystander inside the reach of a bot's fists is not hit while it breaks a crate", onBystander === 0 && bot.swingsHeld > 0,
                    `${onBystander} hits on the bystander, crate health ${fmt(healthBefore, 0)} of ${fmt(crate.maxHealth, 0)}, ${bot.swingsHeld} swings held back`);
                teleport(by, Vec(100, 100));
                run(3);
                check("once the bystander is gone, the crate is broken", crate.dead || crate.health < healthBefore, `crate health ${crate.dead ? "0 (broken)" : fmt(crate.health, 0)}`);
                endGame(game);
            }

            // A bot that dies on its way to a crate leaves it free for the others
            {
                const game = newGame(124, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const record = listen(game);
                const C = Vec(150, 180);
                const crate = game.map.generateObstacle("regular_crate", C, { rotation: 0, layer: Layer.Ground, scale: 1 });
                if (crate === undefined) throw new Error("could not place the crate");
                const h = addRealPlayer(game, "Watcher");
                teleport(h, Vec(150, 230));
                record.protect.add(h);
                const b = quiet(() => spawnBot(game, "Claimer", { position: Vec(C.x - 12, C.y), layer: Layer.Ground }));
                if (b === undefined) throw new Error("could not create the bot");
                brain.adoptBot(b);
                let claimed = false;
                for (let i = 0; i < 20 && !claimed; i++) {
                    run(0.05);
                    claimed = brain.claimCount === 1;
                }
                quiet(() => b.piercingDamage({ amount: 1000, source: h, weaponUsed: h.inventory.weapons[2] as never }));
                run(0.1);
                check("a bot that dies on its way to a crate releases its claim", claimed && b.dead && brain.claimCount === 0,
                    `claimed ${claimed}, dead ${b.dead}, ${brain.claimCount} claim(s) left`);
                endGame(game);
            }

            // A bystander right beside the puncher but outside its swing: the work goes on
            {
                const game = newGame(123, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const record = listen(game);
                const C = Vec(150, 180);
                const crate = game.map.generateObstacle("regular_crate", C, { rotation: 0, layer: Layer.Ground, scale: 1 });
                if (crate === undefined) throw new Error("could not place the crate");
                const h = addRealPlayer(game, "Watcher");
                teleport(h, Vec(150, 230));
                record.protect.add(h);
                const b = quiet(() => spawnBot(game, "Puncher", { position: Vec(C.x - 9, C.y), layer: Layer.Ground }));
                const by = quiet(() => spawnBot(game, "Bystander", { position: Vec(C.x - 9, C.y - 12), layer: Layer.Ground }));
                if (b === undefined || by === undefined) throw new Error("could not create the bots");
                const bot = brain.adoptBot(b);
                // Kept at the puncher's side, turned away from the crate: as close as a crowd stands
                const place = (): void => {
                    const a = Math.atan2(C.y - b.position.y, C.x - b.position.x) - Math.PI * 0.75;
                    teleport(by, Vec(b.position.x + Math.cos(a) * 4.6, b.position.y + Math.sin(a) * 4.6));
                };
                const t0 = game.now;
                let brokenAt: number | undefined;
                for (let i = 0; i < 160 && brokenAt === undefined; i++) {
                    place();
                    run(0.025);
                    if (crate.dead) brokenAt = (game.now - t0) / 1000;
                }
                const onBystander = record.damage.filter(d => d.player === by && d.source === b).length;
                check("a bystander at the puncher's side, outside its swing: not hit, and the crate is broken within 4 s",
                    onBystander === 0 && brokenAt !== undefined,
                    `${onBystander} hits on the bystander, crate broken after ${fmt(brokenAt ?? NaN)} s, ${bot.swingsHeld} swings held back`);
                endGame(game);
            }
            break;
        }

        // ============================================================== someone it leaves alone standing nearer
        case "shadow": {
            const { spawnBot, spawnZombie } = await import("../../server/src/ai/participants");
            const armedHuman = (game: GameT, record: ReturnType<typeof listen>, at: Vector): PlayerT => {
                const h = addRealPlayer(game, "Armed");
                teleport(h, at);
                record.protect.add(h);
                h.inventory.addOrReplaceWeapon(0, "ak47");
                h.inventory.setActiveWeaponIndex(0);
                return h;
            };

            // 1. A zombie clawing it, with an unarmed bot standing nearer behind it
            {
                const game = newGame(141, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const record = listen(game);
                const h = addRealPlayer(game, "Watcher");
                teleport(h, Vec(200, 60));
                record.protect.add(h);
                const a = quiet(() => spawnBot(game, "Puncher", { position: Vec(140, 196), layer: Layer.Ground }));
                const by = quiet(() => spawnBot(game, "Bystander", { position: Vec(136.5, 196), layer: Layer.Ground }));
                const z = quiet(() => spawnZombie(game, { position: Vec(145, 196), layer: Layer.Ground }));
                if (a === undefined || by === undefined || z === undefined) throw new Error("could not create the bots and the zombie");
                record.protect.add(by);
                (brain.adoptBot(a) as unknown as { brawler: boolean }).brawler = false;
                brain.adoptZombie(z);
                for (let i = 0; i < 400 && !z.dead && !a.dead; i++) {
                    // Kept right behind the bot, away from the zombie: nearer to it than the zombie
                    const t = Math.atan2(z.position.y - a.position.y, z.position.x - a.position.x);
                    teleport(by, Vec(a.position.x - Math.cos(t) * 3.5, a.position.y - Math.sin(t) * 3.5));
                    run(0.025);
                }
                const dealt = record.damage.filter(d => d.player === z && d.source === a).reduce((n, d) => n + d.amount, 0);
                check("without a gun, an unarmed bot standing nearer than a zombie clawing it: it still fights the zombie", dealt > 0,
                    `${fmt(dealt, 0)} damage to the zombie (dead ${z.dead}), bot health ${a.dead ? "dead" : fmt(a.health, 0)}`);
                endGame(game);
            }

            // 2. An armed player 18 units away, an unarmed bot 3 units away
            {
                const game = newGame(142, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const record = listen(game);
                const a = quiet(() => spawnBot(game, "Bot", { position: Vec(120, 150), layer: Layer.Ground }));
                const by = quiet(() => spawnBot(game, "Neighbour", { position: Vec(123, 150), layer: Layer.Ground }));
                if (a === undefined || by === undefined) throw new Error("could not create the bots");
                record.protect.add(by);
                const h = armedHuman(game, record, Vec(120, 168));
                const bot = brain.adoptBot(a);
                (bot as unknown as { brawler: boolean }).brawler = false;
                const d0 = dist(a.position, h.position);
                let backing = 0;
                for (let i = 0; i < 80; i++) {
                    teleport(by, Vec(a.position.x + 3, a.position.y));
                    run(0.025);
                    if (bot.task === 2 && bot.enemy === h) backing++;
                }
                const d1 = dist(a.position, h.position);
                check("without a gun, an armed player 18 units away and an unarmed bot 3 units away: it backs away from the player",
                    backing > 0 && d1 > d0 + 3, `${backing} samples backing away from them, ${fmt(d0)} -> ${fmt(d1)} units`);
                endGame(game);
            }

            // 3. Shot again and again: it keeps backing away, past its sight range
            {
                const game = newGame(143, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const record = listen(game);
                const a = quiet(() => spawnBot(game, "Target", { position: Vec(172, 172), layer: Layer.Ground }));
                if (a === undefined) throw new Error("could not create the bot");
                const h = armedHuman(game, record, Vec(190, 190));
                const bot = brain.adoptBot(a);
                let away = 0;
                let samples = 0;
                let nearest = Infinity;
                let farthest = 0;
                for (let i = 0; i < 100; i++) {
                    if (i % 12 === 0) bot.hitBy(h, game.now);
                    run(0.1);
                    samples++;
                    if (bot.task === 2 && bot.enemy === h) away++;
                    const d = dist(a.position, h.position);
                    if (i >= 50) nearest = Math.min(nearest, d);
                    farthest = Math.max(farthest, d);
                }
                check(`without a gun, hit every 1.2 s from 25 units: it keeps backing away past ${Tuning.bots.sightRange} units and does not come back`,
                    away > samples / 2 && nearest > Tuning.bots.sightRange,
                    `${away} of ${samples} samples backing away; farthest ${fmt(farthest)}, nearest in the last 5 s ${fmt(nearest)} units`);
                endGame(game);
            }

            // 4. Hit from 70 units, beyond its sight range
            {
                const game = newGame(144, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const record = listen(game);
                const a = quiet(() => spawnBot(game, "Gunless", { position: Vec(60, 60), layer: Layer.Ground }));
                const g = quiet(() => spawnBot(game, "Gunner", { position: Vec(60, 200), layer: Layer.Ground }));
                if (a === undefined || g === undefined) throw new Error("could not create the bots");
                g.inventory.addOrReplaceWeapon(0, "ak47");
                const gun = g.inventory.getWeapon(0) as unknown as { ammo: number, definition: { capacity: number, ammoType: string } };
                gun.ammo = gun.definition.capacity;
                g.inventory.items.setItem(gun.definition.ammoType, 90);
                g.inventory.setActiveWeaponIndex(0);
                const h = armedHuman(game, record, Vec(200, 60));
                record.protect.add(g);
                const result: string[] = [];
                let ok = true;
                for (const [p, armed] of [[a, false], [g, true]] as const) {
                    const bot = brain.adoptBot(p);
                    teleport(h, Vec(p.position.x + 50, p.position.y + (armed ? -50 : 50)));
                    run(0.5);
                    const before = bot.enemy === h;
                    bot.hitBy(h, game.now);
                    let answered = 0;
                    for (let j = 0; j < 10; j++) {
                        run(0.1);
                        if (bot.enemy === h && (armed || bot.task === 2)) answered++;
                    }
                    ok &&= !before && answered > 0;
                    result.push(`${armed ? "with a gun" : "without a gun"}: ${before ? "already noticed" : "not noticed"} before the hit, ${answered} samples answering after it, ${fmt(dist(p.position, h.position))} units apart`);
                }
                check("hit by a real player 70 units away, in line of sight: it takes notice, with a gun or without", ok, result.join("; "));
                endGame(game);
            }
            break;
        }

        // ============================================================== punches between bots
        case "answer": {
            const { spawnBot } = await import("../../server/src/ai/participants");
            interface Agent { task: number, enemy?: PlayerT, brawler: boolean }
            const punch = (victim: PlayerT, by: PlayerT): void => {
                quiet(() => victim.piercingDamage({ amount: 5, source: by, weaponUsed: by.inventory.weapons[2] as never }));
            };
            const between = (record: ReturnType<typeof listen>, from: PlayerT, to: PlayerT): number =>
                record.damage.filter(d => d.player === to && d.source === from).reduce((n, d) => n + d.amount, 0);

            // 1. A punch from a bot breaking a crate: not answered
            {
                const game = newGame(151, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const record = listen(game);
                const C = Vec(150, 180);
                const crate = game.map.generateObstacle("regular_crate", C, { rotation: 0, layer: Layer.Ground, scale: 1 });
                if (crate === undefined) throw new Error("could not place the crate");
                const h = addRealPlayer(game, "Watcher");
                teleport(h, Vec(150, 230));
                record.protect.add(h);
                const one = quiet(() => spawnBot(game, "One", { position: Vec(C.x - 6, C.y), layer: Layer.Ground }));
                const two = quiet(() => spawnBot(game, "Two", { position: Vec(C.x - 6, C.y + 5), layer: Layer.Ground }));
                if (one === undefined || two === undefined) throw new Error("could not create the bots");
                const agents = [brain.adoptBot(one), brain.adoptBot(two)] as unknown as Agent[];
                for (const agent of agents) agent.brawler = false;
                // Whichever of them takes the crate is the one that punches
                let k = -1;
                for (let i = 0; i < 40 && k === -1; i++) {
                    run(0.05);
                    k = agents.findIndex(agent => agent.task === 5);
                }
                const breaking = k !== -1 && !crate.dead;
                const [b, v] = k === 1 ? [two, one] : [one, two];
                const victim = agents[k === 1 ? 0 : 1];
                if (breaking) {
                    teleport(v, Vec(b.position.x, b.position.y + 3));
                    punch(v, b);
                }
                let answered = 0;
                for (let i = 0; i < 50; i++) {
                    run(0.1);
                    if (victim.task === 2 && victim.enemy === b) answered++;
                }
                const dealt = between(record, v, b);
                check("a bot punched by a bot that is breaking a crate does not fight back, and nobody dies",
                    breaking && answered === 0 && dealt === 0 && !b.dead && !v.dead,
                    `the other was breaking the crate ${breaking}; ${answered} samples fighting it, ${fmt(dealt, 0)} damage back, dead: ${b.dead || v.dead}`);
                endGame(game);
            }

            // 2. The same punch from a real player: answered
            {
                const game = newGame(152, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const record = listen(game);
                const v = quiet(() => spawnBot(game, "Victim", { position: Vec(150, 180), layer: Layer.Ground }));
                if (v === undefined) throw new Error("could not create the bot");
                const h = addRealPlayer(game, "Puncher");
                teleport(h, Vec(154, 180));
                record.protect.add(h);
                const victim = brain.adoptBot(v) as unknown as Agent;
                victim.brawler = false;
                run(0.5);
                const before = victim.task === 2;
                punch(v, h);
                let answered = 0;
                let swings = 0;
                for (let i = 0; i < 20; i++) {
                    teleport(h, Vec(v.position.x + 4, v.position.y));
                    run(0.1);
                    if (victim.task === 2 && victim.enemy === h) answered++;
                    if (victim.enemy === h && v.attacking) swings++;
                }
                check("the same punch from a real player is answered", !before && answered > 0 && swings > 0,
                    `${answered} samples fighting them, ${swings} samples swinging at them`);
                endGame(game);
            }

            // 3. A punch from a bot that is fighting it: answered
            {
                const game = newGame(153, "lootTest");
                quiet(() => game.pluginManager.loadPlugin(AiPlugin));
                const brain = brainOf(game);
                const record = listen(game);
                const h = addRealPlayer(game, "Watcher");
                teleport(h, Vec(200, 60));
                record.protect.add(h);
                const b = quiet(() => spawnBot(game, "Brawler", { position: Vec(146, 180), layer: Layer.Ground }));
                const v = quiet(() => spawnBot(game, "Victim", { position: Vec(150, 180), layer: Layer.Ground }));
                if (b === undefined || v === undefined) throw new Error("could not create the bots");
                const brawler = brain.adoptBot(b) as unknown as Agent;
                const victim = brain.adoptBot(v) as unknown as Agent;
                brawler.brawler = true;
                victim.brawler = false;
                // Both held in place, a step apart
                const hold = (): void => {
                    teleport(b, Vec(145, 180));
                    teleport(v, Vec(150, 180));
                };
                let fighting = false;
                for (let i = 0; i < 80 && !fighting; i++) {
                    hold();
                    run(0.025);
                    fighting = brawler.task === 2 && brawler.enemy === v;
                }
                const quietBefore = between(record, v, b);
                if (fighting) punch(v, b);
                let answered = 0;
                for (let i = 0; i < 80; i++) {
                    hold();
                    run(0.025);
                    if (victim.task === 2 && victim.enemy === b) answered++;
                }
                check("a punch from a bot that is fighting it is answered", fighting && quietBefore === 0 && answered > 0,
                    `the other was fighting it ${fighting}; ${answered} samples fighting back, ${fmt(between(record, v, b), 0)} damage back`);
                endGame(game);
            }
            break;
        }

        // ============================================================== how far bots notice each other
        case "botsight": {
            const { spawnBot } = await import("../../server/src/ai/participants");
            const game = newGame(161, "lootTest");
            quiet(() => game.pluginManager.loadPlugin(AiPlugin));
            const brain = brainOf(game);
            const record = listen(game);
            const O = Vec(80, 180);
            const b = quiet(() => spawnBot(game, "Looker", { position: O, layer: Layer.Ground }));
            // Not controlled: it stands where it is put
            const other = quiet(() => spawnBot(game, "Other", { position: Vec(200, 60), layer: Layer.Ground }));
            if (b === undefined || other === undefined) throw new Error("could not create the bots");
            other.inventory.addOrReplaceWeapon(0, "ak47");
            b.inventory.addOrReplaceWeapon(0, "ak47");
            const gun = b.inventory.getWeapon(0) as unknown as { ammo: number, definition: { capacity: number, ammoType: string } };
            gun.ammo = gun.definition.capacity;
            b.inventory.items.setItem(gun.definition.ammoType, 90);
            b.inventory.setActiveWeaponIndex(0);
            const h = addRealPlayer(game, "Human");
            teleport(h, Vec(210, 50));
            record.protect.add(h);
            record.protect.add(other);
            const bot = brain.adoptBot(b);
            const far = Vec(O.x + 35, O.y);
            const away = Vec(210, 50);
            /** Samples in one second, the looker held in place, in which it fights `target`. */
            const watch = (target: PlayerT, at: Vector): number => {
                teleport(target, at);
                let n = 0;
                for (let i = 0; i < 40; i++) {
                    teleport(b, O);
                    run(0.025);
                    if (bot.task === 2 && bot.enemy === target) n++;
                }
                return n;
            };
            teleport(h, away);
            run(0.5);
            const farBot = watch(other, far);
            const seen = brain.canSee(b, other);
            teleport(other, Vec(200, 60));
            const farHuman = watch(h, far);
            teleport(h, away);
            run(0.5);
            teleport(other, far);
            run(0.1);
            quiet(() => b.piercingDamage({ amount: 5, source: other, weaponUsed: other.inventory.weapons[0] as never }));
            const afterHit = watch(other, far);
            const enemyBefore = bot.enemy === other;
            // Once the hit is forgotten, the bot it was fighting is dropped again at that distance,
            // even though it is the current enemy (which the candidate search does not filter)
            for (let i = 0; i < (Tuning.bots.hitMemory + 0.5) * 40; i++) {
                teleport(b, O);
                teleport(other, far);
                run(0.025);
            }
            const forgotten = watch(other, far);
            const near = watch(other, Vec(O.x + 15, O.y));
            check(`in the open with a loaded gun: a bot 35 units away in plain sight is left alone, a real player there is fought`,
                seen && farBot === 0 && farHuman > 0, `samples fighting: the bot ${farBot}, the real player ${farHuman} (line of sight ${seen})`);
            check("the far bot is fought once it has hit the looker", afterHit > 0, `${afterHit} samples fighting it`);
            check("once the hit is forgotten, the far bot it was fighting is left alone again",
                enemyBefore && forgotten === 0, `it was the enemy ${enemyBefore}; ${forgotten} samples still fighting it after the hit memory`);
            check("a bot 15 units away is fought", near > 0, `${near} samples fighting it`);
            endGame(game);
            break;
        }

        // ============================================================== the last circle
        case "endgame": {
            const game = newGame(171);
            const brain = brainOf(game);
            const record = listen(game);
            const human = addRealPlayer(game, "idle human");
            record.protect.add(human);
            const points = new Set<string>();
            const bots = new Set<unknown>();
            let lastStage = false;
            for (let i = 0; i < 2000 && !game.over; i++) {
                run(0.1);
                for (const p of game.livingPlayers) if (!p.isZombie) record.protect.add(p);
                const gas = game.gas;
                if (gas.newRadius !== 0 || gas.state === 0) continue;
                lastStage = true;
                for (const bot of brain.bots.values()) {
                    if (bot.player.dead || bot.task !== 1) continue;
                    const z = (bot as unknown as { _zonePoint?: { x: number, y: number } })._zonePoint;
                    if (z === undefined) continue;
                    points.add(`${Math.round(z.x)},${Math.round(z.y)}`);
                    bots.add(bot);
                }
                if (gas.currentRadius < 1) break;
            }
            check("while the last circle closes to nothing, bots heading into it aim for points of their own, not one shared point",
                lastStage && bots.size >= 3 && points.size >= bots.size,
                `${bots.size} bots heading in, ${points.size} different points`);
            endGame(game);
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
                check("the empty game costs nothing: no decisions, no path finder held, no container claims left",
                    brain.stats.decisions === statsBefore && (brain as unknown as { _nav?: unknown })._nav === undefined && brain.claimCount === 0,
                    `${brain.claimCount} claims`);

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
            // Everyone the match was filled with: the real player and each bot that joined. Those
            // alive at once can be fewer, because a bot may die before the last one arrives.
            let joined = 0;
            const started = performance.now();
            while (performance.now() - started < seconds * 1000 && !game.over) {
                await Bun.sleep(1000);
                samples.push({ participants: participants(game), zombies: game.livingZombies.size });
                joined = Math.max(joined, game.realPlayerCount + (brain as unknown as { _botsAdded: number })._botsAdded);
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
            console.log(`    ${seconds} s real time; participants: ${joined} joined, peak ${peak} alive at once, at the end ${samples.at(-1)?.participants}; zombies: peak ${peakZ}, at the end ${samples.at(-1)?.zombies}`);
            console.log("    window  tick avg  tick max  ai avg  ai max  over budget");
            rows.forEach((r, i) => console.log(`    ${String(i + 1).padStart(6)}${fmt(r.tick, 2).padStart(10)}${fmt(r.tickMax, 2).padStart(10)}${fmt(r.ai, 2).padStart(8)}${fmt(r.aiMax, 2).padStart(8)}  ${r.over}/${r.of}`));
            console.log(`    steady state (after the first window): tick ${fmt(avgTick, 2)} ms + ai ${fmt(avgAi, 2)} ms = ${fmt(avgTick + avgAi, 2)} ms on average; worst tick ${fmt(worstTick, 2)} ms, worst ai ${fmt(worstAi, 2)} ms; over 25 ms: ${over}/${ticks}`);
            console.log(`    start-up window: tick max ${fmt(rows[0]?.tickMax ?? NaN, 2)} ms, ai max ${fmt(rows[0]?.aiMax ?? NaN, 2)} ms; controller: ${brain.stats.decisions} decisions, worst game_tick ${fmt(brain.stats.worstTick, 2)} ms`);
            // One window is 200 ticks: 5 s when every tick starts on time, a little more in practice
            check("tick log windows were read", rows.length >= Math.floor(seconds / 5 * 0.8), `${rows.length} windows`);
            check("30 participants and 40 zombies were in play", joined >= 30 && peakZ >= 40, `${joined} joined (${peak} alive at once) and ${peakZ}`);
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
