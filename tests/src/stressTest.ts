import { PacketDataIn, PacketDataOut, PacketType } from "@common/packets/packet";
import { WebSocket, type MessageEvent } from "ws";
import { GameConstants, InputActions, ObjectCategory } from "../../common/src/constants";
import { Platform } from "../../common/src/handshake";
import { EmoteCategory, Emotes, type EmoteDefinition } from "../../common/src/definitions/emotes";
import { Skins, type SkinDefinition } from "../../common/src/definitions/items/skins";
import { InputPacket, areDifferent, type InputAction, type InputData } from "../../common/src/packets/inputPacket";
import { JoinPacket } from "../../common/src/packets/joinPacket";
import { PacketStream } from "../../common/src/packets/packetStream";
import { Geometry, π, τ } from "../../common/src/utils/math";
import { DefinitionType, type ReferenceTo } from "../../common/src/utils/objectDefinitions";
import { type FullData } from "../../common/src/utils/objectsSerializations";
import { pickRandomInArray, random, randomBoolean, randomFloat, randomSign } from "../../common/src/utils/random";
import { Vec, type Vector } from "../../common/src/utils/vector";

console.log("start");

/*
    Load test: connects simulated clients over real WebSockets and reports what
    each one costs in bandwidth.

    Settings come from the environment, so the same script runs against a local
    server and against staging:
      API_URL        API base URL                         (default http://127.0.0.1:8000)
      BOT_COUNT      number of clients                    (default 70)
      JOIN_DELAY     milliseconds between joins           (default 10)
      DURATION       stop after this many seconds         (default: run until all bots are dead)
      TOUCH_SHARE    fraction of bots that send touch input instead of keyboard and mouse (default 0)
      REJOIN         "true" to rejoin a bot when it dies  (default false)
      PASSIVE        "true" makes bots walk but never attack, so the match stays full for the whole run
      ORIGIN         Origin header to send, for servers with an origin allow-list

    A client that matchmaking cannot place (no game available, or the request
    fails) is counted as refused and the run goes on; so is one whose game
    socket is refused or closed by the server before it got into the match
    (for example with 4005 from the per-address limits, or 4006 when the match
    is full). A client counts as
    placed in a game once its socket has opened. The report says how many
    clients each game got, how many are connected now, and how many were
    refused, by reason.

    The server's tick duration is not visible from here; read it from the game
    server's log with src/tickLog.ts. docs/DEPLOY.md describes a full capacity
    measurement.
*/
const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;

const config = {
    mainAddress: (env("API_URL") ?? "http://127.0.0.1:8000").replace(/\/+$/, ""),
    botCount: Number(env("BOT_COUNT") ?? 70),
    joinDelay: Number(env("JOIN_DELAY") ?? 10),
    duration: Number(env("DURATION") ?? 0),
    touchShare: Number(env("TOUCH_SHARE") ?? 0),
    rejoinOnDeath: env("REJOIN") === "true",
    passive: env("PASSIVE") === "true",
    origin: env("ORIGIN")
};

/** Clients placed per game id (their socket opened), and clients refused, by reason */
const placed = new Map<number, number>();
const refused = new Map<string, number>();

const countRefusal = (reason: string): void => {
    refused.set(reason, (refused.get(reason) ?? 0) + 1);
};

/** Bytes and messages across all bots, for the bandwidth report. */
const traffic = { bytesIn: 0, bytesOut: 0, messagesIn: 0, messagesOut: 0, largestMessage: 0 };

const skins: readonly ReferenceTo<SkinDefinition>[] = Skins.definitions
    .filter(({ hideFromLoadout, rolesRequired }) => !hideFromLoadout && !rolesRequired)
    .map(({ idString }) => idString);

const emotes: EmoteDefinition[] = Emotes.definitions
    .filter(({ category }) => category !== EmoteCategory.Team);

const bots: Bot[] = [];
const objects = new Map<number, Bot | undefined>();

let allBotsJoined = false;

class Bot {
    private _moving = {
        up: false,
        down: false,
        left: false,
        right: false
    };

    private _serverId?: number;

    readonly gameID: number;

    position = Vec(0, 0);

    private _shootStart = false;

    private _interact = false;

    private _swap = false;

    private _slot = -1;

    private readonly _emotes: readonly EmoteDefinition[];

    private _emote = false;

    private _angle = random(-Math.PI, Math.PI);

    // biome-ignore lint/style/useReadonlyClassProperties: it is, in fact, reassigned
    private "admin he doing it sideways" = false;

    private readonly _angularSpeed = random(0.02, 0.1) * randomSign();

    private readonly _distanceToMouse = random(30, 80);

    private _connected = false;
    get connected(): boolean { return this._connected; }

    private _disconnected = false;
    get disconnected(): boolean { return this._disconnected; }

    private readonly _ws: WebSocket;

    private _lastInputPacket?: InputData;

    /** Touch bots send an analogue direction, as a phone does; the rest send the four direction keys. */
    readonly touch = Math.random() < config.touchShare;

    /** Whether the socket opened, and whether the server has sent anything on it (the client is in the match) */
    private _opened = false;
    private _inMatch = false;
    /** Set once the client was counted as refused, so it is never counted twice */
    private _refused = false;

    constructor(readonly id: number, gameID: number, address: string) {
        this.gameID = gameID;
        this._ws = new WebSocket(`${address}/play`, config.origin ? { origin: config.origin } : undefined);
        this._ws.addEventListener("error", event => {
            console.error(event);
            // A refused upgrade (for example a game that no longer takes joins) arrives as an error
            if (!this._opened && !this._refused) {
                this._refused = true;
                countRefusal(`game socket refused (${event.message})`);
            }
        });

        this._ws.addEventListener("open", () => {
            this._opened = true;
            placed.set(this.gameID, (placed.get(this.gameID) ?? 0) + 1);
            this.join();
        });

        this._ws.addEventListener("close", event => {
            this._disconnected = true;
            this._connected = false;
            if (this._refused) return;
            if (!this._opened) {
                this._refused = true;
                countRefusal("game socket closed before it opened");
            } else if (!this._inMatch) {
                // Opened, then closed by the server before the client got into the match
                this._refused = true;
                placed.set(this.gameID, (placed.get(this.gameID) ?? 1) - 1);
                countRefusal(`closed by the server before joining (${event.code}${event.reason ? ` ${event.reason}` : ""})`);
            }
        });

        this._ws.binaryType = "arraybuffer";

        this._emotes = Array.from({ length: 6 }, () => pickRandomInArray(emotes));

        this._ws.onmessage = (message: MessageEvent): void => {
            this._inMatch = true;
            const size = (message.data as ArrayBuffer).byteLength;
            traffic.bytesIn += size;
            traffic.messagesIn++;
            if (size > traffic.largestMessage) traffic.largestMessage = size;

            const stream = new PacketStream(message.data as ArrayBuffer);
            while (true) {
                try {
                    const packet = stream.deserialize();
                    if (packet === undefined) break;
                    this.onPacket(packet);
                } catch (e) { console.error(e); continue; }
            }
        };
    }

    onPacket(packet: PacketDataOut): void {
        const updatePosition = (data: FullData<ObjectCategory>, object: Bot, id: number): void => {
            const { position } = data as FullData<ObjectCategory.Player>;

            if (position === undefined) return;

            object.position.x = position.x;
            object.position.y = position.y;

            if (id === this._serverId) {
                this.position.x = position.x;
                this.position.y = position.y;
            }
        };

        switch (packet.type) {
            case PacketType.GameOver: {
                const kills = packet.teammates.find(teammate => { teammate.playerID === this.id; })?.kills;
                console.log(`Bot ${this.id} ${packet.rank === 1 ? "won" : "died"} | kills: ${kills} | rank: ${packet.rank}`);
                this._disconnected = true;
                this._connected = false;
                this._ws.close();
                break;
            }
            case PacketType.Update: {
                this._serverId ??= packet.playerData?.id?.id;
                this._slot = packet.playerData?.inventory?.activeWeaponIndex ?? this._slot;

                for (const { id } of packet.newPlayers ?? []) {
                    objects.set(id, bots.find(({ _serverId }) => _serverId === id));
                }

                for (const { id, type, data } of packet.fullDirtyObjects ?? []) {
                    if (type !== ObjectCategory.Player) continue;

                    const object: Bot | undefined = objects.get(id);

                    if (object === undefined) {
                        objects.set(id, bots.find(({ _serverId }) => _serverId === id));
                    } else {
                        updatePosition(data, object, id);
                    }
                }

                for (const { id, data } of packet.partialDirtyObjects ?? []) {
                    const object = objects.get(id);
                    if (object === undefined) continue;

                    updatePosition(data, object, id);
                }

                for (const id of packet.deletedObjects ?? []) {
                    objects.delete(id);
                }

                for (const id of packet.deletedPlayers ?? []) {
                    objects.delete(id);
                }

                break;
            }
        }
    }

    private readonly _stream = new PacketStream(new ArrayBuffer(1024));

    join(): void {
        this._connected = true;

        const name = `BOT_${this.id}`;
        console.log(`${name} connected to game ${this.gameID}`);

        this.sendPacket(
            JoinPacket.create({
                platform: this.touch ? Platform.WebMobile : Platform.WebDesktop,
                buildId: env("BUILD_ID") ?? "loadtest",
                name,
                isMobile: this.touch,
                skin: Skins.reify(pickRandomInArray(skins)),
                emotes: this._emotes
            })
        );
    }

    sendPacket(packet: PacketDataIn): void {
        this._stream.stream.index = 0;
        this._stream.serialize(packet);

        const buffer = this._stream.getBuffer();
        traffic.bytesOut += buffer.byteLength;
        traffic.messagesOut++;
        this._ws.send(buffer);
    }

    private _dontCommitGrenadeSuicideTimer?: NodeJS.Timeout;
    private _grenadeSuicidePrevention = false;

    sendInputs(): void {
        if (!this._connected) return;

        let target: Vector | undefined;
        let aimhax = false;
        if (
            this["admin he doing it sideways"]
            && (
                target = Array.from(objects.entries())
                    .filter((([id, bot]) => id !== this._serverId && bot !== undefined && !bot._disconnected && bot._connected) as (entry: [number, Bot | undefined]) => entry is [number, Bot])
                    .sort(
                        ([, a], [, b]) => Geometry.distanceSquared(this.position, a.position) - Geometry.distanceSquared(this.position, b.position)
                    )[0]?.[1].position
            )
        ) {
            const diff = Vec.sub(target, this.position);
            aimhax = !Number.isNaN(this._angle = Math.atan2(diff.y, diff.x));
        } else {
            this._angle += this._angularSpeed;
        }

        if (this._angle > π) this._angle -= τ;

        const actions: InputAction[] = [];
        if (this._emote) {
            this._emote = false;

            actions.push({
                type: InputActions.Emote,
                emote: pickRandomInArray(this._emotes)
            });
        }

        if (this._interact) {
            actions.push({ type: InputActions.Interact });
        }

        if (this._swap) {
            this._swap = false;
            const slot = aimhax ? random(0, 1) : random(0, GameConstants.player.maxWeapons - 1);
            actions.push({ type: InputActions.EquipItem, slot });

            if (GameConstants.player.inventorySlotTypings[slot] === DefinitionType.Throwable && this._shootStart) {
                this._dontCommitGrenadeSuicideTimer ??= setTimeout(() => {
                    this._grenadeSuicidePrevention = true;
                    this._dontCommitGrenadeSuicideTimer = undefined;
                }, randomFloat(0, 4000));
            }
        } else if (aimhax && this._slot >= 2) {
            actions.push({ type: InputActions.EquipItem, slot: random(0, 1) });
        }

        const { up, down, left, right } = this._moving;
        const moving = up || down || left || right;
        const inputPacket = InputPacket.create({
            movement: this.touch ? { up: false, down: false, left: false, right: false } : { ...this._moving },
            attacking: !config.passive && (this._shootStart || aimhax) && !this._grenadeSuicidePrevention,
            ...(
                this.touch
                    ? { isMobile: true, mobile: { moving, angle: Math.atan2(+down - +up, +right - +left) } }
                    : { isMobile: false }
            ),
            turning: true,
            rotation: this._angle,
            distanceToMouse: this._distanceToMouse,
            pingSeq: 0,
            actions: actions
        });

        if (!this._lastInputPacket || areDifferent(inputPacket, this._lastInputPacket)) {
            this.sendPacket(inputPacket);
            this._lastInputPacket = inputPacket;
        }

        if (this._grenadeSuicidePrevention) this._grenadeSuicidePrevention = false;
    }

    updateInputs(): void {
        this._moving = {
            up: false,
            down: false,
            left: false,
            right: false
        };

        this._shootStart = randomBoolean();
        this._interact = randomBoolean();
        this._swap = randomBoolean();
        this._emote = randomBoolean();
        this["admin he doing it sideways"] = randomBoolean();

        switch (random(1, 8)) {
            case 1:
                this._moving.up = true;
                break;
            case 2:
                this._moving.down = true;
                break;
            case 3:
                this._moving.left = true;
                break;
            case 4:
                this._moving.right = true;
                break;
            case 5:
                this._moving.up = true;
                this._moving.left = true;
                break;
            case 6:
                this._moving.up = true;
                this._moving.right = true;
                break;
            case 7:
                this._moving.down = true;
                this._moving.left = true;
                break;
            case 8:
                this._moving.down = true;
                this._moving.right = true;
                break;
        }
    }
}

/**
 * Asks matchmaking for a game and connects a client to it. Resolves with
 * undefined, and counts the refusal, when no game is available or the request
 * fails: a capacity run goes on past the point where the server is full.
 */
const createBot = async(id: number): Promise<Bot | undefined> => {
    const query = new URLSearchParams({
        protocol: GameConstants.protocolVersion.toString(),
        build: env("BUILD_ID") ?? "loadtest",
        platform: "web-desktop"
    });
    let gameData: { success: true, gameID: number, address: string } | { success: false, reason?: string };
    try {
        gameData = await (
            await fetch(`${config.mainAddress}/api/getGame?${query.toString()}`, config.origin ? { headers: { origin: config.origin } } : undefined)
        ).json() as typeof gameData;
    } catch (e) {
        gameData = { success: false, reason: `request failed (${e instanceof Error ? e.message : String(e)})` };
    }

    if (!gameData.success) {
        const reason = gameData.reason ?? "no reason given";
        countRefusal(reason);
        if (refused.get(reason) === 1) console.log(`Client ${id} refused by matchmaking: ${reason} (counted from now on, not logged)`);
        return undefined;
    }

    try {
        // The game's address comes from the API, exactly as it does for the real
        // client. The client counts as placed once its socket opens.
        return new Bot(id, gameData.gameID, gameData.address);
    } catch (e) {
        countRefusal(`could not connect (${e instanceof Error ? e.message : String(e)})`);
        return undefined;
    }
};

/** One line: clients placed in each game, those connected now, and refusals by reason */
function placementSummary(): string {
    const games = [...placed.entries()].sort(([a], [b]) => a - b).map(([game, n]) => `game ${game}: ${n}`);
    const refusals = [...refused.entries()].map(([reason, n]) => `${reason}: ${n}`);
    const connected = bots.filter(bot => bot.connected).length;
    return `clients per game: ${games.join(", ") || "none"} | connected now: ${connected} | refused: ${refusals.join(", ") || "none"}`;
}

const startTime = Date.now();
let lastReport = { time: startTime, ...traffic };

function report(final = false): void {
    const now = Date.now();
    const seconds = (now - lastReport.time) / 1000;
    const clients = Math.max(bots.filter(bot => bot.connected).length, 1);
    const perClient = (bytes: number): string => (bytes / seconds / clients).toFixed(0);

    console.log(
        `[load] t=${((now - startTime) / 1000).toFixed(0)}s clients=${bots.filter(bot => bot.connected).length}`,
        `| down ${perClient(traffic.bytesIn - lastReport.bytesIn)} B/s per client, ${((traffic.messagesIn - lastReport.messagesIn) / seconds / clients).toFixed(1)} msg/s`,
        `| up ${perClient(traffic.bytesOut - lastReport.bytesOut)} B/s per client, ${((traffic.messagesOut - lastReport.messagesOut) / seconds / clients).toFixed(1)} msg/s`,
        `| largest message ${traffic.largestMessage} B`
    );
    lastReport = { time: now, ...traffic };
    console.log(`[load] ${placementSummary()}`);

    if (final) {
        const total = (now - startTime) / 1000;
        console.log(`[load] totals over ${total.toFixed(0)}s: ${(traffic.bytesIn / 1024).toFixed(0)} KiB down, ${(traffic.bytesOut / 1024).toFixed(0)} KiB up across all clients`);
    }
}
setInterval(report, 5000);

if (config.duration > 0) {
    setTimeout(() => {
        report(true);
        console.log(`Duration of ${config.duration}s reached, exiting.`);
        process.exit();
    }, config.duration * 1000);
}

void (async() => {
    const { botCount, joinDelay } = config;
    console.log("scheduling joins");

    for (let i = 1; i <= botCount; i++) {
        const bot = await createBot(i);
        if (bot) bots.push(bot);
        if (i === botCount) allBotsJoined = true;
        if (i === 1) console.log("here we go");
        await new Promise(resolve => setTimeout(resolve, joinDelay));
    }
    console.log(`[load] all join attempts made: ${placementSummary()}`);
})().catch((e: unknown) => {
    console.error("The join loop failed:", e);
    allBotsJoined = true;
});

console.log("setting up loop");
setInterval(async() => {
    for (const bot of bots) {
        if (Math.random() < 0.02) bot.updateInputs();

        bot.sendInputs();

        if (bot.disconnected) {
            const index = bots.indexOf(bot);
            if (index === -1) continue;

            const replacement = config.rejoinOnDeath ? await createBot(index + 1) : undefined;
            if (replacement) {
                bots[index] = replacement;
            } else {
                bots.splice(index, 1);
            }
        }
    }

    if (bots.length === 0 && allBotsJoined) {
        report(true);
        console.log("All bots died or disconnected, exiting.");
        process.exit();
    }
}, 30);
