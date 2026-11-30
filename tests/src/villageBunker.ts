/**
 * Walks a socketless player down the church's stairway into the bunker and back up, on a virtual
 * clock, and checks that the bunker lies under the church.
 *
 *     cd tests && bun src/villageBunker.ts
 *
 * - The bunker room is inside the church's outline, and at least 70% of it is under the church's
 *   roof (the room is wider than the nave, so its corners lie under the nave's side walls and
 *   just outside them, beside the transept).
 * - From the nave, walking north takes the player down the stairs to the basement layer; with the
 *   metal door opened, the player reaches the middle of the room.
 * - Walking south again takes the player back up to the ground floor of the nave.
 */
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

// biome-ignore lint/suspicious/noExplicitAny: the server is loaded at run time, so its objects are untyped here
type AnyObject = any;

const SERVER = path.resolve(__dirname, "../../server/src");

// A virtual clock, installed before the game is loaded
interface Timer { id: number, due: number, fn: (...a: unknown[]) => void, args: unknown[] }
let clock = 1_700_000_000_000;
let nextId = 1;
const timers = new Map<number, Timer>();
Date.now = () => clock;
(globalThis as AnyObject).setTimeout = (fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const id = nextId++;
    timers.set(id, { id, due: clock + Math.max(0, ms || 0), fn, args });
    return id;
};
(globalThis as AnyObject).clearTimeout = (id: unknown) => { timers.delete(id as number); };

{
    let a = 1;
    Math.random = () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function useTestConfig(): void {
    const dir = mkdtempSync(path.join(tmpdir(), "village-bunker-"));
    const file = path.join(dir, "config.json");
    writeFileSync(file, JSON.stringify({
        hostname: "127.0.0.1",
        port: 18302,
        map: "village",
        teamMode: "solo",
        spawn: { mode: "default" },
        maxPlayersPerGame: 80,
        maxGames: 1,
        region: { id: "test", name: "Test" },
        clientBuild: { file: path.join(dir, "missing-build.json") },
        identitySecret: "village-bunker",
        matchLog: false
    }));
    process.env.SERVER_CONFIG = file;
    process.env.MATCH_LOG = "off";
}

async function main(): Promise<void> {
    useTestConfig();
    const { Game } = await import(path.join(SERVER, "game.ts")) as AnyObject;
    const { VillageRecords } = await import(path.join(SERVER, "data/villageMap.ts")) as AnyObject;
    const { GameConstants, Layer, ObjectCategory } = await import("../../common/src/constants");
    const { PacketType } = await import("../../common/src/packets/packet");
    const { Platform } = await import("../../common/src/handshake");
    const { Loots } = await import("../../common/src/definitions/loots");
    const { Vec } = await import("../../common/src/utils/vector");
    const { RectangleHitbox } = await import("../../common/src/utils/hitbox");

    const log = console.log;
    let failures = 0;
    const fail = (m: string): void => { failures++; log(`  FAIL ${m}`); };
    const pass = (m: string): void => log(`  ok   ${m}`);

    console.log = () => { /* the game logs its creation and every join */ };
    const game = new Game(0, 1, "village", {});
    game.setGameData({ allowJoin: true });
    const player = game.addPlayer();
    game.activatePlayer(player, {
        type: PacketType.Join,
        name: "walker",
        isMobile: false,
        skin: Loots.fromString("hazel_jumpsuit"),
        emotes: Array.from({ length: 6 }, () => undefined),
        protocolVersion: GameConstants.protocolVersion,
        platform: Platform.WebDesktop,
        buildId: "bot",
        compatible: true
    });
    console.log = log;
    log("== village bunker");

    // Where things are
    const church = (VillageRecords.get(game.map) as AnyObject[]).find(r => r.placement.idString === "village_church").building;
    const buildings: AnyObject[] = [...game.grid.pool.getCategory(ObjectCategory.Building)];
    const room = buildings.find(b => b.definition.idString === "small_bunker_main");
    const stairs = buildings.find(b => b.definition.idString === "small_bunker_entrance");
    if (!room || !stairs) {
        fail("the church has no bunker room or no stairway");
        process.exit(1);
    }
    const outline = (church.hitbox as AnyObject).toRectangle();
    const roomBox = (room.hitbox as AnyObject).toRectangle();
    const inside = roomBox.min.x >= outline.min.x && roomBox.max.x <= outline.max.x && roomBox.min.y >= outline.min.y && roomBox.max.y <= outline.max.y;
    const describe = (r: AnyObject): string => `${r.min.x.toFixed(1)},${r.min.y.toFixed(1)}..${r.max.x.toFixed(1)},${r.max.y.toFixed(1)}`;
    if (inside) pass(`the bunker room (${describe(roomBox)}) lies inside the church's outline (${describe(outline)})`);
    else fail(`the bunker room (${describe(roomBox)}) reaches outside the church's outline (${describe(outline)})`);

    // How much of the room's floor is under the church's roof, sampled every unit
    let under = 0;
    let all = 0;
    for (let x = roomBox.min.x + 0.5; x < roomBox.max.x; x++) {
        for (let y = roomBox.min.y + 0.5; y < roomBox.max.y; y++) {
            all++;
            if (church.scopeHitbox?.isPointInside(Vec(x, y))) under++;
        }
    }
    const share = under / all;
    if (share >= 0.7) pass(`${(share * 100).toFixed(0)}% of the room is under the church's roof`);
    else fail(`only ${(share * 100).toFixed(0)}% of the room is under the church's roof`);

    // Walk it
    const run = (ms: number, up: boolean, down: boolean): void => {
        console.log = () => { /* the tick log */ };
        try { walk(ms, up, down); } finally { console.log = log; }
    };
    const walk = (ms: number, up: boolean, down: boolean): void => {
        const end = clock + ms;
        while (clock < end) {
            let next: Timer | undefined;
            for (const t of timers.values()) if (!next || t.due < next.due || (t.due === next.due && t.id < next.id)) next = t;
            if (!next) break;
            timers.delete(next.id);
            clock = Math.max(clock, next.due);
            next.fn(...next.args);
            player.processInputs({
                type: PacketType.Input,
                movement: { up, down, left: false, right: false },
                attacking: false,
                isMobile: false,
                turning: false,
                rotation: 0,
                distanceToMouse: 0,
                pingSeq: 0,
                actions: []
            });
        }
    };
    const where = (): string => `${player.position.x.toFixed(1)},${player.position.y.toFixed(1)} on layer ${player.layer}`;

    // Start in the nave, south of the stairway's opening, in line with it
    const stairsBox = (stairs.hitbox as AnyObject).toRectangle();
    player.position = Vec(stairs.position.x, stairsBox.max.y + 6);
    player.layer = Layer.Ground;
    game.grid.updateObject(player);
    if (!church.scopeHitbox.isPointInside(player.position)) fail(`the start point ${where()} is not inside the church`);

    run(3000, true, false);
    if (player.layer === Layer.Basement) pass(`walking north from the nave goes down the stairs: ${where()}`);
    else fail(`walking north from the nave did not reach the basement: ${where()}`);

    const door = [...game.grid.pool.getCategory(ObjectCategory.Obstacle)].find((o: AnyObject) => o.definition.isDoor && o.parentBuilding === room);
    if (!door) fail("the bunker room has no door");
    else door.interact(player);
    run(3000, true, false);
    const inRoom = new RectangleHitbox(Vec(roomBox.min.x + 2, roomBox.min.y + 2), Vec(roomBox.max.x - 2, roomBox.max.y - 2)).isPointInside(player.position);
    if (player.layer === Layer.Basement && inRoom) pass(`through the metal door into the room: ${where()}`);
    else fail(`could not walk into the bunker room: ${where()}`);

    run(6000, false, true);
    if (player.layer === Layer.Ground && church.scopeHitbox.isPointInside(player.position)) pass(`walking south goes back up into the nave: ${where()}`);
    else fail(`walking south did not take the player back up into the nave: ${where()}`);

    log(failures ? `${failures} check(s) failed` : "Village bunker check passed");
    process.exit(failures ? 1 : 0);
}

void main();
