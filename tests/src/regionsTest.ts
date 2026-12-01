/*
    End-to-end test of what several regions need from each server: the region
    list from REGIONS, pages of one region calling another's API and game
    sockets, player tokens shared through IDENTITY_SECRET, the build check that
    lets a newer client in, GET /api/ping, invalid region settings, and the
    round-trip time in the match log.

    Starts real servers on ports 19100-19199 and talks to them the way a
    client does. Each region's page origin is a made-up https address, sent as
    the Origin header, as a browser on that page would.

    Run with: cd tests && bun src/regionsTest.ts
    Exits non-zero if any check fails.
*/

import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { connect as connectTcp, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { WebSocket } from "ws";
import { GameConstants } from "../../common/src/constants";
import { Skins } from "../../common/src/definitions/items/skins";
import { buildTime, checkVersion, DisconnectCode, Platform } from "../../common/src/handshake";
import { JoinPacket } from "../../common/src/packets/joinPacket";
import { PacketType, type PacketDataIn, type PacketDataOut } from "../../common/src/packets/packet";
import { PacketStream } from "../../common/src/packets/packetStream";
import { parseRegions } from "../../server/src/utils/regionList";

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

async function until(condition: () => boolean, timeout = 3000): Promise<boolean> {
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
    readonly port: number
    readonly dir: string
    readonly matchLog: string
    output(): string
    stop(): Promise<void>
}

/** Whether nothing listens on a port of this machine */
function isFree(port: number): Promise<boolean> {
    return new Promise(resolve => {
        const probe = createServer();
        probe.once("error", () => resolve(false));
        probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
    });
}

/**
 * Each server takes ten ports: the API on the first, its games on the next.
 * A block where something else already listens is skipped.
 */
let nextPort = 19100;
async function portFor(): Promise<number> {
    while (nextPort < 19200) {
        const port = nextPort;
        nextPort += 10;
        if (await isFree(port) && await isFree(port + 1)) return port;
    }
    throw new Error("out of free test ports (19100-19199)");
}

async function startServer(name: string, port: number, env: Record<string, string> = {}): Promise<TestServer> {
    const dir = mkdtempSync(join(tmpdir(), `regions-${name}-`));
    const configPath = join(dir, "config.json");
    const matchLog = join(dir, "matches.jsonl");

    writeFileSync(configPath, JSON.stringify({
        $schema: "config.schema.json",
        hostname: "127.0.0.1",
        port,
        map: "singleGun:ak47",
        teamMode: "solo",
        spawn: { mode: "default" },
        minTeamsToStart: 99,
        maxPlayersPerGame: 80,
        maxGames: 1,
        clientBuild: { file: join(dir, "no-build.json") },
        matchLog
    }));

    let output = "";
    const child = Bun.spawn(["bun", "src/server.ts"], {
        cwd: join(__dirname, "../../server"),
        env: {
            ...process.env,
            NODE_ENV: "production",
            SERVER_CONFIG: configPath,
            IDENTITY_SECRET: "",
            IDENTITY_SECRET_FILE: join(dir, "identity.secret"),
            REGIONS: "",
            REGION_FLAG: "",
            REGION_NAME: "",
            ALLOWED_ORIGINS: "",
            ...env
        },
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
            if ((await fetch(`${apiUrl}/api/health`)).status > 0) break;
        } catch { /* not listening yet */ }
        await sleep(100);
        if (i === 99) throw new Error(`Server "${name}" did not start. Output:\n${output}`);
    }
    await sleep(400);

    return {
        apiUrl,
        port,
        dir,
        matchLog,
        output: () => output,
        async stop() {
            child.kill("SIGTERM");
            await child.exited;
        }
    };
}

function matchLogLines(base: string): Record<string, unknown>[] {
    const folder = dirname(base);
    const prefix = `${basename(base, ".jsonl")}-`;
    if (!existsSync(folder)) return [];
    return readdirSync(folder)
        .filter(file => file.startsWith(prefix) && file.endsWith(".jsonl"))
        .map(file => readFileSync(join(folder, file), "utf8"))
        .join("")
        .split("\n")
        .filter(line => line !== "")
        .map(line => JSON.parse(line) as Record<string, unknown>);
}

// ------------------------------------------------------------------ clients

const skin = Skins.fromString(GameConstants.player.defaultSkin);

function joinBytes(options: { buildId?: string, playerToken?: string, name?: string } = {}): ArrayBuffer {
    const stream = new PacketStream(new ArrayBuffer(512));
    stream.serialize(JoinPacket.create({
        platform: Platform.WebDesktop,
        buildId: options.buildId ?? "regions",
        playerToken: options.playerToken,
        isMobile: false,
        name: options.name ?? "tester",
        skin,
        emotes: [undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]
    }) as PacketDataIn);
    return stream.getBuffer();
}

interface Session {
    readonly socket: WebSocket
    readonly received: PacketType[]
    readonly opened: Promise<void>
    readonly closed: Promise<{ code: number, reason: string }>
}

/** Opens a game socket and sends a join. Its pings are answered at once, as a browser does. */
function connect(address: string, join: ArrayBuffer, options: { origin?: string } = {}): Session {
    const socket = new WebSocket(`${address}/play`, { headers: options.origin ? { origin: options.origin } : undefined });
    socket.binaryType = "arraybuffer";
    const received: PacketType[] = [];
    const session: Session = {
        socket,
        received,
        opened: new Promise((resolve, reject) => {
            socket.once("open", () => resolve());
            socket.once("error", reject);
        }),
        closed: new Promise(resolve => {
            socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
        })
    };
    session.opened.catch(() => { /* awaited by the check that needs it */ });
    socket.on("error", () => { /* reported through opened */ });
    socket.on("open", () => socket.send(join));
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
        }
    });
    return session;
}

/**
 * A game socket that answers the server's pings `pongDelay` ms late, written
 * directly over TCP (Bun's own WebSocket client always answers at once). It
 * joins, counts the binary frames it receives and can close politely.
 */
function slowPongSession(address: string, join: ArrayBuffer, origin: string, pongDelay: number): { frames(): number, close(): void } {
    const url = new URL(`${address}/play`);
    const socket = connectTcp(Number(url.port), url.hostname);
    let frames = 0;
    let upgraded = false;
    let buffer = Buffer.alloc(0);

    const send = (opcode: number, payload: Uint8Array): void => {
        const mask = randomBytes(4);
        const length = payload.byteLength;
        const header = length < 126
            ? Buffer.from([0x80 | opcode, 0x80 | length])
            : Buffer.from([0x80 | opcode, 0x80 | 126, length >> 8, length & 0xff]);
        const body = Buffer.from(payload).map((byte, i) => byte ^ mask[i % 4]);
        if (!socket.destroyed) socket.write(Buffer.concat([header, mask, body]));
    };

    socket.on("connect", () => {
        socket.write([
            `GET ${url.pathname} HTTP/1.1`,
            `Host: ${url.host}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
            "Sec-WebSocket-Version: 13",
            `Origin: ${origin}`,
            "", ""
        ].join("\r\n"));
    });
    socket.on("error", () => { /* the check that needs it fails */ });
    socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (!upgraded) {
            const end = buffer.indexOf("\r\n\r\n");
            if (end < 0) return;
            if (!buffer.subarray(0, end).toString().startsWith("HTTP/1.1 101")) {
                socket.destroy();
                return;
            }
            upgraded = true;
            buffer = buffer.subarray(end + 4);
            send(0x2, new Uint8Array(join));
        }
        while (buffer.length >= 2) {
            const opcode = buffer[0] & 0x0f;
            let length = buffer[1] & 0x7f;
            let offset = 2;
            if (length === 126) {
                if (buffer.length < 4) return;
                length = buffer.readUInt16BE(2);
                offset = 4;
            } else if (length === 127) {
                if (buffer.length < 10) return;
                length = Number(buffer.readBigUInt64BE(2));
                offset = 10;
            }
            if (buffer.length < offset + length) return;
            const payload = Buffer.from(buffer.subarray(offset, offset + length));
            buffer = buffer.subarray(offset + length);
            if (opcode === 0x2) frames++;
            else if (opcode === 0x9) setTimeout(() => send(0xa, payload), pongDelay);
            else if (opcode === 0x8) socket.end();
        }
    });

    return {
        frames: () => frames,
        close() {
            send(0x8, new Uint8Array([0x03, 0xe8]));
            setTimeout(() => socket.destroy(), 200);
        }
    };
}

async function getGame(server: TestServer, query: Record<string, string>, origin?: string): Promise<Record<string, unknown>> {
    const response = await fetch(`${server.apiUrl}/api/getGame?${new URLSearchParams(query).toString()}`, {
        headers: origin ? { origin } : undefined
    });
    return await response.json() as Record<string, unknown>;
}

async function refusedAtUpgrade(session: Session): Promise<boolean> {
    try {
        await session.opened;
        return false;
    } catch {
        return true;
    }
}

const protocol = GameConstants.protocolVersion.toString();
const serverBuild = "1a2b3c4d-1796000000";
const older = "0f0f0f0f-1795999000";
const newer = "abcdef12-1796000900";

// -------------------------------------------------------------------- tests

async function main(): Promise<void> {
    console.log("The build rule (common/src/handshake.ts)");
    const rule = (client: string, server: string, enforce = true, clientProtocol = GameConstants.protocolVersion): string =>
        checkVersion(
            { protocolVersion: clientProtocol, buildId: client },
            { protocolVersion: GameConstants.protocolVersion, clientBuildId: server, enforceClientBuild: enforce }
        );
    check("a build id <commit>-<unix seconds> carries its time; others do not",
        buildTime(serverBuild) === 1796000000 && buildTime("dev") === undefined && buildTime("7a7cdc0f-tpbqc0") === undefined
        && buildTime("b-tpbqc0") === undefined && buildTime("1a2b3c4d-179600000") === undefined && buildTime("1A2B3C4D-1796000000") === undefined);
    check("older client: build; equal: ok; newer: ok",
        rule(older, serverBuild) === "build" && rule(serverBuild, serverBuild) === "ok" && rule(newer, serverBuild) === "ok");
    check("same time, another commit: compared for equality (build)", rule("99999999-1796000000", serverBuild) === "build");
    check("ids without a time: equality (other id refused, same id admitted)",
        rule("7a7cdc0f-tpbqc0", "7a7cdc0f-tpbqc1") === "build" && rule("dev", serverBuild) === "build"
        && rule(newer, "build-current") === "build" && rule("build-current", "build-current") === "ok");
    check("a protocol mismatch is refused whatever the build",
        rule(newer, serverBuild, true, GameConstants.protocolVersion + 1) === "protocol"
        && rule(serverBuild, serverBuild, false, GameConstants.protocolVersion - 1) === "protocol");
    check("enforcement off admits any build of the right protocol", rule(older, serverBuild, false) === "ok" && rule("dev", serverBuild, false) === "ok");

    const euPort = await portFor();
    const usPort = await portFor();
    const euApi = `http://127.0.0.1:${euPort}`;
    const usApi = `http://127.0.0.1:${usPort}`;
    const euPage = "https://eu.example.test";
    const usPage = "https://us.example.test";
    const webPage = "https://play.example.test";
    const origins = `${euPage},${usPage},${webPage}`;
    const shared = "shared-identity-secret-for-the-regions-test";

    const eu = await startServer("eu", euPort, {
        PUBLIC_URL: euApi,
        REGION_ID: "eu",
        REGION_NAME: "Europe",
        REGION_FLAG: "🇪🇺",
        REGIONS: JSON.stringify([{ id: "us", name: "United States", apiUrl: `${usApi}/`, flag: "🇺🇸" }]),
        ALLOWED_ORIGINS: origins,
        IDENTITY_SECRET: shared,
        CLIENT_BUILD_ID: serverBuild
    });
    const us = await startServer("us", usPort, {
        PUBLIC_URL: usApi,
        REGION_ID: "us",
        REGION_NAME: "United States",
        // Lists itself too: its own entry must still come first, once
        REGIONS: JSON.stringify([{ id: "us", name: "Again", apiUrl: usApi }, { id: "eu", name: "Europe", apiUrl: euApi }]),
        ALLOWED_ORIGINS: origins,
        IDENTITY_SECRET: shared,
        CLIENT_BUILD_ID: serverBuild
    });
    const lonePort = await portFor();
    const lone = await startServer("lone", lonePort, {
        PUBLIC_URL: `http://127.0.0.1:${lonePort}`,
        REGION_ID: "gulf",
        REGIONS: JSON.stringify([{ id: "eu", name: "Europe", apiUrl: euApi }]),
        ALLOWED_ORIGINS: origins
    });
    const offPort = await portFor();
    const off = await startServer("off", offPort, { CLIENT_BUILD_ID: serverBuild, ENFORCE_CLIENT_BUILD: "false" });
    const servers = [eu, us, lone, off];

    try {
        console.log("\nRegion lists");
        interface Info {
            region: string
            regions: Array<{ id: string, name: string, apiUrl: string, flag?: string }>
        }
        const euInfo = await (await fetch(`${eu.apiUrl}/api/serverInfo`, { headers: { origin: euPage } })).json() as Info;
        const usInfo = await (await fetch(`${us.apiUrl}/api/serverInfo`, { headers: { origin: usPage } })).json() as Info;
        check("eu lists itself first, then us (trailing slash removed, flags kept)",
            JSON.stringify(euInfo.regions) === JSON.stringify([
                { id: "eu", name: "Europe", flag: "🇪🇺", apiUrl: euApi },
                { id: "us", name: "United States", flag: "🇺🇸", apiUrl: usApi }
            ]), JSON.stringify(euInfo.regions));
        check("us lists itself first, once, then eu",
            usInfo.regions.map(r => `${r.id}@${r.apiUrl}`).join(" ") === `us@${usApi} eu@${euApi}` && usInfo.regions[0].name === "United States",
            JSON.stringify(usInfo.regions));
        check("the start log lists the regions", eu.output().includes(`Regions: eu ${euApi}, us ${usApi}`));

        console.log("\nA page from one region using another");
        const cross = await fetch(`${us.apiUrl}/api/serverInfo`, { headers: { origin: euPage } });
        check("eu's page may call us's API (CORS echoes its origin)",
            cross.ok && cross.headers.get("access-control-allow-origin") === euPage);
        const preflight = await fetch(`${us.apiUrl}/api/identity`, { method: "OPTIONS", headers: { origin: webPage, "access-control-request-method": "POST" } });
        check("the web address's preflight is answered", preflight.status === 204 && preflight.headers.get("access-control-allow-origin") === webPage);
        const stranger = await fetch(`${us.apiUrl}/api/serverInfo`, { headers: { origin: "https://elsewhere.example" } });
        check("an unlisted origin is refused", stranger.status === 403 && stranger.headers.get("access-control-allow-origin") === null);

        const usGame = await getGame(us, { protocol, build: serverBuild, platform: "web-desktop" }, euPage);
        const usAddress = usGame.address as string;
        check("eu's page gets a game from us", usGame.success === true && typeof usAddress === "string", JSON.stringify(usGame));
        const crossSocket = connect(usAddress, joinBytes({ buildId: serverBuild, name: "crosser" }), { origin: euPage });
        await crossSocket.opened;
        check("and opens its game socket there", await until(() => crossSocket.received.includes(PacketType.Joined)));
        crossSocket.socket.close();
        const strangerSocket = connect(usAddress, joinBytes({ buildId: serverBuild }), { origin: "https://elsewhere.example" });
        check("a game socket from an unlisted origin is refused", await refusedAtUpgrade(strangerSocket));

        console.log("\nPlayer identity across regions");
        const issued = await (await fetch(`${eu.apiUrl}/api/identity`, { method: "POST", headers: { origin: euPage } })).json() as { playerToken: string };
        const token = issued.playerToken;
        const playerId = token.split(".")[1];
        const traveller = connect(usAddress, joinBytes({ buildId: serverBuild, playerToken: token, name: "traveller" }), { origin: euPage });
        await traveller.opened;
        check("a token issued by eu verifies on us (same IDENTITY_SECRET)",
            await until(() => us.output().includes(`"traveller" joined`) && us.output().includes(`id ${playerId}]`)),
            us.output().split("\n").filter(line => line.includes("traveller")).join(" | "));
        traveller.socket.close();

        const loneGame = await getGame(lone, { protocol, build: "x", platform: "web-desktop" });
        const lonely = connect(loneGame.address as string, joinBytes({ playerToken: token, name: "lonely" }), { origin: euPage });
        await lonely.opened;
        check("and does not verify on a server with a secret of its own",
            await until(() => /"lonely" joined.*id none\]/.test(lone.output())),
            lone.output().split("\n").filter(line => line.includes("lonely")).join(" | "));
        lonely.socket.close();

        interface Health {
            identity?: string
            region?: string
        }
        const health = async(server: TestServer): Promise<Health> => await (await fetch(`${server.apiUrl}/api/health`)).json() as Health;
        const [euHealth, usHealth, loneHealth] = [await health(eu), await health(us), await health(lone)];
        check("/api/health shows the same 8-digit fingerprint on eu and us, another on the lone server",
            /^[0-9a-f]{8}$/.test(euHealth.identity ?? "") && euHealth.identity === usHealth.identity
            && loneHealth.identity !== euHealth.identity && /^[0-9a-f]{8}$/.test(loneHealth.identity ?? ""),
            JSON.stringify([euHealth, usHealth, loneHealth]));
        check("the fingerprint is in the start log and the secret is nowhere in it",
            eu.output().includes(`Identity secret: fingerprint ${euHealth.identity} (IDENTITY_SECRET)`)
            && !eu.output().includes(shared) && !JSON.stringify(euHealth).includes(shared));
        const loneSecret = readFileSync(join(lone.dir, "identity.secret"), "utf8").trim();
        const warnings = lone.output().split("\n").filter(line => line.includes("IDENTITY_SECRET is not set"));
        check("a server that lists regions without a shared secret warns once, naming the consequence",
            warnings.length === 1 && warnings[0].includes("anonymous stranger") && warnings[0].includes("Set the same IDENTITY_SECRET on every region")
            && !lone.output().includes(loneSecret),
            warnings.join(" | "));
        check("a server with the shared secret does not warn",
            !eu.output().includes("IDENTITY_SECRET is not set") && !us.output().includes("IDENTITY_SECRET is not set"));
        check("a server that lists no other region does not warn either", !off.output().includes("IDENTITY_SECRET is not set"));

        console.log("\nThe build check on a real server (enforced, build 1a2b3c4d-1796000000)");
        const ask = async(server: TestServer, build: string, clientProtocol = protocol): Promise<Record<string, unknown>> =>
            await getGame(server, { protocol: clientProtocol, build, platform: "web-desktop" }, euPage);
        const olderAnswer = await ask(eu, older);
        check("an older client is told to update",
            olderAnswer.success === false && olderAnswer.reason === "update_required" && olderAnswer.mismatch === "build"
            && olderAnswer.clientBuildId === serverBuild, JSON.stringify(olderAnswer));
        check("the same build is let in", (await ask(eu, serverBuild)).success === true);
        check("a newer build is let in", (await ask(eu, newer)).success === true);
        const newerWrongProtocol = await ask(eu, newer, String(GameConstants.protocolVersion + 1));
        check("a newer build with another protocol is refused", newerWrongProtocol.mismatch === "protocol", JSON.stringify(newerWrongProtocol));
        const unparsable = await ask(eu, "dev");
        check("an id without a time is compared for equality (refused)", unparsable.mismatch === "build", JSON.stringify(unparsable));

        // A refusal is logged, so a hostile build value must not flood the log or forge lines in it
        const logBefore = eu.output().length;
        const hostile = `${"x".repeat(6000)}\n[Server] FAKE LINE`;
        const hostileAnswers: unknown[] = [];
        for (let i = 0; i < 300; i++) hostileAnswers.push((await ask(eu, hostile)).mismatch);
        await sleep(200);
        const logGrowth = eu.output().length - logBefore;
        check("300 refusals with a 6 KB build holding a newline: all refused, no forged line, the log grows by under 20 KB",
            hostileAnswers.every(m => m === "build") && !/^\[Server\] FAKE LINE/m.test(eu.output()) && logGrowth < 20000,
            `${logGrowth} bytes`);

        const euAddress = (await ask(eu, serverBuild)).address as string;
        const oldSocket = connect(euAddress, joinBytes({ buildId: older }), { origin: euPage });
        const oldClose = await oldSocket.closed;
        check("a join from an older build is closed with 4002", oldClose.code === DisconnectCode.ClientOutdated, `code ${oldClose.code}`);
        const newSocket = connect(euAddress, joinBytes({ buildId: newer, name: "newer" }), { origin: euPage });
        await newSocket.opened;
        check("a join from a newer build is admitted", await until(() => newSocket.received.includes(PacketType.Joined)));
        newSocket.socket.close();

        const offAnswers = [await ask(off, older), await ask(off, "dev"), await ask(off, older, String(GameConstants.protocolVersion - 1))];
        check("with ENFORCE_CLIENT_BUILD=false any build of the right protocol is let in, another protocol is not",
            offAnswers[0].success === true && offAnswers[1].success === true && offAnswers[2].mismatch === "protocol",
            JSON.stringify(offAnswers.map(a => a.success ?? a.mismatch)));

        console.log("\nGET /api/ping");
        const ping = await fetch(`${eu.apiUrl}/api/ping`, { headers: { origin: usPage } });
        const pingBody = await ping.text();
        check("answers 204 with no body", ping.status === 204 && pingBody === "", `${ping.status} "${pingBody}"`);
        check("with Cache-Control: no-store, the CORS origin and Timing-Allow-Origin of the page",
            ping.headers.get("cache-control") === "no-store"
            && ping.headers.get("access-control-allow-origin") === usPage
            && ping.headers.get("timing-allow-origin") === usPage,
            JSON.stringify(Object.fromEntries(ping.headers.entries())));
        const pingStranger = await fetch(`${eu.apiUrl}/api/ping`, { headers: { origin: "https://elsewhere.example" } });
        check("an unlisted origin gets 403 and no timing header", pingStranger.status === 403 && pingStranger.headers.get("timing-allow-origin") === null);
        const pingOpen = await fetch(`${off.apiUrl}/api/ping`, { headers: { origin: "https://any.example" } });
        check("a server with no allow-list answers any origin with Timing-Allow-Origin: *",
            pingOpen.status === 204 && pingOpen.headers.get("timing-allow-origin") === "*");

        const linesBefore = eu.output().split("\n").filter(line => !line.includes("[Game")).length;
        const times: number[] = [];
        for (let i = 0; i < 200; i++) {
            const started = performance.now();
            const response = await fetch(`${eu.apiUrl}/api/ping`, { headers: { origin: euPage } });
            await response.arrayBuffer();
            times.push(performance.now() - started);
        }
        await sleep(300);
        const newLines = eu.output().split("\n").filter(line => !line.includes("[Game")).slice(linesBefore - 1).filter(line => line.trim() !== "");
        check("200 pings write no log line", newLines.length === 0, newLines.slice(0, 3).join(" | "));
        times.sort((a, b) => a - b);
        const median = (times[99] + times[100]) / 2;
        check(`median time of 200 calls on this machine: ${median.toFixed(3)} ms (worst ${times[199].toFixed(2)} ms)`, median < 5);

        console.log("\nRound-trip time in the match log");
        const rttGame = await getGame(us, { protocol, build: serverBuild, platform: "web-desktop" }, usPage);
        const quick = connect(rttGame.address as string, joinBytes({ buildId: serverBuild, name: "quick" }), { origin: usPage });
        const slow = slowPongSession(rttGame.address as string, joinBytes({ buildId: serverBuild, name: "slow" }), usPage, 150);
        await quick.opened;
        await until(() => quick.received.includes(PacketType.Joined) && slow.frames() > 2);
        // Pings go out every 5 s: stay long enough for at least two answers
        await sleep(11500);
        quick.socket.close();
        slow.close();
        await until(() => matchLogLines(us.matchLog).filter(line => line.name === "quick" || line.name === "slow").length === 2, 4000);
        const logged = matchLogLines(us.matchLog);
        const quickLine = logged.find(line => line.name === "quick");
        const slowLine = logged.find(line => line.name === "slow");
        check("a client that answers at once: rttMs is a small whole number",
            typeof quickLine?.rttMs === "number" && Number.isInteger(quickLine.rttMs) && quickLine.rttMs >= 0 && quickLine.rttMs < 40,
            JSON.stringify(quickLine));
        check("a client that answers 150 ms late: rttMs is about 150",
            typeof slowLine?.rttMs === "number" && slowLine.rttMs >= 145 && slowLine.rttMs < 260,
            JSON.stringify(slowLine));
        console.log(`        (quick ${String(quickLine?.rttMs)} ms, slow ${String(slowLine?.rttMs)} ms)`);
        // The match log is a file the server writes itself; the lines it prints reach this test
        // through a pipe, a moment later on a busy machine
        const shown = await until(() => /"slow" left.*rtt 1\d\d ms\]/.test(us.output()), 4000);
        check("the result line in the server log shows it", shown,
            us.output().split("\n").filter(line => line.includes("Result")).join(" | "));
        const crosserLine = logged.find(line => line.name === "crosser");
        check("a short stay still has the field: null before the first answer, else a number",
            crosserLine !== undefined && "rttMs" in crosserLine && (crosserLine.rttMs === null || Number.isInteger(crosserLine.rttMs)),
            JSON.stringify(logged.map(line => [line.name, line.rttMs])));
        check("no address in the match log or the server log",
            !JSON.stringify(logged).includes("127.0.0.1:") && !/Result.*127\.0\.0\.1/.test(us.output()));
    } finally {
        for (const server of servers) await server.stop();
    }

    console.log("\nSends that met backpressure or were dropped");
    {
        // The tick line every 5 s with a real player, and the end of the match
        const port = await portFor();
        const server = await startServer("sends", port, {});
        try {
            const game = await getGame(server, { protocol, build: "x", platform: "web-desktop" });
            const player = connect(game.address as string, joinBytes({ name: "sender" }));
            await player.opened;
            check("the tick line counts queued and dropped sends",
                await until(() => /ms\/tick: .*\| players: \d+ \| sends queued \d+ dropped \d+/.test(server.output()), 12000),
                server.output().split("\n").filter(line => line.includes("ms/tick")).slice(-1).join(""));
            player.socket.close();
        } finally {
            await server.stop();
        }
    }

    console.log("\nInvalid region settings");
    const invalid: [string, string][] = [
        ["not JSON", "[{id:eu}]"],
        ["not an array", JSON.stringify({ id: "eu", name: "Europe", apiUrl: "https://eu.example.com" })],
        ["13 entries", JSON.stringify(Array.from({ length: 13 }, (_, i) => ({ id: `r${i}`, name: `R${i}`, apiUrl: `https://r${i}.example.com` })))],
        ["an entry that is not an object", JSON.stringify(["eu"])],
        ["an id in capitals", JSON.stringify([{ id: "EU", name: "Europe", apiUrl: "https://eu.example.com" }])],
        ["an id of 17 characters", JSON.stringify([{ id: "a".repeat(17), name: "Europe", apiUrl: "https://eu.example.com" }])],
        ["an empty id", JSON.stringify([{ id: "", name: "Europe", apiUrl: "https://eu.example.com" }])],
        ["an id twice", JSON.stringify([{ id: "eu", name: "A", apiUrl: "https://a.example.com" }, { id: "eu", name: "B", apiUrl: "https://b.example.com" }])],
        ["no name", JSON.stringify([{ id: "eu", apiUrl: "https://eu.example.com" }])],
        ["markup in the name", JSON.stringify([{ id: "eu", name: "<img src=x onerror=alert(1)>", apiUrl: "https://eu.example.com" }])],
        ["a control character in the name", JSON.stringify([{ id: "eu", name: "Eu\u0007rope", apiUrl: "https://eu.example.com" }])],
        ["a path in apiUrl", JSON.stringify([{ id: "eu", name: "Europe", apiUrl: "https://eu.example.com/api" }])],
        ["a query in apiUrl", JSON.stringify([{ id: "eu", name: "Europe", apiUrl: "https://eu.example.com?x=1" }])],
        ["a javascript: apiUrl", JSON.stringify([{ id: "eu", name: "Europe", apiUrl: "javascript:alert(1)" }])],
        ["a quote in apiUrl", JSON.stringify([{ id: "eu", name: "Europe", apiUrl: "https://eu.example.com\"" }])],
        ["a number for apiUrl", JSON.stringify([{ id: "eu", name: "Europe", apiUrl: 443 }])],
        ["markup in the flag", JSON.stringify([{ id: "eu", name: "Europe", apiUrl: "https://eu.example.com", flag: "<b>" }])],
        ["an unknown field", JSON.stringify([{ id: "eu", name: "Europe", apiUrl: "https://eu.example.com", weight: 2 }])]
    ];
    for (const [what, value] of invalid) {
        const parsed = parseRegions(value);
        check(`refused by the shared check: ${what}`, "problem" in parsed, JSON.stringify(parsed));
    }
    check("a valid list passes the shared check",
        "value" in parseRegions(JSON.stringify([{ id: "us-east", name: "US East", apiUrl: "https://us.example.com:8443/", flag: "🇺🇸" }])));

    // Each kind once against a real server: it starts, warns once, and lists only itself
    const port = await portFor();
    const startsWith = async(env: Record<string, string>): Promise<{ regions: string, names: string, warnings: string[], output: string }> => {
        const server = await startServer("invalid", port, { REGION_ID: "home", ...env });
        try {
            const info = await (await fetch(`${server.apiUrl}/api/serverInfo`)).json() as { regions: Array<{ id: string, name: string, flag?: string }> };
            return {
                regions: info.regions.map(r => `${r.id}${r.flag ?? ""}`).join(","),
                names: info.regions.map(r => r.name).join(","),
                warnings: server.output().split("\n").filter(line => /REGIONS ignored|REGION_FLAG|REGION_ID|REGION_NAME/.test(line)),
                output: server.output()
            };
        } finally {
            await server.stop();
        }
    };
    for (const [what, value] of invalid) {
        const result = await startsWith({ REGIONS: value });
        check(`REGIONS with ${what}: the server starts, lists only itself, one warning`,
            result.regions === "home" && result.warnings.length === 1 && result.warnings[0].includes("REGIONS ignored"),
            `${result.regions} | ${result.warnings.join(" | ")}`);
    }
    const badFlag = await startsWith({ REGION_FLAG: "<script>" });
    check("REGION_FLAG with markup: ignored with one warning", badFlag.regions === "home" && badFlag.warnings.length === 1, badFlag.warnings.join(" | "));
    const goodFlag = await startsWith({ REGION_FLAG: "🇦🇪" });
    check("a good REGION_FLAG is shown", goodFlag.regions === "home🇦🇪" && goodFlag.warnings.length === 0);
    for (const badId of ["EU<script>", "EU", "a".repeat(17), "eu east"]) {
        const result = await startsWith({ REGION_ID: badId });
        check(`REGION_ID ${JSON.stringify(badId)}: ignored with one warning, the server is "local"`,
            result.regions === "local" && result.warnings.length === 1 && result.warnings[0].includes("REGION_ID"),
            `${result.regions} | ${result.warnings.join(" | ")}`);
    }
    for (const badName of ["<img src=x onerror=alert(1)>", "Eu\u0007rope", "x".repeat(33)]) {
        const result = await startsWith({ REGION_NAME: badName });
        check(`REGION_NAME ${JSON.stringify(badName)}: ignored with one warning, the default name is served`,
            result.names === "Local server" && result.warnings.length === 1 && result.warnings[0].includes("REGION_NAME"),
            `${result.names} | ${result.warnings.join(" | ")}`);
    }
    const goodName = await startsWith({ REGION_NAME: "Gulf (Dubai)" });
    check("a good REGION_ID and REGION_NAME are served", goodName.regions === "home" && goodName.names === "Gulf (Dubai)" && goodName.warnings.length === 0);

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e: unknown) => {
    console.error(e);
    process.exit(1);
});
