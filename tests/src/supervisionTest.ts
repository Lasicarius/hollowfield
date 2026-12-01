/*
    End-to-end test of how the main server watches its game processes, and of
    the settings that can be changed through the environment.

    Starts real servers on their own ports (18540-18579) with their own config
    and shortened supervision limits, then kills, stops and starves their game
    processes from outside, the way a crash, an out-of-memory kill or a stuck
    event loop would, and checks what matchmaking and /api/health answer.

    It covers: a game process killed with players in it, one killed while its
    game is being built, one that stops answering (heartbeat), one that takes
    too long to build its game, the main server itself paused for longer
    than the silence limit (its game processes must survive), /api/health in normal running, when every slot
    is full and while a game process is stuck, unhandled promise rejections in
    the main server and in a game process, and each capacity setting from the
    environment (a valid value applies, an invalid one is ignored with a
    warning). After each, the main server must still be running.

    Run with: cd tests && bun src/supervisionTest.ts [config|kill|create|silent|pause|health|rejection|limits]
    Exits non-zero if any check fails.
*/

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { WebSocket } from "ws";
import { GameConstants } from "../../common/src/constants";
import { Skins } from "../../common/src/definitions/items/skins";
import { DisconnectCode, Platform } from "../../common/src/handshake";
import { JoinPacket } from "../../common/src/packets/joinPacket";
import { PacketType, type PacketDataIn, type PacketDataOut } from "../../common/src/packets/packet";
import { PacketStream } from "../../common/src/packets/packetStream";

// ---------------------------------------------------------------- reporting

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

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function until(condition: () => boolean | Promise<boolean>, timeout = 5000): Promise<boolean> {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (await condition()) return true;
        await sleep(50);
    }
    return await condition();
}

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

// ------------------------------------------------------------------ servers

/** Short supervision limits, so a stuck process is caught in seconds, not half a minute */
const fastSupervision = {
    GAME_HEARTBEAT_MS: "250",
    GAME_SILENCE_MS: "2000",
    GAME_CREATION_TIMEOUT_MS: "4000"
};

interface TestServer {
    readonly apiUrl: string
    readonly pid: number
    output(): string
    workerPids(): number[]
    workerPid(gameID: number): number | undefined
    stop(): Promise<void>
}

const serverDir = resolvePath(__dirname, "../../server");
const running: TestServer[] = [];

function configFile(dir: string, port: number, config: Record<string, unknown>): string {
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({
        $schema: "config.schema.json",
        hostname: "127.0.0.1",
        port,
        map: "singleGun:ak47",
        teamMode: "solo",
        spawn: { mode: "default" },
        // Matches never start, so a game stays joinable for as long as a check needs
        minTeamsToStart: 99,
        maxPlayersPerGame: 30,
        maxGames: 2,
        region: { id: "test", name: "Test region" },
        clientBuild: { file: join(dir, "no-build.json") },
        matchLog: false,
        ...config
    }));
    return path;
}

async function startServer(
    name: string,
    port: number,
    config: Record<string, unknown> = {},
    env: Record<string, string> = {},
    preload?: string
): Promise<TestServer> {
    const dir = mkdtempSync(join(tmpdir(), `supervisiontest-${name}-`));
    const configPath = configFile(dir, port, config);

    let output = "";
    const args = preload === undefined ? ["bun", "src/server.ts"] : ["bun", "--preload", preload, "src/server.ts"];
    const child = Bun.spawn(args, {
        cwd: serverDir,
        env: { ...process.env, NODE_ENV: "production", SERVER_CONFIG: configPath, IDENTITY_SECRET: "supervision-test-secret", ...fastSupervision, ...env },
        stdout: "pipe",
        stderr: "pipe"
    });
    const drain = async(stream: ReadableStream<Uint8Array>): Promise<void> => {
        const decoder = new TextDecoder();
        for await (const chunk of stream) output += decoder.decode(chunk);
    };
    void drain(child.stdout).catch(() => { /* the server is gone */ });
    void drain(child.stderr).catch(() => { /* the server is gone */ });

    const apiUrl = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 150; i++) {
        try {
            if ((await fetch(`${apiUrl}/api/serverInfo`)).ok) break;
        } catch { /* not listening yet */ }
        await sleep(100);
        if (i === 149) throw new Error(`Server "${name}" did not start. Output:\n${output}`);
    }
    await until(() => output.includes("[Game 0]") && output.includes("Listening"), 10000);
    await sleep(300);

    const server: TestServer = {
        apiUrl,
        pid: child.pid,
        output: () => output,
        workerPids() {
            try {
                return execFileSync("pgrep", ["-P", String(child.pid)], { encoding: "utf8" })
                    .trim().split("\n").map(Number).filter(pid => pid > 0);
            } catch {
                return [];
            }
        },
        workerPid(gameID) {
            try {
                const pids = execFileSync("lsof", ["-nP", `-iTCP:${port + 1 + gameID}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" })
                    .trim().split("\n").map(Number).filter(pid => pid > 0 && pid !== child.pid);
                return pids.length === 1 ? pids[0] : undefined;
            } catch {
                return undefined;
            }
        },
        async stop() {
            child.kill("SIGTERM");
            await child.exited;
        }
    };
    running.push(server);
    return server;
}

interface GameAnswer { success?: boolean, gameID?: number, address?: string, reason?: string }

async function getGame(server: TestServer, timeout = 15000): Promise<GameAnswer & { ms: number }> {
    const start = Date.now();
    const query = new URLSearchParams({ protocol: String(GameConstants.protocolVersion), build: "supervisiontest", platform: "web-desktop" });
    try {
        const answer = await (await fetch(`${server.apiUrl}/api/getGame?${query.toString()}`, { signal: AbortSignal.timeout(timeout) })).json() as GameAnswer;
        return { ...answer, ms: Date.now() - start };
    } catch (e) {
        return { success: false, reason: `request failed: ${String(e)}`, ms: Date.now() - start };
    }
}

interface Health {
    status: number
    body: {
        ok?: boolean
        reason?: string
        build?: string | null
        protocol?: number
        uptime?: number
        games?: { max: number, running: number, joinable: number, creating: number }
        unhandledRejections?: number
        [key: string]: unknown
    }
}

async function health(server: TestServer): Promise<Health> {
    const response = await fetch(`${server.apiUrl}/api/health`);
    return { status: response.status, body: await response.json() as Health["body"] };
}

/** The main server still runs and answers */
async function primaryAlive(server: TestServer): Promise<boolean> {
    if (!alive(server.pid)) return false;
    try {
        return (await fetch(`${server.apiUrl}/api/serverInfo`)).ok;
    } catch {
        return false;
    }
}

// -------------------------------------------------------------------- games

const skin = Skins.fromString(GameConstants.player.defaultSkin);

function joinBytes(name: string): ArrayBuffer {
    const stream = new PacketStream(new ArrayBuffer(512));
    stream.serialize(JoinPacket.create({
        platform: Platform.WebDesktop,
        buildId: "supervisiontest",
        isMobile: false,
        name,
        skin,
        emotes: [undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]
    }) as PacketDataIn);
    return stream.getBuffer();
}

interface Player {
    readonly socket: WebSocket
    joined: boolean
    closed: boolean
    leave(): void
}

/** Joins a game the way a client does: /play on the game's address, then a join packet. */
function play(address: string, name: string): Player {
    const socket = new WebSocket(`${address}/play`);
    socket.binaryType = "arraybuffer";
    const player: Player = { socket, joined: false, closed: false, leave: () => socket.close() };
    socket.on("error", () => { player.closed = true; });
    socket.on("close", () => { player.closed = true; });
    socket.on("open", () => socket.send(joinBytes(name)));
    socket.on("message", (data: ArrayBuffer) => {
        const stream = new PacketStream(data);
        while (true) {
            let packet: PacketDataOut | undefined;
            try {
                packet = stream.deserialize();
            } catch {
                break;
            }
            if (packet === undefined) break;
            if (packet.type === PacketType.Joined) player.joined = true;
        }
    });
    return player;
}

/**
 * Opens a game's /play and tells how it went: 101 when the socket stays open
 * for a second (it is then closed again), the close code when the game accepts
 * it only to close it at once (4005 for a per-address limit), -1 when it never
 * opened.
 */
async function upgradeStatus(address: string): Promise<number> {
    const socket = new WebSocket(`${address.replace(/\/$/, "")}/play`);
    socket.on("error", () => { /* reported below */ });
    const outcome = await new Promise<number>(resolve => {
        let opened = false;
        socket.once("open", () => { opened = true; });
        socket.once("close", code => resolve(opened ? code : -1));
        setTimeout(() => resolve(opened ? 101 : -1), 1000);
    });
    socket.close();
    return outcome;
}

/** Asks matchmaking for a game and joins it; resolves with the player once it is in, or undefined */
async function joinNewPlayer(server: TestServer, name: string): Promise<{ player?: Player, game: GameAnswer & { ms: number } }> {
    const game = await getGame(server);
    if (!game.success || game.address === undefined) return { game };
    const player = play(game.address, name);
    await until(() => player.joined || player.closed, 8000);
    return { player: player.joined ? player : undefined, game };
}

// -------------------------------------------------------------------- tests

/** Runs `server/src/utils/config.ts` alone with the given environment and returns what it decided. */
async function readConfig(env: Record<string, string>, fileConfig: Record<string, unknown> = {}): Promise<{
    config: Record<string, unknown>
    overrides: string[]
    problems: string[]
    supervision: Record<string, number>
}> {
    const dir = mkdtempSync(join(tmpdir(), "supervisiontest-config-"));
    const configPath = configFile(dir, 18579, fileConfig);
    const script = join(dir, "read.ts");
    writeFileSync(script, [
        `const m = await import(${JSON.stringify(join(serverDir, "src/utils/config.ts"))});`,
        "console.log(JSON.stringify({ config: m.Config, overrides: m.ConfigOverrides, problems: m.ConfigProblems, supervision: m.Supervision }));",
        ""
    ].join("\n"));
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !/^(MAX_|JOIN_WINDOW_MS|PLAY_REQUEST_WINDOW_MS|GAME_)/.test(key)) clean[key] = value;
    }
    const child = Bun.spawn(["bun", script], { cwd: serverDir, env: { ...clean, SERVER_CONFIG: configPath, ...env }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(child.stdout).text();
    await child.exited;
    return JSON.parse(out.trim().split("\n").pop() ?? "{}") as Awaited<ReturnType<typeof readConfig>>;
}

async function settings(): Promise<void> {
    console.log("\nSettings from the environment (config.ts alone)");
    const base = await readConfig({});
    check("without variables the file's values stand and nothing is reported",
        base.config.maxGames === 2 && base.config.maxPlayersPerGame === 30
        && base.config.maxSimultaneousConnections === undefined && base.config.maxJoinAttempts === undefined
        && base.overrides.length === 0 && base.problems.length === 0,
        JSON.stringify(base));

    const valid = await readConfig({
        MAX_GAMES: "16",
        MAX_PLAYERS_PER_GAME: "40",
        MAX_SOCKETS_PER_ADDRESS: "45",
        MAX_JOINS_PER_ADDRESS: "200",
        JOIN_WINDOW_MS: "60000"
    }, { maxSimultaneousConnections: 8, maxJoinAttempts: { count: 30, duration: 60000 } });
    check("MAX_GAMES applies", valid.config.maxGames === 16, String(valid.config.maxGames));
    check("MAX_PLAYERS_PER_GAME applies", valid.config.maxPlayersPerGame === 40, String(valid.config.maxPlayersPerGame));
    check("MAX_SOCKETS_PER_ADDRESS applies", valid.config.maxSimultaneousConnections === 45, String(valid.config.maxSimultaneousConnections));
    check("MAX_JOINS_PER_ADDRESS and JOIN_WINDOW_MS apply",
        JSON.stringify(valid.config.maxJoinAttempts) === JSON.stringify({ count: 200, duration: 60000 }), JSON.stringify(valid.config.maxJoinAttempts));
    check("each applied value is listed for the start-up log, nothing reported as a problem",
        valid.overrides.length === 5 && valid.problems.length === 0, JSON.stringify(valid.overrides));

    const window = await readConfig({ JOIN_WINDOW_MS: "5000" }, { maxJoinAttempts: { count: 30, duration: 60000 } });
    check("JOIN_WINDOW_MS alone keeps the file's join count",
        JSON.stringify(window.config.maxJoinAttempts) === JSON.stringify({ count: 30, duration: 5000 }), JSON.stringify(window.config.maxJoinAttempts));
    const lone = await readConfig({ MAX_JOINS_PER_ADDRESS: "50" });
    check("MAX_JOINS_PER_ADDRESS alone, with no join limit in the file, is ignored with a warning and not listed as applied",
        lone.config.maxJoinAttempts === undefined && lone.problems.length === 1 && lone.overrides.length === 0, JSON.stringify(lone));

    // The plain Play limit per address follows the same pattern as the join limit
    const playFile = { maxGameRequests: { count: 5, duration: 10000 } };
    const play = await readConfig({ MAX_PLAY_REQUESTS_PER_ADDRESS: "1000", PLAY_REQUEST_WINDOW_MS: "5000" }, playFile);
    check("MAX_PLAY_REQUESTS_PER_ADDRESS and PLAY_REQUEST_WINDOW_MS apply, and both are listed for the start-up log",
        JSON.stringify(play.config.maxGameRequests) === JSON.stringify({ count: 1000, duration: 5000 })
        && play.overrides.length === 2 && play.problems.length === 0, JSON.stringify(play));
    const playCount = await readConfig({ MAX_PLAY_REQUESTS_PER_ADDRESS: "20" }, playFile);
    check("MAX_PLAY_REQUESTS_PER_ADDRESS alone keeps the file's window",
        JSON.stringify(playCount.config.maxGameRequests) === JSON.stringify({ count: 20, duration: 10000 }), JSON.stringify(playCount.config.maxGameRequests));
    const playLone = await readConfig({ PLAY_REQUEST_WINDOW_MS: "5000" });
    check("PLAY_REQUEST_WINDOW_MS alone, with no plain Play limit in the file, is ignored with a warning and not listed as applied",
        playLone.config.maxGameRequests === undefined && playLone.problems.length === 1 && playLone.overrides.length === 0, JSON.stringify(playLone));
    const playZero = await readConfig({ MAX_PLAY_REQUESTS_PER_ADDRESS: "0" }, playFile);
    check("MAX_PLAY_REQUESTS_PER_ADDRESS=0 is ignored with a warning, and the file's limit stands",
        JSON.stringify(playZero.config.maxGameRequests) === JSON.stringify(playFile.maxGameRequests) && playZero.problems.length === 1, JSON.stringify(playZero));

    const invalid: [string, string][] = [
        ["MAX_GAMES", "0"],
        ["MAX_GAMES", "100"],
        ["MAX_GAMES", "five"],
        ["MAX_GAMES", "5.5"],
        ["MAX_GAMES", "-3"],
        ["MAX_PLAYERS_PER_GAME", "0"],
        ["MAX_PLAYERS_PER_GAME", "1e3"],
        ["MAX_SOCKETS_PER_ADDRESS", "0"],
        ["MAX_SOCKETS_PER_ADDRESS", "8 "],
        ["MAX_JOINS_PER_ADDRESS", "x"],
        ["JOIN_WINDOW_MS", "10"]
    ];
    const fileLimits = { maxSimultaneousConnections: 8, maxJoinAttempts: { count: 30, duration: 60000 } };
    for (const [name, value] of invalid) {
        const result = await readConfig({ [name]: value }, fileLimits);
        // "8 " is trimmed to a valid 8: the one value here that should apply
        if (value === "8 ") {
            check(`${name}=${JSON.stringify(value)} is read as 8`, result.config.maxSimultaneousConnections === 8 && result.problems.length === 0, JSON.stringify(result.problems));
            continue;
        }
        const unchanged = result.config.maxGames === 2 && result.config.maxPlayersPerGame === 30
            && result.config.maxSimultaneousConnections === 8
            && JSON.stringify(result.config.maxJoinAttempts) === JSON.stringify(fileLimits.maxJoinAttempts);
        check(`${name}=${JSON.stringify(value)} is ignored with a warning`,
            unchanged && result.problems.length === 1 && result.problems[0].startsWith(name) && result.overrides.length === 0,
            JSON.stringify(result));
    }

    const supervision = await readConfig({ GAME_HEARTBEAT_MS: "1000", GAME_SILENCE_MS: "1500" });
    check("a silence limit shorter than two heartbeats is replaced, with a warning",
        supervision.supervision.silenceMs === 6000 && supervision.problems.length === 1, JSON.stringify(supervision));
    const defaults = await readConfig({});
    check("supervision defaults: creation 30 s, heartbeat 5 s, silence 30 s",
        JSON.stringify(defaults.supervision) === JSON.stringify({ creationTimeoutMs: 30000, heartbeatMs: 5000, silenceMs: 30000 }),
        JSON.stringify(defaults.supervision));
}

async function limits(): Promise<void> {
    console.log("\nCapacity settings from the environment, on a running server");
    const server = await startServer("limits", 18560, {
        maxGames: 3,
        maxSimultaneousConnections: 64,
        maxJoinAttempts: { count: 80, duration: 10000 }
    }, {
        MAX_GAMES: "1",
        MAX_SOCKETS_PER_ADDRESS: "1",
        MAX_JOINS_PER_ADDRESS: "2",
        JOIN_WINDOW_MS: "60000",
        MAX_PLAYERS_PER_GAME: "bad"
    });
    const players: Player[] = [];
    try {
        const output = server.output();
        check("the server logs the settings it took from the environment",
            output.includes("Settings from the environment: MAX_GAMES = 1, MAX_SOCKETS_PER_ADDRESS = 1, MAX_JOINS_PER_ADDRESS = 2, JOIN_WINDOW_MS = 60000"));
        check("and a warning for the one it ignored", /Setting ignored \(MAX_PLAYERS_PER_GAME="bad": must be a whole number/.test(output));
        const h = await health(server);
        check("MAX_GAMES=1: health counts one slot", h.body.games?.max === 1, JSON.stringify(h.body));

        const first = await joinNewPlayer(server, "first");
        if (first.player) players.push(first.player);
        check("a first player joins", first.player !== undefined, JSON.stringify(first.game));
        const address = first.game.address ?? "";
        // The per-address counts are per game process: the open player holds one socket and one join
        check("MAX_SOCKETS_PER_ADDRESS=1: a second socket from the same address is closed at once with 4005",
            await upgradeStatus(address) === DisconnectCode.TooManyFromAddress);
        first.player?.leave();
        await sleep(500);
        // The socket limit is free again; this is the second join of the window
        const second = await upgradeStatus(address);
        await sleep(500);
        const third = await upgradeStatus(address);
        check("MAX_JOINS_PER_ADDRESS=2 in JOIN_WINDOW_MS: the join after two is closed at once with 4005",
            second === 101 && third === DisconnectCode.TooManyFromAddress, `second ${second}, third ${third}`);
        check("the main server is still running", await primaryAlive(server));
    } finally {
        for (const p of players) p.leave();
        await server.stop();
    }
}

async function killed(): Promise<void> {
    console.log("\nA game process killed with players in it");
    const server = await startServer("kill", 18540);
    const players: Player[] = [];
    try {
        const h = await health(server);
        check("/api/health is 200 in normal running", h.status === 200 && h.body.ok === true, JSON.stringify(h));
        const keys = Object.keys(h.body).sort().join(",");
        check("its answer holds counts, the build, the region and the identity fingerprint only (no player data)",
            keys === "build,games,identity,ok,protocol,region,unhandledRejections,uptime" && typeof h.body.uptime === "number"
            && /^[0-9a-f]{8}$/.test(String(h.body.identity))
            && h.body.protocol === GameConstants.protocolVersion,
            keys);

        const a = await joinNewPlayer(server, "alpha");
        const b = await joinNewPlayer(server, "bravo");
        for (const p of [a.player, b.player]) if (p) players.push(p);
        check("two players join the same game", a.player !== undefined && b.player !== undefined && a.game.gameID === b.game.gameID,
            `${JSON.stringify(a.game)} ${JSON.stringify(b.game)}`);

        const gameID = a.game.gameID ?? 0;
        const pid = server.workerPid(gameID);
        check("the game's process is found", pid !== undefined);
        if (pid === undefined) return;
        const killedAt = Date.now();
        process.kill(pid, "SIGKILL");
        check("the players' sockets close", await until(() => (a.player?.closed ?? true) && (b.player?.closed ?? true), 5000));

        const again = await until(async() => (await getGame(server, 5000)).success === true, 5000);
        const took = Date.now() - killedAt;
        check(`matchmaking answers with a game again within a few seconds (${took} ms)`, again && took < 5000);
        const c = await joinNewPlayer(server, "charlie");
        if (c.player) players.push(c.player);
        check("a new player joins a game in a fresh process",
            c.player !== undefined && server.workerPid(c.game.gameID ?? -1) !== pid, JSON.stringify(c.game));
        check("the death is logged as a warning", /Game \d+ worker exited \(SIGKILL\)/.test(server.output()));
        check("the main server is still running", await primaryAlive(server));
        check("/api/health is 200 again", (await health(server)).status === 200);
    } finally {
        for (const p of players) p.leave();
        await server.stop();
    }
}

async function creation(): Promise<void> {
    console.log("\nA game process killed, or stuck, while its game is being built");
    // The silence limit is set longer than the creation limit here, so that the
    // creation limit is what catches the stuck process
    const server = await startServer("create", 18545, { maxGames: 1 }, { GAME_SILENCE_MS: "10000" });
    const stopped: number[] = [];
    try {
        // Free the only slot, so the next caller makes the server build a game
        const first = server.workerPid(0);
        if (first !== undefined) process.kill(first, "SIGKILL");
        await until(() => server.output().includes("worker exited"), 5000);

        /** Asks for a game and hits the process forked for it as soon as it appears */
        const askAndHit = async(signal: "SIGKILL" | "SIGSTOP"): Promise<GameAnswer & { ms: number }> => {
            const before = new Set(server.workerPids());
            const answer = getGame(server, 20000);
            await until(() => {
                const fresh = server.workerPids().filter(pid => !before.has(pid));
                if (!fresh.length) return false;
                process.kill(fresh[0], signal);
                if (signal === "SIGSTOP") stopped.push(fresh[0]);
                return true;
            }, 5000);
            return await answer;
        };

        const killedAnswer = await askAndHit("SIGKILL");
        check(`killed while building: the waiting caller is told there is no game at once (${killedAnswer.ms} ms)`,
            killedAnswer.success === false && killedAnswer.reason === "no_game_available" && killedAnswer.ms < 3000,
            JSON.stringify(killedAnswer));
        const next = await getGame(server);
        check("the next caller gets a game in a new process", next.success === true, JSON.stringify(next));

        // Again, but the process hangs instead of dying: the creation limit (4 s here) applies
        const victim = server.workerPid(0);
        if (victim !== undefined) process.kill(victim, "SIGKILL");
        await until(() => server.output().split("worker exited").length > 3, 5000);
        const stuck = await askAndHit("SIGSTOP");
        check(`stuck while building: the caller is told there is no game after the creation limit (${stuck.ms} ms)`,
            stuck.success === false && stuck.reason === "no_game_available" && stuck.ms >= 3500 && stuck.ms < 8000,
            JSON.stringify(stuck));
        check("and the stuck process is killed", await until(() => stopped.every(pid => !alive(pid)), 3000));
        check("the kill is logged as an error", /\[ERROR\].*Game 0: the game was not ready within 4 s; killing its process/.test(server.output()));
        const after = await getGame(server);
        check("the next caller gets a game", after.success === true, JSON.stringify(after));
        check("the main server is still running", await primaryAlive(server));
    } finally {
        for (const pid of stopped) {
            try {
                process.kill(pid, "SIGCONT");
            } catch { /* already gone */ }
        }
        await server.stop();
    }
}

async function silent(): Promise<void> {
    console.log("\nA game process that stops answering (heartbeat every 250 ms, limit 2 s here)");
    const server = await startServer("silent", 18550, { maxGames: 1 });
    const stopped: number[] = [];
    const players: Player[] = [];
    try {
        const a = await joinNewPlayer(server, "alpha");
        if (a.player) players.push(a.player);
        const pid = server.workerPid(0);
        check("a player is in game 0", a.player !== undefined && pid !== undefined);
        if (pid === undefined) return;

        const stoppedAt = Date.now();
        process.kill(pid, "SIGSTOP");
        stopped.push(pid);

        const stalled = await until(async() => {
            const h = await health(server);
            return h.status === 503 && h.body.reason === "stalled";
        }, 2000);
        check("/api/health turns 503 (stalled) while the only game process is silent", stalled);
        const meanwhile = await getGame(server, 5000);
        check("matchmaking does not hand out the silent game",
            meanwhile.success === false && meanwhile.reason === "no_game_available", JSON.stringify(meanwhile));

        const gone = await until(() => !alive(pid), 6000);
        const took = Date.now() - stoppedAt;
        check(`the silent process is killed after the limit (${took} ms; limit 2000 ms)`, gone && took >= 1800 && took < 5000);
        check("the kill is logged as an error", /\[ERROR\].*Game 0: no word from its process for \d+ s; killing its process/.test(server.output()));
        check("/api/health is 200 again once the slot is free", await until(async() => (await health(server)).status === 200, 3000));
        const b = await joinNewPlayer(server, "bravo");
        if (b.player) players.push(b.player);
        check("a new player joins a game in a fresh process", b.player !== undefined, JSON.stringify(b.game));

        // A busy game process that keeps answering is left alone
        await sleep(3000);
        check("a healthy game process is not killed (3 s later)", server.workerPid(0) !== undefined && b.player?.closed === false);
        check("the main server is still running, and never began shutting down",
            await primaryAlive(server) && !server.output().includes("Shutting down"));
    } finally {
        for (const p of players) p.leave();
        for (const pid of stopped) {
            try {
                process.kill(pid, "SIGCONT");
            } catch { /* already gone */ }
        }
        await server.stop();
    }
}

async function paused(): Promise<void> {
    console.log("\nThe main server itself paused for longer than the silence limit (5 s; limit 2 s, creation limit 4 s)");
    // A game process started while the flag file exists takes 1.5 s to build
    // its game (it removes the flag), so a pause can fall inside a creation
    const dir = mkdtempSync(join(tmpdir(), "supervisiontest-pause-"));
    const flag = join(dir, "slow");
    const preload = join(dir, "slow.ts");
    writeFileSync(preload, [
        "import Cluster from \"node:cluster\";",
        "import { existsSync, rmSync } from \"node:fs\";",
        `if (!Cluster.isPrimary && existsSync(${JSON.stringify(flag)})) {`,
        `    rmSync(${JSON.stringify(flag)});`,
        "    Bun.sleepSync(1500);",
        "}",
        ""
    ].join("\n"));
    const server = await startServer("pause", 18570, { maxGames: 1 }, {}, preload);
    const players: Player[] = [];
    const pause = async(): Promise<void> => {
        process.kill(server.pid, "SIGSTOP");
        await sleep(5000);
        process.kill(server.pid, "SIGCONT");
    };
    try {
        const a = await joinNewPlayer(server, "alpha");
        if (a.player) players.push(a.player);
        const pid = server.workerPid(0);
        check("a player is in game 0", a.player !== undefined && pid !== undefined);
        if (pid === undefined) return;

        // The game process keeps sending heartbeats while the main server is
        // stopped; they wait in the channel until it runs again
        await pause();
        await sleep(3000);
        const kills = (from = 0): string => server.output().slice(from).match(/.*killing its process.*/g)?.join(" | ") ?? "";
        check("after it resumes, the healthy game process is not killed",
            kills() === "" && alive(pid) && server.workerPid(0) === pid, kills());
        check("and its player is still connected", a.player?.closed === false);
        check("the pause is logged as a warning", /\[WARNING\].*Game supervision ran \d+ s late/.test(server.output()));
        check("/api/health is 200", (await health(server)).status === 200);
        a.player?.leave();

        // Paused while a game is being built: the build finishes during the
        // pause, and its report must not be overtaken by the creation limit
        for (const worker of server.workerPids()) process.kill(worker, "SIGKILL");
        await until(() => server.workerPids().length === 0, 3000);
        const seen = server.output().length;
        writeFileSync(flag, "");
        const asked = getGame(server, 20000);
        // Stop the main server as soon as it has started the new game process
        await until(() => server.workerPids().length > 0, 3000);
        await pause();
        const answer = await asked;
        check("a game built during the pause is handed out, not killed for slowness",
            answer.success === true && kills(seen) === "", `${JSON.stringify(answer)} ${kills(seen)}`);
        const b = answer.success === true ? await joinNewPlayer(server, "bravo") : undefined;
        if (b?.player) players.push(b.player);
        check("and can be joined", b?.player !== undefined && !b.player.closed, JSON.stringify(b?.game));
        check("the main server is still running", await primaryAlive(server));
    } finally {
        for (const p of players) p.leave();
        try {
            process.kill(server.pid, "SIGCONT");
        } catch { /* already gone */ }
        await server.stop();
    }
}

async function healthStates(): Promise<void> {
    console.log("\n/api/health when every slot is taken");
    // One slot of one place: a single player fills the server
    const server = await startServer("health", 18555, { maxGames: 1, maxPlayersPerGame: 1 });
    const players: Player[] = [];
    try {
        check("200 while a game can be handed out", (await health(server)).status === 200);
        const a = await joinNewPlayer(server, "alpha");
        if (a.player) players.push(a.player);
        check("a player fills the only game", a.player !== undefined, JSON.stringify(a.game));
        const full = await health(server);
        check("503 with reason full while no game can be handed out",
            full.status === 503 && full.body.ok === false && full.body.reason === "full"
            && full.body.games?.running === 1 && full.body.games.joinable === 0,
            JSON.stringify(full));
        const refused = await getGame(server);
        check("and matchmaking says the same", refused.reason === "no_game_available", JSON.stringify(refused));
        a.player?.leave();
        check("200 again once the player has left", await until(async() => (await health(server)).status === 200, 5000));
        check("the main server is still running", await primaryAlive(server));
    } finally {
        for (const p of players) p.leave();
        await server.stop();
    }
}

async function rejections(): Promise<void> {
    console.log("\nUnhandled promise rejections");
    const dir = mkdtempSync(join(tmpdir(), "supervisiontest-reject-"));
    const preload = join(dir, "reject.ts");
    // Rejects a promise nobody handles, once, a moment after start, in the main
    // server and in game 0's process
    writeFileSync(preload, [
        "import Cluster from \"node:cluster\";",
        "const where = Cluster.isPrimary ? \"main\" : `game ${process.env.id}`;",
        "if (Cluster.isPrimary || process.env.id === \"0\") {",
        "    setTimeout(() => { void Promise.reject(new Error(`test rejection in ${where}`)); }, 2500);",
        "}",
        ""
    ].join("\n"));
    const server = await startServer("reject", 18565, { maxGames: 1 }, {}, preload);
    try {
        const pid = server.workerPid(0);
        await until(() => server.output().split("test rejection").length > 2, 6000);
        await sleep(500);
        const output = server.output();
        check("the main server logs its rejection as an error", /\[Server\] \[ERROR\].*unhandled promise rejection/.test(output) && output.includes("test rejection in main"));
        check("the game process logs its rejection as an error", /\[Game 0\] \[ERROR\].*unhandled promise rejection/.test(output) && output.includes("test rejection in game 0"));
        check("the main server keeps running", await primaryAlive(server));
        const h = await health(server);
        check("/api/health counts the rejection and stays 200", h.status === 200 && h.body.unhandledRejections === 1, JSON.stringify(h.body));
        check("the game process keeps running (same process)", pid !== undefined && server.workerPid(0) === pid && !output.includes("worker exited"));
        const a = await joinNewPlayer(server, "alpha");
        check("and its game can be joined", a.player !== undefined, JSON.stringify(a.game));
        a.player?.leave();
    } finally {
        await server.stop();
    }
}

async function main(): Promise<void> {
    const only = process.argv.slice(2);
    const runs: [string, () => Promise<void>][] = [
        ["config", settings],
        ["limits", limits],
        ["kill", killed],
        ["create", creation],
        ["silent", silent],
        ["pause", paused],
        ["health", healthStates],
        ["rejection", rejections]
    ];
    for (const [name, run] of runs) {
        if (only.length && !only.includes(name)) continue;
        await run();
    }

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
}

void main().catch(async(error: unknown) => {
    console.error(error);
    for (const server of running) {
        await server.stop().catch(() => { /* already gone */ });
    }
    process.exit(1);
});
