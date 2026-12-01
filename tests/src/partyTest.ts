/*
    End-to-end test of party lobbies and the games parties are sent to.

    Starts real servers on their own ports with their own config and talks to
    them the way a client does: the lobby over the /team WebSocket (JSON), the
    API over HTTP, and games over /play with the real packet serializers.

    It covers: the lobby route and its refusals (with CORS headers for an
    allowed origin), lobby codes, the party hooks, the limits on the lobby
    socket, the per-address limits on lobbies and on guessing codes, starting a party into a squad game of its
    own, and matchmaking by team mode (plain Play only ever gets a solo game, a
    party only ever a squad game, also while a game of the other mode is being
    built and after a slot is reused), who may enter a party's game, lobby
    names that could become markup, an unstarted game nobody uses (also while
    its party keeps asking for it), an unstarted game an earlier party left (a
    later party and the same party get into it, also one handed it just before
    it turns idle, while the hand-out still holds nothing against plain Play),
    a game worker that dies or hangs while its game is built, and the
    per-address limit on plain Play requests (who is counted, a flood from one
    address that no longer keeps parties out, the most one address is served
    at the window's end, and a setting that would refuse everyone).

    Until squad games have bots, a squad game only starts with two parties, so
    the match checks here use two parties.

    Run with: cd tests && bun src/partyTest.ts
    Exits non-zero if any check fails.
*/

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { connect as connectTcp } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { WebSocket } from "ws";
import { GameConstants, TeamMode } from "../../common/src/constants";
import { Skins } from "../../common/src/definitions/items/skins";
import { DisconnectCode, Platform } from "../../common/src/handshake";
import { JoinPacket } from "../../common/src/packets/joinPacket";
import { PacketType, type PacketDataIn, type PacketDataOut } from "../../common/src/packets/packet";
import { PacketStream } from "../../common/src/packets/packetStream";
import { CustomTeamMessages, LOBBY_LEAVE_CODE } from "../../common/src/typings";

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

interface TestServer {
    readonly apiUrl: string
    readonly wsUrl: string
    readonly port: number
    /** Process id of the primary */
    readonly pid: number
    output(): string
    /** Process ids of the game workers running now */
    workerPids(): number[]
    /** Process id of the game worker listening for the given game slot */
    workerPid(gameID: number): number
    stop(): Promise<void>
}

const serverDir = resolvePath(__dirname, "../../server");
const running: TestServer[] = [];

/**
 * Starts a server on `port` (its games use the ports after it). The party hooks
 * are set by a preloaded module to print one line per call, which the checks read.
 */
async function startServer(name: string, port: number, config: Record<string, unknown>, env: Record<string, string> = {}): Promise<TestServer> {
    const dir = mkdtempSync(join(tmpdir(), `partytest-${name}-`));
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({
        $schema: "config.schema.json",
        hostname: "127.0.0.1",
        port,
        map: "singleGun:ak47",
        teamMode: "solo",
        spawn: { mode: "default" },
        minTeamsToStart: 99,
        maxPlayersPerGame: 30,
        maxGames: 3,
        region: { id: "test", name: "Test region" },
        clientBuild: { file: join(dir, "no-build.json") },
        matchLog: false,
        ...config
    }));

    const hooks = join(dir, "hooks.ts");
    writeFileSync(hooks, [
        `import { PartyHooks } from ${JSON.stringify(join(serverDir, "src/team.ts"))};`,
        "PartyHooks.created = (playerId, teamCode) => console.log(`PARTYHOOK created ${playerId ?? \"none\"} ${teamCode}`);",
        "PartyHooks.joined = (playerId, teamCode) => console.log(`PARTYHOOK joined ${playerId ?? \"none\"} ${teamCode}`);",
        ""
    ].join("\n"));

    let output = "";
    const child = Bun.spawn(["bun", "--preload", hooks, "src/server.ts"], {
        cwd: serverDir,
        env: { ...process.env, NODE_ENV: "production", SERVER_CONFIG: configPath, IDENTITY_SECRET: "party-test-secret", ...env },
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
    // The first game worker listens a moment after the API does
    await until(() => output.includes("[Game 0]") && output.includes("Listening"), 10000);
    await sleep(300);

    const server: TestServer = {
        apiUrl,
        wsUrl: `ws://127.0.0.1:${port}`,
        port,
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
            const pids = execFileSync("lsof", ["-nP", `-iTCP:${port + 1 + gameID}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" })
                .trim().split("\n").map(Number).filter(pid => pid > 0 && pid !== child.pid);
            if (pids.length !== 1) throw new Error(`Expected one worker on game ${gameID}, found ${pids.join(",")}`);
            return pids[0];
        },
        async stop() {
            child.kill("SIGTERM");
            await child.exited;
        }
    };
    running.push(server);
    return server;
}

// ------------------------------------------------------------------- lobby

interface LobbyMessage { type: number, [key: string]: unknown }

interface LobbyClient {
    readonly socket: WebSocket
    readonly messages: LobbyMessage[]
    readonly opened: Promise<void>
    readonly closed: Promise<{ code: number, reason: string }>
    isOpen(): boolean
    send(message: unknown): void
    count(type: CustomTeamMessages): number
    last(type: CustomTeamMessages): LobbyMessage | undefined
}

function openLobby(server: TestServer, query: Record<string, string> = {}, headers: Record<string, string> = {}): LobbyClient {
    const params = new URLSearchParams({ name: "member", ...query });
    const socket = new WebSocket(`${server.wsUrl}/team?${params.toString()}`, { headers });
    const messages: LobbyMessage[] = [];

    const client: LobbyClient = {
        socket,
        messages,
        opened: new Promise((resolve, reject) => {
            socket.once("open", () => resolve());
            socket.once("error", reject);
        }),
        closed: new Promise(resolve => {
            socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
        }),
        isOpen: () => socket.readyState === WebSocket.OPEN,
        send(message) {
            socket.send(typeof message === "string" ? message : JSON.stringify(message));
        },
        count: type => messages.filter(m => m.type === type).length,
        last: type => messages.filter(m => m.type === type).at(-1)
    };
    client.opened.catch(() => { /* a refusal is an expected outcome in some checks */ });
    socket.on("error", () => { /* reported through `opened` */ });
    socket.on("message", (data: Buffer) => {
        try {
            messages.push(JSON.parse(data.toString()) as LobbyMessage);
        } catch { /* not ours */ }
    });
    return client;
}

/**
 * Sends a real WebSocket upgrade request for /team and returns the HTTP status
 * of the answer (101 when accepted), read from the raw response.
 */
function upgradeStatus(server: TestServer, query: Record<string, string> = {}, headers: Record<string, string> = {}): Promise<number> {
    let done: (status: number) => void = () => { /* replaced below */ };
    const status = new Promise<number>(resolve => { done = resolve; });
    {
        let answered = false;
        const answer = (code: number): void => {
            if (answered) return;
            answered = true;
            done(code);
        };
        const socket = connectTcp(server.port, "127.0.0.1", () => {
            const lines = [
                `GET /team?${new URLSearchParams(query).toString()} HTTP/1.1`,
                `Host: 127.0.0.1:${server.port}`,
                "Upgrade: websocket",
                "Connection: Upgrade",
                "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
                "Sec-WebSocket-Version: 13",
                ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)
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

/** Opens a lobby and waits for its Join message; returns the client and the lobby code. */
async function newLobby(server: TestServer, query: Record<string, string> = {}): Promise<{ leader: LobbyClient, code: string }> {
    const leader = openLobby(server, query);
    await leader.opened;
    await until(() => leader.count(CustomTeamMessages.Join) > 0);
    return { leader, code: String(leader.last(CustomTeamMessages.Join)?.teamID) };
}

async function joinLobby(server: TestServer, code: string, query: Record<string, string> = {}): Promise<LobbyClient> {
    const member = openLobby(server, { ...query, teamID: code });
    await member.opened;
    await until(() => member.count(CustomTeamMessages.Join) > 0);
    return member;
}

/** The leader presses Start; resolves with "started", "nogame" or "silent". */
async function startParty(leader: LobbyClient, timeout = 15000): Promise<"started" | "nogame" | "silent"> {
    const started = leader.count(CustomTeamMessages.Started);
    const noGame = leader.count(CustomTeamMessages.NoGame);
    leader.send({ type: CustomTeamMessages.Start });
    await until(() => leader.count(CustomTeamMessages.Started) > started || leader.count(CustomTeamMessages.NoGame) > noGame, timeout);
    if (leader.count(CustomTeamMessages.Started) > started) return "started";
    if (leader.count(CustomTeamMessages.NoGame) > noGame) return "nogame";
    return "silent";
}

// -------------------------------------------------------------------- games

interface GameAnswer { success?: boolean, gameID?: number, address?: string, reason?: string }

async function getGame(server: TestServer, teamID?: string): Promise<GameAnswer> {
    const query = new URLSearchParams({ protocol: String(GameConstants.protocolVersion), build: "partytest", platform: "web-desktop" });
    if (teamID !== undefined) query.set("teamID", teamID);
    return await (await fetch(`${server.apiUrl}/api/getGame?${query.toString()}`)).json() as GameAnswer;
}

const skin = Skins.fromString(GameConstants.player.defaultSkin);

function joinBytes(name: string): ArrayBuffer {
    const stream = new PacketStream(new ArrayBuffer(512));
    stream.serialize(JoinPacket.create({
        platform: Platform.WebDesktop,
        buildId: "partytest",
        isMobile: false,
        name,
        skin,
        emotes: [undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]
    }) as PacketDataIn);
    return stream.getBuffer();
}

interface Player {
    readonly socket: WebSocket
    readonly opened: Promise<void>
    readonly closed: Promise<{ code: number, reason: string }>
    joined?: { teamMode: number, teamID?: number }
    gameOver?: { rank: number }
    /** Update packets received, and the largest count of participants alive any of them carried */
    updates: number
    maxAlive: number
    /** The count of participants alive in the latest update */
    alive: number
    leave(): void
}

/**
 * Joins a game the way a client does: /play on the game's address, then a join
 * packet. A party member sends the party's code and the key its lobby gave it.
 */
function play(address: string, name: string, teamID?: string, key?: string, joinDelay = 0): Player {
    const query = new URLSearchParams();
    if (teamID !== undefined) query.set("teamID", teamID);
    if (key !== undefined) query.set("key", key);
    const search = query.toString();
    const socket = new WebSocket(`${address}/play${search === "" ? "" : `?${search}`}`);
    socket.binaryType = "arraybuffer";
    const player: Player = {
        socket,
        opened: new Promise((resolve, reject) => {
            socket.once("open", () => resolve());
            socket.once("error", reject);
        }),
        closed: new Promise(resolve => {
            socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
        }),
        updates: 0,
        maxAlive: 0,
        alive: 0,
        leave: () => socket.close()
    };
    player.opened.catch(() => { /* checked where it matters */ });
    socket.on("error", () => { /* reported through `opened` */ });
    // A slow page sends its join packet a while after the socket opens
    socket.on("open", () => {
        if (joinDelay <= 0) {
            socket.send(joinBytes(name));
            return;
        }
        setTimeout(() => {
            if (socket.readyState === WebSocket.OPEN) socket.send(joinBytes(name));
        }, joinDelay);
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
            if (packet.type === PacketType.Joined) {
                const joined = packet as unknown as { teamMode: number, teamID?: number };
                player.joined = { teamMode: joined.teamMode, teamID: joined.teamID };
            } else if (packet.type === PacketType.GameOver) {
                player.gameOver = { rank: (packet as unknown as { rank: number }).rank };
            } else if (packet.type === PacketType.Update) {
                player.updates++;
                const alive = (packet as unknown as { aliveCount?: number }).aliveCount;
                if (alive !== undefined) {
                    player.maxAlive = Math.max(player.maxAlive, alive);
                    player.alive = alive;
                }
            }
        }
    });
    return player;
}

/** Joins a player and waits for its Joined packet; resolves with the team mode it reports. */
async function joinedMode(address: string, name: string, teamID?: string, key?: string): Promise<{ player: Player, teamMode?: number, teamID?: number }> {
    const player = play(address, name, teamID, key);
    let closed = false;
    void player.closed.then(() => { closed = true; });
    await until(() => player.joined !== undefined || closed, 8000);
    return { player, teamMode: player.joined?.teamMode, teamID: player.joined?.teamID };
}

/** The key to the party's match in the last Started a lobby member was sent */
const keyOf = (member: LobbyClient): string | undefined => {
    const key = member.last(CustomTeamMessages.Started)?.key;
    return typeof key === "string" ? key : undefined;
};

const hookLines = (server: TestServer, kind: "created" | "joined"): string[] =>
    server.output().split("\n").filter(line => line.startsWith(`PARTYHOOK ${kind} `));

// -------------------------------------------------------------------- tests

async function partiesOff(): Promise<void> {
    console.log("Party lobbies off");
    const server = await startServer("off", 18420, { maxGames: 1 });
    try {
        const info = await (await fetch(`${server.apiUrl}/api/serverInfo`)).json() as Record<string, unknown>;
        check("serverInfo has no parties field", !("parties" in info), JSON.stringify(info));

        const plain = await fetch(`${server.apiUrl}/team`);
        check("GET /team is refused with HTTP 404", plain.status === 404, `status ${plain.status}`);

        const lobby = openLobby(server);
        let refused = false;
        try {
            await lobby.opened;
        } catch {
            refused = true;
        }
        const status = await upgradeStatus(server);
        check("a lobby socket is refused at the upgrade with a real status (HTTP 404)", refused && status === 404, `status ${status}`);
    } finally {
        await server.stop();
    }
}

async function lobbies(): Promise<void> {
    console.log("\nLobbies, codes, hooks and limits");
    const allowed = "https://play.example.test";
    const server = await startServer("lobbies", 18428, {
        parties: { teamMode: "squad", maxSize: 4 },
        maxGames: 3
    }, { ALLOWED_ORIGINS: allowed });
    try {
        const info = await (await fetch(`${server.apiUrl}/api/serverInfo`)).json() as Record<string, unknown>;
        check("serverInfo reports parties with their size and keeps solo as the mode",
            JSON.stringify(info.parties) === JSON.stringify({ maxSize: 4 }) && info.teamMode === TeamMode.Solo, JSON.stringify(info));

        const token = (await (await fetch(`${server.apiUrl}/api/identity`, { method: "POST" })).json() as { playerToken: string }).playerToken;
        const playerId = token.split(".")[1];

        // Lobby and its members
        const { leader, code } = await newLobby(server, { name: "leader<b>x</b>" });
        check("a new lobby gets a 6-character code from a-z0-9", /^[a-z0-9]{6}$/.test(code), code);
        const join = leader.last(CustomTeamMessages.Join);
        check("the leader is told it leads and that force start is on", join?.isLeader === true && join.forceStart === true, JSON.stringify(join));

        const withToken = await joinLobby(server, code, { token, name: "friend" });
        const noToken = await joinLobby(server, code, { name: "guest" });
        const badToken = await joinLobby(server, code, { token: `v1.${"A".repeat(22)}.${"B".repeat(22)}`, name: "forger" });
        await until(() => (leader.last(CustomTeamMessages.Update)?.players as unknown[] | undefined)?.length === 4);
        const players = (leader.last(CustomTeamMessages.Update)?.players ?? []) as Array<{ name: string }>;
        check("members who join by code are seen by everyone (Update with four players)", players.length === 4, JSON.stringify(players));
        check("member names are cleaned the way the game cleans them", players[0]?.name === "leaderx", JSON.stringify(players.map(p => p.name)));

        const fifth = openLobby(server, { teamID: code });
        let fifthRefused = false;
        try {
            await fifth.opened;
        } catch {
            fifthRefused = true;
        }
        const fifthStatus = await upgradeStatus(server, { teamID: code });
        check("a fifth member is refused (HTTP 409)", fifthRefused && fifthStatus === 409, `status ${fifthStatus}`);
        check("an unknown code is refused with HTTP 404", (await fetch(`${server.apiUrl}/team?teamID=zzzzzz`)).status === 404);
        // A page on another allowed origin must be able to read why it was refused
        const corsOf = async(query: string, origin: string): Promise<string> => {
            const response = await fetch(`${server.apiUrl}/team${query}`, { headers: { Origin: origin } });
            return `${response.status} ${response.headers.get("access-control-allow-origin") ?? "none"}`;
        };
        const corsAnswers = [await corsOf("?teamID=zzzzzx", allowed), await corsOf(`?teamID=${code}`, allowed), await corsOf("", allowed)];
        check("refusals of /team to an allowed origin carry its CORS header (gone 404, full 409, not an upgrade 426)",
            corsAnswers.join(",") === `404 ${allowed},409 ${allowed},426 ${allowed}`, corsAnswers.join(","));
        check("a refusal to a disallowed origin carries none", await corsOf("?teamID=zzzzzx", "https://evil.example") === "403 none");
        check("a request that is not a WebSocket upgrade gets HTTP 426", (await fetch(`${server.apiUrl}/team`)).status === 426);

        const evil = openLobby(server, {}, { origin: "https://evil.example" });
        let evilRefused = false;
        try {
            await evil.opened;
        } catch {
            evilRefused = true;
        }
        const evilStatus = await upgradeStatus(server, {}, { Origin: "https://evil.example" });
        check("a lobby from a disallowed origin is refused (HTTP 403)", evilRefused && evilStatus === 403, `status ${evilStatus}`);
        const listed = openLobby(server, {}, { origin: allowed });
        await listed.opened;
        check("a lobby from a listed origin is accepted", await until(() => listed.count(CustomTeamMessages.Join) > 0));
        listed.socket.close();

        // Hooks
        await until(() => hookLines(server, "joined").length >= 3);
        check("PartyHooks.joined sees a member who sent a valid token with the player id",
            hookLines(server, "joined").includes(`PARTYHOOK joined ${playerId} ${code}`), hookLines(server, "joined").join(" | "));
        check("PartyHooks.joined sees members without a token, or with a bad one, with no id",
            hookLines(server, "joined").filter(line => line === `PARTYHOOK joined none ${code}`).length === 2, hookLines(server, "joined").join(" | "));

        // Locking
        leader.send({ type: CustomTeamMessages.Settings, locked: true });
        await until(() => leader.last(CustomTeamMessages.Settings)?.locked === true);
        noToken.socket.close();
        await until(() => (leader.last(CustomTeamMessages.Update)?.players as unknown[] | undefined)?.length === 3);
        const locked = await fetch(`${server.apiUrl}/team?teamID=${code}`, { headers: { Origin: allowed } });
        check("a locked lobby refuses joins (HTTP 403), readable from an allowed origin",
            locked.status === 403 && locked.headers.get("access-control-allow-origin") === allowed, `status ${locked.status}`);
        leader.send({ type: CustomTeamMessages.Settings, locked: false });
        await until(() => leader.last(CustomTeamMessages.Settings)?.locked === false);

        // Nothing in a message is trusted (after a pause, to stay inside the message budget)
        await sleep(1100);
        const before = leader.messages.length;
        for (const junk of ["not json", "null", "[]", "42", JSON.stringify({ type: "4" }), JSON.stringify({ type: CustomTeamMessages.Settings, locked: "yes" }),
            JSON.stringify({ type: CustomTeamMessages.KickPlayer, playerId: "1" }), JSON.stringify({ type: CustomTeamMessages.KickPlayer, playerId: 1.5 })]) {
            leader.send(junk);
        }
        leader.socket.send(new Uint8Array([1, 2, 3]));
        await sleep(400);
        const unlocked = await fetch(`${server.apiUrl}/team?teamID=${code}`);
        check("malformed lobby messages are ignored (lobby not locked, nobody kicked, nothing sent)",
            leader.isOpen() && withToken.isOpen() && badToken.isOpen() && unlocked.status === 426 && leader.messages.length === before,
            `status ${unlocked.status}, messages ${leader.messages.length - before}`);
        await sleep(1100); // let the message budget refill

        // Codes
        const many: LobbyClient[] = [];
        for (let i = 0; i < 200; i++) many.push(openLobby(server, { name: `l${i}` }));
        await Promise.all(many.map(l => l.opened));
        await until(() => many.every(l => l.count(CustomTeamMessages.Join) > 0), 10000);
        const codes = many.map(l => String(l.last(CustomTeamMessages.Join)?.teamID));
        check("200 lobbies get 200 different 6-character codes",
            new Set(codes).size === 200 && codes.every(c => /^[a-z0-9]{6}$/.test(c)), `${new Set(codes).size} distinct`);
        await until(() => hookLines(server, "created").length >= 202, 5000);
        const created = hookLines(server, "created");
        check("PartyHooks.created fires once per lobby",
            codes.every(c => created.filter(line => line.endsWith(` ${c}`)).length === 1)
            && created.filter(line => line.endsWith(` ${code}`)).length === 1 && created.length === 202,
            `${created.length} created lines for 202 lobbies`);
        for (const l of many) l.socket.close();
        await Promise.all(many.map(l => l.closed));

        // Limits on the lobby socket
        const big = openLobby(server, { name: "big" });
        await big.opened;
        big.send(JSON.stringify({ type: CustomTeamMessages.Start, pad: "x".repeat(2000) }));
        const bigClose = await Promise.race([big.closed, sleep(3000).then(() => undefined)]);
        check(`a lobby frame over 1 kB closes that socket (${bigClose?.code})`, bigClose !== undefined, JSON.stringify(bigClose));

        const flood = openLobby(server, { name: "flood" });
        await flood.opened;
        for (let i = 0; i < 200; i++) flood.send({ type: 99 });
        const floodClose = await Promise.race([flood.closed, sleep(3000).then(() => undefined)]);
        check("a flood of lobby frames closes that socket (1008)", floodClose?.code === 1008, JSON.stringify(floodClose));

        const after = await fetch(`${server.apiUrl}/api/serverInfo`);
        leader.send({ type: CustomTeamMessages.Settings, autoFill: true });
        check("afterwards the server answers serverInfo and other lobbies still work",
            after.ok && await until(() => leader.last(CustomTeamMessages.Settings)?.autoFill === true) && withToken.isOpen());

        // Start and the party's game
        withToken.socket.close();
        badToken.socket.close();
        await until(() => (leader.last(CustomTeamMessages.Update)?.players as unknown[] | undefined)?.length === 1);
        const second = await joinLobby(server, code, { name: "second" });
        const plainBefore = await getGame(server);
        const result = await startParty(leader);
        check("the leader's Start sends Started to every member",
            result === "started" && await until(() => second.count(CustomTeamMessages.Started) === 1), `leader: ${result}`);
        const a = await getGame(server, code);
        const b = await getGame(server, code);
        check("getGame with the code gives both members the same game, not the plain Play game",
            a.success === true && a.gameID === b.gameID && a.address === b.address && a.gameID !== plainBefore.gameID && a.address !== plainBefore.address,
            `${JSON.stringify(a)} / plain ${JSON.stringify(plainBefore)}`);
        const m1 = await joinedMode(a.address ?? "", "member1", code, keyOf(leader));
        const m2 = await joinedMode(b.address ?? "", "member2", code, keyOf(second));
        check("both members join their game as one team in squad mode (Joined teamMode 4, same teamID)",
            m1.teamMode === TeamMode.Squad && m2.teamMode === TeamMode.Squad && m1.teamID !== undefined && m1.teamID === m2.teamID,
            `${JSON.stringify(m1.player.joined)} / ${JSON.stringify(m2.player.joined)}`);
        const solo = await joinedMode(plainBefore.address ?? "", "plain");
        check("a plain player still joins a solo game (Joined teamMode 1)", solo.teamMode === TeamMode.Solo, JSON.stringify(solo.player.joined));
        const soloLines = server.output().split("\n").filter(line => line.includes(`Creating new game with ID ${plainBefore.gameID}`));
        check("the plain Play game was built in solo mode and never as a team game",
            soloLines.length > 0 && soloLines.every(line => line.includes("(team mode 1)")), soloLines.join(" | "));
        await sleep(11000); // longer than the ten seconds a lobby used to remember its game
        const later = await getGame(server, code);
        check("the party's game is still given out 11 s later, while it takes joins", later.gameID === a.gameID, JSON.stringify(later));
        for (const p of [m1.player, m2.player, solo.player]) p.leave();

        // Routing: plain Play interleaved with party starts, each start raced by plain calls
        const plainIDs = new Set<number>();
        const partyIDs = new Set<number>();
        const partyCodes: string[] = [];
        const partyLeaders: LobbyClient[] = [];
        const extra: LobbyClient[] = [];
        let plainFailures = 0;
        for (let i = 0; i < 20; i++) {
            if (i % 4 === 0) {
                const party = await newLobby(server, { name: `p${i}` });
                extra.push(party.leader);
                // Plain calls race the party start, which may be building a game
                const [started, ...plains] = await Promise.all([
                    startParty(party.leader),
                    getGame(server),
                    getGame(server)
                ]);
                for (const p of plains) {
                    if (p.success === true && p.gameID !== undefined) plainIDs.add(p.gameID);
                    else plainFailures++;
                }
                if (started === "started") {
                    const g = await getGame(server, party.code);
                    if (g.gameID !== undefined) partyIDs.add(g.gameID);
                    partyCodes.push(party.code);
                    partyLeaders.push(party.leader);
                }
            }
            const p = await getGame(server);
            if (p.success === true && p.gameID !== undefined) plainIDs.add(p.gameID);
            else plainFailures++;
        }
        const plainModes: number[] = [];
        for (const id of plainIDs) {
            const j = await joinedMode(`ws://127.0.0.1:${server.port + 1 + id}`, "router");
            plainModes.push(j.teamMode ?? -1);
            j.player.leave();
        }
        const partyModes: number[] = [];
        for (const [i, partyCode] of partyCodes.entries()) {
            const g = await getGame(server, partyCode);
            const j = await joinedMode(g.address ?? "", "partyrouter", partyCode, keyOf(partyLeaders[i]));
            partyModes.push(j.teamMode ?? -1);
            j.player.leave();
        }
        check("plain Play (30 calls around 5 party starts) never gets a squad game",
            plainFailures === 0 && plainModes.length > 0 && plainModes.every(m => m === TeamMode.Solo) && [...plainIDs].every(id => !partyIDs.has(id)),
            `plain games ${[...plainIDs].join(",")} modes ${plainModes.join(",")}, party games ${[...partyIDs].join(",")}, failures ${plainFailures}`);
        check("every party start gets a squad game, never a solo one",
            partyCodes.length === 5 && partyModes.every(m => m === TeamMode.Squad), `${partyCodes.length} started, modes ${partyModes.join(",")}`);

        for (const l of [leader, second, ...extra]) l.socket.close();
    } finally {
        await server.stop();
    }
}

async function noGame(): Promise<void> {
    console.log("\nNo game free");
    // One slot, taken by the solo game the server opens at start
    const server = await startServer("nogame", 18444, { parties: { teamMode: "squad", maxSize: 4 }, maxGames: 1 });
    try {
        // A player in it, so the slot is in use and not merely idle
        const occupant = await joinedMode((await getGame(server)).address ?? "", "occupant");
        const { leader, code } = await newLobby(server, { name: "leader" });
        const member = await joinLobby(server, code, { name: "member" });
        const result = await startParty(leader);
        check("the leader's start yields NoGame to every member",
            result === "nogame" && await until(() => member.count(CustomTeamMessages.NoGame) === 1)
            && leader.last(CustomTeamMessages.NoGame)?.reason === "no_game_available",
            `leader: ${result}, member NoGame: ${member.count(CustomTeamMessages.NoGame)}`);
        check("nobody is told the game started, and getGame with the code finds none",
            leader.count(CustomTeamMessages.Started) === 0 && member.count(CustomTeamMessages.Started) === 0
            && (await getGame(server, code)).reason === "no_game_available");
        const third = await joinLobby(server, code, { name: "third" });
        leader.send({ type: CustomTeamMessages.Settings, locked: true });
        check("the lobby stays usable (open, joinable, settings work, Start answers again)",
            leader.isOpen() && member.isOpen() && third.count(CustomTeamMessages.Join) === 1
            && await until(() => third.last(CustomTeamMessages.Settings)?.locked === true)
            && await startParty(leader) === "nogame");
        const plain = await getGame(server);
        check("plain Play still gets the solo game", plain.success === true && plain.gameID === 0, JSON.stringify(plain));
        occupant.player.leave();
        for (const l of [leader, member, third]) l.socket.close();
    } finally {
        await server.stop();
    }
}

async function matchesAndReuse(): Promise<void> {
    console.log("\nMatches, slot reuse and games being built");
    // A small map where leaving kills, so a match can be won by the other side;
    // two players fill a game, so a full game sends the next caller elsewhere
    const server = await startServer("reuse", 18436, {
        parties: { teamMode: "squad", maxSize: 4 },
        map: "lootTest",
        minTeamsToStart: 2,
        maxPlayersPerGame: 2,
        maxGames: 3
    });
    const stopped: number[] = [];
    try {
        // 1. A solo match is won and its slot is over
        const g0 = await getGame(server);
        const p1 = await joinedMode(g0.address ?? "", "solo1");
        const p2 = await joinedMode(g0.address ?? "", "solo2");
        check("two plain players join the solo game (Joined teamMode 1)",
            g0.gameID === 0 && p1.teamMode === TeamMode.Solo && p2.teamMode === TeamMode.Solo, JSON.stringify(g0));
        await sleep(3000 + 5600); // the countdown, then the five seconds before a win counts
        p2.player.leave();
        const p1Closed = await Promise.race([p1.player.closed, sleep(6000).then(() => undefined)]);
        check("the solo match ends with a winner when the other player leaves",
            p1.player.gameOver?.rank === 1 && p1Closed?.code === DisconnectCode.GameEnded, `${JSON.stringify(p1.player.gameOver)} ${JSON.stringify(p1Closed)}`);
        await sleep(300);

        // 2. A squad game is being built in the reused slot (held there) while plain Play arrives
        const pid0 = server.workerPid(0);
        process.kill(pid0, "SIGSTOP");
        stopped.push(pid0);
        const l1 = await newLobby(server, { name: "partyA" });
        const l2 = await newLobby(server, { name: "partyB" });
        const l1Start = startParty(l1.leader, 30000);
        const l2Start = startParty(l2.leader, 30000);
        await until(() => server.output().includes("Creating new game with ID 0 (team mode 4)"), 3000);
        const plains = await Promise.all([getGame(server), getGame(server), getGame(server)]);
        check("while a squad game is being built, plain Play gets a new solo game and not that one",
            plains.every(p => p.success === true && p.gameID === 1) && l1.leader.count(CustomTeamMessages.Started) === 0,
            JSON.stringify(plains));
        const lone = await joinedMode(plains[0].address ?? "", "lone");
        check("that game is solo (Joined teamMode 1)", lone.teamMode === TeamMode.Solo, JSON.stringify(lone.player.joined));

        process.kill(pid0, "SIGCONT");
        stopped.pop();
        const [r1, r2] = await Promise.all([l1Start, l2Start]);
        const a = await getGame(server, l1.code);
        const b = await getGame(server, l2.code);
        check("both parties then get the reused slot as a squad game",
            r1 === "started" && r2 === "started" && a.gameID === 0 && b.gameID === 0, `${r1} ${r2} ${JSON.stringify(a)} ${JSON.stringify(b)}`);
        const ma = await joinedMode(a.address ?? "", "memberA", l1.code, keyOf(l1.leader));
        const mb = await joinedMode(b.address ?? "", "memberB", l2.code, keyOf(l2.leader));
        check("the reused slot runs squad mode with each party its own team",
            ma.teamMode === TeamMode.Squad && mb.teamMode === TeamMode.Squad && ma.teamID !== mb.teamID,
            `${JSON.stringify(ma.player.joined)} / ${JSON.stringify(mb.player.joined)}`);

        // 3. Two parties make two teams, so the squad match starts; one party leaves and the other wins
        await sleep(3000 + 5600);
        mb.player.leave();
        const maClosed = await Promise.race([ma.player.closed, sleep(6000).then(() => undefined)]);
        check("the party's match ends with the remaining party as winner",
            ma.player.gameOver?.rank === 1 && maClosed?.code === DisconnectCode.GameEnded, `${JSON.stringify(ma.player.gameOver)} ${JSON.stringify(maClosed)}`);
        check("after the party's match ends its lobby socket is still open", l1.leader.isOpen());
        await sleep(300);

        // 4. A solo game is being built in the reused slot (held) while the party starts again
        const filler = await joinedMode(plains[0].address ?? "", "filler"); // the solo game in slot 1 is now full
        const pidAgain = server.workerPid(0);
        process.kill(pidAgain, "SIGSTOP");
        stopped.push(pidAgain);
        const heldPlain = getGame(server);
        await until(() => server.output().split("Creating new game with ID 0 (team mode 1)").length > 2, 3000);
        const again = await startParty(l1.leader);
        const c = await getGame(server, l1.code);
        check("while a solo game is being built, the party's second Start gets a new squad game, not that one",
            again === "started" && c.success === true && c.gameID === 2, `${again} ${JSON.stringify(c)}`);
        const mc = await joinedMode(c.address ?? "", "memberA2", l1.code, keyOf(l1.leader));
        check("the new game is squad (Joined teamMode 4)", mc.teamMode === TeamMode.Squad, JSON.stringify(mc.player.joined));

        process.kill(pidAgain, "SIGCONT");
        stopped.pop();
        const held = await heldPlain;
        const late = await joinedMode(held.address ?? "", "late");
        check("the plain caller then gets the reused slot as a solo game",
            held.gameID === 0 && late.teamMode === TeamMode.Solo, `${JSON.stringify(held)} ${JSON.stringify(late.player.joined)}`);

        for (const p of [lone.player, filler.player, mc.player, late.player, p1.player]) p.leave();
        for (const l of [l1.leader, l2.leader]) l.socket.close();
    } finally {
        for (const pid of stopped) process.kill(pid, "SIGCONT");
        await server.stop();
    }
}

async function lobbyLimit(): Promise<void> {
    console.log("\nLobbies per address");
    const server = await startServer("limit", 18452, { parties: { teamMode: "squad", maxSize: 2 }, maxCustomTeams: 3, maxGames: 1 });
    try {
        const open = await Promise.all([newLobby(server), newLobby(server), newLobby(server)]);
        const fourth = await upgradeStatus(server);
        check("maxCustomTeams 3: a fourth lobby from one address is refused (HTTP 429)", fourth === 429, `status ${fourth}`);
        const member = await joinLobby(server, open[0].code);
        check("joining someone else's lobby does not count against the limit", member.count(CustomTeamMessages.Join) === 1);
        const third = openLobby(server, { teamID: open[0].code });
        let refused = false;
        try {
            await third.opened;
        } catch {
            refused = true;
        }
        const thirdStatus = await upgradeStatus(server, { teamID: open[0].code });
        check("maxSize 2: a third member is refused (HTTP 409)", refused && thirdStatus === 409, `status ${thirdStatus}`);
        open[1].leader.socket.close();
        await open[1].leader.closed;
        await sleep(200);
        check("closing a lobby frees its place", (await fetch(`${server.apiUrl}/team`)).status === 426);
        for (const l of [...open.map(o => o.leader), member]) l.socket.close();
    } finally {
        await server.stop();
    }
}

async function addresses(): Promise<void> {
    console.log("\nLobbies and lobby codes per address");
    const server = await startServer("addresses", 18424, {
        parties: { teamMode: "squad", maxSize: 4 },
        maxCustomTeams: 3,
        maxLobbyRequests: { count: 6, duration: 600000 },
        ipHeader: "X-Real-IP",
        maxGames: 1
    });
    const from = (address: string): Record<string, string> => ({ "X-Real-IP": address });
    const lobbyFrom = async(address: string, query: Record<string, string> = {}): Promise<{ client: LobbyClient, code: string }> => {
        const client = openLobby(server, query, from(address));
        await client.opened.catch(() => undefined);
        await until(() => client.count(CustomTeamMessages.Join) > 0, 3000);
        return { client, code: String(client.last(CustomTeamMessages.Join)?.teamID) };
    };
    const teamStatus = async(address: string, teamID?: string): Promise<number> =>
        (await fetch(`${server.apiUrl}/team${teamID === undefined ? "" : `?teamID=${teamID}`}`, { headers: from(address) })).status;
    try {
        // Every address of a /64 counts as one, as for the other per-address limits
        const open = [];
        for (let i = 1; i <= 3; i++) open.push(await lobbyFrom(`2001:db8:5:5::${i}`));
        const fourth = await upgradeStatus(server, {}, from("2001:db8:5:5::4"));
        const elsewhere = await lobbyFrom("2001:db8:5:6::1");
        check("maxCustomTeams 3: a fourth lobby from another address of the same IPv6 /64 is refused (HTTP 429)",
            open.every(o => o.client.isOpen()) && fourth === 429, `status ${fourth}`);
        check("a lobby from the next /64 is not counted with them", elsewhere.client.isOpen() && elsewhere.code.length === 6);
        open[0].client.socket.close();
        await open[0].client.closed;
        await sleep(200);
        const reopened = await lobbyFrom("2001:db8:5:5::5");
        check("closing one of them frees its place for the whole /64", reopened.client.isOpen() && reopened.code.length === 6);

        // maxLobbyRequests 6: lobby sockets one address opens in the window, new lobbies and joins together
        const busy = "192.0.2.40";
        const made = [await lobbyFrom(busy), await lobbyFrom(busy)];
        await lobbyFrom(busy, { teamID: reopened.code });
        for (const m of made) {
            m.client.socket.close();
            await m.client.closed;
        }
        await sleep(200);
        const again = [await lobbyFrom(busy), await lobbyFrom(busy), await lobbyFrom(busy)];
        const seventh = await upgradeStatus(server, {}, from(busy));
        const seventhJoin = await upgradeStatus(server, { teamID: reopened.code }, from(busy));
        check("maxLobbyRequests 6: an address that opened and closed lobbies in a loop is refused its 7th lobby socket (HTTP 429)",
            again.every(a => a.client.isOpen()) && seventh === 429 && seventhJoin === 429, `new ${seventh}, join ${seventhJoin}`);
        check("other addresses are not affected", (await upgradeStatus(server, { teamID: reopened.code }, from("192.0.2.41"))) === 101);

        // Lobby codes cannot be guessed: 20 unknown codes a minute per address
        const guesser = "198.51.100.7";
        const guesses: number[] = [];
        for (let i = 0; i < 25; i++) guesses.push(await teamStatus(guesser, `zz${String(i).padStart(4, "0")}`));
        check("an address asking for unknown codes gets 404 twenty times, then 429",
            guesses.slice(0, 20).every(status => status === 404) && guesses.slice(20).every(status => status === 429), guesses.join(","));
        check("once refused, it learns nothing about a code that exists (429)", await teamStatus(guesser, reopened.code) === 429);
        const guessed = await fetch(`${server.apiUrl}/api/getGame?teamID=zzzzzz`, { headers: from(guesser) });
        check("getGame with a code is refused to it as well (429)", guessed.status === 429, String(guessed.status));
        check("another address still reaches the lobby by its code", await teamStatus("198.51.100.8", reopened.code) === 426);
        const known = await (await fetch(`${server.apiUrl}/api/getGame?teamID=${reopened.code}`, { headers: from("198.51.100.8") })).json() as GameAnswer;
        check("and getGame with a real code never counts as a guess", known.reason === "no_game_available"
            && (await Promise.all(Array.from({ length: 25 }, () => fetch(`${server.apiUrl}/api/getGame?teamID=${reopened.code}`, { headers: from("198.51.100.8") }))))
                .every(response => response.status === 200));

        // Over all addresses: 600 unknown codes, then each address gets one a minute
        let spent = 0;
        let cut = 0;
        for (let a = 0; a < 40; a++) {
            const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => teamStatus(`2001:db8:77:${a.toString(16)}::1`, `y${a}x${i}`)));
            spent += answers.filter(status => status === 404).length;
            cut += answers.filter(status => status === 429).length;
        }
        const fresh = [await teamStatus("2001:db8:88::1", "qqqqqq"), await teamStatus("2001:db8:88::1", "qqqqqr")];
        check("800 unknown codes from 40 addresses: past about 600 they are refused, and a new address then gets one answer and 429",
            spent >= 550 && spent < 700 && cut > 100 && fresh.join(",") === "404,429", `${spent} answered 404, ${cut} refused; then ${fresh.join(",")}`);
        check("while that limit is spent, a friend with a real code still gets in", await teamStatus("2001:db8:99::1", reopened.code) === 426);

        for (const l of [...open.slice(1), elsewhere, reopened, ...again]) l.client.socket.close();
    } finally {
        await server.stop();
    }
}

async function pinned(): Promise<void> {
    console.log("\nA party that keeps asking for a game nobody joins");
    for (const [phase, port] of [["lookups", 18432], ["starts", 18456]] as const) {
        const server = await startServer(`pin-${phase}`, port, { parties: { teamMode: "squad", maxSize: 4 }, maxGames: 2, maxPlayersPerGame: 2 });
        try {
            const { leader, code } = await newLobby(server, { name: "holder" });
            const startedAt = Date.now();
            const result = await startParty(leader);
            const party = await getGame(server, code);
            // The solo game is full, so plain Play needs the party's slot
            const p1 = await joinedMode((await getGame(server)).address ?? "", "solo1");
            const p2 = await joinedMode((await getGame(server)).address ?? "", "solo2");
            let freedAfter: number | undefined;
            let third: Awaited<ReturnType<typeof joinedMode>> | undefined;
            while (Date.now() - startedAt < 60000 && freedAfter === undefined) {
                // The party keeps asking for its game, or keeps pressing Start
                if (phase === "lookups") await getGame(server, code);
                else await startParty(leader, 2000);
                const plain = await getGame(server);
                if (plain.success === true && plain.gameID === party.gameID) {
                    freedAfter = Date.now() - startedAt;
                    third = await joinedMode(plain.address ?? "", "solo3");
                }
                await sleep(4000);
            }
            const bound = phase === "lookups" ? 25000 : 55000;
            check(phase === "lookups"
                ? "asking for the party's game every 4 s does not keep it: plain Play gets the slot once it is idle"
                : "pressing Start every 4 s holds an empty game at most 30 s more: plain Play then gets the slot",
            result === "started" && party.gameID === 1 && p1.teamMode === TeamMode.Solo && p2.teamMode === TeamMode.Solo
            && freedAfter !== undefined && freedAfter <= bound && third?.teamMode === TeamMode.Solo,
            `${result} ${JSON.stringify(party)}, freed after ${freedAfter} ms`);
            if (phase === "lookups") check("the party's code then gives out no game", (await getGame(server, code)).success === false);
            for (const p of [p1, p2, third]) p?.player.leave();
            leader.socket.close();
        } finally {
            await server.stop();
        }
    }
}

async function guards(): Promise<void> {
    console.log("\nWho may enter a party's game, and lobby names");
    const server = await startServer("guards", 18454, { parties: { teamMode: "squad", maxSize: 3 }, maxGames: 2 });
    try {
        // Names that would become markup where the lobby is shown as a page
        const { leader, code } = await newLobby(server, { name: "<a href=//e.vil" });
        const friend = await joinLobby(server, code, { name: "<plaintext x" });
        const victim = await joinLobby(server, code, { name: "a&b\"c'd`e>f" });
        await until(() => (leader.last(CustomTeamMessages.Update)?.players as unknown[] | undefined)?.length === 3);
        const names = ((leader.last(CustomTeamMessages.Update)?.players ?? []) as Array<{ name: string }>).map(p => p.name);
        check("lobby names never carry < > & quotes or backtick, not even from a tag left open",
            names.length === 3 && names.every(n => !/[<>&"'`]/.test(n)) && names[2] === "abcdef", JSON.stringify(names));

        // The leader kicks a member, locks the lobby and starts
        leader.send({ type: CustomTeamMessages.KickPlayer, playerId: 2 });
        const kicked = await Promise.race([victim.closed, sleep(3000).then(() => undefined)]);
        leader.send({ type: CustomTeamMessages.Settings, locked: true });
        await until(() => leader.last(CustomTeamMessages.Settings)?.locked === true);
        const result = await startParty(leader);
        const g = await getGame(server, code);
        check("the kicked member is closed and the party starts without them",
            kicked?.code === 1000 && result === "started" && g.success === true, `${JSON.stringify(kicked)} ${result} ${JSON.stringify(g)}`);
        const address = g.address ?? "";
        check("the kicked member is sent no key; the others each get one of their own",
            victim.count(CustomTeamMessages.Started) === 0 && keyOf(leader) !== undefined && keyOf(friend) !== undefined && keyOf(leader) !== keyOf(friend),
            `${keyOf(leader)} ${keyOf(friend)}`);
        const a = await joinedMode(address, "leader", code, keyOf(leader));
        const b = await joinedMode(address, "friend", code, keyOf(friend));
        check("the party's two members join its game as one team, each with their key",
            a.teamMode === TeamMode.Squad && b.teamMode === TeamMode.Squad && a.teamID !== undefined && a.teamID === b.teamID,
            `${JSON.stringify(a.player.joined)} / ${JSON.stringify(b.player.joined)}`);
        const out = await joinedMode(address, "outcast", code);
        const stranger = await joinedMode(address, "stranger", code);
        check("the kicked member and a stranger with the code but no key are refused",
            out.player.joined === undefined && stranger.player.joined === undefined,
            `${JSON.stringify(out.player.joined)} / ${JSON.stringify(stranger.player.joined)}`);
        const twice = await joinedMode(address, "copycat", code, keyOf(leader));
        const wrong = await joinedMode(address, "forger", code, "A".repeat(22));
        const otherParty = await joinedMode(address, "mixup", "zzzzzz", keyOf(friend));
        check("the same key a second time, a made-up key and a key with another code are refused",
            twice.player.joined === undefined && wrong.player.joined === undefined && otherParty.player.joined === undefined,
            `${JSON.stringify(twice.player.joined)} / ${JSON.stringify(wrong.player.joined)} / ${JSON.stringify(otherParty.player.joined)}`);
        const guess = await joinedMode(address, "guesser", "zzzzzz");
        check("a code the game was not given is refused in a team game", guess.player.joined === undefined, JSON.stringify(guess.player.joined));
        b.player.leave();
        await b.player.closed;
        await sleep(200);
        const reused = await joinedMode(address, "friend again", code, keyOf(friend));
        check("a member whose connection closed cannot come back with the key already used", reused.player.joined === undefined,
            JSON.stringify(reused.player.joined));
        const plain = await getGame(server);
        const solo = await joinedMode(plain.address ?? "", "plain", code);
        check("a code sent to a solo game is ignored: the player joins solo",
            plain.gameID !== g.gameID && solo.teamMode === TeamMode.Solo, JSON.stringify(solo.player.joined));
        for (const p of [out, stranger, twice, wrong, otherParty, a, reused, guess, solo]) p.player.leave();
        for (const l of [leader, friend]) l.socket.close();
    } finally {
        await server.stop();
    }
}

async function idleSlots(): Promise<void> {
    console.log("\nAn unstarted game nobody uses");
    const server = await startServer("idle", 18446, { parties: { teamMode: "squad", maxSize: 4 }, maxGames: 2, maxPlayersPerGame: 2 });
    try {
        // A lone party gets a squad game and nobody joins it
        const { leader, code } = await newLobby(server, { name: "lonely" });
        const startedAt = Date.now();
        const result = await startParty(leader);
        const party = await getGame(server, code);
        check("the party gets a squad game in the second slot", result === "started" && party.gameID === 1, `${result} ${JSON.stringify(party)}`);
        const p1 = await joinedMode((await getGame(server)).address ?? "", "solo1");
        const p2 = await joinedMode((await getGame(server)).address ?? "", "solo2");
        const early = await getGame(server);
        check("while the party's game was handed out moments ago, it is kept (a full solo game: no game)",
            p1.teamMode === TeamMode.Solo && p2.teamMode === TeamMode.Solo && early.success === false, JSON.stringify(early));
        await sleep(Math.max(0, startedAt + 16000 - Date.now()));
        const later = await getGame(server);
        const third = later.address === undefined ? undefined : await joinedMode(later.address, "solo3");
        check("once it has sat empty and unstarted, plain Play gets that slot rebuilt as a solo game",
            later.success === true && later.gameID === 1 && third?.teamMode === TeamMode.Solo,
            `${JSON.stringify(later)} ${JSON.stringify(third?.player.joined)}`);
        check("the party's code no longer gives out the rebuilt game", (await getGame(server, code)).success === false);
        for (const p of [p1, p2, third]) p?.player.leave();
        leader.socket.close();
    } finally {
        await server.stop();
    }
}

async function deadWorkers(): Promise<void> {
    console.log("\nA game worker that dies or hangs while its game is built");
    const server = await startServer("dead", 18440, { parties: { teamMode: "squad", maxSize: 4 }, maxGames: 3 });
    const stopped: number[] = [];
    try {
        /** Presses Start and acts on the worker forked for the party's game as soon as it appears. */
        const startAndHit = async(leader: LobbyClient, signal: "SIGKILL" | "SIGSTOP", timeout: number): Promise<string> => {
            const before = new Set(server.workerPids());
            const start = startParty(leader, timeout);
            await until(() => {
                const fresh = server.workerPids().filter(pid => !before.has(pid));
                if (!fresh.length) return false;
                process.kill(fresh[0], signal);
                if (signal === "SIGSTOP") stopped.push(fresh[0]);
                return true;
            }, 5000);
            return await start;
        };

        const c = await newLobby(server, { name: "partyC" });
        const t0 = Date.now();
        const hung = await startAndHit(c.leader, "SIGSTOP", 45000);
        const waited = Date.now() - t0;
        check(`a worker that never reports its game ready is stopped and the party told NoGame (${Math.round(waited / 1000)} s)`,
            hung === "nogame" && waited >= 25000, hung);
        const info = await fetch(`${server.apiUrl}/api/serverInfo`);
        check("the server keeps answering serverInfo", info.ok);

        const a = await newLobby(server, { name: "partyA" });
        const killed = await startAndHit(a.leader, "SIGKILL", 8000);
        check("a worker killed while building the party's game: the party is told NoGame", killed === "nogame", killed);
        const b = await newLobby(server, { name: "partyB" });
        const again = await startParty(b.leader, 15000);
        const g = await getGame(server, b.code);
        const m = g.address === undefined ? undefined : await joinedMode(g.address, "memberB", b.code, keyOf(b.leader));
        check("the next party then gets a squad game in a fresh worker",
            again === "started" && g.success === true && m?.teamMode === TeamMode.Squad, `${again} ${JSON.stringify(g)} ${JSON.stringify(m?.player.joined)}`);
        check("the first lobby can start again", await startParty(a.leader, 15000) === "started");
        const plain = await getGame(server);
        check("plain Play still answers", plain.success === true, JSON.stringify(plain));

        m?.player.leave();
        for (const l of [a.leader, b.leader, c.leader]) l.socket.close();
    } finally {
        for (const pid of stopped) {
            try {
                process.kill(pid, "SIGCONT");
            } catch { /* already gone */ }
        }
        await server.stop();
    }
}

/** A new anonymous identity from the server: the token and the player id inside it */
async function identity(server: TestServer): Promise<{ token: string, id: string }> {
    const token = (await (await fetch(`${server.apiUrl}/api/identity`, { method: "POST" })).json() as { playerToken: string }).playerToken;
    return { token, id: token.split(".")[1] };
}

/** The members in a lobby client's last Update */
const membersOf = (client: LobbyClient): Array<{ name: string, isLeader?: boolean, loaded?: boolean, away?: boolean }> =>
    (client.last(CustomTeamMessages.Update)?.players ?? []) as Array<{ name: string, isLeader?: boolean, loaded?: boolean, away?: boolean }>;

/** Ends a lobby socket the way a reload or a lost connection does: no closing handshake */
function dropLobby(client: LobbyClient): Promise<{ code: number, reason: string }> {
    client.socket.terminate();
    return client.closed;
}

/** Sends Start and resolves with how long Started took to arrive (Infinity if it did not within `timeout`) */
async function timedStart(leader: LobbyClient, timeout: number): Promise<number> {
    const before = leader.count(CustomTeamMessages.Started);
    const t0 = Date.now();
    leader.send({ type: CustomTeamMessages.Start });
    const ok = await until(() => leader.count(CustomTeamMessages.Started) > before, timeout);
    return ok ? Date.now() - t0 : Infinity;
}

async function readiness(): Promise<void> {
    console.log("\nThe leader's Start waits for members still loading");
    // A 3 s wait instead of 20 s keeps the run short; the rule is the same
    const server = await startServer("ready", 19210, { parties: { teamMode: "squad", maxSize: 4 }, maxGames: 3 },
        { TUNING: JSON.stringify({ parties: { readyWait: 3 } }) });
    try {
        // Everyone ready: Start starts at once
        {
            const { leader, code } = await newLobby(server, { name: "lead1" });
            const a = await joinLobby(server, code, { name: "a1" });
            const b = await joinLobby(server, code, { name: "b1" });
            for (const c of [leader, a, b]) c.send({ type: CustomTeamMessages.Loaded, loaded: true });
            await sleep(200);
            const took = await timedStart(leader, 3000);
            // The others' Started follows the leader's at once: a moment for it to arrive
            await until(() => [a, b].every(c => c.count(CustomTeamMessages.Started) > 0), 1000);
            check(`all members ready: Start starts at once (${took} ms) and nobody is shown waiting`,
                took < 1000 && [leader, a, b].every(c => c.count(CustomTeamMessages.Started) === 1)
                && membersOf(leader).every(m => m.loaded === undefined), `${took} ${JSON.stringify(membersOf(leader))}`);
            for (const c of [leader, a, b]) c.socket.close();
        }

        // One member never ready: everyone sees who, the leader sees the wait, the match starts after it
        {
            const { leader, code } = await newLobby(server, { name: "lead2" });
            const slow = await joinLobby(server, code, { name: "slow2" });
            const quick = await joinLobby(server, code, { name: "quick2" });
            leader.send({ type: CustomTeamMessages.Loaded, loaded: true });
            quick.send({ type: CustomTeamMessages.Loaded, loaded: true });
            slow.send({ type: CustomTeamMessages.Loaded, loaded: false });
            const shown = await until(() => membersOf(quick).find(m => m.name === "slow2")?.loaded === false);
            check("a member still loading is shown so to everyone (loaded: false)", shown, JSON.stringify(membersOf(quick)));
            const t0 = Date.now();
            leader.send({ type: CustomTeamMessages.Start });
            const waitShown = await until(() => typeof leader.last(CustomTeamMessages.Update)?.waitMs === "number");
            const waitMs = leader.last(CustomTeamMessages.Update)?.waitMs as number | undefined;
            check(`the leader's Start waits, and the lobby says for how long (${waitMs} ms)`,
                waitShown && waitMs !== undefined && waitMs > 2000 && waitMs <= 3000 && leader.count(CustomTeamMessages.Started) === 0,
                JSON.stringify(leader.last(CustomTeamMessages.Update)));
            await until(() => leader.count(CustomTeamMessages.Started) > 0, 6000);
            const after = Date.now() - t0;
            // The lobby sends the other members' Started, and the update that ends the wait,
            // right after the leader's: they are given a moment to arrive before being looked at
            await until(() => [leader, slow, quick].every(c => c.count(CustomTeamMessages.Started) > 0)
                && leader.last(CustomTeamMessages.Update)?.waitMs === undefined, 1000);
            check(`a member who never gets ready holds the start only for the wait (${after} ms)`,
                after >= 2800 && after < 4500 && [leader, slow, quick].every(c => c.count(CustomTeamMessages.Started) === 1),
                `${after} ms`);
            check("the member still loading gets a key all the same, and the wait is over",
                keyOf(slow) !== undefined && leader.last(CustomTeamMessages.Update)?.waitMs === undefined, JSON.stringify(leader.last(CustomTeamMessages.Update)));
            // Ready later: they join with their key while the match takes joins
            slow.send({ type: CustomTeamMessages.Loaded, loaded: true });
            await sleep(1500);
            const g = await getGame(server, code);
            const late = await joinedMode(g.address ?? "", "slow2", code, keyOf(slow));
            const lead = await joinedMode(g.address ?? "", "lead2", code, keyOf(leader));
            check("once ready, the late member joins the party's match with their key, on the party's team",
                late.teamMode === TeamMode.Squad && late.teamID !== undefined && late.teamID === lead.teamID,
                `${JSON.stringify(late.player.joined)} / ${JSON.stringify(lead.player.joined)}`);
            for (const p of [late, lead]) p.player.leave();
            for (const c of [leader, slow, quick]) c.socket.close();
        }

        // Start twice: the second starts at once
        {
            const { leader, code } = await newLobby(server, { name: "lead3" });
            const slow = await joinLobby(server, code, { name: "slow3" });
            slow.send({ type: CustomTeamMessages.Loaded, loaded: false });
            await until(() => membersOf(leader).some(m => m.loaded === false));
            leader.send({ type: CustomTeamMessages.Start });
            await until(() => typeof leader.last(CustomTeamMessages.Update)?.waitMs === "number");
            await sleep(300);
            const took = await timedStart(leader, 2000);
            await sleep(3500); // past the wait: no second match
            check(`the leader pressing Start again starts at once (${took} ms), and only one match is started`,
                took < 1000 && leader.count(CustomTeamMessages.Started) === 1 && slow.count(CustomTeamMessages.Started) === 1,
                `${took} ms, ${leader.count(CustomTeamMessages.Started)} Started`);
            for (const c of [leader, slow]) c.socket.close();
        }

        // Ready during the wait: starts at once
        {
            const { leader, code } = await newLobby(server, { name: "lead4" });
            const slow = await joinLobby(server, code, { name: "slow4" });
            slow.send({ type: CustomTeamMessages.Loaded, loaded: false });
            await until(() => membersOf(leader).some(m => m.loaded === false));
            leader.send({ type: CustomTeamMessages.Start });
            await until(() => typeof leader.last(CustomTeamMessages.Update)?.waitMs === "number");
            await sleep(500);
            const t0 = Date.now();
            slow.send({ type: CustomTeamMessages.Loaded, loaded: true });
            await until(() => leader.count(CustomTeamMessages.Started) > 0, 3000);
            const took = Date.now() - t0;
            check(`the last member getting ready during the wait starts the match at once (${took} ms)`, took < 1000, `${took} ms`);
            for (const c of [leader, slow]) c.socket.close();
        }

        // A member leaving while the lobby waits
        {
            const { leader, code } = await newLobby(server, { name: "lead5" });
            const slow = await joinLobby(server, code, { name: "slow5" });
            const stay = await joinLobby(server, code, { name: "stay5" });
            slow.send({ type: CustomTeamMessages.Loaded, loaded: false });
            await until(() => membersOf(leader).some(m => m.loaded === false));
            leader.send({ type: CustomTeamMessages.Start });
            await until(() => typeof leader.last(CustomTeamMessages.Update)?.waitMs === "number");
            await sleep(300);
            const t0 = Date.now();
            slow.socket.close(LOBBY_LEAVE_CODE);
            await until(() => leader.count(CustomTeamMessages.Started) > 0, 3000);
            const took = Date.now() - t0;
            // The other member's Started and the update without the one who left follow at once
            await until(() => stay.count(CustomTeamMessages.Started) > 0 && membersOf(leader).length === 2, 1000);
            check(`the member still loading leaves during the wait: the match starts at once for the rest (${took} ms)`,
                took < 1000 && stay.count(CustomTeamMessages.Started) === 1 && membersOf(leader).length === 2, `${took} ms ${JSON.stringify(membersOf(leader))}`);
            for (const c of [leader, stay]) c.socket.close();
        }

        // Start, Start now, and a stray third Start right after: one match, one key each
        {
            const lead = await identity(server);
            const { leader, code } = await newLobby(server, { name: "lead7", token: lead.token });
            const quick = await joinLobby(server, code, { name: "quick7" });
            const slow = await joinLobby(server, code, { name: "slow7" });
            for (const c of [leader, quick]) c.send({ type: CustomTeamMessages.Loaded, loaded: true });
            slow.send({ type: CustomTeamMessages.Loaded, loaded: false });
            await until(() => membersOf(leader).some(m => m.loaded === false));
            leader.send({ type: CustomTeamMessages.Start });
            await until(() => typeof leader.last(CustomTeamMessages.Update)?.waitMs === "number");
            leader.send({ type: CustomTeamMessages.Start });
            await sleep(30);
            leader.send({ type: CustomTeamMessages.Start });
            await until(() => quick.count(CustomTeamMessages.Started) > 0, 3000);
            const g = await getGame(server, code);
            const firstSlowKey = keyOf(slow);
            await sleep(3800); // past another wait, had one begun
            const counts = [leader, quick, slow].map(c => c.count(CustomTeamMessages.Started));
            const waitAfter = [leader, quick, slow].some(c => c.messages.some((m, i) =>
                m.type === CustomTeamMessages.Update && typeof m.waitMs === "number"
                && i > c.messages.findIndex(n => n.type === CustomTeamMessages.Started)));
            const late = await joinedMode(g.address ?? "", "slow7", code, firstSlowKey);
            check("a stray Start right after Start now starts nothing more: one Started each, no new wait, the slow member's key still works",
                counts.every(n => n === 1) && !waitAfter && late.player.joined !== undefined,
                `Started ${counts.join("/")}, wait after start ${waitAfter}, joined ${JSON.stringify(late.player.joined)}`);
            late.player.leave();
            for (const c of [leader, quick, slow]) c.socket.close(LOBBY_LEAVE_CODE);
        }

        // The member still loading reloads during the wait: the match waits for them
        {
            const ids = await Promise.all([0, 1, 2].map(() => identity(server)));
            const { leader, code } = await newLobby(server, { name: "lead8", token: ids[0].token });
            const quick = await joinLobby(server, code, { name: "quick8", token: ids[1].token });
            const slow = await joinLobby(server, code, { name: "slow8", token: ids[2].token });
            for (const c of [leader, quick]) c.send({ type: CustomTeamMessages.Loaded, loaded: true });
            slow.send({ type: CustomTeamMessages.Loaded, loaded: false });
            await until(() => membersOf(leader).some(m => m.loaded === false));
            leader.send({ type: CustomTeamMessages.Start });
            await until(() => typeof leader.last(CustomTeamMessages.Update)?.waitMs === "number");
            await sleep(300);
            await dropLobby(slow);
            await sleep(600);
            const notYet = leader.count(CustomTeamMessages.Started) === 0
                && membersOf(leader).find(m => m.name === "slow8")?.away === true;
            const back = await joinLobby(server, code, { name: "slow8", token: ids[2].token, rejoin: "1" });
            back.send({ type: CustomTeamMessages.Loaded, loaded: true });
            const started = await until(() => back.count(CustomTeamMessages.Started) > 0 && leader.count(CustomTeamMessages.Started) > 0, 2000);
            const g = await getGame(server, code);
            const joined = await joinedMode(g.address ?? "", "slow8", code, keyOf(back));
            check("a member still loading whose page reloads during the wait keeps the place; the match starts when they are back and ready, with a key for them",
                notYet && started && joined.teamMode === TeamMode.Squad,
                `waited ${notYet}, started ${started}, ${JSON.stringify(joined.player.joined)} ${JSON.stringify(membersOf(leader))}`);
            joined.player.leave();
            for (const c of [leader, quick, back]) c.socket.close(LOBBY_LEAVE_CODE);
        }

        // The same, but they come back only after the wait ran out: they get their key then
        {
            const ids = await Promise.all([0, 1].map(() => identity(server)));
            const { leader, code } = await newLobby(server, { name: "lead9", token: ids[0].token });
            const slow = await joinLobby(server, code, { name: "slow9", token: ids[1].token });
            leader.send({ type: CustomTeamMessages.Loaded, loaded: true });
            slow.send({ type: CustomTeamMessages.Loaded, loaded: false });
            await until(() => membersOf(leader).some(m => m.loaded === false));
            leader.send({ type: CustomTeamMessages.Start });
            await until(() => typeof leader.last(CustomTeamMessages.Update)?.waitMs === "number");
            await dropLobby(slow);
            const started = await until(() => leader.count(CustomTeamMessages.Started) > 0, 4500);
            const back = await joinLobby(server, code, { name: "slow9", token: ids[1].token, rejoin: "1" });
            const keyed = await until(() => keyOf(back) !== undefined, 2000);
            const g = await getGame(server, code);
            const joined = await joinedMode(g.address ?? "", "slow9", code, keyOf(back));
            check("a member who reloads during the wait and is back after the match started is sent Started with a key, and gets in",
                started && keyed && joined.teamMode === TeamMode.Squad, `started ${started}, keyed ${keyed}, ${JSON.stringify(joined.player.joined)}`);
            joined.player.leave();
            for (const c of [leader, back]) c.socket.close(LOBBY_LEAVE_CODE);
        }

        // A page that never says whether it is ready (an older client) is not waited for
        {
            const { leader, code } = await newLobby(server, { name: "lead6" });
            const old = await joinLobby(server, code, { name: "old6" });
            await sleep(200);
            const took = await timedStart(leader, 3000);
            check(`a member whose page never reports is taken to be ready: Start starts at once (${took} ms)`,
                took < 1000 && old.count(CustomTeamMessages.Started) === 1, `${took} ms`);
            for (const c of [leader, old]) c.socket.close();
        }
    } finally {
        await server.stop();
    }
}

async function keptPlaces(): Promise<void> {
    console.log("\nA lobby keeps the place of a leader, or of its last member, for a reload");
    const server = await startServer("kept", 19220, { parties: { teamMode: "squad", maxSize: 2 }, maxGames: 2 },
        { TUNING: JSON.stringify({ parties: { keepPlaceFor: 3 } }) });
    try {
        const lead = await identity(server);
        const friend = await identity(server);
        const stranger = await identity(server);

        // The leader reloads while a member is there
        {
            const { leader, code } = await newLobby(server, { name: "boss", token: lead.token });
            const member = await joinLobby(server, code, { name: "pal", token: friend.token });
            await dropLobby(leader);
            const away = await until(() => membersOf(member)[0]?.away === true && member.last(CustomTeamMessages.Update)?.isLeader === false);
            check("the leader's page goes: the member sees the leader's place kept (away), and does not lead",
                away, JSON.stringify(member.last(CustomTeamMessages.Update)));
            const full = await upgradeStatus(server, { teamID: code, token: stranger.token });
            check("while kept, the place still counts: another player is refused from the full lobby (HTTP 409)", full === 409, `status ${full}`);
            const back = await joinLobby(server, code, { name: "boss", token: lead.token, rejoin: "1" });
            check("the leader comes back within the time with the same id: leads again, first in the list",
                back.last(CustomTeamMessages.Join)?.isLeader === true
                && await until(() => membersOf(member).length === 2 && membersOf(member)[0]?.away === undefined && membersOf(member)[0]?.name === "boss"),
                JSON.stringify(membersOf(member)));
            back.socket.close();
            member.socket.close();
        }

        // A lone leader reloads: the lobby and its invite link stay
        {
            const { leader, code } = await newLobby(server, { name: "solo", token: lead.token });
            await dropLobby(leader);
            await sleep(300);
            const linkStatus = (await fetch(`${server.apiUrl}/team?teamID=${code}`)).status;
            check("a lone leader's page goes: the lobby is kept and its code still answers (HTTP 426 to a plain GET, not 404)",
                linkStatus === 426, `status ${linkStatus}`);
            // Someone else with the invite link takes a place, but not the lead
            const guest = await joinLobby(server, code, { name: "guest", token: stranger.token });
            check("another player with the invite joins the kept lobby as a member, not as its leader",
                guest.last(CustomTeamMessages.Join)?.isLeader === false && membersOf(guest)[0]?.away === true, JSON.stringify(membersOf(guest)));
            const back = await joinLobby(server, code, { name: "solo", token: lead.token, rejoin: "1" });
            check("the leader comes back and leads again; the guest stays a member",
                back.last(CustomTeamMessages.Join)?.isLeader === true
                && await until(() => guest.last(CustomTeamMessages.Update)?.isLeader === false && membersOf(guest).length === 2 && membersOf(guest)[0]?.away === undefined),
                JSON.stringify(guest.last(CustomTeamMessages.Update)));
            back.socket.close(LOBBY_LEAVE_CODE);
            guest.socket.close(LOBBY_LEAVE_CODE);
        }

        // Nobody comes back: the place goes, the lead passes on, the lobby is removed
        {
            const { leader, code } = await newLobby(server, { name: "gone", token: lead.token });
            const member = await joinLobby(server, code, { name: "pal", token: friend.token });
            await dropLobby(leader);
            const passed = await until(() => member.last(CustomTeamMessages.Update)?.isLeader === true && membersOf(member).length === 1, 5000);
            check("a leader who does not come back loses the place after the time; the member then leads", passed,
                JSON.stringify(member.last(CustomTeamMessages.Update)));
            await dropLobby(member);
            await sleep(500);
            const kept = (await fetch(`${server.apiUrl}/team?teamID=${code}`)).status;
            await sleep(3200);
            const removed = (await fetch(`${server.apiUrl}/team?teamID=${code}`)).status;
            check("the last member's place is kept, then the lobby is removed after the time (426, then 404)",
                kept === 426 && removed === 404, `${kept} then ${removed}`);
            const late = openLobby(server, { teamID: code, token: friend.token, rejoin: "1" });
            let refused = false;
            try {
                await late.opened;
            } catch {
                refused = true;
            }
            check("coming back after that finds no lobby", refused);
        }

        // Leaving on purpose, and a page with no id, keep nothing
        {
            const { leader, code } = await newLobby(server, { name: "quit", token: lead.token });
            leader.socket.close(LOBBY_LEAVE_CODE);
            await leader.closed;
            await sleep(300);
            const left = (await fetch(`${server.apiUrl}/team?teamID=${code}`)).status;
            const anon = await newLobby(server, { name: "anon" });
            await dropLobby(anon.leader);
            await sleep(300);
            const anonStatus = (await fetch(`${server.apiUrl}/team?teamID=${anon.code}`)).status;
            check("a leader who leaves on purpose, or one without an id, does not keep the lobby (404 at once)",
                left === 404 && anonStatus === 404, `${left} ${anonStatus}`);
        }

        // The same id is needed: a reload with another id does not get the lead
        {
            const { leader, code } = await newLobby(server, { name: "real", token: lead.token });
            await dropLobby(leader);
            await sleep(200);
            const impostor = await joinLobby(server, code, { name: "real", token: stranger.token, rejoin: "1" });
            const forged = openLobby(server, { teamID: code, name: "real", token: `${lead.token.split(".").slice(0, 2).join(".")}.${"B".repeat(22)}`, rejoin: "1" });
            await Promise.race([forged.opened, forged.closed]).catch(() => { /* refused: the lobby is full */ });
            await sleep(300);
            check("a different player, or a forged token with the leader's id, cannot take the kept place",
                impostor.last(CustomTeamMessages.Join)?.isLeader === false && forged.count(CustomTeamMessages.Join) === 0,
                `${JSON.stringify(impostor.last(CustomTeamMessages.Join))} forged joined ${forged.count(CustomTeamMessages.Join)}`);
            for (const c of [impostor, forged]) c.socket.close(LOBBY_LEAVE_CODE);
        }
    } finally {
        await server.stop();
    }
}

async function partyKeys(): Promise<void> {
    console.log("\nKeys to a party's match: a reload mid-match, a member removed after the start");
    const server = await startServer("keys", 19230, { parties: { teamMode: "squad", maxSize: 4 }, maxGames: 3 });
    try {
        const lead = await identity(server);
        const friend = await identity(server);
        const third = await identity(server);
        const { leader, code } = await newLobby(server, { name: "boss", token: lead.token });
        const member = await joinLobby(server, code, { name: "pal", token: friend.token });
        const extra = await joinLobby(server, code, { name: "extra", token: third.token });
        check("Start sends each member a key of its own", await startParty(leader) === "started"
            && await until(() => keyOf(member) !== undefined && keyOf(extra) !== undefined)
            && new Set([keyOf(leader), keyOf(member), keyOf(extra)]).size === 3);
        const g = await getGame(server, code);
        const address = g.address ?? "";
        // Before the members have joined, places are free: a stranger with the code alone takes none
        const early = await joinedMode(address, "stranger", code);
        check("a stranger with the party's code but no key is refused while the party's places are still free",
            early.player.joined === undefined, JSON.stringify(early.player.joined));
        const a = await joinedMode(address, "boss", code, keyOf(leader));
        const b = await joinedMode(address, "pal", code, keyOf(member));

        // The member reloads mid-match: both sockets go, the page comes back to the lobby
        const oldKey = keyOf(member);
        b.player.socket.terminate();
        await dropLobby(member);
        await sleep(300);
        const again = await joinLobby(server, code, { name: "pal", token: friend.token, rejoin: "1" });
        const fresh = await until(() => keyOf(again) !== undefined);
        check("a member back in the lobby after a reload mid-match is sent Started with a new key",
            fresh && keyOf(again) !== oldKey, `${keyOf(again)} vs ${oldKey}`);
        const rejoined = await joinedMode(address, "pal", code, keyOf(again));
        check("with it they rejoin the party's match on the party's team",
            rejoined.teamMode === TeamMode.Squad && rejoined.teamID === a.teamID, JSON.stringify(rejoined.player.joined));
        const stale = await joinedMode(address, "pal", code, oldKey);
        check("the old key does not work again", stale.player.joined === undefined);

        // The leader removes a member who has not joined yet: their unused key is taken back
        const extraKey = keyOf(extra);
        const extraIndex = membersOf(leader).findIndex(m => m.name === "extra");
        leader.send({ type: CustomTeamMessages.KickPlayer, playerId: extraIndex });
        await Promise.race([extra.closed, sleep(3000)]);
        await sleep(300);
        const removed = await joinedMode(address, "extra", code, extraKey);
        check("a member removed after the start cannot use the key they were sent", removed.player.joined === undefined);

        // Someone who joins the lobby after the start has no key to this match
        const newcomer = await joinLobby(server, code, { name: "late", token: third.token });
        await sleep(500);
        check("a member who joins after the start is sent no key to the running match", newcomer.count(CustomTeamMessages.Started) === 0);

        for (const p of [early, a, rejoined, stale, removed]) p.player.leave();
        for (const c of [leader, again, newcomer]) c.socket.close();
    } finally {
        await server.stop();
    }
}

async function repeatedStarts(): Promise<void> {
    console.log("\nStart again while the party's match has not begun");
    // Four places a match: two parties of two fit in one
    const server = await startServer("restart", 19270, { parties: { teamMode: "squad", maxSize: 4 }, maxGames: 3, maxPlayersPerGame: 4 });
    try {
        const ids = await Promise.all([0, 1, 2, 3].map(() => identity(server)));
        const A = await newLobby(server, { name: "a0", token: ids[0].token });
        const a1 = await joinLobby(server, A.code, { name: "a1", token: ids[1].token });
        check("party A starts", await startParty(A.leader) === "started" && await until(() => keyOf(a1) !== undefined));
        const g = await getGame(server, A.code);
        const firstMemberKey = keyOf(a1);
        const p0 = await joinedMode(g.address ?? "", "a0", A.code, keyOf(A.leader));

        // The leader presses Start again; the member has not connected yet
        A.leader.send({ type: CustomTeamMessages.Start });
        await sleep(500);
        const p1 = await joinedMode(g.address ?? "", "a1", A.code, firstMemberKey);
        check("a second Start sends the member nothing new, and the key they already have still works",
            a1.count(CustomTeamMessages.Started) === 1 && p1.player.joined !== undefined,
            `${a1.count(CustomTeamMessages.Started)} Started, joined ${JSON.stringify(p1.player.joined)}`);

        // The leader, who is in the match, sends Start once more: nothing changes
        A.leader.send({ type: CustomTeamMessages.Start });
        await sleep(500);
        check("Start from a leader already in the match sends nobody a new key",
            A.leader.count(CustomTeamMessages.Started) === 1 && a1.count(CustomTeamMessages.Started) === 1,
            `${A.leader.count(CustomTeamMessages.Started)} / ${a1.count(CustomTeamMessages.Started)}`);

        // No place is held for keys nobody will use: the next party of two fits in the same match
        const B = await newLobby(server, { name: "b0", token: ids[2].token });
        const b1 = await joinLobby(server, B.code, { name: "b1", token: ids[3].token });
        check("party B starts", await startParty(B.leader) === "started" && await until(() => keyOf(b1) !== undefined));
        const gb = await getGame(server, B.code);
        check(`the next party is sent to the same match, which has two places free (game ${gb.gameID}, party A in ${g.gameID})`,
            gb.gameID === g.gameID, JSON.stringify(gb));

        // The leader leaves the match before it begins and presses Start: a new key for the leader only
        const oldKey = keyOf(A.leader);
        p0.player.leave();
        await p0.player.closed;
        await sleep(300);
        A.leader.send({ type: CustomTeamMessages.Start });
        const fresh = await until(() => A.leader.count(CustomTeamMessages.Started) === 2, 3000);
        await sleep(300);
        const again = await joinedMode(g.address ?? "", "a0", A.code, keyOf(A.leader));
        check("a leader who left the match before it began gets a new key with Start, the member none, and the leader gets back in",
            fresh && keyOf(A.leader) !== oldKey && a1.count(CustomTeamMessages.Started) === 1 && again.teamID === p1.teamID,
            `fresh ${fresh}, member Started ${a1.count(CustomTeamMessages.Started)}, ${JSON.stringify(again.player.joined)} vs ${JSON.stringify(p1.player.joined)}`);
        for (const p of [p1, again]) p.player.leave();
        for (const c of [A.leader, a1, B.leader, b1]) c.socket.close(LOBBY_LEAVE_CODE);
    } finally {
        await server.stop();
    }
}

async function keptLobbyLimit(): Promise<void> {
    console.log("\nA lobby kept for a reload does not count against the per-address lobby limit");
    const server = await startServer("keptlimit", 19290, { parties: { teamMode: "squad", maxSize: 2 }, maxCustomTeams: 3, maxGames: 1 },
        { TUNING: JSON.stringify({ parties: { keepPlaceFor: 5 } }) });
    try {
        const ids = await Promise.all([0, 1, 2, 3].map(() => identity(server)));
        const open = await Promise.all(ids.slice(0, 3).map((id, i) => newLobby(server, { name: `p${i}`, token: id.token })));
        check("maxCustomTeams 3: three lobbies open, a fourth is refused (HTTP 429)", await upgradeStatus(server) === 429);
        // All three pages go without leaving (closed tabs, lost connections): the lobbies are kept
        await Promise.all(open.map(o => dropLobby(o.leader)));
        await sleep(300);
        const kept = (await fetch(`${server.apiUrl}/team?teamID=${open[0].code}`)).status;
        const fourth = await upgradeStatus(server, { token: ids[3].token });
        check("with only kept lobbies at the address, a fourth lobby opens at once (101) while they are still kept (426)",
            fourth === 101 && kept === 426, `fourth ${fourth}, kept ${kept}`);
        // A leader coming back to a kept lobby is let in even at the limit
        const extra = await Promise.all([newLobby(server), newLobby(server), newLobby(server)]);
        const back = await joinLobby(server, open[0].code, { name: "p0", token: ids[0].token, rejoin: "1" });
        check("a leader coming back to a kept lobby gets it back even with the limit reached",
            back.last(CustomTeamMessages.Join)?.isLeader === true, JSON.stringify(back.last(CustomTeamMessages.Join)));
        for (const c of [back, ...extra.map(e => e.leader)]) c.socket.close(LOBBY_LEAVE_CODE);
        await sleep(300);
        check("once those close, a new lobby opens again", await upgradeStatus(server) === 101);
    } finally {
        await server.stop();
    }
}

async function sizeLimit(): Promise<void> {
    console.log("\nA match never holds more participants than its limit");
    // The village fills itself with bots; here up to the limit, fast, so bots and players race
    const server = await startServer("limit30", 19240, { map: "village", maxGames: 1, maxPlayersPerGame: 30 },
        { TUNING: JSON.stringify({ match: { targetParticipants: 30, botFillDelay: 0, botFillInterval: 0.05 } }) });
    try {
        const first = await getGame(server);
        const opener = await joinedMode(first.address ?? "", "opener");
        await sleep(600); // bots start arriving
        // Forty more at once, straight to the game, past matchmaking
        const crowd = Array.from({ length: 40 }, (_, i) => play(first.address ?? "", `crowd${i}`));
        // Each of the forty is either in or told the match is full within moments. Not a fixed
        // long wait: a match under way loses participants, and every death frees a place.
        const closes = await Promise.all(crowd.map(async p => {
            let closed: { code: number, reason: string } | undefined;
            void p.closed.then(c => { closed = c; });
            for (const deadline = Date.now() + 10000; closed === undefined && p.joined === undefined && Date.now() < deadline;) await sleep(25);
            return closed;
        }));
        await sleep(1500);
        const joined = crowd.filter(p => p.joined !== undefined).length;
        const full = closes.filter(c => c?.code === DisconnectCode.GameFull);
        const others = closes.filter(c => c !== undefined && c.code !== DisconnectCode.GameFull);
        const seen = Math.max(opener.player.maxAlive, ...crowd.map(p => p.maxAlive));
        check(`forty joins at once with bots filling: at most 30 alive in any update (largest seen ${seen}; ${joined} joined, ${full.length} told the match is full)`,
            seen <= 30 && seen >= 29 && joined + full.length === 40 && others.length === 0 && full.every(c => c?.reason === "This match is full."),
            `others ${JSON.stringify(others.slice(0, 3))}`);
        // Matchmaking sends no one into a full match: with one slot it says no game. A
        // participant who died meanwhile has freed a place, and only that many are handed out.
        const aliveBefore = opener.player.alive;
        const answers = await Promise.all(Array.from({ length: 10 }, () => getGame(server)));
        await sleep(100);
        const free = Math.max(0, 30 - Math.min(aliveBefore, opener.player.alive));
        const handed = answers.filter(a => a.success).length;
        check(`matchmaking then hands out no more places than the match has free (${free} free, ${handed} handed out of 10 asked)`,
            handed <= free && answers.every(a => a.success || a.reason === "no_game_available"), JSON.stringify(answers.find(a => !a.success) ?? answers[0]));
        for (const p of [opener.player, ...crowd]) p.leave();
    } finally {
        await server.stop();
    }

    // Slow joins: the sockets open at once but their join packets come seconds
    // later, while bots keep filling. Bots must leave those places free.
    const server3 = await startServer("limit30c", 19245, { map: "village", maxGames: 1, maxPlayersPerGame: 30 },
        { TUNING: JSON.stringify({ match: { targetParticipants: 30, botFillDelay: 0, botFillInterval: 0.05 } }) });
    try {
        const first = await getGame(server3);
        const opener = await joinedMode(first.address ?? "", "opener");
        await sleep(300);
        const slow = Array.from({ length: 20 }, (_, i) => play(first.address ?? "", `slow${i}`, undefined, undefined, 2500));
        await Promise.all(slow.map(p => Promise.race([p.closed, until(() => p.joined !== undefined, 10000)])));
        await sleep(2000);
        const joined = slow.filter(p => p.joined !== undefined).length;
        const seen = Math.max(opener.player.maxAlive, ...slow.map(p => p.maxAlive));
        check(`twenty slow joins while bots fill: at most 30 alive in any update (largest seen ${seen}), all ${joined} joined`,
            seen <= 30 && joined === 20, `${seen} alive, ${joined} joined`);
        for (const p of [opener.player, ...slow]) p.leave();
    } finally {
        await server3.stop();
    }

    // Matchmaking itself: forty players ask at once; no game is handed more than it holds
    const server2 = await startServer("limit30b", 19250, { map: "village", maxGames: 3, maxPlayersPerGame: 30 },
        { TUNING: JSON.stringify({ match: { targetParticipants: 30, botFillDelay: 0, botFillInterval: 0.05 } }) });
    try {
        const answers = await Promise.all(Array.from({ length: 40 }, () => getGame(server2)));
        const perGame = new Map<number, number>();
        for (const a of answers) if (a.gameID !== undefined) perGame.set(a.gameID, (perGame.get(a.gameID) ?? 0) + 1);
        const players = answers.map((a, i) => play(a.address ?? "", `asker${i}`));
        await Promise.all(players.map(p => Promise.race([p.closed, until(() => p.joined !== undefined, 15000)])));
        await sleep(3000);
        const seen = Math.max(...players.map(p => p.maxAlive));
        const joined = players.filter(p => p.joined !== undefined).length;
        check(`forty asking matchmaking at once: no game handed more than 30 (${[...perGame.values()].join(", ")}), at most 30 alive in any update (${seen}), all ${joined} placed`,
            [...perGame.values()].every(n => n <= 30) && seen <= 30 && joined === 40, JSON.stringify([...perGame]));
        for (const p of players) p.leave();
    } finally {
        await server2.stop();
    }
}

async function addressLimit(): Promise<void> {
    console.log("\nA player over a per-address limit is told so");
    const server = await startServer("address", 19260, { maxGames: 1, maxSimultaneousConnections: 2, maxJoinAttempts: { count: 6, duration: 60000 } });
    try {
        const g = await getGame(server);
        const a = await joinedMode(g.address ?? "", "home1");
        const b = await joinedMode(g.address ?? "", "home2");
        const third = play(g.address ?? "", "home3");
        const closed = await Promise.race([third.closed, sleep(5000).then(() => undefined)]);
        check("a third socket from one address (limit 2) opens and is closed at once with 4005 and a plain reason",
            closed?.code === DisconnectCode.TooManyFromAddress && /Too many players are connected from your network/.test(closed.reason)
            && third.joined === undefined, JSON.stringify(closed));
        const before = a.player.updates;
        await sleep(1000);
        check("the players already in the match play on (updates keep coming)",
            a.player.updates > before + 20 && b.player.socket.readyState === WebSocket.OPEN, `${a.player.updates - before} updates`);
        // The refused socket did not count: one leaves, and the next one gets in
        b.player.leave();
        await b.player.closed;
        await sleep(200);
        const c = await joinedMode(g.address ?? "", "home3");
        check("once one leaves, the next player from that address gets in", c.teamMode === TeamMode.Solo, JSON.stringify(c.player.joined));
        // Join attempts: six a minute; the seventh is told the same way
        const tries: Player[] = [];
        for (let i = 0; i < 3; i++) {
            const t = play(g.address ?? "", `try${i}`);
            tries.push(t);
            await Promise.race([t.closed, sleep(1500)]);
            t.leave();
            await sleep(100);
        }
        const last = play(g.address ?? "", "try-last");
        const lastClose = await Promise.race([last.closed, sleep(5000).then(() => undefined)]);
        check("past the join attempts a minute, the socket is closed with 4005 too",
            lastClose?.code === DisconnectCode.TooManyFromAddress, JSON.stringify(lastClose));
        for (const p of [a.player, c.player]) p.leave();
    } finally {
        await server.stop();
    }
}

/**
 * An unstarted game an earlier party left (or nobody connected to), handed to a
 * party more than `partyHoldMs` (30 s) after that game's first party hand-out,
 * so the hand-out keeps nothing busy. Three servers run side by side to keep the
 * waits short; their checks are reported in order once all three are done.
 */
async function staleGames(): Promise<void> {
    console.log("\nAn unstarted game an earlier party left");
    type Result = [name: string, ok: boolean, detail: string];
    const forgot = (server: TestServer, reason: string): string[] =>
        server.output().split("\n").filter(line => line.includes("A party lobby forgot game") && line.includes(reason));

    // A party that joins and leaves before the start, and one that never connects:
    // later parties, and the same party again, still get into that game
    const reuse = async(): Promise<Result[]> => {
        const out: Result[] = [];
        const server = await startServer("stale", 18460, {
            map: "village", minTeamsToStart: 2, maxGames: 3, maxPlayersPerGame: 80, parties: { teamMode: "squad", maxSize: 4 }
        });
        try {
            const A = await newLobby(server, { name: "a0" });
            const a1 = await joinLobby(server, A.code, { name: "a1" });
            const firstAt = Date.now();
            const startedA = await startParty(A.leader);
            const ga = await getGame(server, A.code);
            const p0 = await joinedMode(ga.address ?? "", "a0", A.code, keyOf(A.leader));
            const p1 = await joinedMode(ga.address ?? "", "a1", A.code, keyOf(a1));
            await sleep(1500);
            p0.player.leave();
            p1.player.leave();
            const C = await newLobby(server, { name: "c0" });
            const startedC = await startParty(C.leader);
            const gc = await getGame(server, C.code);
            C.leader.socket.close(LOBBY_LEAVE_CODE);
            out.push(["party A joins and leaves before the start; lobby C is sent to the same game and nobody connects",
                startedA === "started" && ga.gameID === 1 && p0.teamMode === TeamMode.Squad && p1.teamMode === TeamMode.Squad
                && startedC === "started" && gc.gameID === ga.gameID,
                `${startedA} ${JSON.stringify(ga)} ${JSON.stringify(p0.player.joined)} ${JSON.stringify(p1.player.joined)} ${startedC} ${JSON.stringify(gc)}`]);

            // Past the 30 s after the first hand-out and 15 s after the game emptied: the game is idle
            await sleep(Math.max(0, firstAt + 32000 - Date.now()));
            const B = await newLobby(server, { name: "b0" });
            const b1 = await joinLobby(server, B.code, { name: "b1" });
            const startedB = await startParty(B.leader);
            const bAt = Date.now();
            const gb = await getGame(server, B.code);
            const gbMember = await getGame(server, B.code);
            out.push(["S1: a new lobby is Started into the idle game, and its code gives that game to the leader and the member",
                startedB === "started" && keyOf(b1) !== undefined && gb.success === true && gb.gameID === ga.gameID
                && gbMember.success === true && gbMember.gameID === ga.gameID,
                `${startedB} ${JSON.stringify(gb)} ${JSON.stringify(gbMember)}`]);

            const startedA2 = await startParty(A.leader);
            const ga2 = await getGame(server, A.code);
            out.push(["S3: lobby A, whose game emptied, presses Start again and its code gives that game",
                startedA2 === "started" && a1.count(CustomTeamMessages.Started) === 2 && ga2.success === true && ga2.gameID === ga.gameID,
                `${startedA2} ${JSON.stringify(ga2)}`]);
            // A's members did connect, then left: the reason in the log must not say nobody came
            const emptied = forgot(server, "");
            out.push(["lobby A's second Start logs once that it forgot game 1 because the game sat empty and unstarted, not that nobody connected",
                emptied.length === 1 && emptied[0].includes(`game ${ga.gameID}: it sat empty and unstarted for 15 s`)
                && !emptied.some(line => line.includes("nobody connected")), emptied.join(" | ")]);

            await sleep(Math.max(0, bAt + 10000 - Date.now()));
            const gbLater = await getGame(server, B.code);
            out.push(["S4: 10 s after B's Start, with nobody connected, B's code still gives the game",
                gbLater.success === true && gbLater.gameID === ga.gameID, JSON.stringify(gbLater)]);

            const address = gb.address ?? ga.address ?? "";
            const q0 = await joinedMode(address, "b0", B.code, keyOf(B.leader));
            const q1 = await joinedMode(address, "b1", B.code, keyOf(b1));
            const r0 = await joinedMode(address, "a0", A.code, keyOf(A.leader));
            const r1 = await joinedMode(address, "a1", A.code, keyOf(a1));
            await until(() => q0.player.maxAlive > 2, 10000);
            out.push(["S2: B's members join that game with their keys as one squad team, and bots arrive",
                q0.teamMode === TeamMode.Squad && q0.teamID !== undefined && q0.teamID === q1.teamID && q0.player.maxAlive > 2,
                `${JSON.stringify(q0.player.joined)} / ${JSON.stringify(q1.player.joined)}, at most ${q0.player.maxAlive} alive`]);
            out.push(["S3: A's members get back in with their new keys, as one team of their own",
                r0.teamMode === TeamMode.Squad && r0.teamID !== undefined && r0.teamID === r1.teamID && r0.teamID !== q0.teamID,
                `${JSON.stringify(r0.player.joined)} / ${JSON.stringify(r1.player.joined)}`]);
            const lobbyCodes = [A.code, B.code, C.code];
            out.push(["the server log names no lobby code when a lobby forgets its game",
                !server.output().split("\n").some(line => line.includes("A party lobby forgot game") && lobbyCodes.some(c => line.includes(c))), ""]);
            for (const p of [q0, q1, r0, r1]) p.player.leave();
            for (const l of [A.leader, a1, B.leader, b1]) l.socket.close(LOBBY_LEAVE_CODE);
        } finally {
            await server.stop();
        }
        return out;
    };

    // Parties started against the same unstarted game at 0, 14, 28 and 42 s: the
    // last one is handed it without a refresh, just before it turns idle
    const nearIdle = async(): Promise<Result[]> => {
        const out: Result[] = [];
        const server = await startServer("stale-near", 18470, { parties: { teamMode: "squad", maxSize: 4 }, maxGames: 2 });
        try {
            const firstAt = Date.now();
            const lobbies: Awaited<ReturnType<typeof newLobby>>[] = [];
            const games: GameAnswer[] = [];
            const starts: string[] = [];
            for (const offset of [0, 14000, 28000, 42000]) {
                await sleep(Math.max(0, firstAt + offset - Date.now()));
                const lobby = await newLobby(server, { name: `p${lobbies.length}` });
                lobbies.push(lobby);
                starts.push(await startParty(lobby.leader));
                games.push(await getGame(server, lobby.code));
            }
            const last = lobbies[3];
            const lastAt = Date.now();
            out.push(["four lobbies started at 0, 14, 28 and 42 s are all sent to the same game",
                starts.every(s => s === "started") && games.every(g => g.success === true && g.gameID === 1),
                `${starts.join(" ")} ${JSON.stringify(games)}`]);
            const lookups: GameAnswer[] = [];
            for (const after of [5000, 10000]) {
                await sleep(Math.max(0, lastAt + after - Date.now()));
                lookups.push(await getGame(server, last.code));
            }
            out.push(["the last of them, handed the game just before it turned idle, still gets it 5 and 10 s after its Start",
                lookups.every(g => g.success === true && g.gameID === 1), JSON.stringify(lookups)]);

            // S5: the grace ends 15 s after the hand-out if nobody connected
            await sleep(Math.max(0, lastAt + 16500 - Date.now()));
            const after = await getGame(server, last.code);
            const again = await getGame(server, last.code);
            out.push(["S5: 16.5 s after the hand-out with nobody in the game, its code gives no game",
                after.success === false && after.reason === "no_game_available" && again.success === false, JSON.stringify(after)]);
            const lines = forgot(server, "");
            out.push(["the server log says once that the lobby forgot game 1 because it sat empty and unstarted",
                lines.length === 1 && lines[0].includes("game 1: it sat empty and unstarted for 15 s") && !lines[0].includes(last.code), lines.join(" | ")]);
            const restarted = await startParty(last.leader);
            const gAgain = await getGame(server, last.code);
            out.push(["S5: that lobby's next Start gets a game again", restarted === "started" && gAgain.success === true,
                `${restarted} ${JSON.stringify(gAgain)}`]);
            for (const l of lobbies) l.leader.socket.close(LOBBY_LEAVE_CODE);
        } finally {
            await server.stop();
        }
        return out;
    };

    // S6: with no slot free, the stale game handed to a party is still not held:
    // plain Play gets the slot rebuilt before anyone connects, and the party's claim ends
    const contention = async(): Promise<Result[]> => {
        const out: Result[] = [];
        const server = await startServer("stale-full", 18466, { parties: { teamMode: "squad", maxSize: 4 }, maxGames: 2, maxPlayersPerGame: 2 });
        try {
            const A = await newLobby(server, { name: "a0" });
            const firstAt = Date.now();
            const startedA = await startParty(A.leader);
            const ga = await getGame(server, A.code);
            const p0 = await joinedMode(ga.address ?? "", "a0", A.code, keyOf(A.leader));
            await sleep(1000);
            p0.player.leave();
            const s1 = await joinedMode((await getGame(server)).address ?? "", "solo1");
            const s2 = await joinedMode((await getGame(server)).address ?? "", "solo2");
            await sleep(Math.max(0, firstAt + 32000 - Date.now()));
            const B = await newLobby(server, { name: "b0" });
            const startedB = await startParty(B.leader);
            // B's leader looks the game up before plain Play takes the slot, and connects after
            const gbFirst = await getGame(server, B.code);
            const plain = await getGame(server);
            const s3 = plain.address === undefined ? undefined : await joinedMode(plain.address, "solo3");
            const late = await joinedMode(gbFirst.address ?? "", "b0", B.code, keyOf(B.leader));
            const gb = await getGame(server, B.code);
            const gbAgain = await getGame(server, B.code);
            out.push(["S6: a party member who looked the game up before the slot was rebuilt as solo is refused there, not let in alone",
                gbFirst.success === true && gbFirst.gameID === 1 && keyOf(B.leader) !== undefined && late.player.joined === undefined,
                `${JSON.stringify(gbFirst)} ${JSON.stringify(late.player.joined)}`]);
            out.push(["S6: with every slot taken, a lobby handed the stale game holds nothing: plain Play gets that slot rebuilt as solo",
                startedA === "started" && ga.gameID === 1 && p0.teamMode === TeamMode.Squad
                && s1.teamMode === TeamMode.Solo && s2.teamMode === TeamMode.Solo && startedB === "started"
                && plain.success === true && plain.gameID === 1 && s3?.teamMode === TeamMode.Solo,
                `${startedA} ${JSON.stringify(ga)} ${startedB} ${JSON.stringify(plain)} ${JSON.stringify(s3?.player.joined)}`]);
            out.push(["S6: the lobby's code then gives no game", gb.success === false && gb.reason === "no_game_available"
                && gbAgain.success === false, `${JSON.stringify(gb)} ${JSON.stringify(gbAgain)}`]);
            const lines = forgot(server, "its slot was rebuilt");
            out.push(["the server log says once that the lobby forgot game 1 because its slot was rebuilt",
                lines.length === 1 && lines[0].includes("game 1:") && !lines[0].includes(B.code), lines.join(" | ")]);
            for (const p of [s1, s2, s3, late]) p?.player.leave();
            for (const l of [A.leader, B.leader]) l.socket.close(LOBBY_LEAVE_CODE);
        } finally {
            await server.stop();
        }
        return out;
    };

    const parts = await Promise.all([reuse(), nearIdle(), contention()]);
    for (const [name, ok, detail] of parts.flat()) check(name, ok, detail);
}

/**
 * The per-address limit on plain Play requests (`maxGameRequests`, 5 in 10 s
 * here as in the shipped config). Part one checks who is counted and who is
 * refused; part two is a flood from one address (a burst, then one request
 * every 2 s) on 3 slots of 4 places, during which a party presses Start; part
 * three is one address's requests on both sides of a window's end; part four a
 * count of 0 in the config.
 */
async function requestLimit(): Promise<void> {
    console.log("\nPlain Play requests per address");
    type Result = [name: string, ok: boolean, detail: string];
    interface Asked { status: number, answer: GameAnswer }
    const limit = { count: 5, duration: 10000 };
    const ask = async(server: TestServer, from?: string, options: { teamID?: string, protocol?: number } = {}): Promise<Asked> => {
        const query = new URLSearchParams({
            protocol: String(options.protocol ?? GameConstants.protocolVersion),
            build: "partytest",
            platform: "web-desktop"
        });
        if (options.teamID !== undefined) query.set("teamID", options.teamID);
        const res = await fetch(`${server.apiUrl}/api/getGame?${query.toString()}`, { headers: from === undefined ? {} : { "X-Real-IP": from } });
        return { status: res.status, answer: await res.json() as GameAnswer };
    };
    const served = (a: Asked): boolean => a.status === 200 && a.answer.success === true && a.answer.gameID !== undefined;
    const refused = (a: Asked): boolean => a.status === 429 && a.answer.success === false && a.answer.reason === "rate_limited" && a.answer.gameID === undefined;
    const shown = (list: Asked[]): string => list.map(a => (a.answer.success ? `${a.status}:game${a.answer.gameID}` : `${a.status}:${a.answer.reason}`)).join(" ");
    const times = async(n: number, server: TestServer, from?: string, options: { teamID?: string, protocol?: number } = {}): Promise<Asked[]> => {
        const out: Asked[] = [];
        for (let i = 0; i < n; i++) out.push(await ask(server, from, options));
        return out;
    };

    // Who is counted and who is refused. The window is a fixed one, so the checks
    // start right after it begins again: an address is used up, then asked until served.
    const rules = async(): Promise<Result[]> => {
        const out: Result[] = [];
        const server = await startServer("requests", 18480, {
            parties: { teamMode: "squad", maxSize: 4 },
            maxGames: 3,
            maxPlayersPerGame: 80,
            ipHeader: "X-Real-IP",
            maxGameRequests: limit
        });
        try {
            const probe = "192.0.2.200";
            await times(limit.count, server, probe);
            const waitStart = Date.now();
            while (!served(await ask(server, probe)) && Date.now() - waitStart < 12000) await sleep(20);
            const windowAt = Date.now();

            const a = "192.0.2.10";
            const first = await times(5, server, a);
            const sixth = await ask(server, a);
            const other = await ask(server, "192.0.2.11");
            out.push(["maxGameRequests 5 in 10 s: five plain requests from one address get a game, the sixth is answered 429 rate_limited and no game",
                first.every(served) && refused(sixth), `${shown(first)} | ${shown([sixth])}`]);
            out.push(["another address is served at the same moment", served(other), shown([other])]);

            const sameNet = [...await times(3, server, "2001:db8:1:1::1"), ...await times(2, server, "2001:db8:1:1::2")];
            const sameNetSixth = await ask(server, "2001:db8:1:1::3");
            const nextNet = await ask(server, "2001:db8:1:2::1");
            out.push(["an IPv6 address counts by its /64: two addresses of one /64 share the five, a third address of it is refused",
                sameNet.every(served) && refused(sameNetSixth), `${shown(sameNet)} | ${shown([sameNetSixth])}`]);
            out.push(["an address of another /64 is not counted with them", served(nextNet), shown([nextNet])]);

            const c = "192.0.2.12";
            const old = await times(3, server, c, { protocol: GameConstants.protocolVersion - 1 });
            const afterOld = await times(5, server, c);
            const afterOldSixth = await ask(server, c);
            out.push(["requests the version check refuses are not counted: after three of them the address still gets five games",
                old.every(o => o.status === 200 && o.answer.reason === "update_required") && afterOld.every(served) && refused(afterOldSixth),
                `${shown(old)} | ${shown(afterOld)} | ${shown([afterOldSixth])}`]);

            const d = "192.0.2.13";
            const leader = openLobby(server, { name: "d0" }, { "X-Real-IP": d });
            await leader.opened;
            await until(() => leader.count(CustomTeamMessages.Join) > 0);
            const code = String(leader.last(CustomTeamMessages.Join)?.teamID);
            const member = openLobby(server, { name: "d1", teamID: code }, { "X-Real-IP": d });
            await member.opened;
            await until(() => member.count(CustomTeamMessages.Join) > 0);
            const started = await startParty(leader);
            const partyBefore = await times(3, server, d, { teamID: code });
            const plainD = await times(5, server, d);
            const plainDSixth = await ask(server, d);
            const partyAfter = await times(2, server, d, { teamID: code });
            const partyGame = partyBefore[0]?.answer.gameID;
            out.push(["requests with a party code are not counted: after three of them the address still gets five plain games",
                started === "started" && partyBefore.every(served) && plainD.every(served) && refused(plainDSixth),
                `${started} ${shown(partyBefore)} | ${shown(plainD)} | ${shown([plainDSixth])}`]);
            out.push(["and not refused: over the plain limit, the lobby's members still look their party's game up",
                partyAfter.every(p => served(p) && p.answer.gameID === partyGame), shown(partyAfter)]);

            const unknown = await times(8, server);
            out.push(["requests with no address header are not limited (eight in a row are served)", unknown.every(served), shown(unknown)]);
            const inWindow = Date.now() - windowAt;
            out.push(["(the checks above ran within one window)", inWindow < limit.duration, `${inWindow} ms`]);

            const lines = server.output().split("\n").filter(line => /Refused \d+ matchmaking requests over the per-address limit/.test(line));
            const addresses = [probe, a, "2001:db8:1:1", c, d, "192.0.2.11", "2001:db8:1:2"];
            out.push(["the server log counts the refusals in one line and names no address",
                lines.length >= 1 && lines.every(line => !addresses.some(address => line.includes(address))), lines.join(" | ")]);

            await sleep(Math.max(0, windowAt + limit.duration + 500 - Date.now()));
            const again = await ask(server, a);
            out.push(["after the window the address is served again", served(again), shown([again])]);
            for (const l of [leader, member]) l.socket.close(LOBBY_LEAVE_CODE);
        } finally {
            await server.stop();
        }
        return out;
    };

    // One address sends 40 plain requests at once, then one every 2 s for 20 s.
    // Without the limit this kept every slot looking busy and every party Start
    // got NoGame; with it, a slot stays free and a party gets in.
    const flood = async(): Promise<Result[]> => {
        const out: Result[] = [];
        const server = await startServer("requests-flood", 18490, {
            parties: { teamMode: "squad", maxSize: 4 },
            maxGames: 3,
            maxPlayersPerGame: 4,
            ipHeader: "X-Real-IP",
            maxGameRequests: limit
        });
        try {
            const flooder = "203.0.113.66";
            const plainGames = new Map<number, number>();
            const note = (a: Asked): void => {
                if (a.answer.gameID !== undefined) plainGames.set(a.answer.gameID, (plainGames.get(a.answer.gameID) ?? 0) + 1);
            };
            const burst = await Promise.all(Array.from({ length: 40 }, () => ask(server, flooder)));
            burst.forEach(note);
            const burstServed = burst.filter(served).length;
            const burstRefused = burst.filter(refused).length;

            const leader = openLobby(server, { name: "f0" }, { "X-Real-IP": "198.51.100.20" });
            await leader.opened;
            await until(() => leader.count(CustomTeamMessages.Join) > 0);
            const code = String(leader.last(CustomTeamMessages.Join)?.teamID);
            const member = openLobby(server, { name: "f1", teamID: code }, { "X-Real-IP": "198.51.100.21" });
            await member.opened;
            await until(() => member.count(CustomTeamMessages.Join) > 0);

            const trickleAt = Date.now();
            const trickle: Asked[] = [];
            let started: string | undefined;
            let partyGame: GameAnswer | undefined;
            while (Date.now() - trickleAt < 20000) {
                const t = await ask(server, flooder);
                note(t);
                trickle.push(t);
                if (started === undefined && Date.now() - trickleAt > 5000) {
                    started = await startParty(leader);
                    partyGame = started === "started" ? (await ask(server, "198.51.100.20", { teamID: code })).answer : undefined;
                }
                await sleep(2000);
            }
            const address = partyGame?.address ?? "";
            const p0 = partyGame?.success === true ? await joinedMode(address, "f0", code, keyOf(leader)) : undefined;
            const p1 = partyGame?.success === true ? await joinedMode(address, "f1", code, keyOf(member)) : undefined;

            const games = [...plainGames.keys()].sort();
            console.log(`  flood: burst ${burstServed} served, ${burstRefused} refused; trickle ${trickle.filter(served).length} served, ${trickle.filter(refused).length} refused, ${trickle.length - trickle.filter(served).length - trickle.filter(refused).length} other; plain games handed out ${JSON.stringify(Object.fromEntries(plainGames))}; party Start ${started}, ${JSON.stringify(partyGame)}`);
            out.push(["flood, 40 plain requests at once from one address: five reach matchmaking, 35 are refused",
                burstServed === 5 && burstRefused === 35, `${burstServed} served, ${burstRefused} refused`]);
            out.push(["flood, then one every 2 s: the address makes plain games of at most two of the three slots",
                games.length <= 2, `plain games ${JSON.stringify(Object.fromEntries(plainGames))}`]);
            out.push(["a party pressing Start during the trickle gets a game of its own in the free slot",
                started === "started" && partyGame?.success === true && partyGame.gameID !== undefined && !plainGames.has(partyGame.gameID),
                `${started} ${JSON.stringify(partyGame)}`]);
            out.push(["and its members join it as one squad team",
                p0?.teamMode === TeamMode.Squad && p1?.teamMode === TeamMode.Squad && p0.teamID !== undefined && p0.teamID === p1.teamID,
                `${JSON.stringify(p0?.player.joined)} / ${JSON.stringify(p1?.player.joined)}`]);
            for (const p of [p0, p1]) p?.player.leave();
            for (const l of [leader, member]) l.socket.close(LOBBY_LEAVE_CODE);
        } finally {
            await server.stop();
        }
        return out;
    };

    // The window is a fixed one, so one address can be served the count just
    // before it begins again and the count again just after: up to twice the
    // count within a moment. With games of 30 places, as shipped, those all go
    // into one game, so they cannot make the server build a game in every slot.
    const edge = async(): Promise<Result[]> => {
        const out: Result[] = [];
        const server = await startServer("requests-edge", 18484, {
            maxGames: 3,
            maxPlayersPerGame: 30,
            ipHeader: "X-Real-IP",
            maxGameRequests: limit
        });
        try {
            const probe = "192.0.2.201";
            await times(limit.count, server, probe);
            const waitStart = Date.now();
            while (!served(await ask(server, probe)) && Date.now() - waitStart < 12000) await sleep(20);
            const windowAt = Date.now();

            const flooder = "203.0.113.77";
            await sleep(Math.max(0, windowAt + limit.duration - 300 - Date.now()));
            const beforeStart = Date.now();
            const before = await Promise.all(Array.from({ length: limit.count }, () => ask(server, flooder)));
            await sleep(Math.max(0, windowAt + limit.duration + 200 - Date.now()));
            const after = await Promise.all(Array.from({ length: limit.count }, () => ask(server, flooder)));
            const extra = await ask(server, flooder);
            const pairMs = Date.now() - beforeStart;
            const games = new Set([...before, ...after].map(a => a.answer.gameID));
            const health = await fetch(`${server.apiUrl}/api/health`);
            out.push(["at the window's end one address is served the count just before and again just after (twice the count within a moment), and no more",
                before.every(served) && after.every(served) && refused(extra) && pairMs < 2000,
                `${shown(before)} | ${shown(after)} | ${shown([extra])} within about ${pairMs} ms`]);
            out.push(["with games of 30 places those all go into one game: the other slots stay free and matchmaking stays healthy",
                games.size === 1 && health.status === 200, `games ${JSON.stringify([...games])}, health ${health.status}`]);
        } finally {
            await server.stop();
        }
        return out;
    };

    // A count below 1 would refuse every plain Play: such a setting is ignored
    // with a warning at start-up
    const badSetting = async(): Promise<Result[]> => {
        const out: Result[] = [];
        const server = await startServer("requests-bad", 18494, {
            maxGames: 1,
            ipHeader: "X-Real-IP",
            maxGameRequests: { count: 0, duration: 10000 }
        });
        try {
            const asked = await times(limit.count + 1, server, "192.0.2.30");
            const warning = server.output().split("\n").filter(line => line.includes("Setting ignored (maxGameRequests"));
            out.push(["maxGameRequests with a count of 0 is ignored with a warning, and plain Play is served",
                warning.length === 1 && asked.every(served), `${shown(asked)} | ${warning.join(" ")}`]);
        } finally {
            await server.stop();
        }
        return out;
    };

    const parts = await Promise.all([rules(), flood(), edge(), badSetting()]);
    for (const [name, ok, detail] of parts.flat()) check(name, ok, detail);
}

async function main(): Promise<void> {
    const only = process.argv.slice(2);
    const runs: [string, () => Promise<void>][] = [
        ["off", partiesOff],
        ["lobbies", lobbies],
        ["nogame", noGame],
        ["reuse", matchesAndReuse],
        ["limit", lobbyLimit],
        ["addresses", addresses],
        ["pinned", pinned],
        ["guards", guards],
        ["idle", idleSlots],
        ["stale", staleGames],
        ["dead", deadWorkers],
        ["ready", readiness],
        ["kept", keptPlaces],
        ["keys", partyKeys],
        ["restart", repeatedStarts],
        ["keptlimit", keptLobbyLimit],
        ["size", sizeLimit],
        ["address", addressLimit],
        ["requests", requestLimit]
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
