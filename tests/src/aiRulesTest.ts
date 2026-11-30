/*
    Headless test of the rules for server-controlled players: bots (participants
    without a socket) and zombies (never participants).

    Everything runs in this process against a real `Game`, with no sockets and no
    ports. Game time runs on a virtual clock, so a minute of play takes a moment;
    `Math.random` is seeded so a run can be repeated. Real players are stood in for
    by players with a fake socket that records what the server sends them.

    The last check measures tick times in real time (the virtual clock hides most
    of the cost) in a child process; set TIMING_SECONDS to change how long each of
    its two runs lasts (default 8), or TIMING_SECONDS=0 to skip it.

    Run with: cd tests && bun src/aiRulesTest.ts
    Prints one line per check and exits non-zero if any check fails.
*/

import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const timingMode = process.argv.includes("--timing");

// ------------------------------------------------------------------ config
// The server reads its config when first imported, so this comes first.

const dir = mkdtempSync(join(tmpdir(), "ai-rules-"));
const matchLog = join(dir, "matches.jsonl");
const configPath = join(dir, "config.json");
writeFileSync(configPath, JSON.stringify({
    hostname: "127.0.0.1",
    port: 18320,
    map: "lootTest",
    teamMode: "solo",
    spawn: { mode: "default" },
    minTeamsToStart: 2,
    maxPlayersPerGame: 80,
    maxGames: 1,
    gas: { disabled: true },
    region: { id: "test", name: "Test" },
    clientBuild: { file: join(dir, "build.json") },
    identitySecret: "ai-rules-test-secret",
    matchLog
}));
process.env.SERVER_CONFIG = configPath;
process.env.NODE_ENV = "production";
delete process.env.TUNING;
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

if (!timingMode) {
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
    while (true) {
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

async function main(): Promise<void> {
    // ------------------------------------------------------------------ the game

    const { GameConstants, InputActions, Layer, ObjectCategory, TeamMode } = await import("../../common/src/constants");
    const { Platform } = await import("../../common/src/handshake");
    const { Skins } = await import("../../common/src/definitions/items/skins");
    const { Melees } = await import("../../common/src/definitions/items/melees");
    const { Armors } = await import("../../common/src/definitions/items/armors");
    const { PacketType } = await import("../../common/src/packets/packet");
    const { PacketStream } = await import("../../common/src/packets/packetStream");
    const { UpdatePacket } = await import("../../common/src/packets/updatePacket");
    const { SuroiByteStream } = await import("../../common/src/utils/suroiByteStream");
    const { Vec } = await import("../../common/src/utils/vector");
    const { Game } = await import("../../server/src/game");
    const { Player } = await import("../../server/src/objects/player");
    const { GamePlugin } = await import("../../server/src/pluginManager");
    const { Tuning } = await import("../../server/src/data/tuning");
    const { spawnBot, spawnZombie, removeAiPlayer, setZombieSpeed } = await import("../../server/src/ai/participants");

    type GameT = InstanceType<typeof Game>;
    type PlayerT = InstanceType<typeof Player>;
    type Vector = ReturnType<typeof Vec>;

    // ------------------------------------------------------------------ reporting

    let passed = 0;
    let failed = 0;

    function check(name: string, ok: boolean, detail = ""): void {
        if (ok) {
            passed++;
            console.log(`  ok    ${name}${detail ? `  (${detail})` : ""}`);
        } else {
            failed++;
            console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
        }
    }

    // ------------------------------------------------------------------ helpers

    /** Every packet each player was handed, socket or not (the game-over rank is read from these). */
    const sentPackets = new Map<PlayerT, Array<{ type: number, rank?: number }>>();
    const originalSendPacket = Player.prototype.sendPacket;
    Player.prototype.sendPacket = function(this: PlayerT, packet) {
        let list = sentPackets.get(this);
        if (list === undefined) sentPackets.set(this, list = []);
        list.push(packet as unknown as { type: number, rank?: number });
        originalSendPacket.call(this, packet);
    };

    function gameOverRank(player: PlayerT): number | undefined {
        const overs = (sentPackets.get(player) ?? []).filter(p => p.type === PacketType.GameOver);
        return overs.at(-1)?.rank;
    }

    /** A stand-in real player: a player with a socket that records every message it is sent. */
    interface StandIn { readonly player: PlayerT, readonly messages: ArrayBuffer[] }

    function addRealPlayer(game: GameT, name: string, at?: Vector): StandIn {
        const messages: ArrayBuffer[] = [];
        const socket = {
            data: { teamID: undefined, autoFill: false, noName: false, isDev: false, lobbyClearing: false, weaponPreset: "" },
            send(buffer: ArrayBuffer) { messages.push(buffer.slice(0)); },
            close() { /* nothing to close */ }
        };
        const player = game.addPlayer(socket as never);
        if (player === undefined) throw new Error("addPlayer refused a real player");
        game.activatePlayer(player, {
            type: PacketType.Join,
            protocolVersion: GameConstants.protocolVersion,
            platform: Platform.WebDesktop,
            buildId: "test",
            compatible: true,
            name,
            isMobile: false,
            skin: Skins.fromString("survivor"),
            emotes: []
        });
        if (at !== undefined) teleport(player, at);
        player.disableInvulnerability();
        return { player, messages };
    }

    function teleport(player: PlayerT, position: Vector): void {
        player.position = Vec.clone(position);
        player.updateObjects = true;
        player.game.grid.updateObject(player);
        player.setDirty();
    }

    function drive(player: PlayerT, angle: number | undefined, attacking = false, actions: Array<{ type: number }> = []): void {
        player.processInputs({
            type: PacketType.Input,
            movement: { up: false, down: false, left: false, right: false },
            attacking,
            actions: actions as never,
            pingSeq: 0,
            isMobile: true,
            mobile: { moving: angle !== undefined, angle: angle ?? 0 },
            turning: true,
            rotation: angle ?? 0,
            distanceToMouse: 10
        });
    }

    /** Decodes every message a stand-in received into its packets. */
    function decode(messages: readonly ArrayBuffer[]): Record<string, unknown>[] {
        const out: Record<string, unknown>[] = [];
        for (const message of messages) {
            const stream = new PacketStream(new SuroiByteStream(message));
            while (true) {
                const packet = stream.deserialize();
                if (packet === undefined) break;
                out.push(packet as unknown as Record<string, unknown>);
            }
        }
        return out;
    }

    function count(game: GameT, category: number): number {
        return game.grid.pool.getCategory(category as never).size;
    }

    /** Records what `updateGameData` would tell the primary process. */
    function recordGameData(game: GameT): Record<string, unknown>[] {
        const sent: Record<string, unknown>[] = [];
        const original = game.updateGameData.bind(game);
        game.updateGameData = data => { sent.push({ ...data }); original(data); };
        return sent;
    }

    function lastSent(sent: readonly Record<string, unknown>[], key: string): unknown {
        for (let i = sent.length - 1; i >= 0; i--) if (key in sent[i]) return sent[i][key];
        return undefined;
    }

    let gameId = 0;
    function newGame(seed: number): GameT {
        seedRandom(seed);
        const game = new Game(gameId++, TeamMode.Solo, "lootTest");
        game.setGameData({ allowJoin: true });
        return game;
    }

    function endGame(game: GameT): void {
        game.kill();
        advance(100);
    }

    const ticks = (n: number): void => advance(n * (1000 / GameConstants.tps) + 1);

    const at = (x: number, y: number): { position: Vector, layer: number } => ({ position: Vec(x, y), layer: Layer.Ground });

    // ================================================================== timing mode

    if (timingMode) {
        const seconds = Number(process.env.TIMING_SECONDS ?? "8");
        const skip = process.env.SKIP_SOCKETLESS_UPDATES !== "0";
        Player.buildUpdatesWithoutSocket = !skip;
        seedRandom(7);
        const game = new Game(0, TeamMode.Solo, "lootTest");
        game.setGameData({ allowJoin: true });
        const zombies: PlayerT[] = [];
        const bots: PlayerT[] = [];
        for (let i = 0; i < 30; i++) {
            const bot = spawnBot(game, `bot ${i}`, at(50 + (i % 6) * 30, 50 + Math.floor(i / 6) * 30));
            if (bot) bots.push(bot);
        }
        for (let i = 0; i < 40; i++) {
            const zombie = spawnZombie(game, at(45 + (i % 8) * 22, 60 + Math.floor(i / 8) * 30));
            if (zombie) zombies.push(zombie);
        }
        // Half the zombies walk in circles, half stand; bots walk about without shooting
        let step = 0;
        const think = setInterval(() => {
            step++;
            zombies.forEach((zombie, i) => { if (!zombie.dead) drive(zombie, i % 2 ? (step / 10 + i) % (2 * Math.PI) : undefined); });
            bots.forEach((bot, i) => { if (!bot.dead) drive(bot, (step / 15 + i) % (2 * Math.PI)); });
        }, 100);

        const times: number[] = [];
        const tick = game.tick.bind(game);
        game.tick = () => {
            const start = performance.now();
            tick();
            times.push(performance.now() - start);
        };
        setTimeout(() => {
            clearInterval(think);
            // Skip the first second while everything warms up
            const sample = times.slice(GameConstants.tps).sort((a, b) => a - b);
            const average = sample.reduce((a, b) => a + b, 0) / sample.length;
            const pct = (p: number): number => sample[Math.min(sample.length - 1, Math.floor(sample.length * p))];
            console.log(JSON.stringify({
                skip,
                ticks: sample.length,
                average: Number(average.toFixed(3)),
                p50: Number(pct(0.5).toFixed(3)),
                p95: Number(pct(0.95).toFixed(3)),
                max: Number(sample[sample.length - 1].toFixed(3)),
                participants: game.aliveCount,
                zombies: game.livingZombies.size
            }));
            process.exit(0);
        }, seconds * 1000);
    } else {
        await runChecks();
        process.exit(failed ? 1 : 0);
    }

    // ================================================================== the checks

    async function runChecks(): Promise<void> {
        console.log("Rules for bots and zombies");

        // ---------------------------------------------------------------- 1. counts and start
        {
            const solo = newGame(1);
            const sent = recordGameData(solo);
            const human = addRealPlayer(solo, "human", Vec(128, 80));
            const bots = [0, 1, 2].map(i => spawnBot(solo, `bot ${i}`, at(60 + i * 40, 200)));
            const zombies = Array.from({ length: 10 }, (_, i) => spawnZombie(solo, at(40 + i * 18, 40)));
            check(
                "1a players alive counts the real player and 3 bots, not 10 zombies",
                solo.aliveCount === 4 && solo.livingPlayers.size === 14 && solo.livingZombies.size === 10,
                `aliveCount ${solo.aliveCount}, living entities ${solo.livingPlayers.size}, zombies ${solo.livingZombies.size}`
            );
            check(
                "1b bots and zombies are flagged; the real player is neither",
                bots.every(b => b?.isBot && !b.isZombie) && zombies.every(z => z?.isZombie && !z.isBot) && !human.player.isBot && !human.player.isZombie
            );
            check(
                "1c the public player count is real players only; zombies are not spectatable",
                solo.realPlayerCount === 1 && lastSent(sent, "realPlayerCount") === 1 && lastSent(sent, "aliveCount") === 4
                && solo.spectatablePlayers.length === 4 && solo.spectatablePlayers.every(p => !p.isZombie),
                `realPlayerCount ${solo.realPlayerCount}, sent ${String(lastSent(sent, "realPlayerCount"))}, aliveCount sent ${String(lastSent(sent, "aliveCount"))}, spectatable ${solo.spectatablePlayers.length}`
            );
            advance(4000);
            check("1d the match starts with 1 real player, 3 bots and 10 zombies", solo.startedTime !== Number.MAX_VALUE);

            const zombiesOnly = newGame(2);
            for (let i = 0; i < 10; i++) spawnZombie(zombiesOnly, at(40 + i * 18, 40));
            const botsOnly = newGame(3);
            for (let i = 0; i < 3; i++) spawnBot(botsOnly, `bot ${i}`, at(60 + i * 40, 200));
            advance(6000);
            check(
                "1e it does not start with zombies alone, nor with bots alone",
                zombiesOnly.startedTime === Number.MAX_VALUE && botsOnly.startedTime === Number.MAX_VALUE
                && zombiesOnly.aliveCount === 0 && botsOnly.aliveCount === 3,
                `zombies only: started ${zombiesOnly.startedTime !== Number.MAX_VALUE}, alive ${zombiesOnly.aliveCount}; bots only: started ${botsOnly.startedTime !== Number.MAX_VALUE}, alive ${botsOnly.aliveCount}`
            );
            endGame(zombiesOnly);
            endGame(botsOnly);

            // ------------------------------------------------------------ 2. killing a zombie
            const [bot0, bot1, bot2] = bots as PlayerT[];
            const zombie = zombies[0] as PlayerT;
            const killer = human.player;
            const leaderBefore = solo.killLeader;
            const lootBefore = count(solo, ObjectCategory.Loot);
            const markersBefore = count(solo, ObjectCategory.DeathMarker);
            const killerPacketsBefore = (sentPackets.get(killer) ?? []).length;
            human.messages.length = 0;
            zombie.damage({ amount: 1000, source: killer, weaponUsed: killer.activeItem });
            const killPacketsQueued = solo.packets.filter(p => p.type === PacketType.Kill).length
                + (sentPackets.get(killer) ?? []).slice(killerPacketsBefore).filter(p => p.type === PacketType.Kill).length;
            check(
                "2a killing a zombie: kills unchanged, zombieKills 1, kill leader unchanged",
                zombie.dead && killer.kills === 0 && killer.zombieKills === 1 && solo.killLeader === leaderBefore,
                `dead ${zombie.dead}, kills ${killer.kills}, zombieKills ${killer.zombieKills}`
            );
            check(
                "2b no Kill packet queued for anyone, no death marker, no loot on the ground",
                killPacketsQueued === 0 && count(solo, ObjectCategory.DeathMarker) === markersBefore && count(solo, ObjectCategory.Loot) === lootBefore,
                `kill packets ${killPacketsQueued}, death markers ${markersBefore} -> ${count(solo, ObjectCategory.DeathMarker)}, loot ${lootBefore} -> ${count(solo, ObjectCategory.Loot)}`
            );
            check("2c players alive is unchanged by a zombie's death", solo.aliveCount === 4 && solo.livingZombies.size === 9);
            ticks(3);
            const updates = decode(human.messages).filter(p => p.type === PacketType.Update);
            const deleted = updates.some(u => ((u.deletedPlayers as number[] | undefined) ?? []).includes(zombie.id));
            const wireZombieKills = updates.map(u => (u.playerData as { zombieKills?: number } | undefined)?.zombieKills).filter(v => v !== undefined);
            check(
                "2d the dead zombie is removed from the game and its id is in the deleted players list",
                !solo.grid.pool.getCategory(ObjectCategory.Player).has(zombie) && !solo.connectedPlayers.has(zombie) && !solo.livingPlayers.has(zombie) && deleted,
                `in grid ${solo.grid.pool.getCategory(ObjectCategory.Player).has(zombie)}, connected ${solo.connectedPlayers.has(zombie)}, sent as deleted ${deleted}`
            );
            check(
                "2e the killer's update carries zombieKills = 1",
                wireZombieKills.at(-1) === 1,
                `values sent: ${JSON.stringify(wireZombieKills)}`
            );

            // ------------------------------------------------------------ 3. a zombie kills a participant
            const biter = zombies[1] as PlayerT;
            const aliveBefore = solo.aliveCount;
            solo.packets.length = 0;
            bot0.damage({ amount: 1000, source: biter, weaponUsed: biter.activeItem });
            const kill = solo.packets.find(p => p.type === PacketType.Kill) as { attackerId?: number, kills?: number, victimId?: number } | undefined;
            check(
                "3a a zombie's kill: victim's placement is right, zombie kills 0, zombie not kill leader",
                bot0.dead && gameOverRank(bot0) === aliveBefore && biter.kills === 0 && solo.killLeader !== biter,
                `rank ${gameOverRank(bot0)} (expected ${aliveBefore}), zombie kills ${biter.kills}`
            );
            check(
                "3b the death is announced naming the zombie as the killer, with no credit, and the victim will not spectate it",
                kill !== undefined && kill.attackerId === biter.id && kill.victimId === bot0.id && (kill.kills ?? 0) === 0 && bot0.killedBy === undefined,
                `kill packet ${JSON.stringify(kill && { attackerId: kill.attackerId, victimId: kill.victimId, kills: kill.kills })}`
            );

            // ------------------------------------------------------------ 4. the win
            advance(6000);
            bot1.damage({ amount: 1000, source: killer, weaponUsed: killer.activeItem });
            ticks(2);
            const wins: PlayerT[] = [];
            solo.pluginManager.loadPlugin(class extends GamePlugin {
                protected override initListeners(): void {
                    this.on("player_did_win", player => { wins.push(player); });
                }
            });
            bot2.damage({ amount: 1000, source: killer, weaponUsed: killer.activeItem });
            ticks(2);
            const zombiesAlive = solo.livingZombies.size;
            const ranks = [killer, bot0, bot1, bot2].map(p => gameOverRank(p));
            check(
                "4a the last participant standing wins while zombies are still alive",
                solo.over && wins.length === 1 && wins[0] === killer && zombiesAlive > 0,
                `over ${solo.over}, winners ${wins.map(w => w.name).join(",")}, zombies alive ${zombiesAlive}`
            );
            check(
                "4b placements are 1..N with no gaps caused by zombies",
                JSON.stringify([...ranks].sort()) === JSON.stringify([1, 2, 3, 4]) && ranks[0] === 1,
                `human ${ranks[0]}, bots ${ranks.slice(1).join(", ")}`
            );
            check("4c killing participants still counts as kills", killer.kills === 2 && killer.zombieKills === 1);
            endGame(solo);
        }

        // ---------------------------------------------------------------- 3c. spectating and the match log
        {
            const game = newGame(4);
            const human = addRealPlayer(game, "watcher", Vec(100, 60));
            const bot = spawnBot(game, "Spectated Bot", at(160, 60)) as PlayerT;
            const otherBot = spawnBot(game, "Other Bot", at(160, 120)) as PlayerT;
            const zombie = spawnZombie(game, at(100, 70)) as PlayerT;
            advance(4000);
            human.player.damage({ amount: 1000, source: zombie, weaponUsed: zombie.activeItem });
            advance(500);
            human.player.spectate({ type: PacketType.Spectate, spectateAction: 0 /* BeginSpectating */ } as never);
            check(
                "3c a real player killed by a zombie spectates a participant, never the zombie",
                human.player.spectating !== undefined && [bot, otherBot].includes(human.player.spectating),
                `spectating ${human.player.spectating?.name ?? "nobody"}`
            );
            // One file per UTC day of the (virtual) clock
            const datedLog = join(dir, `matches-${new Date(Date.now()).toISOString().slice(0, 10)}.jsonl`);
            const lines = existsSync(datedLog) ? readFileSync(datedLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as Record<string, unknown>) : [];
            const line = lines.find(l => l.name === "watcher");
            check(
                "3d the match log names the cause \"zombie\" and records zombieKills and who was in the match",
                line?.cause === "zombie" && line.zombieKills === 0 && line.realPlayers === 1 && line.bots === 2 && line.rank === 3
                && lines.filter(l => l.name === "watcher").length === 1,
                `line ${JSON.stringify(line && { cause: line.cause, zombieKills: line.zombieKills, realPlayers: line.realPlayers, bots: line.bots, rank: line.rank })}`
            );
            check(
                "3e bots and zombies write no match log lines of their own; a win over bots is logged",
                !lines.some(l => l.name !== "watcher" && l.name !== "human") && lines.some(l => l.name === "human" && l.outcome === "won" && l.zombieKills === 1 && l.kills === 2),
                `${lines.length} lines: ${lines.map(l => `${String(l.name)} ${String(l.outcome)}`).join(", ")}`
            );
            endGame(game);
        }

        // ---------------------------------------------------------------- 10. edge cases of the rules above
        {
            const started = (game: GameT): boolean => game.startedTime !== Number.MAX_VALUE;

            // The only real player dies during the start countdown: bots alone never start
            for (const by of ["zombie", "bot"] as const) {
                const game = newGame(by === "zombie" ? 20 : 21);
                const human = addRealPlayer(game, "human", Vec(100, 100));
                spawnBot(game, "bot a", at(200, 200));
                spawnBot(game, "bot b", at(240, 200));
                const attacker = by === "zombie" ? spawnZombie(game, at(110, 100)) as PlayerT : spawnBot(game, "bot c", at(110, 100)) as PlayerT;
                const timerRunning = game.startTimeout !== undefined;
                advance(1000);
                human.player.damage({ amount: 1000, source: attacker, weaponUsed: attacker.activeItem });
                advance(6000);
                const startedAlone = started(game);
                addRealPlayer(game, "late human", Vec(300, 300));
                advance(4000);
                check(
                    `10a the only real player killed by a ${by} during the countdown: bots alone do not start; the next real player does`,
                    timerRunning && human.player.dead && !startedAlone && started(game),
                    `timer was running ${timerRunning}, started with bots alone ${startedAlone}, started after a real player joined ${started(game)}`
                );
                endGame(game);
            }

            // As before, participants dying during the countdown do not stop it while a real player lives
            {
                const game = newGame(27);
                const human = addRealPlayer(game, "human", Vec(100, 100));
                const bots = [spawnBot(game, "bot a", at(200, 200)) as PlayerT, spawnBot(game, "bot b", at(240, 200)) as PlayerT];
                advance(1000);
                for (const bot of bots) bot.damage({ amount: 1000, source: human.player, weaponUsed: human.player.activeItem });
                const wins: PlayerT[] = [];
                game.pluginManager.loadPlugin(class extends GamePlugin {
                    protected override initListeners(): void {
                        this.on("player_did_win", player => { wins.push(player); });
                    }
                });
                advance(10000);
                check(
                    "10a the countdown still runs out when bots die during it while a real player lives: the survivor wins",
                    started(game) && game.over && wins.length === 1 && wins[0] === human.player,
                    `started ${started(game)}, over ${game.over}, winners ${wins.map(w => w.name).join(",")}`
                );
                endGame(game);
            }

            // Zombie kills do not count for the weapon: no kill streak, no on-kill effects
            {
                const game = newGame(22);
                const human = addRealPlayer(game, "human", Vec(100, 100));
                const bot = spawnBot(game, "bot", at(200, 200)) as PlayerT;
                spawnBot(game, "bot 2", at(240, 200));
                advance(4000);
                const weapon = human.player.activeItem;
                const before = weapon.stats.kills;
                for (let i = 0; i < 5; i++) {
                    const zombie = spawnZombie(game, at(110 + i, 100)) as PlayerT;
                    zombie.damage({ amount: 1000, source: human.player, weaponUsed: weapon });
                }
                const afterZombies = weapon.stats.kills;
                ticks(2);
                game.packets.length = 0;
                bot.damage({ amount: 1000, source: human.player, weaponUsed: weapon });
                const kill = game.packets.find(p => p.type === PacketType.Kill) as { killstreak?: number } | undefined;
                check(
                    "10b killing zombies leaves the weapon's kill count alone: the next real kill is a streak of 1",
                    afterZombies === before && weapon.stats.kills === before + 1 && kill?.killstreak === 1 && human.player.zombieKills === 5,
                    `${weapon.definition.idString} kills ${before} -> ${afterZombies} after 5 zombies -> ${weapon.stats.kills} after a bot; killstreak ${kill?.killstreak}`
                );
                endGame(game);
            }

            // A spectator of a bot that dies and is removed moves on by itself
            {
                const game = newGame(23);
                const human = addRealPlayer(game, "human", Vec(100, 100));
                const watched = spawnBot(game, "watched", at(150, 100)) as PlayerT;
                const others = [spawnBot(game, "other", at(250, 250)) as PlayerT, spawnBot(game, "third", at(300, 250)) as PlayerT];
                const zombie = spawnZombie(game, at(150, 140)) as PlayerT;
                advance(4000);
                human.player.damage({ amount: 1000, source: watched, weaponUsed: watched.activeItem });
                ticks(2);
                advance(300);
                human.player.spectate({ type: PacketType.Spectate, spectateAction: 0 /* BeginSpectating */ } as never);
                ticks(2);
                const wasWatching = human.player.spectating === watched;
                human.messages.length = 0;
                watched.damage({ amount: 1000, source: zombie, weaponUsed: zombie.activeItem });
                ticks(4);
                const now = human.player.spectating;
                const ids = decode(human.messages)
                    .filter(p => p.type === PacketType.Update)
                    .map(u => (u.playerData as { id?: { id: number, spectating: boolean } } | undefined)?.id)
                    .filter(id => id !== undefined);
                check(
                    "10c a spectator of a bot that is removed is moved to a living participant, never a zombie",
                    wasWatching && now !== undefined && others.includes(now) && !now.dead && now.spectators.has(human.player)
                    && watched.spectators.size === 0 && ids.at(-1)?.id === now.id && ids.at(-1)?.spectating === true,
                    `was watching ${wasWatching}, now ${now?.name ?? "nobody"}, wire says ${JSON.stringify(ids.at(-1))}`
                );
                endGame(game);
            }

            // Despawning living zombies and bots credits nobody
            {
                const game = newGame(24);
                const human = addRealPlayer(game, "human", Vec(100, 100));
                const bot = spawnBot(game, "bot", at(200, 200)) as PlayerT;
                const untouched = spawnBot(game, "untouched", at(260, 200)) as PlayerT;
                spawnBot(game, "bot 3", at(300, 200));
                advance(4000);
                const zombie = spawnZombie(game, at(110, 100)) as PlayerT;
                zombie.damage({ amount: 5, source: human.player, weaponUsed: human.player.activeItem });
                bot.damage({ amount: 5, source: human.player, weaponUsed: human.player.activeItem });
                game.packets.length = 0;
                removeAiPlayer(game, zombie);
                const zombieGone = !game.grid.pool.getCategory(ObjectCategory.Player).has(zombie) && !game.livingZombies.has(zombie);
                const killsFromZombie = game.packets.filter(p => p.type === PacketType.Kill).length;
                removeAiPlayer(game, untouched);
                const untouchedGone = !game.grid.pool.getCategory(ObjectCategory.Player).has(untouched);
                const killsFromUntouched = game.packets.filter(p => p.type === PacketType.Kill).length;
                removeAiPlayer(game, bot);
                const kill = game.packets.find(p => p.type === PacketType.Kill) as { attackerId?: number, creditedId?: number, kills?: number } | undefined;
                ticks(2);
                check(
                    "10d despawning a living zombie or bot credits nobody: no kill, no zombie kill",
                    human.player.zombieKills === 0 && human.player.kills === 0
                    && zombieGone && killsFromZombie === 0 && untouchedGone && killsFromUntouched === 0
                    && kill !== undefined && kill.attackerId === undefined && kill.creditedId === undefined
                    && !game.grid.pool.getCategory(ObjectCategory.Player).has(bot) && game.aliveCount === 2,
                    `zombieKills ${human.player.zombieKills}, kills ${human.player.kills}, zombie gone at once ${zombieGone}, untouched bot gone at once ${untouchedGone}, kill packets ${killsFromZombie}/${killsFromUntouched}, hit bot's kill packet ${JSON.stringify(kill && { attackerId: kill.attackerId, creditedId: kill.creditedId })}, alive ${game.aliveCount}`
                );
                endGame(game);
            }

            // A started match with only bots left is closed
            {
                const game = newGame(25);
                const human = addRealPlayer(game, "human", Vec(100, 100));
                spawnBot(game, "bot a", at(200, 200));
                spawnBot(game, "bot b", at(240, 200));
                spawnZombie(game, at(60, 160));
                advance(4000);
                game.removePlayer(human.player);
                const after = Tuning.match.closeWhenEmptyAfter * 1000;
                advance(after - 1000);
                const openBefore = !game.over;
                advance(2000);
                check(
                    "10e a started match with no real player left closes after match.closeWhenEmptyAfter",
                    started(game) && openBefore && game.over && game.realPlayerCount === 0 && game.aliveCount === 2,
                    `open 1 s before ${openBefore}, over 1 s after ${game.over}, bots alive ${game.aliveCount}`
                );
                endGame(game);
            }

            // Rank 1 is only ever a win
            {
                const game = newGame(26);
                const human = addRealPlayer(game, "human", Vec(100, 100));
                const zombie = spawnZombie(game, at(110, 100)) as PlayerT;
                advance(1000);
                human.player.damage({ amount: 1000, source: zombie, weaponUsed: zombie.activeItem });
                check(
                    "10f a lone player killed by a zombie before the start is not told they won",
                    human.player.dead && gameOverRank(human.player) === 2,
                    `rank ${gameOverRank(human.player)}`
                );
                endGame(game);
            }
        }

        // ---------------------------------------------------------------- 11. every match ends with a winner
        {
            /** Every game-over rank a player was sent, in order. */
            const ranksOf = (player: PlayerT): number[] =>
                (sentPackets.get(player) ?? []).filter(p => p.type === PacketType.GameOver).map(p => p.rank ?? -1);
            /** Health of each winner as it won. */
            const winHealth = new Map<PlayerT, number>();
            /** Winners that died after winning, other than by leaving when the game stopped. */
            const diedAfterWin = new Set<PlayerT>();
            const winsOf = (game: GameT): PlayerT[] => {
                const wins: PlayerT[] = [];
                game.pluginManager.loadPlugin(class extends GamePlugin {
                    protected override initListeners(): void {
                        this.on("player_did_win", player => { wins.push(player); winHealth.set(player, player.health); });
                        this.on("player_will_die", ({ player }) => {
                            if (wins.includes(player) && !player.disconnected) diedAfterWin.add(player);
                        });
                    }
                });
                return wins;
            };
            /** Runs the second between the win and the end of the game: the winner must stay alive and keep its one win. */
            const winnerKeepsTheWin = (game: GameT, winner: PlayerT | undefined): { ok: boolean, detail: string } => {
                advance(1200);
                const ranks = winner === undefined ? [] : ranksOf(winner);
                return {
                    ok: winner !== undefined && !diedAfterWin.has(winner) && ranks.length === 1 && ranks[0] === 1,
                    detail: `winner ${winner?.name} died after winning ${winner !== undefined && diedAfterWin.has(winner)}, game-over ranks sent [${ranks.join(",")}], game ${game.over ? "over" : "not over"}`
                };
            };

            /** A started solo match past its first 5 seconds with a real player and a bot, in the given join order. */
            const twoParticipants = (seed: number, botFirst: boolean): { game: GameT, human: PlayerT, bot: PlayerT, first: PlayerT, second: PlayerT, wins: PlayerT[] } => {
                const game = newGame(seed);
                let bot: PlayerT | undefined;
                if (botFirst) bot = spawnBot(game, "bot", at(200, 200)) as PlayerT;
                const human = addRealPlayer(game, "human", Vec(100, 100)).player;
                bot ??= spawnBot(game, "bot", at(200, 200)) as PlayerT;
                bot.disableInvulnerability();
                advance(4000);
                advance(6000);
                const wins = winsOf(game);
                return { game, human, bot, first: botFirst ? bot : human, second: botFirst ? human : bot, wins };
            };

            /** Makes the next tick's gas hit everyone in it (everyone, by default) for `amount`, once. */
            const armGas = (game: GameT, amount: number, inGas: (p: Vector) => boolean = () => true): void => {
                const gas = game.gas as unknown as { tick: () => void, isInGas: (p: Vector) => boolean, scaledDamage: (p: Vector) => number, _doDamage: boolean };
                const realTick = gas.tick.bind(gas);
                let armed = true;
                gas.tick = () => { realTick(); gas._doDamage = armed; armed = false; };
                gas.isInGas = inGas;
                gas.scaledDamage = () => amount;
            };

            // Both in the closing gas with 5 and 9 health, a hit of 10 kills both
            let seed = 40;
            for (const botFirst of [false, true]) {
                for (const firstHas of [5, 9]) {
                    const { game, first, second, wins } = twoParticipants(seed++, botFirst);
                    first.health = firstHas;
                    second.health = 14 - firstHas;
                    const healthiest = firstHas === 9 ? first : second;
                    const other = firstHas === 9 ? second : first;
                    armGas(game, 10);
                    ticks(2);
                    check(
                        `11a both in the gas, ${botFirst ? "bot" : "real player"} joined first with ${firstHas} health: the one with 9 wins, the other is second`,
                        game.over && wins.length === 1 && wins[0] === healthiest && !healthiest.dead && healthiest.health === 9
                        && other.dead && gameOverRank(healthiest) === 1 && gameOverRank(other) === 2,
                        `over ${game.over}, winners ${wins.map(w => w.name).join(",") || "none"}, healthiest ${healthiest.name} dead ${healthiest.dead} health ${healthiest.health}, ranks ${gameOverRank(healthiest)} / ${gameOverRank(other)}`
                    );
                    endGame(game);
                }
            }

            // Equal health: exactly one winner, the one who joined first
            {
                const { game, first, second, wins } = twoParticipants(seed++, true);
                first.health = second.health = 7;
                armGas(game, 10);
                ticks(2);
                check(
                    "11b both in the gas with equal health: exactly one winner (the one who joined first), the other second",
                    game.over && wins.length === 1 && wins[0] === first && second.dead && gameOverRank(first) === 1 && gameOverRank(second) === 2,
                    `over ${game.over}, winners ${wins.map(w => w.name).join(",") || "none"}, ranks ${gameOverRank(first)} / ${gameOverRank(second)}`
                );
                endGame(game);
            }

            // One explosion kills both in the same tick
            {
                const { game, human, bot, wins } = twoParticipants(seed++, false);
                const zombie = spawnZombie(game, at(400, 400)) as PlayerT;
                teleport(bot, Vec(103, 100));
                human.health = bot.health = 1;
                game.addExplosion("barrel_explosion", Vec(101.5, 100), zombie, Layer.Ground);
                ticks(2);
                const winner = wins[0] as PlayerT | undefined;
                const loser = winner === human ? bot : human;
                check(
                    "11c both caught by the same explosion: exactly one winner, left with 1 health, the other second",
                    game.over && wins.length === 1 && winner !== undefined && winHealth.get(winner) === 1
                    && gameOverRank(winner) === 1 && loser.dead && gameOverRank(loser) === 2,
                    `over ${game.over}, winners ${wins.map(w => w.name).join(",") || "none"}, health as it won ${winner && winHealth.get(winner)}, ranks ${winner && gameOverRank(winner)} / ${gameOverRank(loser)}`
                );
                const kept = winnerKeepsTheWin(game, winner);
                check("11j the explosion's winner is not killed by the same barrel's shrapnel before the game ends", kept.ok, kept.detail);
                endGame(game);
            }

            // Direct lethal damage to both before the next tick, with a zombie standing by
            {
                const { game, human, bot, wins } = twoParticipants(seed++, false);
                const zombie = spawnZombie(game, at(300, 300)) as PlayerT;
                human.damage({ amount: 1000, source: zombie, weaponUsed: zombie.activeItem });
                bot.damage({ amount: 1000, source: zombie, weaponUsed: zombie.activeItem });
                ticks(2);
                check(
                    "11d both dealt lethal damage in one tick: the last one keeps 1 health and wins; the zombie does not",
                    game.over && wins.length === 1 && wins[0] === bot && human.dead && !bot.dead && bot.health === 1
                    && gameOverRank(bot) === 1 && gameOverRank(human) === 2 && !zombie.dead && !wins.includes(zombie),
                    `over ${game.over}, winners ${wins.map(w => w.name).join(",") || "none"}, bot dead ${bot.dead} health ${bot.health}`
                );
                bot.damage({ amount: 1000, source: zombie, weaponUsed: zombie.activeItem });
                const kept = winnerKeepsTheWin(game, bot);
                check("11k a winner left with 1 health is not killed by a zombie before the game ends", kept.ok, kept.detail);
                zombie.damage({ amount: 1000, source: bot, weaponUsed: bot.activeItem });
                check("11e a zombie is never spared", zombie.dead);
                endGame(game);
            }

            // The gas winner still stands in the gas when the next hit comes, a second later
            {
                const { game, human, bot, wins } = twoParticipants(seed++, false);
                human.health = 9;
                bot.health = 5;
                armGas(game, 10);
                ticks(2);
                advance(950);
                armGas(game, 10);
                const kept = winnerKeepsTheWin(game, wins[0]);
                check(
                    "11l the gas's winner is not killed by the next gas hit before the game ends",
                    wins.length === 1 && wins[0] === human && kept.ok,
                    `winners ${wins.map(w => w.name).join(",") || "none"}, ${kept.detail}`
                );
                endGame(game);
            }

            // The gas spares nobody when not everyone dies after all: the less healthy one walks out of
            // the gas during the tick, or its shield and vest keep it alive
            {
                const { game, human, bot, wins } = twoParticipants(seed++, false);
                teleport(bot, Vec(149.8, 120));
                human.health = 9;
                bot.health = 5;
                armGas(game, 10, p => p.x < 150);
                const botUpdate = bot.update.bind(bot);
                bot.update = () => { drive(bot, 0); botUpdate(); };
                ticks(2);
                check(
                    "11m the other one leaves the gas during the tick: the healthier one takes its hit and dies, the other wins",
                    game.over && wins.length === 1 && wins[0] === bot && human.dead && !bot.dead && bot.position.x >= 150,
                    `over ${game.over}, winners ${wins.map(w => w.name).join(",") || "none"}, human dead ${human.dead} health ${human.health}, bot dead ${bot.dead} x ${bot.position.x.toFixed(2)}`
                );
                endGame(game);
            }
            {
                const { game, human, bot, wins } = twoParticipants(seed++, false);
                human.health = 9;
                bot.health = 5;
                bot.shield = 10;
                bot.inventory.vest = Armors.fromString("tactical_vest");
                armGas(game, 16);
                ticks(2);
                check(
                    "11n the other one survives the hit on its shield and vest: the healthier one takes its hit and dies, the other wins",
                    game.over && wins.length === 1 && wins[0] === bot && human.dead && !bot.dead,
                    `over ${game.over}, winners ${wins.map(w => w.name).join(",") || "none"}, human dead ${human.dead} health ${human.health}, bot dead ${bot.dead} health ${bot.health.toFixed(2)}`
                );
                endGame(game);
            }

            // The healthiest one survives the hit anyway: the gas spares nobody, so it takes its hit
            {
                const { game, human, bot, wins } = twoParticipants(seed++, false);
                human.health = 9;
                bot.health = 50;
                armGas(game, 10);
                ticks(2);
                check(
                    "11o only the other one would die to the hit: the gas spares nobody, the survivor takes its hit and wins",
                    game.over && wins.length === 1 && wins[0] === bot && human.dead && bot.health === 40,
                    `over ${game.over}, winners ${wins.map(w => w.name).join(",") || "none"}, human dead ${human.dead}, bot health 50 -> ${bot.health}`
                );
                endGame(game);
            }

            // The other participant falls to a zombie, then the gas would kill the last one
            {
                const { game, human, bot, wins } = twoParticipants(seed++, false);
                const zombie = spawnZombie(game, at(300, 300)) as PlayerT;
                zombie.health = zombie.maxHealth;
                human.health = 5;
                bot.health = 9;
                bot.damage({ amount: 1000, source: zombie, weaponUsed: zombie.activeItem });
                armGas(game, 10);
                ticks(2);
                check(
                    "11f the last participant killed while a zombie is alive: the participant is kept at 1 health and wins, never the zombie",
                    game.over && wins.length === 1 && wins[0] === human && human.health === 1 && bot.dead && !wins.includes(zombie),
                    `over ${game.over}, winners ${wins.map(w => w.name).join(",") || "none"}, human health ${human.health}`
                );
                endGame(game);
            }

            // A normal ending is unchanged
            {
                const { game, human, bot, wins } = twoParticipants(seed++, false);
                const healthBefore = human.health;
                bot.damage({ amount: 1000, source: human, weaponUsed: human.activeItem });
                ticks(2);
                check(
                    "11g a normal ending (one dies, the other is alive): the survivor wins untouched, the other is second",
                    game.over && wins.length === 1 && wins[0] === human && human.health === healthBefore && bot.dead
                    && gameOverRank(human) === 1 && gameOverRank(bot) === 2,
                    `over ${game.over}, winners ${wins.map(w => w.name).join(",") || "none"}, human health ${healthBefore} -> ${human.health}`
                );
                endGame(game);
            }

            // Removing the last participant is not called off
            {
                const { game, human, bot } = twoParticipants(seed++, false);
                const zombie = spawnZombie(game, at(300, 300)) as PlayerT;
                human.damage({ amount: 1000, source: zombie, weaponUsed: zombie.activeItem });
                bot.damage({ amount: 1, source: zombie, weaponUsed: zombie.activeItem });
                removeAiPlayer(game, bot);
                check(
                    "11h a bot removed while it is the last participant alive still dies",
                    human.dead && bot.dead && game.aliveCount === 0,
                    `human dead ${human.dead}, bot dead ${bot.dead} health ${bot.health}, alive ${game.aliveCount}`
                );
                endGame(game);
            }

            // Before the match has started the rules do not apply
            {
                const game = newGame(seed++);
                const human = addRealPlayer(game, "alone", Vec(100, 100)).player;
                const zombie = spawnZombie(game, at(110, 100)) as PlayerT;
                advance(6000);
                const startedBefore = game.startedTime !== Number.MAX_VALUE;
                human.damage({ amount: 1000, source: zombie, weaponUsed: zombie.activeItem });
                check(
                    "11i a lone real player in a lobby that has not started still dies to a zombie",
                    !startedBefore && human.dead,
                    `started ${startedBefore}, dead ${human.dead}, health ${human.health}`
                );
                endGame(game);
            }
        }

        // ---------------------------------------------------------------- 5. loot, friendly fire, gas
        {
            const game = newGame(5);
            addRealPlayer(game, "human", Vec(40, 200));
            const loot = [...game.grid.pool.getCategory(ObjectCategory.Loot)][0];
            const lootBefore = count(game, ObjectCategory.Loot);
            const looter = spawnZombie(game, { position: loot.position, layer: loot.layer }) as PlayerT;
            const before = JSON.stringify({ items: looter.inventory.items.asRecord(), weapons: looter.inventory.weapons.map(w => w?.definition.idString), helmet: looter.inventory.helmet, vest: looter.inventory.vest, backpack: looter.inventory.backpack.idString });
            for (let i = 0; i < 5; i++) {
                drive(looter, undefined, false, [{ type: InputActions.Interact }, { type: InputActions.Loot }]);
                ticks(2);
            }
            const after = JSON.stringify({ items: looter.inventory.items.asRecord(), weapons: looter.inventory.weapons.map(w => w?.definition.idString), helmet: looter.inventory.helmet, vest: looter.inventory.vest, backpack: looter.inventory.backpack.idString });
            // The same presses pick something up for a bot, which shows the presses reach loot at all
            const bot = spawnBot(game, "looter bot", { position: loot.position, layer: loot.layer }) as PlayerT;
            for (let i = 0; i < 3; i++) {
                drive(bot, undefined, false, [{ type: InputActions.Interact }]);
                ticks(2);
            }
            check(
                "5a a zombie standing on loot and pressing interact picks up nothing",
                before === after && count(game, ObjectCategory.Loot) <= lootBefore && count(game, ObjectCategory.Loot) < lootBefore + 1,
                `zombie inventory unchanged ${before === after}; a bot with the same presses changed the loot count ${lootBefore} -> ${count(game, ObjectCategory.Loot)}`
            );
            removeAiPlayer(game, bot);

            // Two zombies face each other at arm's length and claw for three seconds
            const a = spawnZombie(game, at(60, 60)) as PlayerT;
            const b = spawnZombie(game, at(63.5, 60)) as PlayerT;
            const target = spawnBot(game, "target", at(63.5, 100)) as PlayerT;
            const c = spawnZombie(game, at(60, 100)) as PlayerT;
            for (let i = 0; i < 30; i++) {
                drive(a, undefined, true); a.rotation = 0;
                drive(b, undefined, true); b.rotation = Math.PI;
                drive(c, undefined, true); c.rotation = 0;
                ticks(4);
            }
            drive(a, undefined, false); drive(b, undefined, false); drive(c, undefined, false);
            check(
                "5b zombies clawing each other take no damage (a zombie clawing a bot does)",
                a.health === a.maxHealth && b.health === b.maxHealth && target.health < GameConstants.player.defaultHealth,
                `zombies ${a.health}/${a.maxHealth} and ${b.health}/${b.maxHealth}; bot ${target.health.toFixed(1)}`
            );
            const hits = (GameConstants.player.defaultHealth - target.health) / Tuning.zombies.hitDamage;
            check(
                "5c a claw hit does the tuned damage",
                target.dead || Math.abs(hits - Math.round(hits)) < 1e-6,
                `bot lost ${(GameConstants.player.defaultHealth - target.health).toFixed(2)} = ${hits.toFixed(2)} hits of ${Tuning.zombies.hitDamage}`
            );

            // Put everyone in the gas
            const gas = game.gas as unknown as { isInGas: (p: Vector) => boolean, scaledDamage: (p: Vector) => number };
            Object.defineProperty(game.gas, "doDamage", { get: () => true, configurable: true });
            gas.isInGas = () => true;
            gas.scaledDamage = () => 0.5;
            const inGas = spawnZombie(game, at(120, 160)) as PlayerT;
            const control = spawnBot(game, "gassed bot", at(140, 160)) as PlayerT;
            ticks(40);
            check(
                "5d with gas immunity on, a zombie in the gas keeps its health (a bot does not)",
                Tuning.zombies.gasImmune && inGas.health === inGas.maxHealth && control.health < GameConstants.player.defaultHealth,
                `gasImmune ${Tuning.zombies.gasImmune}; zombie ${inGas.health}/${inGas.maxHealth}; bot ${control.health.toFixed(1)}`
            );
            endGame(game);
        }

        // ---------------------------------------------------------------- 6. body
        {
            const game = newGame(6);
            addRealPlayer(game, "human", Vec(40, 200));
            const zombie = spawnZombie(game, at(50, 60)) as PlayerT;
            const bot = spawnBot(game, "runner", at(50, 90)) as PlayerT;
            const claws = zombie.activeItem.definition;
            check(
                "6a a zombie has the tuned health, the zombie skin and the claws",
                zombie.health === Tuning.zombies.health && zombie.maxHealth === Tuning.zombies.health
                && zombie.loadout.skin.zombie === true && claws.idString === "zombie_claws"
                && "damage" in claws && claws.damage === Tuning.zombies.hitDamage && claws.cooldown === Tuning.zombies.hitCooldown * 1000,
                `health ${zombie.health}/${zombie.maxHealth}, skin ${zombie.loadout.skin.idString}, held ${claws.idString}`
            );
            const bodySkin = bot.loadout.skin;
            check(
                "6b a bot wears a skin a real player could choose",
                !bodySkin.hideFromLoadout && bodySkin.rolesRequired === undefined && !bodySkin.zombie,
                bodySkin.idString
            );
            const z0 = Vec.clone(zombie.position);
            const b0 = Vec.clone(bot.position);
            for (let i = 0; i < 20; i++) {
                drive(zombie, 0);
                drive(bot, 0);
                advance(100);
            }
            drive(zombie, undefined);
            drive(bot, undefined);
            const zombieDistance = zombie.position.x - z0.x;
            const botDistance = bot.position.x - b0.x;
            const expected = GameConstants.player.baseSpeed * 1000 * 2 * Tuning.zombies.chaseSpeed;
            check(
                "6c over two seconds a zombie moves at the tuned fraction of a player's speed",
                Math.abs(zombieDistance / botDistance - Tuning.zombies.chaseSpeed) < 0.02 && Math.abs(zombieDistance - expected) / expected < 0.05,
                `zombie ${zombieDistance.toFixed(2)} units, bot ${botDistance.toFixed(2)} units, ratio ${(zombieDistance / botDistance).toFixed(3)}, expected ${Tuning.zombies.chaseSpeed} (${expected.toFixed(1)} units)`
            );
            setZombieSpeed(zombie, Tuning.zombies.idleSpeed);
            const z1 = Vec.clone(zombie.position);
            for (let i = 0; i < 20; i++) {
                drive(zombie, Math.PI / 2);
                advance(100);
            }
            const idleExpected = GameConstants.player.baseSpeed * 1000 * 2 * Tuning.zombies.idleSpeed;
            const idleDistance = zombie.position.y - z1.y;
            check(
                "6d setZombieSpeed switches it to the shambling speed",
                Math.abs(idleDistance - idleExpected) / idleExpected < 0.05,
                `${idleDistance.toFixed(2)} units, expected ${idleExpected.toFixed(1)}`
            );
            const claimedClaws = Melees.fromString("zombie_claws");
            check("6e players can never get the claws: they cannot be dropped, swapped or found", claimedClaws.noDrop === true && claimedClaws.noSwap === true && claimedClaws.devItem === true);
            endGame(game);
        }

        // ---------------------------------------------------------------- 7. the wire
        {
            const roundTrip = (playerData: Record<string, unknown>): { data: Record<string, unknown>, bytes: number, flagByte: number, after: unknown } => {
                const stream = new SuroiByteStream(new ArrayBuffer(1 << 12));
                const packets = new PacketStream(stream);
                const packet = UpdatePacket.create();
                const p = packet as unknown as Record<string, unknown>;
                p.playerData = playerData;
                // Something after the player data, to show the decoder stays aligned
                p.aliveCount = 17;
                packets.serialize(p as never);
                const bytes = stream.index;
                stream.index = 0;
                const decoded = new PacketStream(new SuroiByteStream(stream.buffer.slice(0, bytes))).deserialize() as unknown as Record<string, unknown>;
                const raw = new Uint8Array(stream.buffer);
                // packet type (1), update flags (2), then the two player-data presence bytes
                return { data: decoded.playerData as Record<string, unknown>, bytes, flagByte: raw[5], after: decoded.aliveCount };
            };
            const base = { pingSeq: 9, blockEmoting: false, health: 0.5, zoom: 48, teamID: 3 };
            const without = roundTrip(base);
            const withField = roundTrip({ ...base, zombieKills: 300 });
            const zero = roundTrip({ ...base, zombieKills: 0 });
            check(
                "7a player data round trip without zombieKills: same fields back, nothing extra",
                without.data.zombieKills === undefined && without.data.teamID === 3 && without.data.zoom === 48 && without.after === 17 && (without.flagByte & 0b100) === 0,
                `${without.bytes} bytes`
            );
            check(
                "7b player data round trip with zombieKills (u16 under bit 2 of the second presence byte)",
                withField.data.zombieKills === 300 && zero.data.zombieKills === 0 && withField.data.teamID === 3 && withField.after === 17
                && (withField.flagByte & 0b100) !== 0 && withField.bytes === without.bytes + 2,
                `${withField.bytes} bytes (+${withField.bytes - without.bytes}), presence byte 0b${withField.flagByte.toString(2).padStart(8, "0")}`
            );
        }

        // ---------------------------------------------------------------- 8. skipping updates for socketless players
        {
            const scenario = (buildForBots: boolean): { bytes: string, messages: number, spectated: boolean, spectatingUpdates: number } => {
                Player.buildUpdatesWithoutSocket = buildForBots;
                const game = newGame(8);
                const human = addRealPlayer(game, "viewer", Vec(100, 60));
                const bots = [0, 1, 2].map(i => spawnBot(game, `bot ${i}`, at(110 + i * 12, 70)) as PlayerT);
                const zombies = [0, 1, 2, 3].map(i => spawnZombie(game, at(90 + i * 10, 90)) as PlayerT);
                for (let t = 0; t < 30; t++) {
                    bots.forEach((b, i) => drive(b, (t / 5 + i) % 6, t % 7 === 0));
                    zombies.forEach((z, i) => drive(z, (t / 3 + i) % 6, true));
                    advance(100);
                }
                // The viewer dies and watches a bot that keeps moving
                human.player.damage({ amount: 1000, source: bots[0], weaponUsed: bots[0].activeItem });
                advance(500);
                human.player.spectate({ type: PacketType.Spectate, spectateAction: 3 /* SpectateSpecific */, playerID: bots[1].id } as never);
                const spectated = human.player.spectating === bots[1];
                const startedAt = human.messages.length;
                for (let t = 0; t < 30; t++) {
                    bots.forEach((b, i) => { if (!b.dead) drive(b, (t / 4 + i) % 6, false); });
                    zombies.forEach((z, i) => { if (!z.dead) drive(z, (t / 3 + i) % 6, false); });
                    advance(100);
                }
                const spectatingUpdates = decode(human.messages.slice(startedAt))
                    .filter(p => p.type === PacketType.Update && (p.playerData as { id?: { id: number, spectating: boolean } } | undefined)?.id?.spectating === true).length;
                const hasher = new Bun.CryptoHasher("sha256");
                for (const m of human.messages) hasher.update(new Uint8Array(m));
                const result = { bytes: hasher.digest("hex"), messages: human.messages.length, spectated, spectatingUpdates };
                endGame(game);
                Player.buildUpdatesWithoutSocket = false;
                return result;
            };
            const built = scenario(true);
            const skipped = scenario(false);
            check(
                "8a a real player's updates are byte-for-byte the same with the skip on and off, including while spectating a bot",
                built.bytes === skipped.bytes && built.messages === skipped.messages && built.spectated && skipped.spectated && skipped.spectatingUpdates > 0,
                `${skipped.messages} messages each, sha256 ${skipped.bytes.slice(0, 16)}… vs ${built.bytes.slice(0, 16)}…, spectating a bot: ${skipped.spectated}, updates marked spectating ${skipped.spectatingUpdates}`
            );
        }

        // ---------------------------------------------------------------- 12. the AI check runner
        // A mistyped check name must not pass as a run with nothing in it
        for (const names of [["nosuchcheck"], ["gunles"]]) {
            const child = Bun.spawn([process.execPath, join(dirname(process.argv[1]), "aiTest.ts"), ...names], {
                env: { ...process.env, TUNING_EXTRA: "{}" },
                stdout: "pipe",
                stderr: "pipe"
            });
            const out = await new Response(child.stdout).text();
            const err = await new Response(child.stderr).text();
            const code = await child.exited;
            check(
                `12 bun src/aiTest.ts ${names.join(" ")}: an unknown check name is an error that lists the checks`,
                code !== 0 && err.includes(names[0]) && /\bgunless\b/.test(err) && /\berrors\b/.test(err) && !out.includes("passed"),
                `exit code ${code}; stderr: ${err.trim().split("\n")[0]?.slice(0, 80) ?? ""}; stdout: ${out.trim().split("\n").pop()?.slice(0, 60) ?? ""}`
            );
        }

        // ---------------------------------------------------------------- 9. tick times
        {
            const seconds = Number(process.env.TIMING_SECONDS ?? "8");
            if (seconds > 0) {
                const run = async(skip: boolean): Promise<Record<string, number | boolean>> => {
                    const child = Bun.spawn([process.execPath, process.argv[1], "--timing"], {
                        env: { ...process.env, SKIP_SOCKETLESS_UPDATES: skip ? "1" : "0", TIMING_SECONDS: String(seconds) },
                        stdout: "pipe",
                        stderr: "pipe"
                    });
                    const out = await new Response(child.stdout).text();
                    await child.exited;
                    const line = out.trim().split("\n").reverse().find(l => l.startsWith("{"));
                    if (line === undefined) throw new Error(`timing run printed no result:\n${out}`);
                    return JSON.parse(line) as Record<string, number | boolean>;
                };
                const before = await run(false);
                const after = await run(true);
                check(
                    "9 tick time, real time, 30 socketless participants + 40 zombies (half walking)",
                    Number(after.average) <= Number(before.average) && after.participants === 30 && after.zombies === 40,
                    `building their updates: avg ${before.average} ms, p95 ${before.p95}, max ${before.max}; skipping: avg ${after.average} ms, p95 ${after.p95}, max ${after.max}; ${after.ticks} ticks each`
                );
            } else {
                console.log("  skip  9 tick times (TIMING_SECONDS=0)");
            }
        }

        console.log(`\n${passed} passed, ${failed} failed`);
    }
}

main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
});
