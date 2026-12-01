/*
    Headless test of the village's newer object types: the wrecks that break open, the
    helicopter pieces lying on the ground, the water tower and the grave cross.

    Everything runs in this process against a real `Game` on the small `lootTest` map, with no
    sockets and no ports. Game time runs on a virtual clock and `Math.random` is seeded, so a
    run can be repeated. A stand-in player shoots, punches and walks into each object.

    It also rolls each wreck's loot table 500 times and prints what came out, and checks that
    every frame these types can ask for is packed into the normal sprite sheets.

    Run with: cd tests && bun src/villageTypesTest.ts
    Prints one line per check and exits non-zero if any check fails.
*/

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";

// ------------------------------------------------------------------ config
// The server reads its config when first imported, so this comes first.

const dir = mkdtempSync(join(tmpdir(), "village-types-"));
const configPath = join(dir, "config.json");
writeFileSync(configPath, JSON.stringify({
    hostname: "127.0.0.1",
    port: 18340,
    map: "lootTest",
    teamMode: "solo",
    spawn: { mode: "default" },
    minTeamsToStart: 2,
    maxPlayersPerGame: 80,
    maxGames: 1,
    gas: { disabled: true },
    region: { id: "test", name: "Test" },
    clientBuild: { file: join(dir, "build.json") },
    identitySecret: "village-types-test-secret",
    matchLog: join(dir, "matches.jsonl")
}));
process.env.SERVER_CONFIG = configPath;
process.env.NODE_ENV = "production";
delete process.env.TUNING;
delete process.env.MATCH_LOG;

// ------------------------------------------------------------------ seeded random

function seedRandom(seed: number): void {
    let a = seed >>> 0;
    Math.random = () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// ------------------------------------------------------------------ virtual clock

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

/** Runs every timer due in the next `ms` milliseconds of game time, in order. */
function advance(ms: number): void {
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
}

const WRECKS = ["wreck_car_1", "wreck_car_2", "wreck_car_burnt", "wreck_van", "wreck_helicopter", "wreck_tractor", "wreck_bus"] as const;
/** Strength each wreck is meant to have. */
const STRENGTH: Record<(typeof WRECKS)[number], number> = {
    wreck_car_1: 350,
    wreck_car_2: 350,
    // Above the strength up to which bots break loot containers, like every other wreck
    wreck_car_burnt: 300,
    wreck_van: 450,
    wreck_helicopter: 900,
    wreck_tractor: 350,
    wreck_bus: 600
};

async function main(): Promise<void> {
    const { GameConstants, Layer, ObjectCategory, TeamMode } = await import("../../common/src/constants");
    const { Platform } = await import("../../common/src/handshake");
    const { Skins } = await import("../../common/src/definitions/items/skins");
    const { Loots } = await import("../../common/src/definitions/loots");
    const { Obstacles, TintedParticles } = await import("../../common/src/definitions/obstacles");
    const { Buildings } = await import("../../common/src/definitions/buildings");
    const { DefinitionType } = await import("../../common/src/utils/objectDefinitions");
    const { PacketType } = await import("../../common/src/packets/packet");
    const { Vec } = await import("../../common/src/utils/vector");
    const { dedupeByFrame, expandManifest, frameName, manifestPath } = await import("../../client/vite/plugins/art-overlay");
    const { Game } = await import("../../server/src/game");
    const { getLootFromTable } = await import("../../server/src/utils/lootHelpers");
    const { VillageRoleTables } = await import("../../server/src/data/villageMap");
    const { Tuning } = await import("../../server/src/data/tuning");

    type GameT = InstanceType<typeof Game>;
    type Vector = ReturnType<typeof Vec>;
    // biome-ignore lint/suspicious/noExplicitAny: server objects are reached through the game's untyped pools here
    type AnyObject = any;

    // ------------------------------------------------------------------ reporting

    let passed = 0;
    let failed = 0;
    function check(name: string, ok: boolean, detail = ""): void {
        if (ok) {
            passed++;
            console.log(`  ok    ${name}${detail ? `  (${detail})` : ""}`);
        } else {
            failed++;
            console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
        }
    }

    // ------------------------------------------------------------------ helpers

    let gameId = 0;
    function newGame(seed: number): GameT {
        seedRandom(seed);
        const game = new Game(gameId++, TeamMode.Solo, "lootTest");
        game.setGameData({ allowJoin: true });
        return game;
    }
    function endGame(game: GameT): void {
        game.kill();
        advance(100);
    }
    const ticks = (n: number): void => advance(n * (1000 / GameConstants.tps) + 1);

    function addPlayer(game: GameT, at: Vector): AnyObject {
        const socket = {
            data: { teamID: undefined, autoFill: false, noName: false, isDev: false, lobbyClearing: false, weaponPreset: "" },
            send() { /* nothing to record */ },
            close() { /* nothing to close */ }
        };
        const player = game.addPlayer(socket as never) as AnyObject;
        if (player === undefined) throw new Error("addPlayer refused a player");
        game.activatePlayer(player, {
            type: PacketType.Join,
            protocolVersion: GameConstants.protocolVersion,
            platform: Platform.WebDesktop,
            buildId: "test",
            compatible: true,
            name: "tester",
            isMobile: false,
            skin: Skins.fromString("survivor"),
            emotes: []
        });
        player.position = Vec.clone(at);
        player.updateObjects = true;
        game.grid.updateObject(player);
        player.disableInvulnerability();
        player.health = player.maxHealth;
        return player;
    }

    /** Sends one input: walk east if `east`, aim at `aim`, attack if `attacking`. */
    function input(player: AnyObject, { east = false, aim, attacking = false }: { east?: boolean, aim?: Vector, attacking?: boolean }): void {
        const rotation = aim ? Math.atan2(aim.y - player.position.y, aim.x - player.position.x) : 0;
        player.processInputs({
            type: PacketType.Input,
            movement: { up: false, down: false, left: false, right: east },
            attacking,
            actions: [],
            pingSeq: 0,
            isMobile: false,
            turning: true,
            rotation,
            distanceToMouse: 10
        });
    }

    function place(game: GameT, id: string, at: Vector): AnyObject {
        return game.map.generateObstacle(id, at, { rotation: 0, layer: Layer.Ground, scale: 1 });
    }

    function giveGun(player: AnyObject): void {
        player.inventory.addOrReplaceWeapon(0, "m16a2");
        player.inventory.setActiveWeaponIndex(0);
        const gun = player.inventory.weapons[0];
        gun.ammo = gun.definition.capacity;
        // Let the weapon switch finish before the trigger is pulled
        ticks(GameConstants.tps);
    }

    function lootNear(game: GameT, at: Vector, radius: number): AnyObject[] {
        return [...game.grid.pool.getCategory(ObjectCategory.Loot)].filter((l: AnyObject) => Math.hypot(l.position.x - at.x, l.position.y - at.y) < radius);
    }

    /** Walks the player east from `from` for `seconds`; returns how far east it got. */
    function walkEast(game: GameT, player: AnyObject, from: Vector, seconds: number): number {
        player.position = Vec.clone(from);
        game.grid.updateObject(player);
        for (let i = 0; i < seconds * GameConstants.tps; i++) {
            input(player, { east: true });
            ticks(1);
        }
        input(player, {});
        return player.position.x;
    }

    /** Bullets the game creates by bouncing an earlier one off something. */
    function countReflections(game: GameT): { count: number } {
        const counter = { count: 0 };
        const original = game.addBullet.bind(game);
        game.addBullet = ((source: AnyObject, shooter: AnyObject, options: AnyObject) => {
            if ((options?.reflectionCount ?? 0) > 0) counter.count++;
            return original(source, shooter, options);
        }) as typeof game.addBullet;
        return counter;
    }

    const CENTER = Vec(128, 128);

    console.log("The village's newer object types");

    // ================================================================== 1. wrecks
    for (const id of WRECKS) {
        const def = Obstacles.fromString(id);
        check(`${id}: strength ${STRENGTH[id]}, breakable, loot table ${def.lootTable}, bullets do not bounce off it`,
            def.health === STRENGTH[id] && !def.indestructible && def.hasLoot === true && !def.reflectBullets && !def.noResidue
            && def.lootTable !== undefined,
            `health ${def.health}, indestructible ${def.indestructible}, reflectBullets ${def.reflectBullets}`);
        // Bots break loot containers up to a strength; no wreck is one of them, so none is a special case
        check(`${id}: stronger than the loot containers bots break open (${Tuning.bots.containerMaxHealth})`,
            def.health > Tuning.bots.containerMaxHealth, `health ${def.health}`);

        // Bullets: a gun from 25 units away
        {
            const game = newGame(1);
            const wreck = place(game, id, CENTER);
            const shooter = addPlayer(game, Vec(CENTER.x - 35, CENTER.y));
            giveGun(shooter);
            const reflections = countReflections(game);
            for (let i = 0; i < GameConstants.tps * 1.5 && !wreck.dead; i++) {
                input(shooter, { aim: CENTER, attacking: true });
                ticks(1);
            }
            input(shooter, {});
            ticks(2);
            check(`${id}: gunfire damages it, and no bullet bounces off`,
                wreck.health < wreck.maxHealth && reflections.count === 0,
                `health ${wreck.health.toFixed(0)} of ${wreck.maxHealth}, bounced bullets ${reflections.count}`);
            endGame(game);
        }

        // Fists: standing next to it
        {
            const game = newGame(2);
            const wreck = place(game, id, CENTER);
            const left = wreck.hitbox.toRectangle().min.x;
            const puncher = addPlayer(game, Vec(left - GameConstants.player.radius - 0.6, CENTER.y));
            // Fists swing once per press, so the button is pressed again and again
            for (let i = 0; i < GameConstants.tps * 2; i++) {
                input(puncher, { aim: CENTER, attacking: i % 10 < 5 });
                ticks(1);
            }
            input(puncher, {});
            check(`${id}: fists damage it`, wreck.health < wreck.maxHealth,
                `health ${wreck.health.toFixed(0)} of ${wreck.maxHealth} after 2 s of punching`);
            endGame(game);
        }

        // Breaking: blocks while standing, breaks at its strength, drops its loot, then lets players through
        {
            const game = newGame(3);
            const wreck = place(game, id, CENTER);
            const walker = addPlayer(game, Vec(20, 20));
            const box = wreck.hitbox.toRectangle();
            // Walk along a line through the solid body (the helicopter's fuselage is east of its centre)
            const lane = id === "wreck_helicopter" ? Vec(box.min.x - 4, CENTER.y + 0.19) : Vec(box.min.x - 4, CENTER.y);
            const blockedAt = walkEast(game, walker, lane, 3);
            check(`${id}: blocks a player walking into it while it stands`, blockedAt < box.min.x,
                `player stopped at x ${blockedAt.toFixed(1)}, wreck from x ${box.min.x.toFixed(1)} to ${box.max.x.toFixed(1)}`);

            walker.position = Vec(20, 20);
            game.grid.updateObject(walker);
            const expected = wreck.loot.length;
            const lootBefore = lootNear(game, CENTER, 40).length;
            wreck.damage({ amount: STRENGTH[id] - 1, source: walker });
            const aliveAfterAlmost = !wreck.dead;
            wreck.damage({ amount: 1, source: walker });
            ticks(2);
            const dropped = lootNear(game, CENTER, 40).length - lootBefore;
            check(`${id}: stands at ${STRENGTH[id] - 1} damage and breaks at ${STRENGTH[id]}`, aliveAfterAlmost && wreck.dead && !wreck.collidable);
            check(`${id}: drops the loot it held`, expected > 0 && dropped === expected, `held ${expected}, dropped ${dropped}`);

            const passedAt = walkEast(game, walker, lane, 3);
            check(`${id}: a player walks through where it stood once it is broken`, passedAt > box.max.x,
                `player reached x ${passedAt.toFixed(1)}`);
            endGame(game);
        }
    }

    // ================================================================== 2. helicopter pieces
    for (const id of ["wreck_rotor", "wreck_tail"]) {
        const game = newGame(4);
        const piece = place(game, id, CENTER);
        const walker = addPlayer(game, Vec(20, 20));
        const box = piece.hitbox.toRectangle();
        const reached = walkEast(game, walker, Vec(box.min.x - 4, CENTER.y), 3);
        check(`${id}: a player walks straight over it`, reached > box.max.x, `player reached x ${reached.toFixed(1)}`);

        walker.position = Vec(CENTER.x - 30, CENTER.y);
        game.grid.updateObject(walker);
        giveGun(walker);
        const target = place(game, "regular_crate", Vec(CENTER.x + 20, CENTER.y));
        for (let i = 0; i < GameConstants.tps && !target.dead; i++) {
            input(walker, { aim: target.position, attacking: true });
            ticks(1);
        }
        input(walker, {});
        piece.damage({ amount: 10000, source: walker });
        check(`${id}: bullets fly over it to a crate behind, and it cannot be destroyed`,
            target.health < target.maxHealth && piece.health === piece.maxHealth && !piece.dead,
            `crate health ${target.health.toFixed(0)} of ${target.maxHealth}`);
        endGame(game);
    }

    // ================================================================== 3. water tower
    {
        const game = newGame(5);
        const tower = place(game, "water_tower", CENTER);
        const walker = addPlayer(game, Vec(20, 20));
        const reached = walkEast(game, walker, Vec(CENTER.x - 16, CENTER.y), 3);
        tower.damage({ amount: 100000, source: walker });
        giveGun(walker);
        walker.position = Vec(CENTER.x - 30, CENTER.y);
        game.grid.updateObject(walker);
        for (let i = 0; i < GameConstants.tps; i++) {
            input(walker, { aim: CENTER, attacking: true });
            ticks(1);
        }
        input(walker, {});
        check("water_tower: blocks a player and cannot be damaged",
            reached < CENTER.x - 9.5 && tower.health === tower.maxHealth && !tower.dead,
            `player stopped at x ${reached.toFixed(1)}, tank edge at ${(CENTER.x - 9.5).toFixed(1)}`);
        endGame(game);
    }

    // ================================================================== 4. grave cross
    {
        const game = newGame(6);
        const cross = place(game, "grave_cross", CENTER);
        const puncher = addPlayer(game, Vec(CENTER.x - 3.2, CENTER.y - 1.1));
        for (let i = 0; i < GameConstants.tps * 3 && !cross.dead; i++) {
            input(puncher, { aim: Vec(CENTER.x, CENTER.y - 1.1), attacking: i % 10 < 5 });
            ticks(1);
        }
        input(puncher, {});
        check("grave_cross: breaks under fists, and holds no loot", cross.dead && cross.loot.length === 0,
            `health ${cross.health.toFixed(0)}`);
        endGame(game);
    }

    // ================================================================== 5. loot spreads
    console.log("\n  Loot from each wreck table, 500 rolls each (finds per roll, a gun and its ammunition counting as one; then the share of rolls holding each kind)");
    const kindOf = (id: string): string => {
        const def = Loots.fromString(id);
        switch (def.defType) {
            case DefinitionType.Gun: return "gun";
            case DefinitionType.Armor: return "armour";
            case DefinitionType.Melee: return "melee";
            case DefinitionType.Ammo: return "ammo";
            case DefinitionType.HealingItem: return "healing";
            case DefinitionType.Backpack: return "backpack";
            case DefinitionType.Throwable: return "throwable";
            case DefinitionType.Scope: return "scope";
            default: return "other";
        }
    };
    /** Finds in one roll: a gun and the ammunition that comes with it count as one find. */
    const finds = (items: readonly string[]): number => {
        let count = 0;
        for (let i = 0; i < items.length; i++) {
            count++;
            const def = Loots.fromString(items[i]);
            if (def.defType !== DefinitionType.Gun) continue;
            const ammo = (def as { readonly ammoType: string }).ammoType;
            for (let k = 0; k < 2 && items[i + 1] === ammo; k++) i++;
        }
        return count;
    };
    seedRandom(7);
    const tables = ["village_wreck_car", "village_wreck_van", "village_wreck_tractor", "village_wreck_bus", "village_wreck_helicopter"];
    const spreads: Record<string, { sizes: Map<number, number>, kinds: Map<string, number>, guns: Map<string, number>, everyHas: (k: string) => boolean }> = {};
    for (const table of tables) {
        const sizes = new Map<number, number>();
        const kinds = new Map<string, number>();
        const guns = new Map<string, number>();
        const rolls: string[][] = [];
        for (let i = 0; i < 500; i++) {
            const items = getLootFromTable("normal", table).map(item => item.idString);
            rolls.push(items.map(kindOf));
            const n = finds(items);
            sizes.set(n, (sizes.get(n) ?? 0) + 1);
            for (const k of new Set(items.map(kindOf))) kinds.set(k, (kinds.get(k) ?? 0) + 1);
            for (const item of items) if (kindOf(item) === "gun") guns.set(item, (guns.get(item) ?? 0) + 1);
        }
        spreads[table] = { sizes, kinds, guns, everyHas: k => rolls.every(r => r.includes(k)) };
        const fmt = (m: Map<string | number, number>): string => [...m].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${(v / 5).toFixed(0)}%`).join(", ");
        console.log(`    ${table}`);
        console.log(`      finds per roll: ${[...sizes].sort((a, b) => a[0] - b[0]).map(([n, v]) => `${n}: ${(v / 5).toFixed(0)}%`).join(", ")}`);
        console.log(`      rolls holding: ${fmt(kinds as Map<string | number, number>)}`);
        if (guns.size) console.log(`      guns: ${fmt(guns as Map<string | number, number>)}`);
    }
    const sizesWithin = (table: string, min: number, max: number): boolean => [...spreads[table].sizes.keys()].every(n => n >= min && n <= max);
    check("a car or a van gives one or two finds", sizesWithin("village_wreck_car", 1, 2) && sizesWithin("village_wreck_van", 1, 2));
    check("the bus gives two or three finds", sizesWithin("village_wreck_bus", 2, 3));
    check("the helicopter always gives a gun and a piece of armour",
        spreads.village_wreck_helicopter.everyHas("gun") && spreads.village_wreck_helicopter.everyHas("armour"));
    for (const role of ["cabin", "camp", "military", "yard", "shack"] as const) {
        const table = VillageRoleTables[role];
        let ok = true;
        try {
            for (let i = 0; i < 200; i++) getLootFromTable("normal", table);
        } catch {
            ok = false;
        }
        check(`place role ${role} rolls its table ${table}`, ok);
    }

    // ================================================================== 6. sprite frames
    const sheet = new Set(dedupeByFrame(expandManifest(path.relative(path.resolve(__dirname, "../../client"), manifestPath("normal")))).map(frameName));
    const frame = (name: string): string => TintedParticles[name]?.base ?? name;
    const wanted: string[] = [];
    for (const id of [...WRECKS, "wreck_rotor", "wreck_tail", "water_tower", "grave_cross"]) {
        const def = Obstacles.fromString(id);
        wanted.push(def.frames?.base ?? id, frame(def.frames?.particle ?? `${id}_particle`));
        if (!def.indestructible && !def.noResidue) wanted.push(def.frames?.residue ?? `${id}_residue`);
    }
    for (const id of ["village_house_slate", "village_house_ochre"]) {
        for (const image of [...(Buildings.fromString(id).floorImages ?? []), ...(Buildings.fromString(id).ceilingImages ?? [])]) wanted.push(image.key);
    }
    const missing = wanted.filter(f => !sheet.has(f));
    check("every frame of the new types is in the normal sprite sheets", missing.length === 0, missing.length ? `missing: ${missing.join(", ")}` : `${wanted.length} frames`);

    // ================================================================== 7. pictures beside the purchased ones
    // The cars, the van and the helicopter are drawn with an ink outline about 15 units thick at
    // this scale and light steel rotor blades: the new pictures that stand next to them match.
    const svg = (id: string): string => readFileSync(path.resolve(__dirname, `../../client/public/img/game/obstacles/${id}/${id}.svg`), "utf8");
    const heaviestInk = (text: string): number => Math.max(0, ...[...text.matchAll(/stroke="#1c1a17" stroke-width="([\d.]+)"/g)].map(m => Number(m[1])));
    for (const id of ["wreck_tractor", "wreck_bus"]) {
        const weight = heaviestInk(svg(id));
        check(`${id} has an outline as heavy as the wrecked cars'`, weight >= 14, `heaviest ink outline ${weight}`);
    }
    const bladeFill = /^<svg[^>]*><path[^>]*fill="(#[0-9a-f]{6})"/i.exec(svg("wreck_rotor"))?.[1];
    check("the loose rotor blade is light steel like the helicopter's own", bladeFill === "#8a9093", `blade ${bladeFill}`);
    const skid = svg("wreck_tail");
    check("the loose helicopter piece is a steel skid, not a second tail in the body colour", skid.includes('stroke="#8a9093"') && !skid.includes('fill="#3f3e3a" stroke="#1c1a17" stroke-width="10"'));

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
