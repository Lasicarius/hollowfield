/*
    Checks a running deployment from the outside, the way a player's client
    reaches it: the static files and their cache headers, the API, the origin
    allow-list, the version handshake and one real join over a game socket.

    Run it from a checkout of the commit that is deployed, because it compares
    the server's protocol version with this checkout's:

        cd tests && bun src/deployCheck.ts https://staging.example.com

    Exits non-zero if any check fails. It changes nothing on the server apart
    from joining one game for a moment and requesting one player token.

    The server limits plain Play requests per address (`maxGameRequests` in
    deploy/server.config.json, 5 in 10 seconds). Someone playing from the same
    network as this machine shares that count: if they used it up just before,
    a matchmaking check here waits for the window to pass and asks once more.
    The last check uses up the count on purpose, so for up to 10 seconds after
    it, Play from this network is refused and retried by the page.
*/

import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { WebSocket } from "ws";
import { Brand, releaseHost, unfilledBrandSettings } from "../../common/src/brand";
import { GameConstants } from "../../common/src/constants";
import { Skins } from "../../common/src/definitions/items/skins";
import { buildTime, DisconnectCode, Platform, platformTag } from "../../common/src/handshake";
import { JoinPacket } from "../../common/src/packets/joinPacket";
import { PacketType, type PacketDataIn, type PacketDataOut } from "../../common/src/packets/packet";
import { PacketStream } from "../../common/src/packets/packetStream";
import { askPastLimit, probePlainPlayLimit } from "./plainPlayLimit";

const base = (process.argv[2] ?? process.env.API_URL ?? "").trim().replace(/\/+$/, "");
if (!/^https?:\/\//.test(base)) {
    console.error("Usage: bun src/deployCheck.ts https://staging.example.com");
    process.exit(2);
}
const secure = base.startsWith("https://");
const foreignOrigin = "https://not-this-game.example";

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

// --------------------------------------------------------------------- http

interface Reply {
    readonly status: number
    readonly headers: Headers
    readonly text: string
    json<T>(): T | undefined
}

async function get(path: string, init: RequestInit = {}): Promise<Reply> {
    const url = /^https?:\/\//.test(path) ? path : `${base}${path}`;
    const response = await fetch(url, { redirect: "manual", ...init });
    const text = await response.text();
    return {
        status: response.status,
        headers: response.headers,
        text,
        json<T>() {
            try {
                return JSON.parse(text) as T;
            } catch {
                return undefined;
            }
        }
    };
}

const cacheControl = (reply: Reply): string => reply.headers.get("cache-control") ?? "(none)";

/**
 * The run-time configuration a script sets, run against a stand-in window:
 * config.js itself, or the inline copy the start script writes into a page.
 */
function configFrom(script: string): Record<string, unknown> | undefined {
    try {
        const window: { __GAME_CONFIG__?: Record<string, unknown> } = {};
        new Function("window", script)(window);
        return window.__GAME_CONFIG__;
    } catch {
        return undefined;
    }
}

/** The configuration inline in a page, when the start script put it there */
function inlineConfig(html: string): Record<string, unknown> | undefined {
    const script = /<script>(window\.__GAME_CONFIG__[^<]*)<\/script>/.exec(html)?.[1];
    return script === undefined ? undefined : configFrom(script);
}

/** The Content-Encoding a file is sent with when the client accepts only `encoding`. */
async function encodingFor(path: string, encoding: string): Promise<string> {
    const response = await fetch(`${base}${path}`, { headers: { "Accept-Encoding": encoding }, decompress: false } as RequestInit);
    await response.arrayBuffer();
    return response.headers.get("content-encoding") ?? "none";
}

// ------------------------------------------------------------------ sockets

const skin = Skins.fromString(GameConstants.player.defaultSkin);

function joinBytes(buildId: string, platform = Platform.WebDesktop): ArrayBuffer {
    const stream = new PacketStream(new ArrayBuffer(512));
    stream.serialize(JoinPacket.create({
        platform,
        buildId,
        isMobile: platform !== Platform.WebDesktop,
        name: "deploy check",
        skin,
        emotes: [undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]
    }) as PacketDataIn);
    return stream.getBuffer();
}

interface SocketResult {
    /** Whether the WebSocket upgrade succeeded */
    opened: boolean
    /** HTTP status of a refused upgrade, when the server answered with one */
    refusedWith?: number
    received: PacketType[]
    closeCode?: number
    closeReason?: string
}

/**
 * Opens a socket, optionally sends one message, and collects what comes back
 * until the socket closes or `until` says enough has arrived (or time runs out).
 */
async function openSocket(
    url: string,
    options: { firstMessage?: ArrayBuffer, headers?: Record<string, string>, until?: (result: SocketResult) => boolean, timeout?: number } = {}
): Promise<SocketResult> {
    const result: SocketResult = { opened: false, received: [] };
    const socket = new WebSocket(url, { headers: options.headers });
    socket.binaryType = "arraybuffer";

    let finish: () => void = () => { /* set just below */ };
    const finished = new Promise<void>(resolve => {
        finish = () => {
            clearTimeout(timer);
            resolve();
        };
    });
    const timer = setTimeout(() => {
        try {
            socket.close();
        } catch { /* already closed */ }
        finish();
    }, options.timeout ?? 8000);

    socket.on("open", () => {
        result.opened = true;
        if (options.firstMessage) socket.send(options.firstMessage);
    });
    socket.on("unexpected-response", (_request, response: { statusCode?: number }) => {
        result.refusedWith = response.statusCode;
        finish();
    });
    socket.on("error", (error: Error) => {
        // A refused upgrade arrives here in runtimes without "unexpected-response"
        const status = /\b([45]\d\d)\b/.exec(error.message)?.[1];
        if (status && result.refusedWith === undefined) result.refusedWith = Number(status);
        if (!result.opened) finish();
    });
    socket.on("close", (code: number, reason: Buffer) => {
        result.closeCode = code;
        result.closeReason = reason.toString();
        finish();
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
            result.received.push(packet.type);
        }
        if (options.until?.(result)) {
            socket.close();
            finish();
        }
    });
    await finished;

    return result;
}

// ------------------------------------------------------------------- checks

interface ServerInfo {
    protocolVersion?: number
    clientBuildId?: string
    enforceClientBuild?: boolean
    region?: string
    regions?: { id: string, apiUrl: string }[]
    playerCount?: number
    mode?: string
    teamMode?: number
}

interface GetGame {
    success?: boolean
    reason?: string
    mismatch?: string
    address?: string
    gameID?: number
    mode?: string
}

/** The content of every `<meta>` with this name or property. */
function metaContents(html: string, key: string): string[] {
    const contents: string[] = [];
    for (const [tag] of html.matchAll(/<meta\b[^>]*>/g)) {
        const named = new RegExp(`\\s(?:name|property)="${key.replace(/[.:]/g, "\\$&")}"`).test(tag);
        const content = /\scontent="([^"]*)"/.exec(tag)?.[1];
        if (named && content !== undefined) contents.push(content.replace(/&amp;/g, "&"));
    }
    return contents;
}

/** The domain of the game the genre is known by, which must not appear outside licence and credit files. */
const FORBIDDEN_NAME = /surviv\.io/i;

/**
 * The static pages, the share preview of the main page, and the built files a
 * browser loads: none of them may carry the forbidden name.
 */
async function checkPages(mainPage: Reply): Promise<void> {
    const pages = ["/credits/", "/privacy/", "/terms/", "/rules/", "/news/"];
    const texts = new Map<string, string>([["/", mainPage.text]]);
    for (const path of pages) {
        const reply = await get(path);
        texts.set(path, reply.text);
        check(
            `${path} answers and carries the game's name`,
            reply.status === 200 && reply.text.includes(`<title>${Brand.name}`),
            `status ${reply.status}`
        );
        const config = /<script[^>]+src="([^"]*config\.js)"/.exec(reply.text)?.[1];
        const inline = inlineConfig(reply.text);
        check(
            `${path} carries the runtime configuration (inline, or loaded from the root)`,
            config === undefined ? inline?.apiUrl === base : new URL(config, `${base}${path}`).pathname === "/config.js",
            config === undefined ? `inline: ${JSON.stringify(inline)}` : `src="${config}"`
        );
    }

    const absolute = (url: string | undefined): boolean => url !== undefined && /^https?:\/\/[^/]+\//.test(url) && !url.includes("__PUBLIC_URL__");
    const ogImage = metaContents(mainPage.text, "og:image")[0];
    const ogUrl = metaContents(mainPage.text, "og:url")[0];
    const twitterImage = metaContents(mainPage.text, "twitter:image")[0];
    check("the main page has a title and description for previews", metaContents(mainPage.text, "og:title").length === 1 && metaContents(mainPage.text, "og:description").length === 1);
    check("the preview addresses are absolute", absolute(ogImage) && absolute(ogUrl) && absolute(twitterImage), `og:image "${ogImage}", og:url "${ogUrl}", twitter:image "${twitterImage}"`);
    check("the preview is a large image card", metaContents(mainPage.text, "twitter:card")[0] === "summary_large_image", metaContents(mainPage.text, "twitter:card").join(", "));
    if (ogImage !== undefined && absolute(ogImage)) {
        const image = await fetch(ogImage, { redirect: "manual" }).catch(() => undefined);
        const bytes = image?.ok ? new Uint8Array(await image.arrayBuffer()) : new Uint8Array();
        const view = new DataView(bytes.buffer);
        const isPng = bytes.length > 24 && String.fromCharCode(...bytes.subarray(1, 4)) === "PNG";
        const size = isPng ? `${view.getUint32(16)}x${view.getUint32(20)}` : "not a PNG";
        check("the preview image exists and is 1200 by 630", image?.status === 200 && size === "1200x630", `status ${image?.status ?? "no answer"}, ${size}`);
    } else {
        check("the preview image exists and is 1200 by 630", false, "no absolute og:image to fetch");
    }

    // Only the released host may be indexed; the deployment removes the build's
    // noindex tag there and nowhere else, comparing its own host with the
    // build's release-host.txt
    const domain = releaseHost();
    const releaseHostFile = await get("/release-host.txt");
    check(
        "release-host.txt is served and names this checkout's release host",
        // An empty file may come back as 204 from some static servers
        (releaseHostFile.status === 200 || (releaseHostFile.status === 204 && domain === "")) && releaseHostFile.text === (domain === "" ? "" : `${domain}\n`),
        `status ${releaseHostFile.status}, ${JSON.stringify(releaseHostFile.text.slice(0, 120))}, checkout "${domain}"`
    );
    const released = domain !== "" && new URL(base).hostname === domain;
    const wrongIndexing = [...texts]
        .filter(([, text]) => metaContents(text, "robots").some(content => /noindex/i.test(content)) === released)
        .map(([path]) => path);
    check(
        released ? "the released site's pages may be indexed" : "pages off the released domain ask not to be indexed",
        wrongIndexing.length === 0,
        wrongIndexing.length > 0 ? `wrong on ${wrongIndexing.join(", ")}` : ""
    );

    const favicon = await get("/favicon.ico");
    check("favicon.ico is served", favicon.status === 200, `status ${favicon.status}`);
    const menuBackground = await get("/img/backgrounds/menu.jpg");
    check("the menu background is served", menuBackground.status === 200, `status ${menuBackground.status}`);

    // Every page, the manifest, and every script and style reachable from them
    const queue = ["/manifest.json"];
    for (const html of texts.values()) {
        for (const [, ref] of html.matchAll(/(?:src|href)="\.?\/?((?:scripts|styles)\/[^"]+)"/g)) queue.push(`/${ref}`);
    }
    const seen = new Set<string>();
    const offenders = [...texts].filter(([, text]) => FORBIDDEN_NAME.test(text)).map(([path]) => path);
    while (queue.length > 0 && seen.size < 300) {
        const path = queue.shift() as string;
        if (seen.has(path)) continue;
        seen.add(path);
        const reply = await get(path);
        if (reply.status !== 200) continue;
        if (FORBIDDEN_NAME.test(reply.text)) offenders.push(path);
        // Chunks a script imports by name
        for (const [, chunk] of reply.text.matchAll(/["'`](?:\.\/|\/scripts\/)([\w.-]+\.js)["'`]/g)) queue.push(`/scripts/${chunk}`);
    }
    check(
        "no page, script or style names the forbidden domain (licence and credit files aside)",
        offenders.length === 0,
        offenders.length > 0 ? `in ${offenders.join(", ")}` : ""
    );
    console.log(`        (${seen.size} scripts, styles and files read besides the pages)`);

    const unfilled = unfilledBrandSettings();
    if (unfilled.length > 0) console.log(`  note  brand settings not filled in yet in this checkout: ${unfilled.join(", ")}`);
}

async function main(): Promise<void> {
    console.log(`Checking ${base}\n`);

    // --- Transport ---------------------------------------------------------
    console.log("Transport");
    check("the address is https", secure, "iOS and Telegram refuse plain http and ws");
    if (secure) {
        const plain = await get(`${base.replace(/^https:/, "http:")}/`).catch(() => undefined);
        const location = plain?.headers.get("location") ?? "";
        check(
            "plain http is redirected to https",
            plain !== undefined && plain.status >= 301 && plain.status <= 308 && location.startsWith("https://"),
            plain ? `status ${plain.status}, location "${location}"` : "no answer on port 80"
        );
    }

    // --- Static client -----------------------------------------------------
    console.log("\nStatic client");
    const page = await get("/");
    check("the page loads", page.status === 200 && (page.headers.get("content-type") ?? "").includes("text/html"), `status ${page.status}`);
    check("the page is sent as UTF-8 (the inline configuration can push its meta tag past where a browser looks)",
        /charset=utf-8/i.test(page.headers.get("content-type") ?? ""), `Content-Type: ${page.headers.get("content-type") ?? "(none)"}`);
    check("the page is revalidated on every load", cacheControl(page).includes("no-cache"), `Cache-Control: ${cacheControl(page)}`);
    check("the page carries the game's name", page.text.includes(`<title>${Brand.name}`), "the <title> does not start with the name in common/src/brand.ts");
    const pageConfig = inlineConfig(page.text);
    check("the page carries the runtime configuration (inline, or the config.js tag)",
        pageConfig !== undefined || /<script[^>]+src="\.?\/?config\.js"/.test(page.text));

    const configJs = await get("/config.js");
    const fileConfig = configFrom(configJs.text);
    check("config.js is served and never cached", configJs.status === 200 && cacheControl(configJs).includes("no-store"), `status ${configJs.status}, Cache-Control: ${cacheControl(configJs)}`);
    check("config.js points the client at this address", fileConfig?.apiUrl === base, configJs.text.trim().slice(0, 200));
    if (pageConfig !== undefined) {
        check("the inline configuration is the same as config.js", JSON.stringify(pageConfig) === JSON.stringify(fileConfig),
            `${JSON.stringify(pageConfig)} vs ${JSON.stringify(fileConfig)}`);
    }
    console.log(`        (web address ${String(fileConfig?.webUrl ?? "?")}; fallback regions ${JSON.stringify(fileConfig?.regions ?? "none")})`);

    const buildJson = await get("/build.json");
    const build = buildJson.json<{ buildId?: string }>()?.buildId ?? "";
    check("build.json is served and never cached", buildJson.status === 200 && build !== "" && cacheControl(buildJson).includes("no-store"), `status ${buildJson.status}, Cache-Control: ${cacheControl(buildJson)}`);

    const hashed = /(?:src|href)="\.?\/?((?:scripts|styles)\/[^"]+)"/.exec(page.text)?.[1];
    if (hashed) {
        const asset = await get(`/${hashed}`);
        check("hashed files are cached for good", asset.status === 200 && cacheControl(asset).includes("immutable"), `${hashed}: status ${asset.status}, Cache-Control: ${cacheControl(asset)}`);
        // Compressed once when the image is built: Brotli where the module is
        // loaded, gzip otherwise; never sent uncompressed to a browser that accepts both
        const brotli = await encodingFor(`/${hashed}`, "br");
        const gzip = await encodingFor(`/${hashed}`, "gzip");
        check("hashed text files are sent compressed (gzip, and Brotli where the module is loaded)", gzip === "gzip" && (brotli === "br" || brotli === "none"),
            `Accept-Encoding br -> ${brotli}, gzip -> ${gzip}`);
        console.log(`        (${hashed}: br -> ${brotli}, gzip -> ${gzip})`);
    } else {
        check("hashed files are cached for good", false, "found no script or style reference in the page");
    }

    const license = await get("/LICENSE.txt");
    check("the licence text is served", license.status === 200 && license.text.includes("GNU GENERAL PUBLIC LICENSE"), `status ${license.status}`);

    const missing = await get("/no-such-file-here.txt");
    check("a missing file is a 404, not the page", missing.status === 404, `status ${missing.status}`);

    // --- Pages and share preview --------------------------------------------
    console.log("\nPages");
    await checkPages(page);

    // --- API ---------------------------------------------------------------
    console.log("\nAPI");
    const infoReply = await get("/api/serverInfo", { headers: { Origin: base } });
    const info = infoReply.json<ServerInfo>() ?? {};
    check("serverInfo answers", infoReply.status === 200 && info.protocolVersion !== undefined, `status ${infoReply.status}: ${infoReply.text.slice(0, 200)}`);
    check("API answers are never cached", cacheControl(infoReply).includes("no-store"), `Cache-Control: ${cacheControl(infoReply)}`);
    check("the game's own origin is allowed", infoReply.headers.get("access-control-allow-origin") === base, `Access-Control-Allow-Origin: ${infoReply.headers.get("access-control-allow-origin") ?? "(none)"}`);
    check(
        "server and this checkout speak the same protocol",
        info.protocolVersion === GameConstants.protocolVersion,
        `server ${info.protocolVersion}, checkout ${GameConstants.protocolVersion}`
    );
    check("the server requires the client build that is being served", info.clientBuildId === build && info.enforceClientBuild === true, `server wants "${info.clientBuildId}" (enforced: ${info.enforceClientBuild}), build.json says "${build}"`);

    const regions = info.regions ?? [];
    check("serverInfo lists this server first, at this address", regions[0]?.id === info.region && regions[0]?.apiUrl === base, JSON.stringify(regions));
    for (const other of regions.slice(1)) {
        // A page from this address must be able to measure and use every other region
        const pong = await get(`${other.apiUrl}/api/ping`, { headers: { Origin: base } });
        check(`region ${other.id} (${other.apiUrl}) answers /api/ping for this page's origin`,
            pong.status === 204 && pong.headers.get("access-control-allow-origin") === base,
            `status ${pong.status}, Access-Control-Allow-Origin: ${pong.headers.get("access-control-allow-origin") ?? "(none)"}`);
    }

    const ping = await get("/api/ping", { headers: { Origin: base } });
    check("/api/ping answers 204, never cached, with Timing-Allow-Origin for this origin",
        ping.status === 204 && ping.text === "" && cacheControl(ping) === "no-store" && ping.headers.get("timing-allow-origin") === base,
        `status ${ping.status}, Cache-Control: ${cacheControl(ping)}, Timing-Allow-Origin: ${ping.headers.get("timing-allow-origin") ?? "(none)"}`);

    const healthReply = await get("/api/health");
    const health = healthReply.json<{ ok?: boolean, build?: string | null, identity?: string }>() ?? {};
    check("health answers 200 with ok true", healthReply.status === 200 && health.ok === true, `status ${healthReply.status}: ${healthReply.text.slice(0, 200)}`);
    check("health reports the build that is being served", health.build === build && build !== "", `health says "${health.build}", build.json says "${build}"`);
    check("health shows the identity secret's fingerprint (compare it across regions)", /^[0-9a-f]{8}$/.test(health.identity ?? ""), `identity: ${health.identity ?? "(none)"}`);
    console.log(`        (identity fingerprint ${health.identity ?? "?"})`);

    const foreign = await get("/api/serverInfo", { headers: { Origin: foreignOrigin } });
    check("another site's origin is refused", foreign.status === 403, `status ${foreign.status}`);

    const query = (protocol: number, buildId: string, platform = Platform.WebDesktop): string =>
        `/api/getGame?protocol=${protocol}&build=${encodeURIComponent(buildId)}&platform=${platformTag(platform)}`;

    // Plain Play requests that reach matchmaking count against this address's
    // limit; a refusal because someone else here used it up is waited out once
    const plainLimit = (JSON.parse(readFileSync(resolvePath(__dirname, "../../deploy/server.config.json"), "utf8")) as {
        maxGameRequests?: { count: number, duration: number }
    }).maxGameRequests;
    const askGame = async(path: string): Promise<GetGame> => {
        const ask = async(): Promise<{ status: number, reason?: string, body: GetGame }> => {
            const reply = await get(path, { headers: { Origin: base } });
            const body = reply.json<GetGame>() ?? {};
            return { status: reply.status, reason: body.reason, body };
        };
        const { answer, waited } = await askPastLimit(ask, plainLimit?.duration ?? 10000, sleep);
        if (waited) console.log("        (this address was over the plain Play limit, likely someone playing from this network; waited for the window and asked again)");
        return answer.body;
    };

    const outdated = (await get(query(GameConstants.protocolVersion, "an-older-build"), { headers: { Origin: base } })).json<GetGame>() ?? {};
    check("an outdated client build is told to update", outdated.success === false && outdated.reason === "update_required" && outdated.mismatch === "build", JSON.stringify(outdated));

    const time = buildTime(build);
    if (time !== undefined) {
        const commit = build.slice(0, build.lastIndexOf("-"));
        const older = (await get(query(GameConstants.protocolVersion, `${commit}-${time - 3600}`), { headers: { Origin: base } })).json<GetGame>() ?? {};
        check("a build an hour older is told to update", older.mismatch === "build", JSON.stringify(older));
        const newer = await askGame(query(GameConstants.protocolVersion, `${commit}-${time + 3600}`));
        check("a build an hour newer is let in (a region updated before this one)",
            newer.success === true || newer.reason === "no_game_available", JSON.stringify(newer));
    }

    const wrongProtocol = (await get(query(1, build), { headers: { Origin: base } })).json<GetGame>() ?? {};
    check("a wrong protocol version is told to update", wrongProtocol.success === false && wrongProtocol.reason === "update_required" && wrongProtocol.mismatch === "protocol", JSON.stringify(wrongProtocol));

    const identity = await get("/api/identity", { method: "POST", headers: { Origin: base } });
    const token = identity.json<{ success?: boolean, playerToken?: string }>() ?? {};
    check("an anonymous player token is issued", identity.status === 200 && token.success === true && /^v1\.[\w-]+\.[\w-]+$/.test(token.playerToken ?? ""), `status ${identity.status}: ${identity.text.slice(0, 120)}`);

    const game = await askGame(query(GameConstants.protocolVersion, build));
    const address = game.address ?? "";
    check("matchmaking returns a game", game.success === true && address !== "", JSON.stringify(game));
    check("the game socket address is wss", !secure || address.startsWith("wss://"), address);

    // --- Game socket -------------------------------------------------------
    console.log("\nGame socket");
    if (address === "") {
        check("joining a game", false, "no address to connect to");
    } else {
        const playUrl = `${address}/play`;

        const joined = await openSocket(playUrl, {
            firstMessage: joinBytes(build),
            headers: { Origin: base },
            until: result => result.received.includes(PacketType.Joined) && result.received.includes(PacketType.Update)
        });
        check(
            "a current client joins and receives the map and the first update",
            joined.opened
            && joined.received.includes(PacketType.Map)
            && joined.received.includes(PacketType.Joined)
            && joined.received.includes(PacketType.Update),
            `opened: ${joined.opened}, refused with: ${joined.refusedWith ?? "-"}, packets: [${joined.received.map(type => PacketType[type]).join(", ")}], close ${joined.closeCode ?? "-"} ${joined.closeReason ?? ""}`
        );

        const stranger = await openSocket(playUrl, { firstMessage: joinBytes(build), headers: { Origin: foreignOrigin } });
        check("a socket from another site's origin is refused", !stranger.opened, `opened: ${stranger.opened}, packets: ${stranger.received.length}`);

        const old = await openSocket(playUrl, { firstMessage: joinBytes("an-older-build"), headers: { Origin: base } });
        check(
            "a socket from an outdated build is closed with the update code",
            old.closeCode === DisconnectCode.ClientOutdated,
            `close code ${old.closeCode ?? "-"} (expected ${DisconnectCode.ClientOutdated}), reason "${old.closeReason ?? ""}"`
        );

        // The API's own port must not be reachable through the game route
        const apiPort = await openSocket(playUrl.replace(/\/game\/\d+\/play$/, "/game/8000/play"), { headers: { Origin: base }, timeout: 5000 });
        check("the game route does not reach the API's port", !apiPort.opened, `opened: ${apiPort.opened}`);
    }

    // --- Per-address limit on plain Play (last: it uses up this address's count)
    // Plain requests one after another until one is refused. The window is a
    // fixed one and may begin again once during them, so up to twice the count
    // can be served first; the requests above only bring the refusal sooner.
    if (plainLimit !== undefined) {
        console.log("\nPlain Play limit");
        const startedAt = Date.now();
        const { ok, answers } = await probePlainPlayLimit(async() => {
            const reply = await get(query(GameConstants.protocolVersion, build), { headers: { Origin: base } });
            return { status: reply.status, reason: reply.json<GetGame>()?.reason };
        }, plainLimit.count);
        check(`plain Play requests from one address are refused with 429 rate_limited past ${plainLimit.count} in ${plainLimit.duration / 1000} s (at most ${2 * plainLimit.count + 1} asked, one after another)`,
            ok,
            `${answers.map(reply => `${reply.status}${reply.reason ? ` ${reply.reason}` : ""}`).join(", ")} in ${Date.now() - startedAt} ms`);
    }

    await sleep(200);
    console.log(`\n${passed} passed, ${failed} failed  (${base}, build ${build || "?"}, protocol ${info.protocolVersion ?? "?"}, region ${info.region ?? "?"})`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((error: unknown) => {
    console.error("The check could not run:", error);
    process.exit(1);
});
