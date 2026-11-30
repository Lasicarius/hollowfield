/**
 * Produces the worked byte dumps in docs/PROTOCOL.md.
 *
 * Every example is encoded with the real serializers from common/, printed as
 * hex with a field-by-field annotation, and decoded again with the real
 * deserializer. The decoded values are checked against the inputs within the
 * precision documented in PROTOCOL.md. The annotation layouts are checked too:
 * the field sizes of each layout must add up to the number of bytes written.
 *
 * Run: cd tests && bun src/protocolExamples.ts
 */
import { strict as assert } from "node:assert";
import { AnimationType, GameConstants, InputActions, Layer, ObjectCategory, SpectateActions, TeamMode } from "../../common/src/constants";
import { Emotes } from "../../common/src/definitions/emotes";
import { Loots } from "../../common/src/definitions/loots";
import { MapPings, type PlayerPing } from "../../common/src/definitions/mapPings";
import { InputPacket, type InputData } from "../../common/src/packets/inputPacket";
import { JoinedPacket, type JoinedData } from "../../common/src/packets/joinedPacket";
import { DamageSources, KillPacket, type KillData } from "../../common/src/packets/killPacket";
import { PacketType, type PacketDataOut } from "../../common/src/packets/packet";
import { PacketStream } from "../../common/src/packets/packetStream";
import { SpectatePacket, type SpectateData } from "../../common/src/packets/spectatePacket";
import { UpdatePacket, type UpdateDataOut } from "../../common/src/packets/updatePacket";
import { ObjectSerializations } from "../../common/src/utils/objectsSerializations";
import { SuroiByteStream } from "../../common/src/utils/suroiByteStream";
import { τ } from "../../common/src/utils/math";

// Precision of each encoding (half a quantisation step is the worst error).
const POS_ERR = GameConstants.maxPosition / 65535 / 2;
const ROT2_ERR = τ / 65535 / 2;
const MOUSE_ERR = GameConstants.player.maxMouseDist / 65535 / 2;
const UNIT2_ERR = 1 / 65535 / 2;
const EPS = 1e-9;

function hex(bytes: Uint8Array): string {
    return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join(" ");
}

function close(actual: number | undefined, expected: number, err: number, what: string): void {
    assert.ok(actual !== undefined, `${what}: missing`);
    assert.ok(Math.abs(actual - expected) <= err + EPS, `${what}: ${actual} is not within ${err} of ${expected}`);
}

function angleClose(actual: number | undefined, expected: number, err: number, what: string): void {
    assert.ok(actual !== undefined, `${what}: missing`);
    assert.ok(Math.abs(normalizeDiff(actual - expected)) <= err + EPS, `${what}: ${actual} vs ${expected}`);
}

function normalizeDiff(d: number): number {
    while (d > Math.PI) d -= τ;
    while (d < -Math.PI) d += τ;
    return d;
}

type Layout = ReadonlyArray<readonly [label: string, size: number]>;

/**
 * Prints the bytes split according to `layout` and checks that the layout
 * covers the buffer exactly.
 */
function dump(title: string, buffer: ArrayBuffer, layout: Layout): void {
    const bytes = new Uint8Array(buffer);
    const total = layout.reduce((sum, [, size]) => sum + size, 0);
    assert.equal(total, bytes.length, `${title}: layout covers ${total} bytes but ${bytes.length} were written`);

    console.log(`\n### ${title}`);
    console.log(`${bytes.length} bytes: ${hex(bytes)}\n`);
    console.log("offset  bytes                    field");
    let offset = 0;
    for (const [label, size] of layout) {
        const slice = hex(bytes.subarray(offset, offset + size));
        console.log(`${String(offset).padStart(6)}  ${slice.padEnd(24)} ${label}`);
        offset += size;
    }
}

function encode(...packets: Parameters<PacketStream["serialize"]>[0][]): ArrayBuffer {
    const stream = new PacketStream(new ArrayBuffer(1 << 12));
    for (const packet of packets) stream.serialize(packet);
    return stream.getBuffer();
}

/** Decodes every packet in a message, the way Game.onMessage and the client's onmessage do. */
function decodeAll(buffer: ArrayBuffer): PacketDataOut[] {
    const stream = new PacketStream(buffer);
    const out: PacketDataOut[] = [];
    for (let packet = stream.deserialize(); packet !== undefined; packet = stream.deserialize()) {
        out.push(packet);
    }
    return out;
}

function decodeOne<T>(buffer: ArrayBuffer, type: PacketType): T {
    const packets = decodeAll(buffer);
    assert.equal(packets.length, 1, "expected exactly one packet");
    assert.equal(packets[0].type, type);
    return packets[0] as unknown as T;
}

// ---------------------------------------------------------------------------
// 1. Desktop input: moving up and right, attacking, turning, two actions
// ---------------------------------------------------------------------------
{
    const cola = Loots.fromString("cola");
    const input = InputPacket.create({
        pingSeq: 5,
        movement: { up: true, down: false, left: false, right: true },
        attacking: true,
        isMobile: false,
        turning: true,
        rotation: Math.PI / 4,
        distanceToMouse: 120.5,
        actions: [
            { type: InputActions.EquipItem, slot: 1 },
            { type: InputActions.UseItem, item: cola as never }
        ]
    });
    const buf = encode(input);
    dump("Desktop Input packet", buf, [
        ["packet type: PacketType.Input (2) - 1 = 1", 1],
        ["pingSeq = 5 (high bit clear: full packet follows)", 1],
        ["boolean group: up, down, left, right, isMobile, moving, turning, attacking", 1],
        ["rotation, writeRotation2(pi/4)", 2],
        ["distanceToMouse, writeFloat(120.5, 0, 256, 2)", 2],
        ["actions length = 2 (uint8)", 1],
        ["action 0: EquipItem (0) + (slot 1 << 6) = 0x40", 1],
        ["action 1: UseItem (12)", 1],
        [`action 1 item: Loots index of "cola" = ${Loots.idStringToNumber.cola} (uint16, Loots has ${Loots.definitions.length} entries)`, 2]
    ]);

    const out = decodeOne<InputData & { turning: true }>(buf, PacketType.Input);
    assert.equal(out.pingSeq, 5);
    assert.deepEqual(out.movement, input.movement);
    assert.equal(out.attacking, true);
    assert.equal(out.isMobile, false);
    assert.equal(out.turning, true);
    angleClose(out.rotation, Math.PI / 4, ROT2_ERR, "rotation");
    close(out.distanceToMouse, 120.5, MOUSE_ERR, "distanceToMouse");
    assert.equal(out.actions.length, 2);
    assert.equal(out.actions[0].type, InputActions.EquipItem);
    assert.equal((out.actions[0] as { slot: number }).slot, 1);
    assert.equal(out.actions[1].type, InputActions.UseItem);
    assert.equal((out.actions[1] as { item: { idString: string } }).item.idString, "cola");
    console.log(`decoded: rotation ${out.rotation} (sent ${Math.PI / 4}), distanceToMouse ${out.distanceToMouse} (sent 120.5)`);
}

// ---------------------------------------------------------------------------
// 2. Touch input: joystick movement, aim stick turning, an emote and a map ping
// ---------------------------------------------------------------------------
{
    const emote = Emotes.fromString("happy_face");
    const ping = MapPings.fromString<PlayerPing>("arrow_ping");
    const input = InputPacket.create({
        pingSeq: 6,
        movement: { up: false, down: false, left: false, right: false },
        attacking: false,
        isMobile: true,
        mobile: { moving: true, angle: -Math.PI / 2 },
        turning: true,
        rotation: 2,
        distanceToMouse: 200,
        actions: [
            { type: InputActions.Emote, emote },
            { type: InputActions.MapPing, ping, position: { x: 962, y: 481.25 } }
        ]
    });
    const buf = encode(input);
    dump("Touch Input packet", buf, [
        ["packet type: Input - 1 = 1", 1],
        ["pingSeq = 6", 1],
        ["boolean group: isMobile (bit 4), moving (bit 5), turning (bit 6)", 1],
        ["mobile.angle, writeRotation2(-pi/2)", 2],
        ["rotation, writeRotation2(2)", 2],
        ["distanceToMouse, writeFloat(200, 0, 256, 2)", 2],
        ["actions length = 2", 1],
        ["action 0: Emote (13)", 1],
        [`action 0 emote: Emotes index of "happy_face" = ${Emotes.idStringToNumber.happy_face} (uint8, Emotes has ${Emotes.definitions.length} entries)`, 1],
        ["action 1: MapPing (14)", 1],
        [`action 1 ping: MapPings index of "arrow_ping" = ${MapPings.idStringToNumber.arrow_ping} (uint8)`, 1],
        ["action 1 position x, writePosition (uint16)", 2],
        ["action 1 position y, writePosition (uint16)", 2]
    ]);

    const out = decodeOne<InputData & { isMobile: true, turning: true }>(buf, PacketType.Input);
    assert.equal(out.pingSeq, 6);
    assert.equal(out.isMobile, true);
    assert.equal(out.mobile.moving, true);
    angleClose(out.mobile.angle, -Math.PI / 2, ROT2_ERR, "mobile.angle");
    angleClose(out.rotation, 2, ROT2_ERR, "rotation");
    close(out.distanceToMouse, 200, MOUSE_ERR, "distanceToMouse");
    assert.equal(out.actions[0].type, InputActions.Emote);
    assert.equal((out.actions[0] as { emote: { idString: string } }).emote.idString, "happy_face");
    const pingAction = out.actions[1] as { type: InputActions, ping: { idString: string }, position: { x: number, y: number } };
    assert.equal(pingAction.type, InputActions.MapPing);
    assert.equal(pingAction.ping.idString, "arrow_ping");
    close(pingAction.position.x, 962, POS_ERR, "ping x");
    close(pingAction.position.y, 481.25, POS_ERR, "ping y");
    console.log(`decoded: mobile.angle ${out.mobile.angle}, rotation ${out.rotation}, ping at (${pingAction.position.x}, ${pingAction.position.y})`);
}

// ---------------------------------------------------------------------------
// 3. Sequence-only input (client game over screen): high bit of pingSeq set
// ---------------------------------------------------------------------------
{
    const input = InputPacket.create({
        pingSeq: 7 + 128,
        movement: { up: true, down: false, left: false, right: false },
        attacking: false,
        isMobile: false,
        turning: false,
        actions: []
    });
    const buf = encode(input);
    dump("Sequence-only Input packet (pingSeq high bit set)", buf, [
        ["packet type: Input - 1 = 1", 1],
        ["pingSeq = 7 + 128; nothing follows", 1]
    ]);
    const out = decodeOne<Partial<InputData>>(buf, PacketType.Input);
    assert.equal(out.pingSeq, undefined, "deserialize sets no fields when the high bit is set");
    assert.equal(out.movement, undefined);
    console.log(`decoded: ${JSON.stringify(out)} (only the type survives)`);
}

// ---------------------------------------------------------------------------
// 4. Spectate packets
// ---------------------------------------------------------------------------
{
    const specific = SpectatePacket.create({ spectateAction: SpectateActions.SpectateSpecific, playerID: 42 });
    const next = SpectatePacket.create({ spectateAction: SpectateActions.SpectateNext });
    const buf = encode(specific, next);
    dump("Two Spectate packets in one message", buf, [
        ["packet type: PacketType.Spectate (9) - 1 = 8", 1],
        ["spectateAction = SpectateSpecific (3)", 1],
        ["playerID = 42 (uint16 object ID)", 2],
        ["packet type: Spectate - 1 = 8", 1],
        ["spectateAction = SpectateNext (2); no playerID", 1]
    ]);
    const [a, b] = decodeAll(buf) as unknown as SpectateData[];
    assert.equal(a.spectateAction, SpectateActions.SpectateSpecific);
    assert.equal(a.playerID, 42);
    assert.equal(b.spectateAction, SpectateActions.SpectateNext);
    assert.equal(b.playerID, undefined);
    console.log("decoded: 2 packets, SpectateSpecific(42) then SpectateNext");
}

// ---------------------------------------------------------------------------
// 5. Joined packet (duos, team 3, three of eight emote slots filled)
// ---------------------------------------------------------------------------
{
    const emotes = [
        Emotes.fromString("happy_face"),
        Emotes.fromString("sad_face"),
        undefined,
        Emotes.fromString("thumbs_up"),
        undefined, undefined, undefined, undefined
    ];
    const joined = JoinedPacket.create({ teamMode: TeamMode.Duo, teamID: 3, emotes });
    const buf = encode(joined);
    dump("Joined packet", buf, [
        ["packet type: PacketType.Joined (3) - 1 = 2", 1],
        ["teamMode = Duo (2)", 1],
        ["teamID = 3 (present because teamMode != Solo)", 1],
        ["emote presence bits: slots 0, 1, 3 = 0b00001011", 1],
        [`emote slot 0: "happy_face" = ${Emotes.idStringToNumber.happy_face}`, 1],
        [`emote slot 1: "sad_face" = ${Emotes.idStringToNumber.sad_face}`, 1],
        [`emote slot 3: "thumbs_up" = ${Emotes.idStringToNumber.thumbs_up}`, 1]
    ]);
    const out = decodeOne<JoinedData & { teamID: number }>(buf, PacketType.Joined);
    assert.equal(out.teamMode, TeamMode.Duo);
    assert.equal(out.teamID, 3);
    assert.deepEqual(Array.from(out.emotes, e => e?.idString), emotes.map(e => e?.idString));
    console.log(`decoded: teamMode ${out.teamMode}, teamID ${out.teamID}, emotes ${JSON.stringify(Array.from(out.emotes, e => e?.idString ?? null))}`);

    const solo = encode(JoinedPacket.create({ teamMode: TeamMode.Solo, emotes: new Array(8).fill(undefined) }));
    dump("Joined packet, solo, no emotes", solo, [
        ["packet type: Joined - 1 = 2", 1],
        ["teamMode = Solo (1); no teamID", 1],
        ["emote presence bits = 0", 1]
    ]);
    assert.equal(decodeOne<JoinedData>(solo, PacketType.Joined).teamMode, TeamMode.Solo);
}

// ---------------------------------------------------------------------------
// 6. Small Update packet, built the way Player.secondUpdate builds one
// ---------------------------------------------------------------------------
{
    // A loot object entering view: full block = partial stream + full stream,
    // exactly as BaseGameObject.serializeFull (server/src/objects/gameObject.ts) builds them.
    const ak47 = Loots.fromString("ak47");
    const lootPartial = new SuroiByteStream(new ArrayBuffer(64));
    lootPartial.writeObjectId(100).writeObjectType(ObjectCategory.Loot);
    ObjectSerializations[ObjectCategory.Loot].serializePartial(lootPartial, { position: { x: 500.25, y: 1200.5 }, layer: Layer.Ground });
    const lootFull = new SuroiByteStream(new ArrayBuffer(64));
    ObjectSerializations[ObjectCategory.Loot].serializeFull(lootFull, {
        position: { x: 500.25, y: 1200.5 },
        layer: Layer.Ground,
        full: { definition: ak47, count: 1, isNew: true }
    });

    // A player that moved: partial block only
    const playerPartial = new SuroiByteStream(new ArrayBuffer(64));
    playerPartial.writeObjectId(42).writeObjectType(ObjectCategory.Player);
    ObjectSerializations[ObjectCategory.Player].serializePartial(playerPartial, {
        position: { x: 510, y: 1190 },
        rotation: -1,
        animation: AnimationType.GunFire
    });

    const update = UpdatePacket.create({
        playerData: {
            pingSeq: 5,
            blockEmoting: false,
            health: 0.75,
            zoom: 48,
            id: { id: 42, spectating: false }
        },
        deletedObjects: [17],
        fullObjectsCache: new Set([{ partialStream: lootPartial, fullStream: lootFull }]),
        partialObjectsCache: [{ partialStream: playerPartial }],
        gasProgress: 0.5,
        aliveCount: 37,
        killLeader: { id: 42, kills: 5 }
    });
    const buf = encode(update as never);
    dump("Update packet", buf, [
        ["packet type: PacketType.Update (10) - 1 = 9", 1],
        ["flags (uint16): PlayerData|DeletedObjects|FullObjects|PartialObjects|GasPercentage|AliveCount|KillLeader = 0x890f", 2],
        ["player data: presence group 1 (uint16): bits 1 health, 4 zoom, 6 id = 0x0052", 2],
        ["player data: presence group 2 (uint8): bit 0 = infection", 1],
        ["player data: pingSeq echo = 5", 1],
        ["player data: health, writeFloat(0.75, 0, 1, 2)", 2],
        ["player data: zoom = 48", 1],
        ["player data: id.spectating = 0", 1],
        ["player data: id.id = 42", 2],
        ["deleted objects: count = 1 (uint16)", 2],
        ["deleted objects: id 17", 2],
        ["full objects: count = 1 (uint16)", 2],
        ["full object: id 100", 2],
        ["full object: category Loot (3)", 1],
        ["full object, loot partial: position x", 2],
        ["full object, loot partial: position y", 2],
        ["full object, loot partial: layer = 0 (int8)", 1],
        [`full object, loot full: Loots index of "ak47" = ${Loots.idStringToNumber.ak47} (uint16)`, 2],
        ["full object, loot full: isNew (bit 15) + count 1 = 0x8001", 2],
        ["partial objects: count = 1 (uint16)", 2],
        ["partial object: id 42", 2],
        ["partial object: category Player (0)", 1],
        ["player partial: position x", 2],
        ["player partial: position y", 2],
        ["player partial: rotation, writeRotation2(-1)", 2],
        ["player partial: animation/action byte: 128 + (GunFire 5 << 3) = 0xa8", 1],
        ["gas progress, writeFloat(0.5, 0, 1, 2)", 2],
        ["alive count = 37", 1],
        ["kill leader: id 42", 2],
        ["kill leader: kills 5", 1]
    ]);

    const out = decodeOne<UpdateDataOut>(buf, PacketType.Update);
    const pd = out.playerData;
    assert.ok(pd);
    assert.equal(pd.pingSeq, 5);
    assert.equal(pd.blockEmoting, false);
    close(pd.health, 0.75, UNIT2_ERR, "health");
    assert.equal(pd.zoom, 48);
    assert.deepEqual(pd.id, { id: 42, spectating: false });
    assert.equal(pd.adrenaline, undefined);
    assert.deepEqual(out.deletedObjects, [17]);
    assert.equal(out.fullDirtyObjects?.length, 1);
    const loot = out.fullDirtyObjects[0];
    assert.equal(loot.id, 100);
    assert.equal(loot.type, ObjectCategory.Loot);
    const lootData = loot.data as { position: { x: number, y: number }, layer: Layer, full: { definition: { idString: string }, count: number, isNew: boolean } };
    close(lootData.position.x, 500.25, POS_ERR, "loot x");
    close(lootData.position.y, 1200.5, POS_ERR, "loot y");
    assert.equal(lootData.layer, Layer.Ground);
    assert.equal(lootData.full.definition.idString, "ak47");
    assert.equal(lootData.full.count, 1);
    assert.equal(lootData.full.isNew, true);
    assert.equal(out.partialDirtyObjects?.length, 1);
    const player = out.partialDirtyObjects[0];
    assert.equal(player.id, 42);
    assert.equal(player.type, ObjectCategory.Player);
    const playerData = player.data as { position: { x: number, y: number }, rotation: number, animation?: AnimationType, action?: unknown };
    close(playerData.position.x, 510, POS_ERR, "player x");
    close(playerData.position.y, 1190, POS_ERR, "player y");
    angleClose(playerData.rotation, -1, ROT2_ERR, "player rotation");
    assert.equal(playerData.animation, AnimationType.GunFire);
    assert.equal(playerData.action, undefined);
    close(out.gasProgress, 0.5, UNIT2_ERR, "gasProgress");
    assert.equal(out.aliveCount, 37);
    assert.deepEqual(out.killLeader, { id: 42, kills: 5 });
    assert.equal(out.gas, undefined);
    console.log(`decoded: health ${pd.health}, loot at (${lootData.position.x}, ${lootData.position.y}), player at (${playerData.position.x}, ${playerData.position.y}) rotation ${playerData.rotation}, gasProgress ${out.gasProgress}`);
}

// ---------------------------------------------------------------------------
// 7. Hazard: distanceToMouse above maxMouseDist wraps instead of clamping
// ---------------------------------------------------------------------------
{
    const input = InputPacket.create({
        pingSeq: 9,
        movement: { up: false, down: false, left: false, right: false },
        attacking: false,
        isMobile: false,
        turning: true,
        rotation: 0,
        distanceToMouse: 300,
        actions: []
    });
    const buf = encode(input);
    dump("Hazard: Input with distanceToMouse = 300 (> maxMouseDist 256)", buf, [
        ["packet type: Input - 1 = 1", 1],
        ["pingSeq = 9", 1],
        ["boolean group: turning", 1],
        ["rotation, writeRotation2(0)", 2],
        ["distanceToMouse: 300/256*65535+0.5 = 76799.3, truncated, mod 65536 = 11263", 2],
        ["actions length = 0", 1]
    ]);
    const out = decodeOne<InputData & { turning: true }>(buf, PacketType.Input);
    assert.ok(Math.abs(out.distanceToMouse - 44) < 0.01, "wraps to about 44");
    console.log(`decoded: distanceToMouse ${out.distanceToMouse} (sent 300)`);
}

// ---------------------------------------------------------------------------
// 8. Hazard: Kill packet whose credited player is the victim and no attacker
//    (a player who downed themselves and then bled out). serialize writes a
//    kills byte that deserialize does not read.
// ---------------------------------------------------------------------------
{
    const kill = KillPacket.create({
        victimId: 42,
        creditedId: 42,
        damageSource: DamageSources.BleedOut,
        downed: true,
        killed: true
    });
    const follower = SpectatePacket.create({ spectateAction: SpectateActions.SpectateNext });
    const buf = encode(kill, follower);
    dump("Hazard: Kill packet with creditedId = victimId and no attackerId, followed by a Spectate packet", buf, [
        ["packet type: PacketType.Kill (5) - 1 = 4", 1],
        ["kfData (uint16): source BleedOut (6) | killed << 5 | downed << 6 | credited bits 01 << 7", 2],
        ["victimId = 42", 2],
        ["kills = 0, written because creditedId is defined; NOT read by deserialize", 1],
        ["packet type: Spectate - 1 = 8", 1],
        ["spectateAction = SpectateNext (2)", 1]
    ]);
    const decoded = new PacketStream(buf);
    const first = decoded.deserialize() as unknown as KillData;
    assert.equal(first.creditedId, 42);
    assert.equal(first.kills, undefined);
    const indexAfterKill = decoded.stream.index;
    assert.equal(indexAfterKill, 5, "the decoder stops one byte early");
    // The stray 0x00 is read as a packet type byte: Packets[0] is GameOverPacket,
    // which reads rank = 0x08 and a teammate array of length 2 past the end of the buffer.
    let error: unknown;
    try {
        decoded.deserialize();
    } catch (e) {
        error = e;
    }
    assert.ok(error instanceof RangeError, "the misaligned remainder throws");
    console.log(`decoded: the Kill packet is 6 bytes but the decoder stops at offset ${indexAfterKill}; the stray byte 0x00 is taken as a GameOver packet and decoding throws ${(error as Error).name}: ${(error as Error).message}`);
}

console.log("\nAll examples round-tripped through the real deserializers.");
