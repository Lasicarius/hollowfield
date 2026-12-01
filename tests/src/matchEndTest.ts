/*
    Headless test of what a finished match leaves behind in its process.

    A game process runs one match after another (`WorkerMessages.NewGame` in
    `server/src/gameManager.ts` stops the old `Game` and builds a new one), so a finished
    match must go quiet and must be freed. This test runs several short village matches
    with bots and zombies in this process and stops each one, while some of them are
    attacking, the way the process does before it builds the next match. The checks:

    - once a match has stopped nobody in it is alive and attacking, and nothing more happens
      in it (no new timeout, no new bullet): a weapon re-arms a timer of its own for as long
      as its owner attacks, and a bot or a zombie has no connection whose closing ends that;
    - the finished matches are collected. Each is held here only through a `WeakRef`, and
      `Bun.gc(true)` runs a full collection. The collector scans the stack conservatively,
      so one finished match or another can stay reachable for a while longer; a leak keeps
      every one of them. The check asks that most of the matches before the newest are gone.

    Real time, no sockets, no ports. Run with: cd tests && bun src/matchEndTest.ts
    Prints one line per check and exits non-zero if any check fails.
*/

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ------------------------------------------------------------------ config
// The server reads its config when first imported, so this comes first.

const dir = mkdtempSync(join(tmpdir(), "match-end-"));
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
    identitySecret: "match-end-test-secret",
    matchLog: false
}));
process.env.SERVER_CONFIG = configPath;
process.env.NODE_ENV = "production";
delete process.env.MATCH_LOG;
// The match fills at once, so that bots and zombies are there within the first seconds
process.env.TUNING = JSON.stringify({
    match: { targetParticipants: 30, botFillDelay: 0, botFillInterval: 0.05 },
    zombies: { initialCount: 40, maxAlive: 40 }
});

// ------------------------------------------------------------------ checks

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
    if (ok) {
        passed++;
        console.log(`  ok    ${name}`);
    } else {
        failed++;
        console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
    }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms); });

interface Ended {
    readonly ref: WeakRef<object>
    readonly agents: number
    readonly attackingBefore: number
    readonly attackingAfter: number
    readonly grewAfterStop: string
}

const MATCHES = 6;

async function main(): Promise<void> {
    const { GameConstants, TeamMode } = await import("../../common/src/constants");
    const { Platform } = await import("../../common/src/handshake");
    const { Skins } = await import("../../common/src/definitions/items/skins");
    const { PacketType } = await import("../../common/src/packets/packet");
    const { Game } = await import("../../server/src/game");

    type GameInstance = InstanceType<typeof Game>;
    const realLog = console.log;

    /** What a stopped match would still be adding to if its weapons went on firing. */
    const pending = (game: GameInstance): { timeouts: number, bullets: number } => {
        const inner = game as unknown as { _timeouts: Set<unknown>, bullets: Set<unknown>, newBullets: unknown[] };
        return { timeouts: inner._timeouts.size, bullets: inner.bullets.size + inner.newBullets.length };
    };

    /**
     * Runs one short match and stops it the way the game process does before the next one.
     * Everything that refers to the match stays inside this function.
     */
    const oneMatch = async(id: number): Promise<Ended> => {
        // The server's own lines (plugins loaded, bots joining) would bury the checks
        console.log = () => { /* quiet while the match runs */ };
        const game = new Game(id, TeamMode.Solo, "village");
        game.setGameData({ allowJoin: true });

        const socket = {
            data: { teamID: undefined, autoFill: false, noName: false, isDev: false, lobbyClearing: false, weaponPreset: "" },
            send(buffer: ArrayBuffer) { return buffer.byteLength; },
            close() { /* nothing to close */ }
        };
        const human = game.addPlayer(socket as never);
        if (human === undefined) throw new Error("the match took no player");
        game.activatePlayer(human, {
            type: PacketType.Join,
            protocolVersion: GameConstants.protocolVersion,
            platform: Platform.WebDesktop,
            buildId: "test",
            compatible: true,
            name: "watcher",
            isMobile: false,
            skin: Skins.definitions.find(skin => skin.idString === "survivor") ?? Skins.definitions[0],
            emotes: []
        } as never);

        // Bots and zombies arrive; then a dozen of them are made to attack, as in a fight
        await sleep(3000);
        const agents = [...game.livingPlayers].filter(player => player.socket === undefined);
        for (const agent of agents.slice(0, 12)) {
            agent.attacking = true;
            agent.startedAttacking = true;
        }
        await sleep(250);
        const attackingBefore = agents.filter(agent => agent.attacking && !agent.dead).length;

        // What the game process does before it builds its next match
        game.kill();
        const attackingAfter = [...game.livingPlayers].filter(player => player.attacking).length;
        // The tick that was already scheduled runs once more; after it nothing may be added
        await sleep(200);
        const before = pending(game);
        await sleep(1500);
        const after = pending(game);
        console.log = realLog;

        return {
            ref: new WeakRef(game),
            agents: agents.length,
            attackingBefore,
            attackingAfter,
            grewAfterStop: after.timeouts > before.timeouts || after.bullets > before.bullets
                ? `timeouts ${before.timeouts} to ${after.timeouts}, bullets ${before.bullets} to ${after.bullets}`
                : ""
        };
    };

    console.log("A finished match goes quiet and leaves the process's memory");

    const ended: Ended[] = [];
    for (let id = 0; id < MATCHES; id++) ended.push(await oneMatch(id));

    check(
        `every match had bots and zombies (${ended.map(e => e.agents).join(", ")}) and some were attacking when it was stopped (${ended.map(e => e.attackingBefore).join(", ")})`,
        ended.every(e => e.agents >= 20 && e.attackingBefore > 0)
    );
    check(
        "once a match has stopped nobody in it is alive and attacking",
        ended.every(e => e.attackingAfter === 0),
        `still attacking: ${ended.map(e => e.attackingAfter).join(", ")}`
    );
    check(
        "and nothing more happens in it: no new timeout, no new bullet",
        ended.every(e => e.grewAfterStop === ""),
        ended.map((e, i) => (e.grewAfterStop ? `match ${i + 1}: ${e.grewAfterStop}` : "")).filter(Boolean).join("; ")
    );

    // Timers of the last match run out, then full collections
    await sleep(2500);
    for (let i = 0; i < 5; i++) {
        Bun.gc(true);
        await sleep(50);
    }
    const alive = ended.map(e => e.ref.deref() !== undefined);
    const freed = alive.slice(0, MATCHES - 1).filter(a => !a).length;
    check(
        `finished matches are freed: ${freed} of the ${MATCHES - 1} before the newest are gone (still in memory: ${alive.map((a, i) => (a ? i + 1 : 0)).filter(Boolean).join(", ") || "none"})`,
        freed >= MATCHES - 3,
        "a finished match that stays reachable keeps all its objects for as long as the process lives"
    );

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
}

void main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
});
