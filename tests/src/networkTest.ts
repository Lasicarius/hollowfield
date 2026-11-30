/*
    End-to-end test of the network layer every client shares.

    Starts real servers on free ports and talks to them the way a client does:
    over HTTP and WebSocket, with the real packet serializers. It covers the
    version handshake, the reason codes, the origin allow-list, the anonymous
    identity, the match log, and whether keyboard and touch input move a player
    the same way.

    Run with: cd tests && bun src/networkTest.ts
    Exits non-zero if any check fails.
*/

import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { WebSocket } from "ws";
import { GameConstants, ObjectCategory } from "../../common/src/constants";
import { Scopes } from "../../common/src/definitions/items/scopes";
import { Skins } from "../../common/src/definitions/items/skins";
import { DisconnectCode, Platform } from "../../common/src/handshake";
import { InputPacket, type InputData } from "../../common/src/packets/inputPacket";
import { JoinPacket } from "../../common/src/packets/joinPacket";
import { PacketType, type PacketDataIn, type PacketDataOut } from "../../common/src/packets/packet";
import { PacketStream } from "../../common/src/packets/packetStream";
import { type Vector } from "../../common/src/utils/vector";

/**
 * The match log goes to one file per UTC day next to the configured path
 * (`matches.jsonl` becomes `matches-YYYY-MM-DD.jsonl`): the text of all of them.
 */
function matchLogText(base: string): string {
    const folder = dirname(base);
    const prefix = `${basename(base, ".jsonl")}-`;
    if (!existsSync(folder)) return "";
    return readdirSync(folder)
        .filter(file => file.startsWith(prefix) && file.endsWith(".jsonl"))
        .sort()
        .map(file => readFileSync(join(folder, file), "utf8"))
        .join("");
}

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

// ------------------------------------------------------------------ servers

interface TestServer {
    readonly apiUrl: string
    readonly port: number
    readonly matchLog: string
    output(): string
    stop(): Promise<void>
}

let nextPort = 18200 + Math.floor(Math.random() * 400) * 10;

async function startServer(name: string, env: Record<string, string> = {}, config: Record<string, unknown> = {}): Promise<TestServer> {
    const port = nextPort;
    nextPort += 10;

    const dir = mkdtempSync(join(tmpdir(), `nettest-${name}-`));
    const configPath = join(dir, "config.json");
    const matchLog = join(dir, "matches.jsonl");

    // A tiny empty map with one fixed spawn point: both test players start on
    // the same spot with nothing in their way. The game never "starts", so there
    // is no gas and no winner while the test runs.
    writeFileSync(configPath, JSON.stringify({
        $schema: "config.schema.json",
        hostname: "127.0.0.1",
        port,
        map: "singleGun:ak47",
        teamMode: "solo",
        spawn: { mode: "default" },
        minTeamsToStart: 99,
        maxPlayersPerGame: 80,
        maxGames: 2,
        region: { id: "test", name: "Test region" },
        clientBuild: { file: join(dir, "no-build.json") },
        matchLog,
        ...config
    }));

    let output = "";
    const child = Bun.spawn(["bun", "src/server.ts"], {
        cwd: join(__dirname, "../../server"),
        env: { ...process.env, NODE_ENV: "production", SERVER_CONFIG: configPath, IDENTITY_SECRET: "network-test-secret", ...env },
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
    for (let i = 0; i < 100; i++) {
        try {
            if ((await fetch(`${apiUrl}/api/serverInfo`)).ok) break;
        } catch { /* not listening yet */ }
        await sleep(100);
        if (i === 99) throw new Error(`Server "${name}" did not start. Output:\n${output}`);
    }
    // The first game worker listens a moment after the API does
    await sleep(400);

    return {
        apiUrl,
        port,
        matchLog,
        output: () => output,
        async stop() {
            child.kill("SIGTERM");
            await child.exited;
        }
    };
}

// ------------------------------------------------------------------ clients

const skin = Skins.fromString(GameConstants.player.defaultSkin);

function joinBytes(options: { platform?: Platform, buildId?: string, playerToken?: string, isMobile?: boolean, name?: string } = {}): ArrayBuffer {
    const stream = new PacketStream(new ArrayBuffer(512));
    stream.serialize(JoinPacket.create({
        platform: options.platform ?? Platform.WebDesktop,
        buildId: options.buildId ?? "nettest",
        playerToken: options.playerToken,
        isMobile: options.isMobile ?? false,
        name: options.name ?? "tester",
        skin,
        emotes: [undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]
    }) as PacketDataIn);
    return stream.getBuffer();
}

interface Session {
    readonly socket: WebSocket
    /** Packet types received, in order */
    readonly received: PacketType[]
    /** This player's position, from update packets */
    position?: Vector
    /** The zoom level of this player's view, from update packets */
    zoom?: number
    /** Resolves with the close code and reason */
    readonly closed: Promise<{ code: number, reason: string }>
    /** Rejects if the upgrade is refused; resolves when the socket is open */
    readonly opened: Promise<void>
    send(packet: PacketDataIn): void
}

function connect(address: string, firstMessage?: ArrayBuffer | Uint8Array, headers?: Record<string, string>): Session {
    const socket = new WebSocket(`${address}/play`, { headers });
    socket.binaryType = "arraybuffer";

    const received: PacketType[] = [];
    let ownId: number | undefined;
    const out = new PacketStream(new ArrayBuffer(1024));

    const session: Session = {
        socket,
        received,
        opened: new Promise((resolve, reject) => {
            socket.once("open", () => resolve());
            socket.once("error", reject);
        }),
        closed: new Promise(resolve => {
            socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
        }),
        send(packet) {
            out.stream.index = 0;
            out.serialize(packet);
            socket.send(out.getBuffer());
        }
    };
    // A refused upgrade is an expected outcome in some tests: it must not crash
    // the run, either as an unhandled rejection or as an unhandled "error" event
    session.opened.catch(() => { /* handled by the test that awaits it */ });
    socket.on("error", () => { /* reported through `opened` */ });

    socket.on("open", () => {
        if (firstMessage) socket.send(firstMessage);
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
            received.push(packet.type);

            if (packet.type !== PacketType.Update) continue;
            ownId ??= packet.playerData?.id?.id;
            if (packet.playerData?.zoom !== undefined) session.zoom = packet.playerData.zoom;
            for (const object of [...(packet.fullDirtyObjects ?? []), ...(packet.partialDirtyObjects ?? [])]) {
                if (object.id !== ownId) continue;
                const position = (object.data as { position?: Vector }).position;
                if (position) session.position = { x: position.x, y: position.y };
            }
        }
    });

    return session;
}

async function getGame(server: TestServer, query: Record<string, string>, headers?: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await fetch(`${server.apiUrl}/api/getGame?${new URLSearchParams(query).toString()}`, { headers });
    return await response.json() as Record<string, unknown>;
}

const ownVersion = { protocol: GameConstants.protocolVersion.toString(), build: "nettest", platform: "web-desktop" };

/** Waits until a condition holds or the timeout passes. */
async function until(condition: () => boolean, timeout = 3000): Promise<boolean> {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (condition()) return true;
        await sleep(25);
    }
    return condition();
}

// -------------------------------------------------------------------- tests

async function main(): Promise<void> {
    console.log(`Protocol version under test: ${GameConstants.protocolVersion}\n`);

    // ---- Server A: no allow-list, no expected build (as in development) ----
    const a = await startServer("open");
    try {
        console.log("HTTP API");
        const info = await (await fetch(`${a.apiUrl}/api/serverInfo`)).json() as Record<string, unknown>;
        check("serverInfo reports the protocol version", info.protocolVersion === GameConstants.protocolVersion);
        check("serverInfo lists regions, own region first, with its API address",
            Array.isArray(info.regions) && (info.regions as Array<{ id: string, apiUrl: string }>)[0]?.id === "test"
            && (info.regions as Array<{ apiUrl: string }>)[0]?.apiUrl === a.apiUrl && info.region === "test",
            JSON.stringify(info.regions));
        check("serverInfo reports no expected client build when none is known", info.clientBuildId === undefined && info.enforceClientBuild === false);

        const game = await getGame(a, ownVersion);
        const address = game.address as string;
        check("getGame returns the game's WebSocket address and region",
            game.success === true && address === `ws://127.0.0.1:${a.port + 1 + (game.gameID as number)}` && game.region === "test",
            JSON.stringify(game));

        const stale = await getGame(a, { ...ownVersion, protocol: String(GameConstants.protocolVersion - 1) });
        check("getGame refuses an older protocol with update_required",
            stale.success === false && stale.reason === "update_required" && stale.mismatch === "protocol"
            && stale.protocolVersion === GameConstants.protocolVersion,
            JSON.stringify(stale));

        const identityResponse = await fetch(`${a.apiUrl}/api/identity`, { method: "POST" });
        const identity = await identityResponse.json() as { playerToken?: string };
        const token = identity.playerToken ?? "";
        check("POST /api/identity issues a token", /^v1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/.test(token), token);
        check("GET /api/identity is refused", (await fetch(`${a.apiUrl}/api/identity`)).status === 405);

        console.log("\nHandshake");
        const good = connect(address, joinBytes({ platform: Platform.WebMobile, isMobile: true, playerToken: token, name: "touchy" }));
        await good.opened;
        // The map is sent at once; Joined is queued and leaves with the first update
        check("a current client is admitted (Map, then Joined, then Update)",
            await until(() => good.received.includes(PacketType.Update))
            && good.received[0] === PacketType.Map && good.received[1] === PacketType.Joined && good.received[2] === PacketType.Update,
            `received packet types: ${good.received.slice(0, 5).join(",")}`);
        const playerId = token.split(".")[1];
        check("the server logs the platform tag, input type, build and player id on join",
            await until(() => a.output().includes(`"touchy" joined`) && a.output().includes(`[web-mobile, touch, build nettest, id ${playerId}]`)),
            a.output().split("\n").filter(line => line.includes("joined")).join(" | "));

        const forged = connect(address, joinBytes({ playerToken: `v1.${"A".repeat(22)}.${"B".repeat(22)}`, name: "forger" }));
        await forged.opened;
        check("a forged identity token is ignored, not rejected",
            await until(() => forged.received.includes(PacketType.Joined))
            && await until(() => a.output().includes(`"forger" joined`) && /"forger" joined.*id none\]/.test(a.output())));
        forged.socket.close();

        // An old client of ours: same frozen prefix, lower version, and a body we cannot read
        const oldPrefix = new Uint8Array([PacketType.Join - 1, 0, 0, Platform.Telegram, 3, 0x6f, 0x6c, 0x64, 0xff, 0xff, 0xff, 0xff]);
        new DataView(oldPrefix.buffer).setUint16(1, GameConstants.protocolVersion - 1);
        const old = connect(address, oldPrefix);
        const oldClose = await old.closed;
        check("an older protocol is closed with code 4001 (ProtocolMismatch)",
            oldClose.code === DisconnectCode.ProtocolMismatch, `code ${oldClose.code}, reason "${oldClose.reason}"`);
        check("the refusal is logged with platform and build from the frozen prefix",
            await until(() => /Refused join: protocol mismatch \(telegram, build old, protocol \d+/.test(a.output())),
            a.output().split("\n").filter(line => line.includes("Refused")).join(" | "));
        check("the outdated client never received game data", !old.received.includes(PacketType.Joined));

        // Upstream Suroi's join layout (version 77 after a two-byte flag field)
        const upstream = new Uint8Array([PacketType.Join - 1, 0x00, 0x00, 0x00, 77, 0x50, 0x6c, 0x61, 0x79, 0x65, 0x72, 0x00, 0x00, 0x05]);
        const upstreamClose = await connect(address, upstream).closed;
        check("an upstream-format join is closed with code 4001, not a decoding error",
            upstreamClose.code === DisconnectCode.ProtocolMismatch, `code ${upstreamClose.code}, reason "${upstreamClose.reason}"`);

        const truncated = await connect(address, new Uint8Array([PacketType.Join - 1, 0x12, 0x34])).closed;
        check("a join cut off after the version is still closed with code 4001",
            truncated.code === DisconnectCode.ProtocolMismatch, `code ${truncated.code}`);

        const silent = connect(address);
        const started = Date.now();
        const silentClose = await silent.closed;
        check("a socket that never joins is closed with code 4003 (JoinTimeout) after about 5 s",
            silentClose.code === DisconnectCode.JoinTimeout && Date.now() - started > 4000 && Date.now() - started < 8000,
            `code ${silentClose.code} after ${Date.now() - started} ms`);

        console.log("\nOne input contract");
        // Two fresh players on the same spawn point walk right for the same time,
        // one with the keyboard fields, one with the touch fields.
        const keyboard = connect(address, joinBytes({ name: "keys" }));
        const touch = connect(address, joinBytes({ name: "stick", isMobile: true, platform: Platform.WebMobile }));
        await Promise.all([keyboard.opened, touch.opened]);
        await until(() => keyboard.position !== undefined && touch.position !== undefined);
        const start = { keyboard: { ...keyboard.position } as Vector, touch: { ...touch.position } as Vector };

        // Both hold the 1x and the 2x scope from the start; only the one selected differs
        await until(() => keyboard.zoom !== undefined && touch.zoom !== undefined, 3000);
        check("a keyboard player starts on the farther view (the 2x scope)",
            keyboard.zoom === Scopes.fromString("2x_scope").zoomLevel, `zoom ${keyboard.zoom}`);
        check("a touch player starts on the closer view (the 1x scope)",
            touch.zoom === Scopes.fromString("1x_scope").zoomLevel, `zoom ${touch.zoom}`);

        const still = { up: false, down: false, left: false, right: false };
        const base = { attacking: false, turning: false, actions: [], pingSeq: 0 } as const;
        const keyboardInput = (right: boolean): InputData =>
            InputPacket.create({ ...base, movement: { ...still, right }, isMobile: false }) as InputData;
        const touchInput = (moving: boolean): InputData =>
            InputPacket.create({ ...base, movement: still, isMobile: true, mobile: { moving, angle: 0 } }) as InputData;

        keyboard.send(keyboardInput(true));
        touch.send(touchInput(true));
        await sleep(1500);
        keyboard.send(keyboardInput(false));
        touch.send(touchInput(false));
        await sleep(300);

        const moved = {
            keyboard: (keyboard.position?.x ?? NaN) - start.keyboard.x,
            touch: (touch.position?.x ?? NaN) - start.touch.x
        };
        const drift = {
            keyboard: Math.abs((keyboard.position?.y ?? NaN) - start.keyboard.y),
            touch: Math.abs((touch.position?.y ?? NaN) - start.touch.y)
        };
        check("keyboard input moves the player", moved.keyboard > 20, `moved ${moved.keyboard.toFixed(2)} units`);
        check("touch input moves the player", moved.touch > 20, `moved ${moved.touch.toFixed(2)} units`);
        check("both travel the same distance in the same direction (within 5%)",
            Math.abs(moved.keyboard - moved.touch) <= 0.05 * Math.max(moved.keyboard, moved.touch) && drift.keyboard < 0.5 && drift.touch < 0.5,
            `keyboard ${moved.keyboard.toFixed(2)}, touch ${moved.touch.toFixed(2)} units; sideways drift ${drift.keyboard.toFixed(2)} / ${drift.touch.toFixed(2)}`);
        console.log(`        (keyboard ${moved.keyboard.toFixed(2)} units, touch ${moved.touch.toFixed(2)} units in 1.5 s)`);

        console.log("\nMatch log");
        good.socket.close();
        keyboard.socket.close();
        touch.socket.close();
        const logged = await until(() => matchLogText(a.matchLog).includes(playerId), 3000);
        const lines = matchLogText(a.matchLog).split("\n").filter(line => line !== "").map(line => JSON.parse(line) as Record<string, unknown>);
        const mine = lines.find(line => line.playerId === playerId);
        check("the result is written against the anonymous player id",
            logged && mine !== undefined && mine.platform === "web-mobile" && mine.input === "touch" && mine.build === "nettest"
            && mine.outcome === "left" && mine.region === "test",
            JSON.stringify(mine ?? lines));
        check("a player without a token is logged with a null id",
            lines.some(line => line.name === "keys" && line.playerId === null), JSON.stringify(lines.map(line => [line.name, line.playerId])));
        check("no IP address is written to the match log", !matchLogText(a.matchLog).includes("127.0.0.1"));
        check("each line has the connection's median round trip (rttMs: whole ms, or null before the first ping)",
            lines.every(line => "rttMs" in line && (line.rttMs === null || Number.isInteger(line.rttMs))),
            JSON.stringify(lines.map(line => [line.name, line.rttMs])));

        console.log("\nLatency probe");
        const ping = await fetch(`${a.apiUrl}/api/ping`, { headers: { origin: "https://anywhere.example" } });
        check("GET /api/ping answers 204 with no body and is never cached",
            ping.status === 204 && (await ping.text()) === "" && ping.headers.get("cache-control") === "no-store"
            && ping.headers.get("timing-allow-origin") === "*");
    } finally {
        await a.stop();
    }

    // ---- Server B: origin allow-list and an enforced client build ----
    const allowed = "https://play.example.test";
    const b = await startServer("strict", {
        ALLOWED_ORIGINS: `${allowed}, capacitor://localhost, https://*.preview.example.test`,
        CLIENT_BUILD_ID: "build-current"
    });
    try {
        console.log("\nRequired client build");
        const info = await (await fetch(`${b.apiUrl}/api/serverInfo`)).json() as Record<string, unknown>;
        check("serverInfo reports the expected build and that it is enforced",
            info.clientBuildId === "build-current" && info.enforceClientBuild === true, JSON.stringify(info));

        const outdated = await getGame(b, { ...ownVersion, build: "build-old" });
        check("getGame refuses an outdated build with update_required",
            outdated.success === false && outdated.reason === "update_required" && outdated.mismatch === "build"
            && outdated.clientBuildId === "build-current",
            JSON.stringify(outdated));

        const current = await getGame(b, { ...ownVersion, build: "build-current" });
        const address = current.address as string;
        check("getGame admits the current build", current.success === true, JSON.stringify(current));

        const oldBuild = await connect(address, joinBytes({ buildId: "build-old" })).closed;
        check("a join from an outdated build is closed with code 4002 (ClientOutdated)",
            oldBuild.code === DisconnectCode.ClientOutdated, `code ${oldBuild.code}, reason "${oldBuild.reason}"`);

        const newBuild = connect(address, joinBytes({ buildId: "build-current" }));
        await newBuild.opened;
        check("a join from the current build is admitted", await until(() => newBuild.received.includes(PacketType.Joined)));
        newBuild.socket.close();

        console.log("\nOrigin allow-list");
        const fromEvil = await fetch(`${b.apiUrl}/api/serverInfo`, { headers: { origin: "https://evil.example" } });
        check("the API refuses an origin that is not on the list", fromEvil.status === 403);

        const fromAllowed = await fetch(`${b.apiUrl}/api/serverInfo`, { headers: { origin: allowed } });
        check("the API answers a listed origin and echoes it in the CORS header",
            fromAllowed.ok && fromAllowed.headers.get("access-control-allow-origin") === allowed);

        const fromWildcard = await fetch(`${b.apiUrl}/api/serverInfo`, { headers: { origin: "https://pr-12.preview.example.test" } });
        check("a wildcard entry matches a subdomain", fromWildcard.ok);

        const fromShell = await fetch(`${b.apiUrl}/api/serverInfo`, { headers: { origin: "capacitor://localhost" } });
        check("a native-shell origin on the list is accepted", fromShell.ok && fromShell.headers.get("access-control-allow-origin") === "capacitor://localhost");

        const noOrigin = await fetch(`${b.apiUrl}/api/serverInfo`);
        check("a request with no Origin header (not a browser) is accepted", noOrigin.ok);

        const preflight = await fetch(`${b.apiUrl}/api/identity`, { method: "OPTIONS", headers: { origin: allowed, "access-control-request-method": "POST" } });
        check("a CORS preflight from a listed origin succeeds", preflight.status === 204 && preflight.headers.get("access-control-allow-origin") === allowed);

        const evilSocket = connect(address, joinBytes({ buildId: "build-current" }), { origin: "https://evil.example" });
        let refused = false;
        try {
            await evilSocket.opened;
        } catch {
            refused = true;
        }
        check("a game socket from an unlisted origin is refused at the upgrade", refused);

        const shellSocket = connect(address, joinBytes({ buildId: "build-current", platform: Platform.IOS }), { origin: "capacitor://localhost" });
        await shellSocket.opened;
        check("a game socket from a native-shell origin is admitted", await until(() => shellSocket.received.includes(PacketType.Joined)));
        shellSocket.socket.close();
    } finally {
        await b.stop();
    }

    // ---- Server C: a generated map, where a player who leaves is killed ----
    const c = await startServer("leavers", {}, { map: "normal" });
    try {
        console.log("\nMatch log on a map where leaving kills");
        const readLog = (): Record<string, unknown>[] => matchLogText(c.matchLog)
            .split("\n").filter(line => line !== "").map(line => JSON.parse(line) as Record<string, unknown>);
        const address = (await getGame(c, ownVersion)).address as string;

        // Refused at the handshake: the game removes the connection the same way
        // it removes a player, which must not count as a match played
        const refusedPrefix = new Uint8Array([PacketType.Join - 1, 0, 0, Platform.WebDesktop, 3, 0x6f, 0x6c, 0x64]);
        new DataView(refusedPrefix.buffer).setUint16(1, GameConstants.protocolVersion - 1);
        await connect(address, refusedPrefix).closed;
        const neverJoined = connect(address);
        await neverJoined.opened;
        neverJoined.socket.close();
        await until(() => (c.output().match(/" left/g) ?? []).length >= 2, 3000);
        await sleep(200);
        check("a refused connection and one that never joined write nothing", readLog().length === 0, JSON.stringify(readLog()));

        const quitter = connect(address, joinBytes({ name: "quitter" }));
        await quitter.opened;
        await until(() => quitter.received.includes(PacketType.Update));
        quitter.socket.close();
        await until(() => readLog().some(line => line.name === "quitter"), 3000);
        const line = readLog().find(entry => entry.name === "quitter");
        check("a player who leaves while alive is recorded as left, with a placement",
            line !== undefined && line.outcome === "left" && typeof line.rank === "number" && line.cause === "disconnect" && line.map === "normal",
            JSON.stringify(line ?? readLog()));
        check("each player is recorded once", readLog().filter(entry => entry.name === "quitter").length === 1 && readLog().length === 1, JSON.stringify(readLog()));
    } finally {
        await c.stop();
    }

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
}

void main().catch(error => {
    console.error(error);
    process.exit(1);
});
