/*
    Headless test of team games: a party of real players who share a team code is
    one team, every bot is a team of one and zombies have no team.

    Everything runs in this process against real `Game`s built in squad mode, with
    no sockets and no ports. Game time runs on a virtual clock and `Math.random` is
    seeded, so a run can be repeated. Real players are stood in for by players with
    a fake socket whose data carries the team code, as the game server's socket would.

    The last check runs the solo rules checks (`aiRulesTest.ts`) in a child process,
    to show solo matches are unchanged; set TEAMS_SKIP_SOLO=1 to leave it out.

    Run with: cd tests && bun src/teamsTest.ts
    TEAMS_MATCH_SEEDS=61,62,63 plays the whole village match once per seed (default 61).
    Prints one line per check and exits non-zero if any check fails.
*/

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ------------------------------------------------------------------ config
// The server reads its config when first imported, so this comes first.

const dir = mkdtempSync(join(tmpdir(), "teams-"));
const configPath = join(dir, "config.json");
writeFileSync(configPath, JSON.stringify({
    hostname: "127.0.0.1",
    port: 18400,
    map: "village",
    teamMode: "squad",
    spawn: { mode: "default" },
    minTeamsToStart: 2,
    maxPlayersPerGame: 80,
    maxGames: 1,
    region: { id: "test", name: "Test" },
    clientBuild: { file: join(dir, "build.json") },
    identitySecret: "teams-test-secret",
    matchLog: false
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

Date.now = () => clock;
(globalThis as { setTimeout: unknown }).setTimeout = (fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const id = nextTimerId++;
    timers.set(id, { id, due: clock + Math.max(0, ms || 0), fn, args });
    return id;
};
(globalThis as { clearTimeout: unknown }).clearTimeout = (id: unknown) => { timers.delete(id as number); };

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
    const { GameConstants, Layer, SpectateActions, TeamMode } = await import("../../common/src/constants");
    const { Platform } = await import("../../common/src/handshake");
    const { Skins } = await import("../../common/src/definitions/items/skins");
    const { PacketType } = await import("../../common/src/packets/packet");
    const { PacketStream } = await import("../../common/src/packets/packetStream");
    const { KillPacket, DamageSources } = await import("../../common/src/packets/killPacket");
    const { SuroiByteStream } = await import("../../common/src/utils/suroiByteStream");
    const { Vec } = await import("../../common/src/utils/vector");
    const { Game } = await import("../../server/src/game");
    const { Player } = await import("../../server/src/objects/player");
    const { GamePlugin } = await import("../../server/src/pluginManager");
    const { Tuning } = await import("../../server/src/data/tuning");
    const { AiPlugin } = await import("../../server/src/ai/brain");
    const { spawnBot, spawnZombie, removeAiPlayer } = await import("../../server/src/ai/participants");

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

    const quiet = <T>(f: () => T): T => {
        const log = console.log;
        console.log = () => { /* the game logs every join */ };
        try { return f(); } finally { console.log = log; }
    };

    // ------------------------------------------------------------------ helpers

    /** Every packet each player was handed, socket or not (game-over ranks are read from these). */
    const sentPackets = new Map<PlayerT, Array<{ type: number, rank?: number, teammates?: Array<{ playerID: number }> }>>();
    const originalSendPacket = Player.prototype.sendPacket;
    Player.prototype.sendPacket = function(this: PlayerT, packet) {
        let list = sentPackets.get(this);
        if (list === undefined) sentPackets.set(this, list = []);
        list.push(packet as never);
        originalSendPacket.call(this, packet);
    };
    const ranksOf = (player: PlayerT): number[] =>
        (sentPackets.get(player) ?? []).filter(p => p.type === PacketType.GameOver).map(p => p.rank ?? -1);
    const lastCard = (player: PlayerT): { rank?: number, teammates?: Array<{ playerID: number }> } | undefined =>
        (sentPackets.get(player) ?? []).filter(p => p.type === PacketType.GameOver).at(-1);

    interface StandIn { readonly player: PlayerT, readonly messages: ArrayBuffer[] }

    /** A stand-in real player; `teamID` is the party's team code, as `/play?teamID=` would carry it. */
    function addRealPlayer(game: GameT, name: string, teamID?: string, at?: Vector): StandIn {
        const messages: ArrayBuffer[] = [];
        const socket = {
            data: { teamID, autoFill: false, noName: false, isDev: false, lobbyClearing: false, weaponPreset: "" },
            send(buffer: ArrayBuffer) { messages.push(buffer.slice(0)); },
            close() { /* nothing to close */ }
        };
        const player = quiet(() => {
            const p = game.addPlayer(socket as never);
            if (p === undefined) throw new Error("addPlayer refused a real player");
            game.activatePlayer(p, {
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
            return p;
        });
        if (at !== undefined) teleport(player, at);
        player.disableInvulnerability();
        return { player, messages };
    }

    function teleport(player: PlayerT, position: Vector): void {
        player.position = Vec.clone(position);
        player.layer = Layer.Ground;
        player.updateObjects = true;
        player.game.grid.updateObject(player);
        player.setDirty();
    }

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

    const at = (x: number, y: number): { position: Vector, layer: number } => ({ position: Vec(x, y), layer: Layer.Ground });

    let gameId = 0;
    /** A squad-mode game. On `lootTest` nobody is ever in the gas unless a check arms it. */
    function newGame(seed: number, map = "lootTest"): GameT {
        seedRandom(seed);
        const game = quiet(() => new Game(gameId++, TeamMode.Squad, map));
        game.setGameData({ allowJoin: true });
        if (map === "lootTest") (game.gas as unknown as { isInGas: (p: Vector) => boolean }).isInGas = () => false;
        return game;
    }
    function endGame(game: GameT): void {
        quiet(() => { game.kill(); advance(100); });
    }
    const run = (ms: number): void => quiet(() => advance(ms));
    const ticks = (n: number): void => run(n * (1000 / GameConstants.tps) + 1);
    const bot = (game: GameT, name: string, x: number, y: number): PlayerT => {
        const b = quiet(() => spawnBot(game, name, at(x, y)));
        if (b === undefined) throw new Error("spawnBot refused a bot");
        return b;
    };
    const zombie = (game: GameT, x: number, y: number): PlayerT => {
        const z = quiet(() => spawnZombie(game, at(x, y)));
        if (z === undefined) throw new Error("spawnZombie refused a zombie");
        return z;
    };
    const hit = (victim: PlayerT, source: PlayerT, amount = 1000): void => {
        quiet(() => victim.damage({ amount, source, weaponUsed: source.activeItem }));
    };
    const started = (game: GameT): boolean => game.startedTime !== Number.MAX_VALUE;

    /** Records the win events of a game, and winners that die after winning. */
    function winsOf(game: GameT): { wins: PlayerT[], diedAfterWin: Set<PlayerT> } {
        const record = { wins: [] as PlayerT[], diedAfterWin: new Set<PlayerT>() };
        game.pluginManager.loadPlugin(class extends GamePlugin {
            protected override initListeners(): void {
                this.on("player_did_win", player => { record.wins.push(player); });
                this.on("player_will_die", ({ player }) => {
                    if (record.wins.includes(player) && !player.disconnected) record.diedAfterWin.add(player);
                });
            }
        });
        return record;
    }

    /** Makes the next tick's gas hit everyone (and nobody after that) for `amount`, once. */
    const armGas = (game: GameT, amount: number): void => {
        const gas = game.gas as unknown as { tick: () => void, isInGas: (p: Vector) => boolean, scaledDamage: (p: Vector) => number, _doDamage: boolean };
        const realTick = gas.tick.bind(gas);
        let armed = true;
        gas.tick = () => { realTick(); gas._doDamage = armed; armed = false; };
        gas.isInGas = () => true;
        gas.scaledDamage = () => amount;
    };

    /** Watches `target` from the dead `watcher`, with the spectate packets a client sends. */
    function watch(watcher: PlayerT, target: PlayerT): void {
        const send = (spectateAction: number, playerID?: number): void => {
            watcher.spectate({ type: PacketType.Spectate, spectateAction, playerID } as never);
            run(300);
        };
        send(SpectateActions.BeginSpectating);
        // The first change after the first target only settles that target; then the choice is taken
        for (let i = 0; i < 2 && watcher.spectating !== target; i++) send(SpectateActions.SpectateSpecific, target.id);
    }

    console.log("Team games: a party is one team, bots are teams of one, zombies have none");

    // ================================================================== 1. who is on a team
    {
        const game = newGame(1);
        const a = addRealPlayer(game, "A", "party1", Vec(100, 100));
        const b = addRealPlayer(game, "B", "party1", Vec(104, 100));
        const c = addRealPlayer(game, "C", undefined, Vec(200, 100));
        const d = addRealPlayer(game, "D", undefined, Vec(240, 100));
        ticks(1);
        const joinedTeam = (s: StandIn): unknown => decode(s.messages).find(p => p.type === PacketType.Joined)?.teamID;
        check(
            "1 two sockets with the same team code share a team; a socket with no code gets a team of one, never someone else's",
            a.player.team !== undefined && a.player.team === b.player.team && a.player.teamID === b.player.teamID
            && c.player.team !== undefined && c.player.team !== a.player.team && c.player.team.players.length === 1 && !c.player.team.autoFill
            && d.player.team !== undefined && d.player.team !== c.player.team && d.player.team.players.length === 1
            && joinedTeam(a) === a.player.teamID && joinedTeam(b) === a.player.teamID && joinedTeam(c) === c.player.teamID
            && [a, c, d].every(s => (s.player.teamID ?? 0) >= 1) && game.teams.size === 3,
            `ids A ${a.player.teamID} B ${b.player.teamID} C ${c.player.teamID} D ${d.player.teamID}, joined packets ${[a, b, c, d].map(joinedTeam).join("/")}, teams ${game.teams.size}`
        );
        endGame(game);
    }

    // ================================================================== 2. bots and zombies
    {
        const game = newGame(2);
        const human = addRealPlayer(game, "human", "party1", Vec(50, 50));
        const bots = Array.from({ length: 19 }, (_, i) => bot(game, `bot ${i}`, 60 + (i % 10) * 30, 150 + Math.floor(i / 10) * 40));
        const z = zombie(game, 300, 300);
        const ids = new Set(bots.map(b => b.teamID));
        const teamIds = new Set(game.teams.valueArray.map(t => t.id));
        check(
            "2 each bot is a team of one (19 bots, 19 teams); a zombie has no team, 0 on the wire, which no team has",
            bots.every(b => b.team !== undefined && b.team.players.length === 1 && b.team.players[0] === b)
            && ids.size === 19 && !ids.has(human.player.teamID) && game.teams.size === 20
            && z.team === undefined && z.teamID === undefined && z.data.full?.teamID === 0 && !teamIds.has(0)
            && !teamIds.has(z.data.full?.teamID as number),
            `bot team ids ${ids.size} distinct, teams ${game.teams.size}, zombie team ${String(z.teamID)}, on the wire ${String(z.data.full?.teamID)}, team ids ${[...teamIds].sort((x, y) => x - y).join(",")}`
        );
        endGame(game);
    }

    // ================================================================== 3. who hurts whom
    {
        const game = newGame(3);
        const a = addRealPlayer(game, "A", "party1", Vec(100, 100)).player;
        const b = addRealPlayer(game, "B", "party1", Vec(110, 100)).player;
        const x = bot(game, "X", 200, 100);
        const z = zombie(game, 150, 150);
        run(1000);
        const before = [a.health, b.health, x.health];
        hit(x, z, 8);
        const zombieOnBot = before[2] - x.health;
        hit(a, z, 8);
        const zombieOnParty = before[0] - a.health;
        hit(b, a, 30);
        const friendlyFire = before[1] - b.health;
        hit(a, x, 10);
        const botOnParty = before[0] - zombieOnParty - a.health;
        hit(z, x, 10);
        const botOnZombie = Tuning.zombies.health - z.health;
        check(
            "3 a zombie's claws hurt a bot and a party member; a party member's shot does not hurt a team-mate; a bot hurts a party member and a zombie",
            zombieOnBot > 0 && zombieOnParty > 0 && friendlyFire === 0 && botOnParty > 0 && botOnZombie > 0,
            `zombie on bot ${zombieOnBot}, zombie on party ${zombieOnParty}, team-mate ${friendlyFire}, bot on party ${botOnParty}, bot on zombie ${botOnZombie}`
        );
        endGame(game);
    }

    // ================================================================== 4. spawning together on the village
    {
        const game = newGame(4, "village");
        const a = addRealPlayer(game, "A", "party1").player;
        const startAlone = game.startTimeout === undefined && !started(game);
        run(1000);
        const b = addRealPlayer(game, "B", "party1").player;
        const c = addRealPlayer(game, "C", "party1").player;
        const ab = Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y);
        const ac = Math.hypot(a.position.x - c.position.x, a.position.y - c.position.y);
        const dry = [b, c].every(p => !game.map.isInWater(p.position));
        check(
            "4 on the village the second and third party members start 6 to 12 units from the first, on dry land",
            ab >= 6 - 0.01 && ab <= 12.01 && ac >= 6 - 0.01 && ac <= 12.01 && dry,
            `A to B ${ab.toFixed(1)}, A to C ${ac.toFixed(1)} units, dry ${dry}`
        );

        // ============================================================== 10. fill, start, trickle
        let startedAt: number | undefined;
        let fullAt: number | undefined;
        let countdownAt: number | undefined;
        const t0 = game.now - 1000;
        let trickled = 0;
        let zombieWithTeam = false;
        game.pluginManager.loadPlugin(class extends GamePlugin {
            protected override initListeners(): void {
                this.on("player_did_join", ({ player }) => {
                    if (!player.isZombie) return;
                    if (player.team !== undefined || player.teamID !== undefined) zombieWithTeam = true;
                    if (started(game) && game.now - game.startedTime >= Tuning.zombies.trickle.startAfter * 1000) trickled++;
                });
            }
        });
        const participants = (): number => [...game.livingPlayers].filter(p => !p.isZombie).length;
        for (let i = 0; i < 150 && (startedAt === undefined || fullAt === undefined); i++) {
            run(100);
            if (countdownAt === undefined && game.startTimeout !== undefined) countdownAt = game.now - t0;
            if (startedAt === undefined && started(game)) startedAt = game.now - t0;
            if (fullAt === undefined && participants() >= Tuning.match.targetParticipants) fullAt = game.now - t0;
        }
        const bots = [...game.livingPlayers].filter(p => p.isBot);
        check(
            "10a a party of 3 alone does not count down; the first bot makes two teams and the match starts within 15 s, filled to the target with bots",
            startAlone && countdownAt !== undefined && countdownAt >= Tuning.match.botFillDelay * 1000
            && startedAt !== undefined && startedAt <= 15000 && fullAt !== undefined && fullAt <= 15000
            && bots.length === Tuning.match.targetParticipants - 3 && game.teams.size === bots.length + 1
            && bots.every(p => p.team?.players.length === 1),
            `countdown at ${countdownAt} ms, started at ${startedAt} ms, full at ${fullAt} ms, bots ${bots.length}, teams ${game.teams.size}`
        );
        const aiFor = AiPlugin.of(game);
        check(
            "10b zombies are placed for the party, none of them on a team",
            aiFor !== undefined && game.livingZombies.size > 0 && !zombieWithTeam && [...game.livingZombies].every(z => z.team === undefined && z.teamID === undefined),
            `${game.livingZombies.size} zombies alive`
        );
        // Keep the party alive and the match going until zombies have walked in from the edge
        const protect = new Set([a, b, c]);
        game.pluginManager.loadPlugin(class extends GamePlugin {
            protected override initListeners(): void {
                this.on("player_will_piercing_damaged", ({ player, amount }, event) => {
                    if (amount > 0 && protect.has(player)) event.cancel();
                });
            }
        });
        run((Tuning.zombies.trickle.startAfter + Tuning.zombies.trickle.interval * 3) * 1000);
        check(
            "10c zombies trickle in from the edge once the match is under way, with no team",
            trickled > 0 && !zombieWithTeam,
            `${trickled} walked in`
        );
        // Everyone leaves: the started match closes after match.closeWhenEmptyAfter
        quiet(() => { for (const p of [a, b, c]) game.removePlayer(p); });
        run(Tuning.match.closeWhenEmptyAfter * 1000 - 1000);
        const openBefore = !game.over;
        run(2000);
        check(
            "10d a started party match that every real player left closes after match.closeWhenEmptyAfter",
            openBefore && game.over,
            `open 1 s before ${openBefore}, over after ${game.over}`
        );
        endGame(game);
    }

    // A party that leaves before the start: the lobby is emptied and its bots' teams go with them
    {
        const game = newGame(41, "village");
        const a = addRealPlayer(game, "A", "party1").player;
        const b = addRealPlayer(game, "B", "party1").player;
        run(2500);
        const botsBefore = [...game.livingPlayers].filter(p => p.isBot).length;
        const stoppedCountdown = (() => {
            quiet(() => { game.removePlayer(a); game.removePlayer(b); });
            return game.startTimeout === undefined;
        })();
        run(Tuning.match.closeWhenEmptyAfter * 1000 + 5000);
        const ai = AiPlugin.of(game);
        check(
            "10e a party that leaves before the start: the countdown stops, the lobby is emptied, every bot's team is removed",
            botsBefore > 0 && stoppedCountdown && !started(game) && game.aliveCount === 0 && game.livingZombies.size === 0
            && ai !== undefined && ai.bots.size === 0 && game.teams.size === 0,
            `bots before ${botsBefore}, countdown stopped ${stoppedCountdown}, alive ${game.aliveCount}, zombies ${game.livingZombies.size}, teams ${game.teams.size}`
        );
        endGame(game);
    }

    // ================================================================== 5. downing and reviving
    {
        const game = newGame(5);
        const a = addRealPlayer(game, "A", "party1", Vec(100, 100)).player;
        const b = addRealPlayer(game, "B", "party1", Vec(103, 100)).player;
        const x = bot(game, "X", 200, 100);
        const y = bot(game, "Y", 260, 100);
        run(1000);
        hit(a, x);
        const downed = a.downed && !a.dead && a.health === 100;
        quiet(() => a.interact(b));
        run(GameConstants.player.reviveTime * 1000 + 500);
        const revived = !a.downed && !a.dead && a.health > 0;
        hit(y, x);
        check(
            "5 a lethal hit on a party member with a standing team-mate downs them; the team-mate revives them; a lone bot dies outright",
            downed && revived && y.dead && !y.downed,
            `downed ${downed}, revived ${revived} (health ${a.health.toFixed(0)}), bot dead ${y.dead}`
        );
        endGame(game);
    }

    // ================================================================== 6. the win
    {
        const game = newGame(6);
        const a = addRealPlayer(game, "A", "party1", Vec(100, 100)).player;
        const b = addRealPlayer(game, "B", "party1", Vec(104, 100)).player;
        const x = bot(game, "X", 200, 100);
        const z = zombie(game, 160, 160);
        run(4000);
        run(6000);
        const record = winsOf(game);
        hit(x, a);
        ticks(2);
        const health = [a.health, b.health];
        hit(a, z);
        hit(b, z);
        run(500);
        const unhurt = a.health === health[0] && b.health === health[1] && !a.dead && !b.dead;
        run(700);
        check(
            "6 the last team standing: every member gets rank 1, and a zombie's hits in the closing second do nothing",
            game.over && record.wins.length === 2 && record.wins.includes(a) && record.wins.includes(b)
            && JSON.stringify(ranksOf(a)) === "[1]" && JSON.stringify(ranksOf(b)) === "[1]"
            && unhurt && record.diedAfterWin.size === 0,
            `over ${game.over}, winners ${record.wins.map(w => w.name).join(",")}, ranks A [${ranksOf(a)}] B [${ranksOf(b)}], unhurt by the zombie ${unhurt}`
        );
        endGame(game);
    }

    // ================================================================== 7. the gas and the last two teams
    for (const [label, healths, winning] of [
        ["P's", [9, 5, 7, 6], "P"],
        ["Q's", [5, 6, 7, 9], "Q"]
    ] as const) {
        const game = newGame(label === "P's" ? 7 : 8);
        const p1 = addRealPlayer(game, "P1", "partyP", Vec(100, 100)).player;
        const p2 = addRealPlayer(game, "P2", "partyP", Vec(104, 100)).player;
        const q1 = addRealPlayer(game, "Q1", "partyQ", Vec(200, 100)).player;
        const q2 = addRealPlayer(game, "Q2", "partyQ", Vec(204, 100)).player;
        run(4000);
        run(6000);
        const record = winsOf(game);
        [p1.health, p2.health, q1.health, q2.health] = healths;
        armGas(game, 10);
        ticks(2);
        const winners = winning === "P" ? [p1, p2] : [q1, q2];
        const losers = winning === "P" ? [q1, q2] : [p1, p2];
        const afterWin = winners.map(p => p.dead);
        const downedAtWin = [p1, p2, q1, q2].filter(p => p.downed).map(p => p.name);
        run(900);
        const aliveAtEnd = winners.every(p => !p.dead);
        run(300);
        check(
            `7 two teams of two, the gas would down or kill all four in one tick, ${label} healthiest standing player has 9: exactly one team wins`,
            game.over && record.wins.length === 2 && aliveAtEnd && winners.every(p => record.wins.includes(p) && ranksOf(p).length === 1 && ranksOf(p)[0] === 1)
            && losers.every(p => p.dead && ranksOf(p).every(r => r > 1)) && record.diedAfterWin.size === 0 && !afterWin.some(Boolean),
            `over ${game.over}, winners ${record.wins.map(w => w.name).join(",") || "none"}, downed when the win came ${downedAtWin.join(",") || "none"}, winners alive until the end ${aliveAtEnd}, ranks ${[p1, p2, q1, q2].map(p => `${p.name} [${ranksOf(p)}]`).join(" ")}`
        );
        endGame(game);
    }

    // ================================================================== 8. a removed bot's team
    {
        const game = newGame(9);
        addRealPlayer(game, "A", "party1", Vec(100, 100));
        const x = bot(game, "X", 200, 100);
        bot(game, "Y", 260, 100);
        const before = game.teams.size;
        const team = x.team;
        quiet(() => removeAiPlayer(game, x));
        check(
            "8 removing a bot nothing has happened to removes its team",
            before === 3 && game.teams.size === 2 && team !== undefined && !game.teams.has(team),
            `teams ${before} -> ${game.teams.size}`
        );
        endGame(game);
    }

    // ================================================================== 9. the kill packet
    {
        const stream = new PacketStream(new ArrayBuffer(1 << 10));
        stream.serialize(KillPacket.create({ victimId: 42, creditedId: 42, damageSource: DamageSources.BleedOut, downed: true, killed: true }));
        stream.serialize(KillPacket.create({ victimId: 43, damageSource: DamageSources.Gas, downed: false, killed: true }));
        const decoded = decode([stream.getBuffer()]);
        const okStream = decoded.length === 2
            && decoded[0].victimId === 42 && decoded[0].creditedId === 42 && decoded[0].damageSource === DamageSources.BleedOut
            && decoded[1].type === PacketType.Kill && decoded[1].victimId === 43 && decoded[1].damageSource === DamageSources.Gas;

        // The same in a game: a player who downed themselves bleeds out in the tick a bot dies to the gas
        const game = newGame(10);
        const a = addRealPlayer(game, "A", "party1", Vec(100, 100)).player;
        addRealPlayer(game, "B", "party1", Vec(104, 100));
        const watcher = addRealPlayer(game, "C", undefined, Vec(120, 100));
        const x = bot(game, "X", 130, 100);
        bot(game, "Y", 300, 300);
        run(1000);
        hit(a, a);
        const selfDowned = a.downed && a.downedBy?.player === a;
        ticks(1);
        watcher.messages.length = 0;
        quiet(() => {
            a.piercingDamage({ amount: 1000, source: DamageSources.BleedOut });
            x.piercingDamage({ amount: 1000, source: DamageSources.Gas });
        });
        ticks(1);
        let kills: Record<string, unknown>[] = [];
        let error = "";
        try {
            kills = decode(watcher.messages).filter(p => p.type === PacketType.Kill);
        } catch (e) {
            error = String(e);
        }
        check(
            "9 a self-downed player's bleed-out kill packet, then a gas kill packet, both decode (alone and in a real update)",
            okStream && selfDowned && error === "" && kills.length === 2
            && kills[0].victimId === a.id && kills[0].creditedId === a.id && kills[1].victimId === x.id && kills[1].damageSource === DamageSources.Gas,
            `stream ${JSON.stringify(decoded.map(p => [p.type, p.victimId, p.damageSource]))}, self-downed ${selfDowned}, in game ${error || JSON.stringify(kills.map(k => [k.victimId, k.creditedId, k.damageSource]))}`
        );
        endGame(game);
    }

    // ================================================================== 11. spectators
    {
        const game = newGame(11);
        const a = addRealPlayer(game, "A", "party1", Vec(100, 100)).player;
        const b = addRealPlayer(game, "B", "party1", Vec(130, 100)).player;
        addRealPlayer(game, "C", "party1", Vec(160, 100));
        const x = bot(game, "X", 250, 100);
        const y = bot(game, "Y", 300, 100);
        run(1000);
        // A is downed and bleeds out while B and C stand: A dies, the team lives on
        hit(a, x);
        quiet(() => a.piercingDamage({ amount: 1000, source: DamageSources.BleedOut }));
        watch(a, x);
        const watchingX = a.spectating === x;
        const ownTeamKept = a.teamID === b.teamID && a.teamID !== x.teamID;
        const bBefore = b.health;
        const xBefore = x.health;
        // A damage call credited to the dead watcher, as from a grenade it threw before it died
        quiet(() => {
            b.damage({ amount: 20, source: a, weaponUsed: a.activeItem });
            x.damage({ amount: 20, source: a, weaponUsed: a.activeItem });
        });
        check(
            "11a a dead party member watching a bot keeps its own team: damage credited to it does not hurt a team-mate, and does hurt the bot",
            watchingX && ownTeamKept && b.health === bBefore && x.health < xBefore,
            `watching X ${watchingX}, own team kept ${ownTeamKept}, team-mate ${bBefore} -> ${b.health}, bot ${xBefore} -> ${x.health}`
        );
        // The watched bot is removed: A moves to the nearer living team-mate (B), not to another bot
        quiet(() => removeAiPlayer(game, x));
        ticks(2);
        check(
            "11b a watcher whose bot is removed moves to the nearest living team-mate",
            a.spectating === b && b.spectators.has(a) && x.spectators.size === 0,
            `now watching ${a.spectating?.name ?? "nobody"}`
        );
        void y;
        endGame(game);
    }
    {
        // Party P is wiped while its member watches the bot that goes on to win; a dead member of the
        // winning party watching a team-mate gets the win
        const game = newGame(12);
        const p1 = addRealPlayer(game, "P1", "partyP", Vec(100, 100)).player;
        const p2 = addRealPlayer(game, "P2", "partyP", Vec(104, 100)).player;
        const w1 = addRealPlayer(game, "W1", "partyW", Vec(200, 200)).player;
        const w2 = addRealPlayer(game, "W2", "partyW", Vec(204, 200)).player;
        const x = bot(game, "X", 300, 100);
        run(4000);
        run(6000);
        // W2 is downed and bleeds out; W1 stands
        hit(w2, x);
        quiet(() => w2.piercingDamage({ amount: 1000, source: DamageSources.BleedOut }));
        watch(w2, w1);
        // P1 is downed, then P2 dies and the team is wiped
        hit(p1, x);
        hit(p2, x);
        const wiped = p1.dead && p2.dead;
        watch(p1, w1);
        const p1Watching = p1.spectating === w1;
        // The bot dies: team W wins
        hit(x, w1);
        ticks(2);
        const card = lastCard(p1);
        const cardIds = (card?.teammates ?? []).map(t => t.playerID).sort((m, n) => m - n);
        check(
            "11c a watcher from a wiped team who watches the winner gets its own losing card (rank above 1, its own team), not the win",
            game.over && wiped && p1Watching && card !== undefined && (card.rank ?? 1) > 1
            && JSON.stringify(cardIds) === JSON.stringify([p1.id, p2.id].sort((m, n) => m - n)),
            `over ${game.over}, wiped ${wiped}, watching W1 ${p1Watching}, last card rank ${card?.rank} for ids [${cardIds}]`
        );
        check(
            "11d a dead member of the winning team watching a team-mate gets the win (rank 1)",
            w2.dead && lastCard(w2)?.rank === 1,
            `last card rank ${lastCard(w2)?.rank}`
        );
        endGame(game);
    }
    {
        // A party wiped early, with ten bots still alive, watches the bot that goes on to win:
        // the final card keeps the place the party finished in, not the place left at the win
        const game = newGame(15);
        const a = addRealPlayer(game, "A", "partyA", Vec(100, 100)).player;
        const b = addRealPlayer(game, "B", "partyA", Vec(110, 100)).player;
        const bots = Array.from({ length: 10 }, (_, i) => bot(game, `bot ${i}`, 200 + i * 30, 300));
        run(4000);
        run(6000);
        hit(a, bots[0]);
        hit(b, bots[0]);
        const deathRanks = [ranksOf(a).at(-1), ranksOf(b).at(-1)];
        const placed = Math.min(...deathRanks.map(r => r ?? 1));
        watch(a, bots[9]);
        watch(b, bots[9]);
        for (let i = 0; i < 9; i++) hit(bots[i], bots[9]);
        ticks(2);
        check(
            "11e a party wiped with ten bots left, watching the bot that wins, keeps the place it finished in on the final card",
            game.over && a.dead && b.dead && placed > 2 && lastCard(a)?.rank === placed && lastCard(b)?.rank === placed,
            `over ${game.over}, ranks at death A ${deathRanks[0]} B ${deathRanks[1]}, all cards A ${ranksOf(a)} B ${ranksOf(b)}`
        );
        endGame(game);
    }
    {
        // A dead party member who stays on the game-over screen (not watching anyone) is told
        // that the team won
        const game = newGame(16);
        const w1 = addRealPlayer(game, "W1", "partyW", Vec(100, 100)).player;
        const w2 = addRealPlayer(game, "W2", "partyW", Vec(104, 100)).player;
        const x = bot(game, "X", 300, 100);
        run(4000);
        run(6000);
        hit(w2, x);
        quiet(() => w2.piercingDamage({ amount: 1000, source: DamageSources.BleedOut }));
        const lostFirst = w2.dead && w2.spectating === undefined && (lastCard(w2)?.rank ?? 1) > 1;
        hit(x, w1);
        ticks(2);
        check(
            "11f a dead member of the winning team who is not watching anyone gets the win (rank 1) with the team's card",
            game.over && lostFirst && lastCard(w2)?.rank === 1 && (lastCard(w2)?.teammates ?? []).length === 2,
            `over ${game.over}, losing card first ${lostFirst}, all cards ${ranksOf(w2)}`
        );
        endGame(game);
    }
    {
        // A member of a full party of four reloads mid-match (and so dies) and comes back with
        // the same code: it lands in its own party, next to it, and cannot be hurt by it
        const game = newGame(17, "village");
        const party = Array.from({ length: 4 }, (_, i) => addRealPlayer(game, `P${i}`, "party4").player);
        for (let i = 0; i < 300 && !started(game); i++) run(100);
        run(20000);
        const teamBefore = party[3].team;
        quiet(() => game.removePlayer(party[3]));
        run(1000);
        const back = addRealPlayer(game, "P3 again", "party4").player;
        const near = party.slice(0, 3).filter(p => !p.dead)
            .map(p => Math.hypot(back.position.x - p.position.x, back.position.y - p.position.y));
        const closest = Math.min(...near);
        const before = back.health;
        hit(back, party[0], 30);
        check(
            "11g a member of a party of four who reconnects mid-match rejoins the party's team, near it, and the party cannot hurt it",
            started(game) && back.team === teamBefore && back.teamID === party[0].teamID && closest <= 12.5
            && back.health === before && (back.team?.players.length ?? 0) <= 4,
            `team ids ${party[0].teamID} vs ${back.teamID}, ${closest.toFixed(1)} units from the nearest member, health ${before} -> ${back.health}, team size ${back.team?.players.length}`
        );
        endGame(game);
    }

    // ================================================================== 12. kill credit and zombies
    {
        const game = newGame(13);
        const a = addRealPlayer(game, "A", "partyA", Vec(100, 100)).player;
        addRealPlayer(game, "B", "partyA", Vec(104, 100));
        const c = addRealPlayer(game, "C", "partyC", Vec(200, 200)).player;
        addRealPlayer(game, "D", "partyC", Vec(204, 200));
        const x = bot(game, "X", 300, 100);
        bot(game, "Y", 350, 100);
        const z = zombie(game, 110, 100);
        run(1000);
        hit(a, x);
        const downedByX = a.downed && a.downedBy?.player === x;
        game.packets.length = 0;
        hit(a, z);
        const finish = game.packets.find(p => p.type === PacketType.Kill) as { victimId?: number, attackerId?: number, creditedId?: number, kills?: number } | undefined;
        check(
            "12a a zombie finishing a downed player leaves the credit with whoever downed them",
            downedByX && a.dead && finish !== undefined && finish.victimId === a.id && finish.attackerId === z.id
            && finish.creditedId === x.id && finish.kills === 1 && x.kills === 1 && z.kills === 0,
            `downed by X ${downedByX}, kill packet ${JSON.stringify(finish)}, X kills ${x.kills}, zombie kills ${z.kills}`
        );
        hit(c, z);
        const downedByZombie = c.downed && c.downedBy === undefined;
        game.packets.length = 0;
        quiet(() => c.piercingDamage({ amount: 1000, source: DamageSources.BleedOut }));
        const bleed = game.packets.find(p => p.type === PacketType.Kill) as { victimId?: number, attackerId?: number, creditedId?: number } | undefined;
        check(
            "12b a player downed by a zombie who then bleeds out credits nobody, the zombie least of all",
            downedByZombie && c.dead && bleed !== undefined && bleed.victimId === c.id && bleed.creditedId === undefined && bleed.attackerId === undefined && z.kills === 0,
            `downed with no credit ${downedByZombie}, kill packet ${JSON.stringify(bleed)}, zombie kills ${z.kills}`
        );
        endGame(game);
    }
    {
        const game = newGame(14);
        quiet(() => game.pluginManager.loadPlugin(AiPlugin));
        const brain = AiPlugin.of(game);
        if (brain === undefined) throw new Error("no controller");
        const a = addRealPlayer(game, "A", "partyA", Vec(100, 100)).player;
        const b = addRealPlayer(game, "B", "partyA", Vec(100, 112)).player;
        const c = addRealPlayer(game, "C", "partyC", Vec(300, 100)).player;
        const d = addRealPlayer(game, "D", "partyC", Vec(300, 220)).player;
        const x = bot(game, "X", 200, 300);
        run(1000);
        hit(a, x);
        hit(c, x);
        const z1 = brain.adoptZombie(zombie(game, 104, 100));
        const z2 = brain.adoptZombie(zombie(game, 304, 100));
        const clawed = new Map<PlayerT, number>();
        game.pluginManager.loadPlugin(class extends GamePlugin {
            protected override initListeners(): void {
                this.on("player_did_piercing_damaged", ({ player, source, amount }) => {
                    if ((source as PlayerT | undefined)?.isZombie) clawed.set(player, (clawed.get(player) ?? 0) + amount);
                });
            }
        });
        // Nobody bleeds out during the check
        a.beingRevivedBy = b;
        c.beingRevivedBy = d;
        let z1Target: PlayerT | undefined;
        let z2EverTargeted = false;
        for (let i = 0; i < 30; i++) {
            run(100);
            z1Target ??= z1.target;
            if (z2.target !== undefined) z2EverTargeted = true;
        }
        check(
            "12c a zombie next to a downed player and a standing one goes for the standing one",
            a.downed && z1Target === b && (clawed.get(a) ?? 0) === 0,
            `first target ${z1Target?.name ?? "none"}, claws on the downed player ${clawed.get(a) ?? 0}`
        );
        check(
            "12d a zombie next to a lone downed player leaves it alone",
            c.downed && !z2EverTargeted && (clawed.get(c) ?? 0) === 0,
            `targeted anyone ${z2EverTargeted}, claws on the downed player ${clawed.get(c) ?? 0}`
        );
        endGame(game);
    }

    // ================================================================== 13. no spare for the downed
    {
        // The last two teams: P (P1 standing, P2 downed) and the bot X. X dies, and in the same tick P1
        // leaves: P2 is finished off with its team, nobody is spared over and over, the match ends.
        const game = newGame(15);
        const p1 = addRealPlayer(game, "P1", "partyP", Vec(100, 100)).player;
        const p2 = addRealPlayer(game, "P2", "partyP", Vec(104, 100)).player;
        const x = bot(game, "X", 200, 100);
        const z = zombie(game, 400, 400);
        run(4000);
        run(6000);
        const record = winsOf(game);
        let p2Deaths = 0;
        game.pluginManager.loadPlugin(class extends GamePlugin {
            protected override initListeners(): void {
                this.on("player_will_die", ({ player }) => { if (player === p2) p2Deaths++; });
            }
        });
        hit(p2, x);
        const downed = p2.downed;
        hit(x, z);
        hit(x, p1);
        quiet(() => game.removePlayer(p1));
        ticks(3);
        const overAt = game.over;
        run(2000);
        check(
            "13 a downed player whose team falls as the last team is not spared (no loop): it dies once and the match ends",
            downed && x.dead && p2.dead && p2Deaths === 1 && overAt && record.wins.length === 0,
            `downed ${downed}, bot dead ${x.dead}, P2 dead ${p2.dead} (deaths ${p2Deaths}), over ${overAt}, winners ${record.wins.length}`
        );

        // A downed player bleeding out while its standing team-mate is the last one alive is not spared either
        const game2 = newGame(16);
        const q1 = addRealPlayer(game2, "Q1", "partyQ", Vec(100, 100)).player;
        const q2 = addRealPlayer(game2, "Q2", "partyQ", Vec(104, 100)).player;
        const y = bot(game2, "Y", 200, 100);
        run(4000);
        run(6000);
        const record2 = winsOf(game2);
        hit(q2, y);
        const spared = game2.sparesLastParticipant(q2, DamageSources.BleedOut);
        quiet(() => q2.piercingDamage({ amount: 1000, source: DamageSources.BleedOut }));
        hit(y, q1);
        ticks(2);
        check(
            "13b a downed player's bleed-out is never called off; its standing team-mate still wins",
            !spared && q2.dead && game2.over && record2.wins.length === 1 && record2.wins[0] === q1,
            `spared ${spared}, Q2 dead ${q2.dead}, over ${game2.over}, winners ${record2.wins.map(w => w.name).join(",")}`
        );
        endGame(game);
        endGame(game2);
    }

    // ================================================================== 14. team ids
    {
        const game = newGame(17);
        addRealPlayer(game, "A", "party1", Vec(100, 100));
        addRealPlayer(game, "B", "party1", Vec(104, 100));
        const seen = new Set<number>();
        let bad = 0;
        let maxTeams = 0;
        for (let i = 0; i < 300; i++) {
            const b = bot(game, `bot ${i}`, 60 + (i % 15) * 20, 160 + Math.floor((i % 60) / 15) * 30);
            const id = b.teamID ?? 0;
            seen.add(id);
            if (id < 1 || id > 255) bad++;
            maxTeams = Math.max(maxTeams, game.teams.size);
            // One in fifteen stays; of the others some are removed untouched, some are killed
            // first (a dead bot is taken away on the next tick, its body holding its id until then)
            if (i % 15 !== 0) {
                if (i % 3 === 0) hit(b, b);
                quiet(() => removeAiPlayer(game, b));
            }
            if (i % 10 === 9) ticks(1);
        }
        ticks(2);
        const live = game.teams.valueArray.map(t => t.id);
        check(
            "14 300 bots come and go in one game: every team id is from 1 to 255 and ids are reused",
            bad === 0 && Math.max(...seen) <= 255 && !seen.has(0) && new Set(live).size === live.length
            && game.teams.size === 21 && Math.max(...seen) <= 40,
            `${seen.size} distinct ids used, highest ${Math.max(...seen)}, ${game.teams.size} teams now, at most ${maxTeams} at once`
        );
        endGame(game);
    }

    // ================================================================== 15. a whole party match on the village
    for (const seed of (process.env.TEAMS_MATCH_SEEDS ?? "61").split(",").map(Number)) {
        const game = newGame(seed, "village");
        const brain = AiPlugin.of(game);
        const deaths: Array<{ player: PlayerT, source: unknown, at: number }> = [];
        const record = winsOf(game);
        game.pluginManager.loadPlugin(class extends GamePlugin {
            protected override initListeners(): void {
                this.on("player_did_die", ({ player, source }) => { deaths.push({ player, source, at: game.now }); });
            }
        });
        const a = addRealPlayer(game, "idle A", "party1").player;
        const b = addRealPlayer(game, "idle B", "party1").player;
        let zombieCounted = false;
        let maxZombies = 0;
        for (let i = 0; i < 9000 && !game.over; i++) {
            run(100);
            const living = [...game.livingPlayers];
            if (game.aliveCount !== living.filter(p => !p.isZombie).length) zombieCounted = true;
            maxZombies = Math.max(maxZombies, game.livingZombies.size);
        }
        const winners = record.wins;
        const winTeam = winners[0]?.team;
        const length = (game.now - game.startedTime) / 1000;
        // Deaths in the match, before the end disconnects everyone left
        const matchDeaths = [...deaths];
        run(1500);
        check(
            `15a seed ${seed}: a squad-mode village match with a party of two idle players, bots and zombies runs to one winning team`,
            brain !== undefined && game.over && winners.length >= 1 && winTeam !== undefined
            && winners.every(w => w.team === winTeam && !w.isZombie) && record.diedAfterWin.size === 0,
            `over ${game.over}, winners ${winners.map(w => `${w.name} (${w.isBot ? "bot" : "real"})`).join(", ") || "none"}, `
            + `${Math.floor(length / 60)}:${String(Math.round(length % 60)).padStart(2, "0")} of game time from the start`
        );
        check(`15b seed ${seed}: players alive never counted a zombie`, !zombieCounted, `up to ${maxZombies} zombies alive`);
        const botDeaths = matchDeaths.filter(d => d.player.isBot);
        const src = (d: { source: unknown }): PlayerT | undefined => (d.source as PlayerT)?.isPlayer ? d.source as PlayerT : undefined;
        const by = (f: (d: typeof botDeaths[number]) => boolean): number => botDeaths.filter(f).length;
        console.log(`    match length ${length.toFixed(1)} s; bot deaths ${botDeaths.length}: to bots ${by(d => src(d)?.isBot === true)}, `
            + `to zombies ${by(d => src(d)?.isZombie === true)}, to the gas ${by(d => d.source === DamageSources.Gas)}, `
            + `to the party ${by(d => src(d)?.socket !== undefined && src(d) !== undefined)}, other ${by(d => src(d) === undefined && d.source !== DamageSources.Gas)}; `
            + `party: ${[a, b].map(p => {
                const death = matchDeaths.find(d => d.player === p);
                const killer = death === undefined ? undefined : src(death);
                return `${p.name} ${death === undefined ? "survived" : `died to ${killer === undefined ? (death.source === DamageSources.Gas ? "the gas" : death.source === DamageSources.FinallyKilled ? "its team falling (downed)" : `source ${String(death.source)}`) : killer.isZombie ? "a zombie" : killer.isBot ? "a bot" : "a team-mate"}`}`;
            }).join(", ")}`);
        endGame(game);
    }

    // ================================================================== 16. solo unchanged
    if (process.env.TEAMS_SKIP_SOLO !== "1") {
        const child = Bun.spawnSync(["bun", join(__dirname, "aiRulesTest.ts")], { cwd: join(__dirname, ".."), stdout: "pipe", stderr: "pipe" });
        const out = child.stdout.toString();
        const oks = out.split("\n").filter(l => l.startsWith("  ok")).length;
        const fails = out.split("\n").filter(l => l.startsWith("  FAIL")).length;
        check(
            "16 every solo rules check (aiRulesTest.ts) still passes",
            child.exitCode === 0 && fails === 0 && oks === 59,
            `${oks} ok, ${fails} failed, exit ${child.exitCode}`
        );
    }

    console.log(`${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
});
