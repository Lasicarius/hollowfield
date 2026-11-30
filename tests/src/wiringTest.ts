/*
    End-to-end test of the server wiring around matches: analytics events from
    the places they happen, the protected stats page, cleaned names, the limits
    on the game socket and the per-address limits.

    Starts real servers on ports 18500-18539 with their own config and talks to
    them the way a client does: HTTP for the API, the /team WebSocket (JSON) for
    party lobbies, and /play with the real packet serializers. Every client
    sends an X-Real-IP header with a documentation address (203.0.113.x, or
    2001:db8::/32 for IPv6), so the checks can tell a client's address from the
    server's own in the logs; a few send none, on purpose.

    The results of party members and the names written to dodge the filter are
    checked first, against a real Game in a child process of this test
    (`bun src/wiringTest.ts in-process`, on a virtual clock).

    Servers:
      on      analytics on (ANALYTICS_DB) and a stats secret
      limits  analytics off, no stats secret; the per-address limits of
              deploy/server.config.json
      off     analytics off, with a stats secret
      signals analytics on; stopped by a signal sent to every process at
              once, as systemd and Ctrl+C in a terminal do

    Run with: cd tests && bun src/wiringTest.ts
    Exits non-zero if any check fails.
*/

import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect as connectTcp } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { WebSocket } from "ws";
import { GameConstants } from "../../common/src/constants";
import { Skins } from "../../common/src/definitions/items/skins";
import { DisconnectCode, Platform } from "../../common/src/handshake";
import { InputPacket, type InputData } from "../../common/src/packets/inputPacket";
import { JoinPacket } from "../../common/src/packets/joinPacket";
import { PacketType, type PacketDataIn, type PacketDataOut } from "../../common/src/packets/packet";
import { PacketStream } from "../../common/src/packets/packetStream";
import { CustomTeamMessages } from "../../common/src/typings";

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

async function until(condition: () => boolean, timeout = 5000): Promise<boolean> {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (condition()) return true;
        await sleep(25);
    }
    return condition();
}

// ------------------------------------------------------------------ servers

const serverDir = resolvePath(__dirname, "../../server");
const deployConfig = JSON.parse(readFileSync(resolvePath(__dirname, "../../deploy/server.config.json"), "utf8")) as {
    maxSimultaneousConnections: number
    maxJoinAttempts: { count: number, duration: number }
};

interface TestServer {
    readonly apiUrl: string
    readonly wsUrl: string
    readonly port: number
    readonly dir: string
    readonly configPath: string
    readonly matchLog: string
    /** Process id of the primary */
    readonly pid: number
    output(): string
    /** Process ids of the primary's game processes running now */
    workerPids(): number[]
    stop(): Promise<void>
}

const running: TestServer[] = [];

async function startServer(name: string, port: number, config: Record<string, unknown>, env: Record<string, string> = {}): Promise<TestServer> {
    const dir = mkdtempSync(join(tmpdir(), `wiringtest-${name}-`));
    const configPath = join(dir, "config.json");
    const matchLog = join(dir, "matches.jsonl");
    writeFileSync(configPath, JSON.stringify({
        $schema: "config.schema.json",
        hostname: "127.0.0.1",
        port,
        // A tiny empty map: the match never starts (no gas, no winner) while the test runs
        map: "singleGun:ak47",
        teamMode: "solo",
        spawn: { mode: "default" },
        minTeamsToStart: 99,
        maxPlayersPerGame: 80,
        maxGames: 3,
        region: { id: "test", name: "Test region" },
        clientBuild: { file: join(dir, "no-build.json") },
        ipHeader: "X-Real-IP",
        parties: { teamMode: "squad", maxSize: 4 },
        matchLog,
        ...config
    }));

    // Everything a deployment might have set is cleared, so each server gets only what it is given
    const baseEnv: Record<string, string | undefined> = { ...process.env };
    for (const key of ["ANALYTICS_DB", "STATS_SECRET", "LOG_RETENTION_DAYS", "ALLOWED_ORIGINS", "CLIENT_BUILD_ID"]) delete baseEnv[key];

    let output = "";
    const child = Bun.spawn(["bun", "src/server.ts"], {
        cwd: serverDir,
        env: { ...baseEnv, NODE_ENV: "production", SERVER_CONFIG: configPath, IDENTITY_SECRET: "wiring-test-secret", ...env },
        stdout: "pipe",
        stderr: "pipe"
    });

    const drain = async(stream: ReadableStream<Uint8Array>): Promise<void> => {
        const decoder = new TextDecoder();
        for await (const chunk of stream) output += decoder.decode(chunk);
    };
    void drain(child.stdout);
    void drain(child.stderr);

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
        wsUrl: `ws://127.0.0.1:${port}`,
        port,
        dir,
        configPath,
        matchLog,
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
        async stop() {
            child.kill("SIGTERM");
            await child.exited;
        }
    };
    running.push(server);
    return server;
}

/** Match log lines, from the dated files next to the configured path */
function matchLogLines(server: TestServer): Record<string, unknown>[] {
    const folder = dirname(server.matchLog);
    const prefix = `${basename(server.matchLog, ".jsonl")}-`;
    if (!existsSync(folder)) return [];
    return readdirSync(folder)
        .filter(file => file.startsWith(prefix) && file.endsWith(".jsonl"))
        .sort()
        .flatMap(file => readFileSync(join(folder, file), "utf8").split("\n"))
        .filter(line => line !== "")
        .map(line => JSON.parse(line) as Record<string, unknown>);
}

// ------------------------------------------------------------------ clients

/**
 * Who a request comes from: a number is a documentation address (RFC 5737,
 * 203.0.113.n), a string is sent as it is (IPv6 documentation addresses,
 * 2001:db8::/32), and null sends no X-Real-IP header at all.
 */
type Client = number | string | null;
const address = (n: Client): string => typeof n === "number" ? `203.0.113.${n}` : n ?? "";
const from = (n: Client): Record<string, string> => n === null ? {} : { "X-Real-IP": address(n) };
/** Whether a text contains any client address the test used */
const hasClientAddress = (text: string): boolean => text.includes("203.0.113.") || /2001:db8/i.test(text);

async function newToken(server: TestServer, client: number): Promise<string> {
    const answer = await (await fetch(`${server.apiUrl}/api/identity`, { method: "POST", headers: from(client) })).json() as { playerToken: string };
    return answer.playerToken;
}

async function getGame(server: TestServer, client: number, teamID?: string): Promise<{ success?: boolean, address?: string, reason?: string }> {
    const query = new URLSearchParams({ protocol: String(GameConstants.protocolVersion), build: "wiretest", platform: "web-desktop" });
    if (teamID !== undefined) query.set("teamID", teamID);
    return await (await fetch(`${server.apiUrl}/api/getGame?${query.toString()}`, { headers: from(client) })).json() as { success?: boolean, address?: string };
}

const skin = Skins.fromString(GameConstants.player.defaultSkin);

function joinBytes(options: { name: string, playerToken?: string, platform?: Platform, isMobile?: boolean }): ArrayBuffer {
    const stream = new PacketStream(new ArrayBuffer(512));
    stream.serialize(JoinPacket.create({
        platform: options.platform ?? Platform.WebDesktop,
        buildId: "wiretest",
        playerToken: options.playerToken,
        isMobile: options.isMobile ?? false,
        name: options.name,
        skin,
        emotes: [undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]
    }) as PacketDataIn);
    return stream.getBuffer();
}

const idleInput = (): InputData => InputPacket.create({
    movement: { up: false, down: false, left: false, right: false },
    attacking: false,
    turning: false,
    isMobile: false,
    actions: [],
    pingSeq: 0
}) as InputData;

/** One input packet as a frame, or `count` of them packed into one frame */
function inputFrame(count = 1): ArrayBuffer {
    const stream = new PacketStream(new ArrayBuffer(1024));
    for (let i = 0; i < count; i++) stream.serialize(idleInput() as PacketDataIn);
    return stream.getBuffer();
}

interface GameClient {
    readonly socket: WebSocket
    readonly opened: Promise<void>
    readonly closed: Promise<{ code: number, reason: string }>
    isClosed: boolean
    joined: boolean
    updates: number
    /** Names of other players, as the game sent them */
    readonly names: Map<number, string>
    /** Called for every update the game sends */
    onUpdate?: () => void
    send(data: ArrayBuffer | Uint8Array): void
    leave(): Promise<void>
}

/**
 * Opens /play from a client address, sending a join packet when `join` is given.
 * A party member sends the party's code and the key its lobby gave it.
 */
function play(gameAddress: string, client: Client, join?: Parameters<typeof joinBytes>[0], teamID?: string, key?: string): GameClient {
    const params = new URLSearchParams();
    if (teamID !== undefined) params.set("teamID", teamID);
    if (key !== undefined) params.set("key", key);
    const query = params.size === 0 ? "" : `?${params.toString()}`;
    const socket = new WebSocket(`${gameAddress}/play${query}`, { headers: from(client) });
    socket.binaryType = "arraybuffer";

    const gameClient: GameClient = {
        socket,
        opened: new Promise((resolve, reject) => {
            socket.once("open", () => resolve());
            socket.once("error", reject);
        }),
        closed: new Promise(resolve => {
            socket.once("close", (code, reason) => {
                gameClient.isClosed = true;
                resolve({ code, reason: reason.toString() });
            });
        }),
        isClosed: false,
        joined: false,
        updates: 0,
        names: new Map(),
        send(data) {
            try {
                socket.send(data);
            } catch { /* closed meanwhile */ }
        },
        async leave() {
            socket.close();
            await gameClient.closed;
        }
    };
    gameClient.opened.catch(() => { /* checked where it matters */ });
    socket.on("error", () => { /* reported through `opened` */ });
    socket.on("open", () => {
        if (join) socket.send(joinBytes(join));
    });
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
            if (packet.type === PacketType.Joined) gameClient.joined = true;
            if (packet.type === PacketType.Update) {
                gameClient.updates++;
                gameClient.onUpdate?.();
                for (const player of (packet as { newPlayers?: ReadonlyArray<{ id: number, name: string }> }).newPlayers ?? []) {
                    gameClient.names.set(player.id, player.name);
                }
            }
        }
    });
    return gameClient;
}

/**
 * Sends a real WebSocket upgrade request for /play from a client address and
 * returns the HTTP status of the answer (101 when accepted), read from the raw
 * response; an accepted socket is dropped at once.
 */
function upgradeStatus(gameAddress: string, client: Client): Promise<number> {
    const { hostname, port } = new URL(gameAddress.replace(/^ws/, "http"));
    let done: (status: number) => void = () => { /* replaced below */ };
    const status = new Promise<number>(resolve => { done = resolve; });
    {
        let answered = false;
        const answer = (code: number): void => {
            if (answered) return;
            answered = true;
            done(code);
        };
        const socket = connectTcp(Number(port), hostname, () => {
            const lines = [
                "GET /play HTTP/1.1",
                `Host: ${hostname}:${port}`,
                "Upgrade: websocket",
                "Connection: Upgrade",
                "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
                "Sec-WebSocket-Version: 13",
                ...client === null ? [] : [`X-Real-IP: ${address(client)}`]
            ];
            socket.write(`${lines.join("\r\n")}\r\n\r\n`);
        });
        let text = "";
        socket.on("data", chunk => {
            text += chunk.toString();
            const match = /^HTTP\/1\.1 (\d{3})/.exec(text);
            if (match) {
                socket.destroy();
                answer(Number(match[1]));
            }
        });
        socket.on("error", () => answer(-1));
        setTimeout(() => {
            socket.destroy();
            answer(-1);
        }, 3000);
    }
    return status;
}

async function joinedPlayer(gameAddress: string, client: number, join: Parameters<typeof joinBytes>[0], teamID?: string, key?: string): Promise<GameClient> {
    const player = play(gameAddress, client, join, teamID, key);
    await until(() => player.updates > 0 || player.isClosed, 8000);
    return player;
}

// ------------------------------------------------------------------- lobby

interface LobbyMessage { type: number, [key: string]: unknown }

interface LobbyClient {
    readonly socket: WebSocket
    readonly messages: LobbyMessage[]
    readonly opened: Promise<void>
    send(message: unknown): void
    count(type: CustomTeamMessages): number
    last(type: CustomTeamMessages): LobbyMessage | undefined
}

function openLobby(server: TestServer, client: number, query: Record<string, string>): LobbyClient {
    const socket = new WebSocket(`${server.wsUrl}/team?${new URLSearchParams(query).toString()}`, { headers: from(client) });
    const messages: LobbyMessage[] = [];
    const lobby: LobbyClient = {
        socket,
        messages,
        opened: new Promise((resolve, reject) => {
            socket.once("open", () => resolve());
            socket.once("error", reject);
        }),
        send: message => socket.send(JSON.stringify(message)),
        count: type => messages.filter(m => m.type === type).length,
        last: type => messages.filter(m => m.type === type).at(-1)
    };
    lobby.opened.catch(() => { /* checked where it matters */ });
    socket.on("error", () => { /* reported through `opened` */ });
    socket.on("message", (data: Buffer) => {
        try {
            messages.push(JSON.parse(data.toString()) as LobbyMessage);
        } catch { /* not ours */ }
    });
    return lobby;
}

async function lobbyJoined(lobby: LobbyClient): Promise<boolean> {
    await lobby.opened.catch(() => undefined);
    return await until(() => lobby.count(CustomTeamMessages.Join) > 0);
}

// ------------------------------------------------------------------ stats

const statsSecret = "wiring-stats-secret-long-enough";
const basic = (password: string, user = "operator"): Record<string, string> =>
    ({ Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}` });

interface Figures {
    players: number
    sessions: number
    matchesStarted: number
    matchesFinished: number
    partyMatches: number
    newPlayers: number
    returned?: number
    returnRate?: number
}
interface DayFigures extends Figures {
    day: string
    invitesCreated: number
    invitesJoined: number
    platforms: Record<string, Figures>
}
interface StatsReport {
    days: number
    inMemory: boolean
    perDay: DayFigures[]
    totals: Figures & { invitesCreated: number, invitesJoined: number }
}

async function statsJson(server: TestServer, query = "", client = 90): Promise<StatsReport> {
    const response = await fetch(`${server.apiUrl}/api/stats.json${query}`, { headers: { ...basic(statsSecret), ...from(client) } });
    return await response.json() as StatsReport;
}

const today = (): string => new Date().toISOString().slice(0, 10);

/** Events as stored, read from the database file (the server flushes before every stats answer) */
function storedEvents(dbPath: string): Array<{ kind: string, pid: string | null, platform: string, data: Record<string, unknown> }> {
    const db = new Database(dbPath, { readonly: true });
    try {
        return (db.query("SELECT kind, pid, platform, data FROM events ORDER BY at").all() as Array<{ kind: string, pid: string | null, platform: string, data: string }>)
            .map(row => ({ ...row, data: JSON.parse(row.data || "{}") as Record<string, unknown> }));
    } finally {
        db.close();
    }
}

/** Waits until the stored events (polled every 250 ms) satisfy `condition` */
async function untilStored(dbPath: string, condition: (events: ReturnType<typeof storedEvents>) => boolean, timeout = 20000): Promise<boolean> {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (existsSync(dbPath) && condition(storedEvents(dbPath))) return true;
        await sleep(250);
    }
    return existsSync(dbPath) && condition(storedEvents(dbPath));
}

// -------------------------------------------------------------------- tests

async function analyticsOn(): Promise<void> {
    console.log("Analytics on: a session, a match, the stats report");
    const dbPath = join(mkdtempSync(join(tmpdir(), "wiringtest-db-")), "analytics.db");
    const server = await startServer("on", 18500, {}, { ANALYTICS_DB: dbPath, STATS_SECRET: statsSecret });
    try {
        const token = await newToken(server, 1);
        const pid = token.split(".")[1];

        const session = await fetch(`${server.apiUrl}/api/session`, {
            method: "POST",
            headers: { ...from(1), "Content-Type": "application/json" },
            body: JSON.stringify({ token, platform: "web-mobile", build: "wiretest" })
        });
        const sessionAnswer = await session.json() as Record<string, unknown>;
        check("POST /api/session answers { success: true }", session.status === 200 && sessionAnswer.success === true, JSON.stringify(sessionAnswer));

        const game = await getGame(server, 1);
        const player = await joinedPlayer(game.address ?? "", 1, { name: "mobile", playerToken: token, platform: Platform.WebMobile, isMobile: true });
        check("a real client joins a match", player.joined && player.updates > 0);
        await player.leave();
        await until(() => matchLogLines(server).some(line => line.playerId === pid), 3000);
        // The result of a player who left is held for a few seconds, in case they come back
        await untilStored(dbPath, events => events.some(event => event.kind === "match_end" && event.pid === pid));

        const report = await statsJson(server, "?days=1");
        const day = report.perDay[0];
        check("the report has one player, one session, one match started and one finished",
            day?.day === today() && day.players === 1 && day.sessions === 1 && day.matchesStarted === 1 && day.matchesFinished === 1,
            JSON.stringify(day));
        check("they are counted under the right platform (web-mobile)",
            day?.platforms["web-mobile"]?.players === 1 && day.platforms["web-mobile"].sessions === 1
            && day.platforms["web-mobile"].matchesStarted === 1 && day.platforms["web-mobile"].matchesFinished === 1,
            JSON.stringify(day?.platforms));
        check("the report says the store is a file, not memory", report.inMemory === false, String(report.inMemory));

        // A player whose connection drops comes back into the same match with the
        // same token; their result is checked further down, once it is settled
        const rejoinToken = await newToken(server, 11);
        const rejoinId = rejoinToken.split(".")[1];
        const firstTry = await joinedPlayer(game.address ?? "", 11, { name: "rejoiner", playerToken: rejoinToken });
        await sleep(500);
        await firstTry.leave();
        await sleep(500);
        const secondTry = await joinedPlayer(game.address ?? "", 11, { name: "rejoiner", playerToken: rejoinToken });
        const rejoined = firstTry.joined && secondTry.joined;
        await sleep(500);
        await secondTry.leave();

        const events = storedEvents(dbPath);
        const matchStart = events.find(event => event.kind === "match_start" && event.pid === pid);
        const matchEnd = events.find(event => event.kind === "match_end" && event.pid === pid);
        const sessionStart = events.find(event => event.kind === "session_start");
        check("session_start carries the verified id, platform and build",
            sessionStart?.pid === pid && sessionStart.platform === "web-mobile" && sessionStart.data.build === "wiretest",
            JSON.stringify(sessionStart));
        check("match_start and match_end carry the same match id, and the match is not a party match",
            typeof matchStart?.data.matchId === "string" && matchStart.data.matchId === matchEnd?.data.matchId
            && matchStart.data.party !== true && matchEnd.data.party !== true,
            JSON.stringify([matchStart, matchEnd]));
        check("match_end carries rank, participants, seconds and the outcome",
            matchEnd !== undefined && matchEnd.data.rank === 1 && matchEnd.data.participants === 1
            && typeof matchEnd.data.duration === "number" && matchEnd.data.won === false,
            JSON.stringify(matchEnd));

        console.log("\nMatch log");
        const line = matchLogLines(server).find(entry => entry.playerId === pid);
        check("the match log line has the match id and the party flag",
            line !== undefined && line.matchId === matchStart?.data.matchId && /^[A-Za-z0-9_-]{12}$/.test(String(line.matchId)) && line.party === false,
            JSON.stringify(line));

        console.log("\nNames");
        const markup = await joinedPlayer(game.address ?? "", 2, { name: "Tom & <Jerry\"" });
        const slur = await joinedPlayer(game.address ?? "", 3, { name: "ret4rd" });
        const starred = await joinedPlayer(game.address ?? "", 10, { name: "n*gger" });
        const watcher = await joinedPlayer(game.address ?? "", 4, { name: "watcher" });
        await until(() => watcher.names.size >= 4, 3000);
        const seen = [...watcher.names.values()];
        check("a name with markup arrives at another player without it",
            seen.includes("Tom Jerry") && !seen.some(name => /[<>&"]/.test(name)), JSON.stringify(seen));
        check("a name with a slur arrives at another player as the default name",
            !seen.some(name => /ret/i.test(name)) && seen.filter(name => name === GameConstants.player.defaultName).length >= 1, JSON.stringify(seen));
        check("a slur with a symbol for a letter (n*gger) arrives at another player as the default name",
            !seen.some(name => /gg/i.test(name)) && seen.filter(name => name === GameConstants.player.defaultName).length >= 2, JSON.stringify(seen));
        await Promise.all([markup.leave(), slur.leave(), starred.leave(), watcher.leave()]);

        const lobbyMarkup = openLobby(server, 5, { name: "<img src=x>a&b" });
        await lobbyJoined(lobbyMarkup);
        const code = String(lobbyMarkup.last(CustomTeamMessages.Join)?.teamID);
        const lobbySlur = openLobby(server, 6, { name: "ret4rd", teamID: code });
        await lobbyJoined(lobbySlur);
        await until(() => (lobbyMarkup.last(CustomTeamMessages.Update)?.players as unknown[] | undefined)?.length === 2);
        const lobbyNames = ((lobbyMarkup.last(CustomTeamMessages.Update)?.players ?? []) as Array<{ name: string }>).map(p => p.name);
        check("in a lobby, markup and slurs never reach the other member",
            lobbyNames.length === 2 && lobbyNames.includes("ab") && lobbyNames.includes(GameConstants.player.defaultName)
            && !lobbyNames.some(name => /[<>&]|ret/i.test(name)),
            JSON.stringify(lobbyNames));
        lobbyMarkup.socket.close();
        lobbySlur.socket.close();

        console.log("\nParty: invites and a party match");
        const leaderToken = await newToken(server, 7);
        const memberToken = await newToken(server, 8);
        const leaderId = leaderToken.split(".")[1];
        const memberId = memberToken.split(".")[1];
        const leader = openLobby(server, 7, { name: "leader", token: leaderToken });
        await lobbyJoined(leader);
        const partyCode = String(leader.last(CustomTeamMessages.Join)?.teamID);
        const member = openLobby(server, 8, { name: "member", token: memberToken, teamID: partyCode });
        await lobbyJoined(member);

        leader.send({ type: CustomTeamMessages.Start });
        const started = await until(() => leader.count(CustomTeamMessages.Started) > 0 && member.count(CustomTeamMessages.Started) > 0, 20000);
        const partyGame = await getGame(server, 7, partyCode);
        const keyOf = (lobby: typeof leader): string | undefined => {
            const key = lobby.last(CustomTeamMessages.Started)?.key;
            return typeof key === "string" ? key : undefined;
        };
        const leaderPlays = await joinedPlayer(partyGame.address ?? "", 7, { name: "leader", playerToken: leaderToken }, partyCode, keyOf(leader));
        const memberPlays = await joinedPlayer(partyGame.address ?? "", 8, { name: "member", playerToken: memberToken }, partyCode, keyOf(member));
        check("the party starts and both members join its game", started && leaderPlays.joined && memberPlays.joined,
            `started ${started}, ${JSON.stringify(partyGame)}, joined ${leaderPlays.joined}/${memberPlays.joined}`);
        await Promise.all([leaderPlays.leave(), memberPlays.leave()]);
        await until(() => matchLogLines(server).filter(entry => entry.party === true).length >= 2, 3000);
        await untilStored(dbPath, events => events.filter(event => event.kind === "match_end" && event.data.party === true).length >= 2);

        const after = await statsJson(server, "?days=1");
        const partyEvents = storedEvents(dbPath);
        check("creating a lobby with a token records invite_created with that id",
            partyEvents.some(event => event.kind === "invite_created" && event.pid === leaderId), JSON.stringify(partyEvents.filter(e => e.kind.startsWith("invite"))));
        check("joining by the code records invite_joined with the member's id",
            partyEvents.some(event => event.kind === "invite_joined" && event.pid === memberId), JSON.stringify(partyEvents.filter(e => e.kind.startsWith("invite"))));
        check("an invite without a token is recorded without an id (the earlier lobby)",
            partyEvents.some(event => event.kind === "invite_created" && event.pid === null)
            && partyEvents.some(event => event.kind === "invite_joined" && event.pid === null));
        const partyStarts = partyEvents.filter(event => event.kind === "match_start" && event.data.party === true);
        check("the match the party plays is marked as a party match for both members",
            partyStarts.length === 2 && partyStarts.some(e => e.pid === leaderId) && partyStarts.some(e => e.pid === memberId)
            && partyEvents.filter(event => event.kind === "match_end" && event.data.party === true).length === 2,
            JSON.stringify(partyStarts));
        check("the report counts the invites and the party matches",
            after.perDay[0]?.invitesCreated === 2 && after.perDay[0].invitesJoined === 2 && after.perDay[0].partyMatches === 2,
            JSON.stringify(after.perDay[0]));
        const partyLines = matchLogLines(server).filter(entry => entry.party === true);
        check("the match log marks the party and never writes its code",
            partyLines.length === 2 && !JSON.stringify(matchLogLines(server)).includes(partyCode), JSON.stringify(partyLines));
        leader.socket.close();
        member.socket.close();

        // A page that reloads comes back to its own lobby with rejoin=1: that is
        // the same member, not one more invite joined
        const invitesJoined = async(): Promise<number> => (await statsJson(server, "?days=1")).perDay[0]?.invitesJoined ?? -1;
        const host = openLobby(server, 12, { name: "host" });
        await lobbyJoined(host);
        const hostCode = String(host.last(CustomTeamMessages.Join)?.teamID);
        const beforeGuest = await invitesJoined();
        const guest = openLobby(server, 13, { name: "guest", teamID: hostCode });
        await lobbyJoined(guest);
        const afterGuest = await invitesJoined();
        guest.socket.close();
        await until(() => (host.last(CustomTeamMessages.Update)?.players as unknown[] | undefined)?.length === 1);
        const reloaded = openLobby(server, 13, { name: "guest", teamID: hostCode, rejoin: "1" });
        const reloadedIn = await lobbyJoined(reloaded);
        const afterRejoin = await invitesJoined();
        check("a member who joins by the code counts as an invite joined; the same page rejoining with rejoin=1 does not",
            afterGuest === beforeGuest + 1 && reloadedIn && afterRejoin === afterGuest,
            `before ${beforeGuest}, after the join ${afterGuest}, rejoined ${reloadedIn}, after the rejoin ${afterRejoin}`);
        host.socket.close();
        reloaded.socket.close();

        console.log("\nThe stats route");
        const noCredentials = await fetch(`${server.apiUrl}/api/stats`, { headers: from(9) });
        check("401 without credentials, asking for Basic authentication",
            noCredentials.status === 401 && (noCredentials.headers.get("www-authenticate") ?? "").startsWith("Basic "), String(noCredentials.status));
        const wrong = await fetch(`${server.apiUrl}/api/stats`, { headers: { ...basic("not-the-secret"), ...from(9) } });
        check("401 with a wrong password", wrong.status === 401, String(wrong.status));
        const noPassword = await fetch(`${server.apiUrl}/api/stats`, { headers: { Authorization: `Basic ${Buffer.from(statsSecret).toString("base64")}`, ...from(9) } });
        check("401 when the secret is sent as the user name without a password", noPassword.status === 401, String(noPassword.status));
        const page = await fetch(`${server.apiUrl}/api/stats`, { headers: { ...basic(statsSecret), ...from(9) } });
        const html = await page.text();
        check("200 with the right password, an HTML page", page.status === 200 && (page.headers.get("content-type") ?? "").startsWith("text/html") && html.includes("<table"),
            `${page.status} ${page.headers.get("content-type")}`);
        const json = await fetch(`${server.apiUrl}/api/stats.json`, { headers: { ...basic(statsSecret), ...from(9) } });
        const jsonReport = await json.json() as StatsReport;
        check("the JSON variant answers the same report, 14 days by default",
            json.status === 200 && (json.headers.get("content-type") ?? "").startsWith("application/json") && jsonReport.days === 14 && Array.isArray(jsonReport.perDay),
            `${json.status} days ${jsonReport.days}`);
        const clamped = [await statsJson(server, "?days=500"), await statsJson(server, "?days=0"), await statsJson(server, "?days=-3"), await statsJson(server, "?days=abc"), await statsJson(server, "?days=7")];
        check("days out of range is clamped to 1..90, nonsense means 14",
            clamped.map(r => r.days).join(",") === "90,1,1,14,7", clamped.map(r => r.days).join(","));
        const headersOk = (response: Response): boolean =>
            response.headers.get("cache-control") === "no-store"
            && (response.headers.get("x-robots-tag") ?? "").includes("noindex")
            && (response.headers.get("content-security-policy") ?? "").startsWith("default-src 'none'")
            && response.headers.get("referrer-policy") === "no-referrer"
            && response.headers.get("access-control-allow-origin") === null;
        check("the page, the JSON and the refusals forbid caching, indexing and anything external, with no CORS header",
            headersOk(page) && headersOk(json) && headersOk(wrong),
            JSON.stringify(Object.fromEntries(page.headers.entries())));
        check("the page refers to nothing external (no URL, no script, no image, no link)",
            !/https?:|\/\/|<script|<img|<link|<iframe|src=|url\(/i.test(html), html.match(/https?:[^"' ]*|\/\/[^"' ]*|<script|src=/i)?.[0] ?? "");
        const post = await fetch(`${server.apiUrl}/api/stats`, { method: "POST", headers: { ...basic(statsSecret), ...from(9) } });
        check("only GET is answered", post.status === 405, String(post.status));

        console.log("\nA match left and joined again");
        const settled = await untilStored(dbPath, events => events.some(event => event.kind === "match_end" && event.pid === rejoinId));
        const rejoinEvents = storedEvents(dbPath).filter(event => event.pid === rejoinId && event.kind.startsWith("match_"));
        check("a player who drops and comes back into the same match counts as one match started and one finished",
            rejoined && settled
            && rejoinEvents.filter(event => event.kind === "match_start").length === 1
            && rejoinEvents.filter(event => event.kind === "match_end").length === 1,
            JSON.stringify(rejoinEvents.map(event => [event.kind, event.data.matchId, event.data.rank, event.data.duration])));

        console.log("\nPassword guesses from many addresses");
        // Every guess from its own address: no address reaches its own limit
        const guesses: number[] = [];
        for (let i = 0; i < 120; i++) {
            guesses.push((await fetch(`${server.apiUrl}/api/stats`, { headers: { ...basic(`guess-${i}`), ...from(`2001:db8:${(0x100 + i).toString(16)}::1`) } })).status);
        }
        const refusedGuesses = guesses.filter(status => status === 429).length;
        check("wrong passwords from ever new addresses are cut off by a limit over all addresses",
            refusedGuesses > 0 && guesses.filter(status => status === 401).length <= 100,
            `${guesses.filter(status => status === 401).length} answered 401, ${refusedGuesses} refused`);
        // One address keeps guessing while the limit over all addresses is spent:
        // the operator, with the right password, still gets in every time
        const attacker = "2001:db8:dead::1";
        const attackerAnswers: number[] = [];
        const operatorAnswers: number[] = [];
        for (let i = 0; i < 15; i++) {
            attackerAnswers.push((await fetch(`${server.apiUrl}/api/stats`, { headers: { ...basic(`guess-again-${i}`), ...from(attacker) } })).status);
            operatorAnswers.push((await fetch(`${server.apiUrl}/api/stats.json?days=1`, { headers: { ...basic(statsSecret), ...from(9) } })).status);
        }
        check("while guesses keep the limit over all addresses spent, the right password is still answered 200",
            operatorAnswers.every(status => status === 200) && attackerAnswers.every(status => status === 429),
            `operator ${operatorAnswers.join(",")}; guesser ${attackerAnswers.join(",")}`);
        const attackerRight = await fetch(`${server.apiUrl}/api/stats.json?days=1`, { headers: { ...basic(statsSecret), ...from(attacker) } });
        check("refused guesses count against their own address, which then gets nothing for a while",
            attackerRight.status === 429, String(attackerRight.status));

        console.log("\nLobbies opened and closed in a loop");
        // Every new lobby is an invite created: past a budget over all addresses
        // (a burst of 300) the events are no longer recorded
        for (let i = 0; i < 330; i++) {
            const churn = openLobby(server, 100 + (i % 50), { name: "churn" });
            await lobbyJoined(churn);
            churn.socket.close();
        }
        await sleep(1500);
        const invitesStored = storedEvents(dbPath).filter(event => event.kind === "invite_created").length;
        check("330 lobbies opened and closed: at most about 300 invite events are recorded, and the server says why",
            invitesStored >= 290 && invitesStored <= 305 && server.output().includes("more invite events than the budget allows"),
            `${invitesStored} invite_created rows`);

        console.log("\nA restart during a match");
        const stayerToken = await newToken(server, 12);
        const stayerId = stayerToken.split(".")[1];
        const stayer = await joinedPlayer(game.address ?? "", 12, { name: "stayer", playerToken: stayerToken });
        await sleep(500);

        await server.stop();
        const afterStop = storedEvents(dbPath).filter(event => event.pid === stayerId);
        check("a server shut down during a match records the end of it for every player in it",
            stayer.joined && afterStop.some(event => event.kind === "match_start")
            && afterStop.filter(event => event.kind === "match_end").length === 1,
            JSON.stringify(afterStop.map(event => event.kind)));
        check("and writes their match log line", matchLogLines(server).some(line => line.playerId === stayerId));

        console.log("\nThe next day");
        // The module's clock cannot be moved, so the same player's session and
        // match go in with yesterday's time, through the module's own API
        process.env.SERVER_CONFIG = server.configPath;
        const { Analytics } = await import("../../server/src/analytics");
        Analytics.open(dbPath);
        const yesterday = Date.now() - 86_400_000;
        Analytics.record({ kind: "session_start", pid, platform: "web-mobile", build: "wiretest" }, yesterday);
        Analytics.record({ kind: "match_start", pid, matchId: "yesterdaymatch", platform: "web-mobile" }, yesterday + 1000);
        Analytics.record({ kind: "match_end", pid, matchId: "yesterdaymatch", platform: "web-mobile", rank: 1, participants: 1, duration: 10, won: false }, yesterday + 11000);
        const twoDays = Analytics.stats(2);
        Analytics.close();
        const first = twoDays.perDay[1];
        check("a player seen yesterday and again today gives a day-1 return of 100%",
            first?.newPlayers === 1 && first.returned === 1 && first.returnRate === 1 && first.platforms["web-mobile"]?.returnRate === 1,
            JSON.stringify(first));

        console.log("\nAddresses");
        const output = server.output();
        check("no log line the server printed contains a client's address", !hasClientAddress(output),
            output.split("\n").filter(hasClientAddress).slice(0, 3).join(" | "));
        check("no match log line contains a client's address", !hasClientAddress(JSON.stringify(matchLogLines(server))));
    } finally {
        await server.stop();
    }
}

async function signals(): Promise<void> {
    console.log("\nA stop signal sent to the game processes as well as the primary");
    for (const [signal, client] of [["SIGTERM", 60], ["SIGINT", 61]] as const) {
        const dbPath = join(mkdtempSync(join(tmpdir(), "wiringtest-db-")), "analytics.db");
        // A stats secret too short to be safe: the stats page stays off, with a warning
        const server = await startServer(`signal-${signal}`, 18530, { maxGames: 1 }, { ANALYTICS_DB: dbPath, STATS_SECRET: "only-19-characters!" });
        try {
            if (signal === "SIGTERM") {
                const stats = await fetch(`${server.apiUrl}/api/stats`, { headers: { ...basic("only-19-characters!"), ...from(client) } });
                check("a STATS_SECRET shorter than 20 characters leaves the stats page off (404), with a warning",
                    stats.status === 404 && /\[WARNING\].*Stats page: off, because STATS_SECRET is shorter than 20 characters/.test(server.output()),
                    `${stats.status} ${server.output().split("\n").filter(line => line.includes("Stats page")).join(" | ")}`);
            }
            const token = await newToken(server, client);
            const pid = token.split(".")[1];
            const game = await getGame(server, client);
            const player = await joinedPlayer(game.address ?? "", client, { name: "signalled", playerToken: token });
            await sleep(500);
            const workers = server.workerPids();
            // As systemd stops a unit (every process of it) and Ctrl+C a terminal's process group
            for (const target of [server.pid, ...workers]) process.kill(target, signal);
            const exited = await Promise.race([server.stop().then(() => true), sleep(10000).then(() => false)]);
            const events = existsSync(dbPath) ? storedEvents(dbPath).filter(event => event.pid === pid) : [];
            check(`${signal} to the primary and its game process together: the match still ends with a result for the player in it`,
                player.joined && exited && events.some(event => event.kind === "match_start")
                && events.filter(event => event.kind === "match_end").length === 1
                && matchLogLines(server).some(line => line.playerId === pid),
                `exited ${exited}, events ${JSON.stringify(events.map(event => event.kind))}, log lines ${matchLogLines(server).length}`);
            check(`${signal}: no game process is left running and none died early`,
                workers.length === 1 && await until(() => workers.every(w => !processAlive(w)), 3000)
                && !/worker exited \(SIG/.test(server.output()),
                server.output().split("\n").filter(line => line.includes("worker exited")).join(" | "));
        } finally {
            await server.stop();
        }
    }
}

function processAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

async function analyticsOff(): Promise<void> {
    console.log("\nAnalytics off (no ANALYTICS_DB), stats secret set");
    const server = await startServer("off", 18520, { maxGames: 2 }, { STATS_SECRET: statsSecret });
    try {
        const token = await newToken(server, 30);
        const session = await fetch(`${server.apiUrl}/api/session`, {
            method: "POST",
            headers: from(30),
            body: JSON.stringify({ token, platform: "web-desktop" })
        });
        check("the session route still answers success", session.status === 200 && (await session.json() as { success?: boolean }).success === true);
        const game = await getGame(server, 30);
        const player = await joinedPlayer(game.address ?? "", 30, { name: "offline", playerToken: token });
        await player.leave();
        const lobby = openLobby(server, 30, { name: "host", token });
        await lobbyJoined(lobby);
        lobby.socket.close();
        await sleep(1500);

        const report = await statsJson(server, "?days=1", 30);
        const { totals } = report;
        check("nothing is recorded: no session, match, invite or player",
            report.perDay.length === 0 && totals.sessions === 0 && totals.matchesStarted === 0 && totals.matchesFinished === 0
            && totals.invitesCreated === 0 && totals.invitesJoined === 0 && totals.players === 0,
            JSON.stringify(report));
        check("no database file is written", !readdirSync(server.dir).some(file => /\.db|sqlite/i.test(file)), readdirSync(server.dir).join(","));
        check("the server says analytics are off", server.output().includes("Analytics: off"));
        check("no log line contains a client's address", !server.output().includes("203.0.113."));
    } finally {
        await server.stop();
    }
}

async function limits(): Promise<void> {
    console.log("\nLimits: stats page without a secret, the session route, the game socket, per address");
    const sockets = deployConfig.maxSimultaneousConnections;
    const joins = deployConfig.maxJoinAttempts.count;
    // Enough for a school, a cafe or a LAN behind one IPv4 address to fill a good part of a match
    check("deploy/server.config.json allows 32 sockets and 60 joins a minute per address",
        sockets === 32 && joins === 60 && deployConfig.maxJoinAttempts.duration === 60000, JSON.stringify(deployConfig));

    // The deployed counts; the join window is made long so that the fixed
    // window cannot reset in the middle of the check
    const server = await startServer("limits", 18510, {
        maxGames: 2,
        maxSimultaneousConnections: sockets,
        maxJoinAttempts: { count: joins, duration: 600000 }
    });
    try {
        const stats = await fetch(`${server.apiUrl}/api/stats`, { headers: { ...basic(statsSecret), ...from(40) } });
        const statsJsonAnswer = await fetch(`${server.apiUrl}/api/stats.json`, { headers: from(40) });
        check("the stats page is 404 when STATS_SECRET is not set", stats.status === 404 && statsJsonAnswer.status === 404, `${stats.status} ${statsJsonAnswer.status}`);

        const post = (body: string, client: Client): Promise<Response> =>
            fetch(`${server.apiUrl}/api/session`, { method: "POST", headers: from(client), body });
        const badPlatform = await post(JSON.stringify({ platform: "toaster" }), 41);
        const badBuild = await post(JSON.stringify({ platform: "web-desktop", build: "has spaces" }), 41);
        const badInvited = await post(JSON.stringify({ platform: "web-desktop", invited: "yes" }), 41);
        const notJson = await post("platform=web-desktop", 41);
        const tooLarge = await post(JSON.stringify({ platform: "web-desktop", build: "x".repeat(4000) }), 41);
        const badToken = await post(JSON.stringify({ platform: "web-desktop", token: "forged.token.here", invited: true }), 41);
        const getSession = await fetch(`${server.apiUrl}/api/session`, { headers: from(41) });
        check("the session route refuses bad fields (400), a large body (413) and GET (405)",
            badPlatform.status === 400 && badBuild.status === 400 && badInvited.status === 400 && notJson.status === 400
            && tooLarge.status === 413 && getSession.status === 405,
            [badPlatform, badBuild, badInvited, notJson, tooLarge, getSession].map(r => r.status).join(","));
        check("a forged token is no reason to refuse a session", badToken.status === 200, String(badToken.status));

        let accepted = 0;
        for (let i = 0; i < 30; i++) {
            if ((await post(JSON.stringify({ platform: "web-desktop" }), 42)).status === 200) accepted++;
        }
        const thirtyFirst = await post(JSON.stringify({ platform: "web-desktop" }), 42);
        check("30 sessions a minute from one address are accepted, the 31st is refused (429)",
            accepted === 30 && thirtyFirst.status === 429, `${accepted} accepted, then ${thirtyFirst.status}`);

        // Page loads from ever new addresses (each its own IPv6 /64): no address
        // reaches its own limit, so only a limit over all addresses holds them
        const sessionStatuses: number[] = [];
        const sessionsFrom = Date.now();
        for (let i = 0; i < 1300; i++) {
            sessionStatuses.push((await post(JSON.stringify({ platform: "web-desktop" }), `2001:db8:${(0x1000 + i).toString(16)}::1`)).status);
        }
        const acceptedAll = sessionStatuses.filter(status => status === 200).length;
        const sessionSeconds = (Date.now() - sessionsFrom) / 1000;
        check("page loads from ever new addresses are held by a limit over all addresses",
            acceptedAll < 1300 && sessionStatuses.at(-1) === 429,
            `${acceptedAll} of 1300 accepted in ${sessionSeconds.toFixed(1)} s`);

        const game = await getGame(server, 50);
        const gameAddress = game.address ?? "";

        console.log("\nGame socket limits");
        const honest = await joinedPlayer(gameAddress, 50, { name: "honest" });
        check("an honest player is in the match and receiving updates", honest.joined && honest.updates > 0);

        const keepsGoing = async(label: string): Promise<void> => {
            const before = honest.updates;
            await sleep(600);
            const info = await fetch(`${server.apiUrl}/api/serverInfo`, { headers: from(50) });
            check(`after ${label}, the other player keeps receiving updates and serverInfo answers`,
                !honest.isClosed && honest.updates - before >= 10 && info.status === 200,
                `${honest.updates - before} updates in 600 ms, serverInfo ${info.status}`);
        };

        const big = await joinedPlayer(gameAddress, 51, { name: "big" });
        big.send(new Uint8Array(2048));
        const bigClose = await Promise.race([big.closed, sleep(3000).then(() => undefined)]);
        check("an oversized frame (2048 bytes) closes that socket with code 4020 and a readable reason",
            bigClose?.code === DisconnectCode.TooMuchTraffic && /sent more data/.test(bigClose.reason), JSON.stringify(bigClose));
        await keepsGoing("an oversized frame");

        const packed = await joinedPlayer(gameAddress, 52, { name: "packed" });
        const one = await Promise.race([packed.closed, sleep(300).then(() => undefined)]);
        packed.send(inputFrame(4));
        const fourOk = await Promise.race([packed.closed, sleep(300).then(() => undefined)]);
        packed.send(inputFrame(6));
        const packedClose = await Promise.race([packed.closed, sleep(3000).then(() => undefined)]);
        check("a frame of 4 packets is accepted; one of 6 closes the socket with code 4020",
            one === undefined && fourOk === undefined && packedClose?.code === DisconnectCode.TooMuchTraffic, JSON.stringify(packedClose));
        await keepsGoing("too many packets in a frame");

        const steady = await joinedPlayer(gameAddress, 53, { name: "steady" });
        for (let i = 0; i < 120; i++) {
            steady.send(inputFrame());
            await sleep(20);
        }
        const steadyClose = await Promise.race([steady.closed, sleep(300).then(() => undefined)]);
        check("50 frames a second for 2.4 s (more than a client sends) are accepted", steadyClose === undefined, JSON.stringify(steadyClose));
        await steady.leave();

        const flood = await joinedPlayer(gameAddress, 54, { name: "flood" });
        const frame = inputFrame();
        for (let i = 0; i < 2000; i++) flood.send(frame);
        const floodClose = await Promise.race([flood.closed, sleep(3000).then(() => undefined)]);
        check("a flood of frames (2000 at once) closes that socket with code 4020",
            floodClose?.code === DisconnectCode.TooMuchTraffic, JSON.stringify(floodClose));
        await keepsGoing("a flood of frames");

        // A phone that answers every update with an input, as the client does,
        // loses its connection for a while and then works through the updates
        // that piled up, sending one input for each at once
        const phone = await joinedPlayer(gameAddress, 56, { name: "phone" });
        const phoneInput = inputFrame();
        let stalled = false;
        let owed = 0;
        phone.onUpdate = () => {
            if (stalled) owed++;
            else phone.send(phoneInput);
        };
        await sleep(1000);
        stalled = true;
        await sleep(6000);
        stalled = false;
        const owedInputs = owed;
        for (let i = 0; i < owedInputs; i++) phone.send(phoneInput);
        const phoneClose = await Promise.race([phone.closed, sleep(1500).then(() => undefined)]);
        check(`a phone that stalls for 6 s and then sends the ${owedInputs} inputs it owes at once stays connected`,
            phoneClose === undefined && owedInputs >= 200, JSON.stringify(phoneClose));
        phone.onUpdate = undefined;
        await phone.leave();

        const unreadable = await joinedPlayer(gameAddress, 57, { name: "unreadable" });
        const linesBefore = server.output().split("\n").length;
        for (let i = 0; i < 20; i++) {
            unreadable.send(new Uint8Array([255, 1, 2]));
            await sleep(10);
        }
        const unreadableClose = await Promise.race([unreadable.closed, sleep(3000).then(() => undefined)]);
        await sleep(200);
        const unreadableLines = server.output().split("\n").slice(linesBefore - 1);
        check("frames the game cannot read close that socket with code 4020, logged in one short line",
            unreadableClose?.code === DisconnectCode.TooMuchTraffic
            && unreadableLines.filter(line => /TypeError|cannot read|Error parsing/i.test(line)).length === 1
            && !unreadableLines.some(line => /^\s+at /.test(line)),
            `${JSON.stringify(unreadableClose)}; ${unreadableLines.length} new log lines: ${unreadableLines.slice(0, 4).join(" | ")}`);
        await keepsGoing("unreadable frames");

        const huge = await joinedPlayer(gameAddress, 55, { name: "huge" });
        huge.send(new Uint8Array(64 * 1024));
        const hugeClose = await Promise.race([huge.closed, sleep(3000).then(() => undefined)]);
        check("a frame over 16 KiB is dropped by the transport and the socket closed", hugeClose !== undefined, JSON.stringify(hugeClose));
        await keepsGoing("a frame over 16 KiB");
        check("the closes are logged without an address",
            /closing the connection/.test(server.output()) && !hasClientAddress(server.output()),
            server.output().split("\n").filter(line => line.includes("closing the connection")).join(" | "));

        console.log("\nPer-address limits");
        const many: GameClient[] = [];
        for (let i = 0; i < sockets; i++) many.push(play(gameAddress, 60, { name: `seat${i + 1}` }));
        const openedAll = await Promise.all(many.map(client => client.opened.then(() => true, () => false)));
        check(`the ${sockets}th socket from one address is accepted`, openedAll.every(Boolean), openedAll.join(","));
        const ninth = await upgradeStatus(gameAddress, 60);
        check(`the ${sockets + 1}th socket from one address is refused (HTTP 429)`, ninth === 429, `status ${ninth}`);
        const other = play(gameAddress, 61, { name: "neighbour" });
        check("another address is not affected", await other.opened.then(() => true, () => false));
        await Promise.all([...many.map(client => client.leave()), other.leave()]);
        await sleep(300);

        // Joins so far from this address: the accepted sockets (the refused one did not count)
        let joinsAccepted = sockets;
        for (let i = sockets; i < joins; i++) {
            const client = play(gameAddress, 60);
            if (await client.opened.then(() => true, () => false)) joinsAccepted++;
            await client.leave();
        }
        check(`the ${joins}th join from one address within the window is accepted`, joinsAccepted === joins, `${joinsAccepted} accepted`);
        const thirtyFirstJoin = await upgradeStatus(gameAddress, 60);
        check(`the ${joins + 1}st join is refused (HTTP 429)`, thirtyFirstJoin === 429, `status ${thirtyFirstJoin}`);

        // A request that lacks the configured address header is not let past the
        // limits: such requests share one count
        const unnamed: GameClient[] = [];
        for (let i = 0; i < sockets; i++) unnamed.push(play(gameAddress, null, { name: `unnamed${i + 1}` }));
        const unnamedOpened = await Promise.all(unnamed.map(client => client.opened.then(() => true, () => false)));
        const unnamedNinth = await upgradeStatus(gameAddress, null);
        check(`without the address header, ${sockets} sockets are accepted and the ${sockets + 1}th is refused`,
            unnamedOpened.every(Boolean) && unnamedNinth === 429, `${unnamedOpened.join(",")}, then ${unnamedNinth}`);
        await Promise.all(unnamed.map(client => client.leave()));

        // IPv6 addresses count by their /64: one client holds a whole /64
        const sameNet: GameClient[] = [];
        for (let i = 0; i < sockets; i++) sameNet.push(play(gameAddress, `2001:db8:1:2::${i + 1}`, { name: `v6 ${i + 1}` }));
        const sameNetOpened = await Promise.all(sameNet.map(client => client.opened.then(() => true, () => false)));
        const sameNetNinth = await upgradeStatus(gameAddress, "2001:db8:1:2:ffff:1:2:3");
        const otherNet = play(gameAddress, "2001:db8:1:3::1", { name: "next net" });
        const otherNetOpened = await otherNet.opened.then(() => true, () => false);
        check(`IPv6 addresses count per /64: the ${sockets + 1}th socket from one /64 is refused, another /64 is not`,
            sameNetOpened.every(Boolean) && sameNetNinth === 429 && otherNetOpened,
            `${sameNetOpened.join(",")}, then ${sameNetNinth}, other /64 ${otherNetOpened}`);
        await Promise.all([...sameNet.map(client => client.leave()), otherNet.leave()]);

        check("refusals are logged without the address",
            /Refused connections from one address/.test(server.output()) && !hasClientAddress(server.output()),
            server.output().split("\n").filter(line => line.includes("Refused")).join(" | "));
        await honest.leave();
    } finally {
        await server.stop();
    }
}

// ------------------------------------------------------------- in one process

/**
 * Checks that need a real `Game` driven by hand, run in a child process of this
 * test (`bun src/wiringTest.ts in-process`): the game reads its config when
 * first imported, and time runs on a virtual clock there. What a game process
 * would send to the primary is caught by standing in for `process.send`.
 */
async function inProcess(): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "wiringtest-inprocess-"));
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({
        hostname: "127.0.0.1",
        port: 18530,
        map: "lootTest",
        teamMode: "squad",
        spawn: { mode: "default" },
        minTeamsToStart: 2,
        maxPlayersPerGame: 80,
        maxGames: 1,
        region: { id: "test", name: "Test" },
        clientBuild: { file: join(dir, "build.json") },
        identitySecret: "wiring-test-secret",
        matchLog: false
    }));
    process.env.SERVER_CONFIG = configPath;
    process.env.NODE_ENV = "production";
    delete process.env.TUNING;
    delete process.env.MATCH_LOG;

    // Virtual clock: timers run only when `advance` says so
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
    const quiet = <T>(f: () => T): T => {
        const log = console.log;
        console.log = () => { /* the game logs every join */ };
        try { return f(); } finally { console.log = log; }
    };
    const run = (ms: number): void => quiet(() => {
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
    });

    // What the game process would hand to the primary
    const sent: Array<{ type?: string, event?: Record<string, unknown> }> = [];
    (process as { send?: unknown }).send = (message: unknown) => {
        sent.push(message as never);
        return true;
    };
    const matchEnds = (): Record<string, unknown>[] =>
        sent.filter(message => message.type === "analytics" && message.event?.kind === "match_end").map(message => message.event ?? {});

    const { Layer, TeamMode } = await import("../../common/src/constants");
    const { DamageSources } = await import("../../common/src/packets/killPacket");
    const { Vec } = await import("../../common/src/utils/vector");
    const { Game } = await import("../../server/src/game");
    const { spawnBot } = await import("../../server/src/ai/participants");
    const { cleanUsername } = await import("../../server/src/utils/misc");
    type GameT = InstanceType<typeof Game>;
    type PlayerT = NonNullable<ReturnType<GameT["addPlayer"]>>;

    const newGame = (id: number): GameT => {
        const game = quiet(() => new Game(id, TeamMode.Squad, "lootTest"));
        game.setGameData({ allowJoin: true });
        (game.gas as unknown as { isInGas: () => boolean }).isInGas = () => false;
        return game;
    };
    const place = (player: PlayerT, x: number, y: number): void => {
        player.position = Vec(x, y);
        player.layer = Layer.Ground;
        player.updateObjects = true;
        player.game.grid.updateObject(player);
        player.setDirty();
    };
    const member = (game: GameT, name: string, teamID: string, x: number): PlayerT => {
        const socket = {
            data: { teamID, autoFill: false, noName: false, isDev: false, lobbyClearing: false, weaponPreset: "" },
            send() { /* nobody listens */ },
            close() { /* nothing to close */ }
        };
        const player = quiet(() => {
            const p = game.addPlayer(socket as never);
            if (p === undefined) throw new Error("addPlayer refused a player");
            game.activatePlayer(p, {
                type: PacketType.Join,
                protocolVersion: GameConstants.protocolVersion,
                platform: Platform.WebDesktop,
                buildId: "test",
                compatible: true,
                name,
                isMobile: false,
                skin,
                emotes: []
            } as never);
            return p;
        });
        place(player, x, 100);
        player.disableInvulnerability();
        return player;
    };
    const hit = (victim: PlayerT, source: PlayerT): void => quiet(() => { victim.damage({ amount: 1000, source, weaponUsed: source.activeItem }); });
    const bleedOut = (victim: PlayerT): void => quiet(() => { victim.piercingDamage({ amount: 1000, source: DamageSources.BleedOut }); });

    console.log("Party results");
    {
        // W2 dies, W1 then wins for the team: both won
        const game = newGame(1);
        const w1 = member(game, "W1", "partyW", 100);
        const w2 = member(game, "W2", "partyW", 104);
        const x = quiet(() => spawnBot(game, "X", { position: Vec(300, 100), layer: Layer.Ground }));
        if (x === undefined) throw new Error("spawnBot refused a bot");
        run(10000);
        const before = matchEnds().length;
        hit(w2, x);
        bleedOut(w2);
        run(100);
        const sentAtDeath = matchEnds().length - before;
        hit(x, w1);
        run(200);
        const ends = matchEnds().filter(event => event.matchId === game.matchId);
        check("a party member who died before the team won is recorded as a win, once",
            w2.dead && game.over && sentAtDeath === 0 && ends.length === 2 && ends.every(event => event.won === true && event.rank === 1),
            `sent at death ${sentAtDeath}, ${JSON.stringify(ends)}`);
        quiet(() => game.kill());
        run(100);
    }
    {
        // A dies, then B dies too and a bot wins: both lost
        const game = newGame(2);
        const a = member(game, "A", "partyA", 100);
        const b = member(game, "B", "partyA", 104);
        const x = quiet(() => spawnBot(game, "X", { position: Vec(300, 100), layer: Layer.Ground }));
        if (x === undefined) throw new Error("spawnBot refused a bot");
        run(10000);
        hit(a, x);
        bleedOut(a);
        run(100);
        hit(b, x);
        bleedOut(b);
        run(200);
        const ends = matchEnds().filter(event => event.matchId === game.matchId);
        check("a party that is wiped out is recorded as lost for every member, once each",
            a.dead && b.dead && ends.length === 2 && ends.every(event => event.won === false && Number(event.rank) > 1),
            JSON.stringify(ends));
        quiet(() => game.kill());
        run(100);
    }
    {
        // The server ends a match while a dead member waits for the team's result
        const game = newGame(3);
        member(game, "C", "partyC", 100);
        const d = member(game, "D", "partyC", 104);
        const x = quiet(() => spawnBot(game, "X", { position: Vec(300, 100), layer: Layer.Ground }));
        const y = quiet(() => spawnBot(game, "Y", { position: Vec(400, 100), layer: Layer.Ground }));
        if (x === undefined || y === undefined) throw new Error("spawnBot refused a bot");
        run(10000);
        hit(d, x);
        bleedOut(d);
        run(100);
        quiet(() => game.kill());
        run(100);
        const ends = matchEnds().filter(event => event.matchId === game.matchId);
        check("a match the server stops records a result for every real player in it, waiting ones included",
            ends.length === 2 && ends.every(event => event.won === false), JSON.stringify(ends));
    }

    console.log("\nNames written to dodge the filter");
    const dodges = ["n*gger", "n%gger", "n^gger", "n~gger", "n?gger", "n(gger", "n`gger", "kyke", "phaggot", "phag", "re tard", "nygger"];
    const caught = dodges.filter(name => cleanUsername(name) === GameConstants.player.defaultName);
    check("symbols for letters, ph for f, y for i and a split word are read through",
        caught.length === dodges.length, `let through: ${JSON.stringify(dodges.filter(name => !caught.includes(name)))}`);
    const ordinary = ["Ralph", "Tyler", "Phil", "Ben Iggy", "Pierre Tardieu", "Mr.Smith", "Joe(1)", "Kyle", "Spicy", "Re Tardis", "Jo Smith", "Who?", "Snigger"];
    const kept = ordinary.filter(name => cleanUsername(name) === name);
    check("ordinary names are left alone", kept.length === ordinary.length,
        `replaced: ${JSON.stringify(ordinary.filter(name => !kept.includes(name)).map(name => [name, cleanUsername(name)]))}`);

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
}

/** Runs the in-process checks in a child process and adds up their results */
async function inChild(): Promise<void> {
    const child = Bun.spawn(["bun", "src/wiringTest.ts", "in-process"], { cwd: resolvePath(__dirname, ".."), stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    await child.exited;
    const lines = out.split("\n");
    const summary = /^(\d+) passed, (\d+) failed$/.exec(lines.filter(line => line !== "").at(-1) ?? "");
    for (const line of lines) if (!/^\d+ passed, \d+ failed$/.test(line)) console.log(line);
    if (summary) {
        passed += Number(summary[1]);
        failed += Number(summary[2]);
    } else {
        check("the in-process checks ran", false, err.split("\n").slice(-15).join("\n"));
    }
}

async function main(): Promise<void> {
    try {
        await inChild();
        console.log("");
        await analyticsOn();
        await analyticsOff();
        await limits();
        await signals();
    } finally {
        for (const server of running) await server.stop().catch(() => undefined);
    }
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
}

void (process.argv[2] === "in-process" ? inProcess() : main()).catch(error => {
    console.error(error);
    for (const server of running) server.stop().catch(() => undefined);
    process.exit(1);
});
