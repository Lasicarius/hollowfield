import { Config } from "../utils/config";

/*
    Every number that shapes a village match lives in this file: how a match fills
    with bots, what zombies see, hear and do, how well bots fight, how fast the gas
    closes. Nothing else in the code base hard-codes these.

    To tune without touching code, put a partial copy of the object below under
    "tuning" in the server config file, or pass one as JSON in the TUNING
    environment variable (which wins over the file). For example:

        TUNING='{"zombies":{"initialCount":50,"sightRange":25}}'

    Only the values named there change. A name that does not exist here, or a value
    of the wrong type, is ignored and reported in the server log at start, so a typo
    cannot silently do nothing. A list (such as the gas stages) is replaced whole.

    Units: distances are game units (a player is 4.5 units across), times are
    seconds, speeds are fractions of a player's walking speed, and "health" is out
    of a player's 100.
*/
export const DefaultTuning = {
    /** How a match is filled and when it is closed. */
    match: {
        /** Real players plus bots a match is filled up to. Zombies are not counted. */
        targetParticipants: 20,
        /** Wait this long after the first real player joins before the first bot arrives, so a friend can get in first. */
        botFillDelay: 2,
        /** Time between two bots arriving while a match fills. */
        botFillInterval: 0.25,
        /** A match with no real player connected (playing or watching) is closed after this long. */
        closeWhenEmptyAfter: 15,
        /**
         * The scope a player on a touch device has selected when a match starts. Everyone holds the
         * 1x and the 2x scope from the start and begins on the 2x; a phone draws that view so small
         * that touch players begin on the closer one and switch to the farther one with a tap.
         * An id the player does not hold from the start is ignored.
         */
        touchStartScope: "1x_scope",
        /**
         * After matchmaking hands a game to a player, that player's place is counted
         * as taken for this long while the game's own count catches up, so a burst
         * of players is not all sent into one game past its size limit.
         */
        handOutHold: 3
    },

    /** Party lobbies: the friends who gather before a match of their own. */
    parties: {
        /**
         * When the leader presses Start while some members' pages are still loading what a
         * match needs, the match starts once all are ready or after this long, whichever is
         * first. The leader can start at once by pressing Start again.
         */
        readyWait: 20,
        /**
         * A lobby that loses its leader, or its last member, keeps that place this long, so
         * the same player coming back (a page reload) gets it back, and the leader the lead.
         */
        keepPlaceFor: 15
    },

    /** The infected. They are driven by the same controller as bots but are never participants. */
    zombies: {
        /** Placed around buildings and streets when the first real player joins a game. */
        initialCount: 35,
        /** No more than this many are alive at once, however many trickle in. */
        maxAlive: 45,
        health: 40,
        /** Speed while chasing or running to a noise. */
        chaseSpeed: 0.75,
        /** Speed while shambling about with nothing to chase. */
        idleSpeed: 0.3,
        /** Damage of one claw hit, before the victim's armour. */
        hitDamage: 8,
        /** Time between two hits by the same zombie. */
        hitCooldown: 0.9,
        /** A participant (a real player or a bot) this close and in line of sight is chased. */
        sightRange: 20,
        /** A chase is given up after this long without seeing the player. */
        loseSightAfter: 6,
        /**
         * A gunshot pulls in every idle or investigating zombie within this distance of the
         * shooter; one chasing or searching does not hear it. See `noiseReachesBunker` for shots
         * above and below the ground.
         */
        noiseRange: 60,
        /** How long a zombie keeps heading for the place a shot came from. */
        noiseMemory: 10,
        /** How far an idle zombie strays from where it was placed. */
        wanderRadius: 12,
        /** Seconds an idle zombie stands still between two shambles, at random in this range. */
        idlePause: { min: 1, max: 4 },
        /** A zombie starts clawing once its target is this close, centre to centre, in units. */
        attackRange: 5,
        /** A chased player is dropped for another only when the other is closer than this fraction of the chased one's distance. */
        switchTargetRatio: 0.6,
        /** Seconds a zombie keeps walking to where it last saw its target, after giving up the chase, before it idles. */
        searchTime: 8,
        /**
         * Whether a shot carries between the bunker (the basement layer) and the surface. Off: a
         * shot in the bunker is heard only down there and on its stairs, and one on the surface
         * only up there.
         */
        noiseReachesBunker: false,
        /** Where the first zombies are placed. */
        placement: {
            /** Zombies placed in the bunker under the church. */
            bunker: 2,
            /** Share of the others placed inside the larger buildings. */
            insideShare: 0.25,
            /** Share of the others placed on a street; the rest go just outside a building. */
            streetShare: 0.35,
            /** "Just outside a building" means at most this many units from its walls. */
            nearBuilding: 14,
            /**
             * How likely a house, the cabin or a trailer in one of the places around the village
             * core is to be the building a zombie is placed just outside of, against 1 for each
             * building of the core and the farm. Small structures (tents, toilets, containers,
             * sheds, huts) never are. Low, so most zombies stay in and around the core and a few
             * wander the places.
             */
            outskirtsWeight: 0.35,
            /** Units kept between two zombies. */
            spacing: 9,
            /** Units kept between a zombie and the inner edge of the band where players start. */
            edgeClearance: 24,
            /**
             * Units kept between each of the first zombies and every living player (bots too)
             * and every real player's view (a dead one's is the player it watches), on any layer.
             */
            playerClearance: 40
        },
        /** Zombies do not take gas damage, so the ones outside the zone are still there when it closes. */
        gasImmune: true,
        /** Idle zombies left outside the safe zone drift into it, so the horde thickens as the zone shrinks. */
        followZone: true,
        /** New zombies walking in from the edge of the map once the match is under way. */
        trickle: {
            /** Seconds after the match starts before the first one. */
            startAfter: 45,
            /** Seconds between waves. */
            interval: 10,
            /** Zombies per wave. */
            perWave: 1,
            /** A zombie walking in is created at least this many units from every real player, out of their sight. */
            minDistance: 90
        }
    },

    /** Computer-controlled participants that fill the lobby. They should lose to an average human. */
    bots: {
        /**
         * How far a bot notices another participant in line of sight (another bot only within
         * `botSightRange`); whoever has just hit it is noticed however far. Loot has its own
         * `lootRange`.
         */
        sightRange: 50,
        /**
         * How far a bot notices another bot that has not hurt it. Shorter than `sightRange`, so
         * bots mostly fight each other when they meet at close quarters and a match is not
         * decided between bots before a real player gets there. Real players are noticed at
         * the full `sightRange`. Set it to `sightRange` for bots that treat everyone alike.
         */
        botSightRange: 22,
        /** Delay between first seeing a target and reacting to it; each bot gets its own value in this range. */
        reactionTime: { min: 0.2, max: 0.5 },
        /** Typical aiming mistake in degrees, against a standing and against a moving target. */
        aimError: { standing: 5, moving: 11 },
        /** Each bot's aiming mistake is the one above times a factor drawn from 1 - spread .. 1 + spread. */
        aimErrorSpread: 0.3,
        /** A bot fires in bursts: seconds of holding the trigger, then seconds of pause, each drawn from its range. */
        burst: { fire: { min: 0.7, max: 1.4 }, pause: { min: 0.2, max: 0.4 } },
        /** Seconds a bot keeps stepping one way sideways while fighting, drawn from this range, before it changes its mind. */
        strafeTime: { min: 0.6, max: 1.6 },
        /** Chance that a bot moves sideways during a strafe period rather than standing its ground. */
        strafeChance: 0.6,
        /**
         * Zombies in sight closer than this many units are fought by a bot with a usable gun;
         * farther ones are left alone (shots draw more) unless one hits it. A bot without a
         * usable gun punches only one closer than `fistRange`, or one that hit it.
         */
        zombieRange: 14,
        /** A bot without a usable gun fights with its fists only an unarmed enemy (or a zombie) closer than this (see `fleeRange` for the others). */
        fistRange: 8,
        /**
         * A bot without a usable gun backs away from an enemy holding a gun only when it is closer
         * than this many units (or hit it within `hitMemory`); a farther one it ignores and goes on
         * healing, looting and exploring.
         */
        fleeRange: 30,
        /**
         * Share of bots that, without a usable gun, start fist fights with unarmed participants
         * closer than `fistRange` (drawn once per bot). The others punch a participant only after
         * being hit by them; every bot punches a zombie that gets that close.
         */
        brawlChance: 0.1,
        /**
         * A bot outside a roofed building notices a participant inside it only when closer than this
         * many units (a person outside sees the roof, not the room), unless that participant hit it
         * within `hitMemory`.
         */
        sightIntoBuildings: 10,
        /**
         * A bot holds back a fist swing while another participant (not the one it is fighting) is
         * within this many units of the fist's reach, so a crowd at a crate does not punch itself.
         */
        swingClearance: 1.5,
        /** Seconds a bot keeps punching a loot container or an obstacle in its way whose health does not go down before it gives up on it. */
        hitGiveUp: 2,
        /** A bot reloads an empty gun when no enemy is closer than this many units; otherwise it backs off first. */
        reloadSafeDistance: 15,
        /** Seconds after being hit during which a bot fights back at whoever hit it, if it can see them. */
        hitMemory: 3,
        /** Loot containers with more health than this are not worth breaking open. */
        containerMaxHealth: 250,
        /** Seconds between two looks around for loot. */
        lootScanInterval: 0.5,
        /** Seconds a bot spends looking around inside a building before it moves on, drawn from this range. */
        lookAroundTime: { min: 2, max: 5 },
        /** A bot that has not got closer to its goal for this many seconds drops it and picks another. */
        giveUpAfter: 5,
        /** A bot going into the zone heads for a point this fraction of the zone's radius away from its centre. */
        zoneInner: 0.45,
        /**
         * A bot treats the next safe zone as at least this fraction of the current circle's radius,
         * so when the last circle closes to nothing the bots spread over what is left of it instead
         * of all heading for its centre.
         */
        zoneFloor: 0.5,
        /** A bot does not open fire beyond this distance. */
        maxFiringRange: 45,
        /** A bot stops to heal below this health when nobody is shooting at it. */
        healBelow: 55,
        /** How far a bot will walk for a piece of loot it wants. */
        lootRange: 35,
        /** A bot heads for the next safe zone once it is farther than this fraction of that zone's radius from its centre. */
        zoneMargin: 0.85,
        /** Chance that a bot passing the church goes down into the bunker. */
        enterBunkerChance: 0.15
    },

    /** How the controller spends its time. */
    ai: {
        /** Decisions per second for each zombie and bot near a real player. */
        decisionsPerSecond: 10,
        /** Decisions per second for those farther than `farFromHumans` from every real player. */
        slowDecisionsPerSecond: 2,
        /** Units from every real player beyond which an agent decides at the slow rate. */
        farFromHumans: 110,
        /** Zombies or bots created in one tick at most; the rest wait for the next ticks (a tick can announce at most 255). */
        spawnsPerTick: 3,
        /** Zombies or bots removed in one tick at most when an empty lobby is cleared. */
        removalsPerTick: 10,
        /** Line of sight checks one look for a participant or for loot may make at most, nearest candidates first. */
        sightChecks: 4,
        /** Size of one cell of the walkability grid used for path finding. */
        pathCellSize: 2,
        /**
         * A goal farther than this many units (on the same layer) is walked to in stages of
         * about this length, so each stage is a short path search rather than one long one.
         */
        travelLeg: 90,
        /** A path to a moving target is recomputed at most this often. */
        pathRefresh: 1,
        /**
         * Path search slots per tick across all zombies and bots; the rest wait for a
         * later tick, oldest request first. A search that expands `pathMaxExpansions`
         * cells uses a whole slot, a shorter one a share (see `pathMinSlot`).
         */
        pathsPerTick: 2,
        /** Share of a slot that even the shortest path search uses, so at most `pathsPerTick / pathMinSlot` searches run in one tick. */
        pathMinSlot: 0.25,
        /**
         * Extra room, in units, kept between a player's body and anything solid when a
         * grid cell is judged walkable. Larger keeps paths further from walls but can
         * close narrow gaps; with 2-unit cells a doorway stays open up to about 1.
         */
        pathClearance: 0,
        /**
         * Grid cells a single path search may expand before it stops (about 0.3
         * microseconds each on the development machine). A stopped search is "too
         * long", not "unreachable": a follower's search carries on over its next
         * decisions, this many cells each time.
         */
        pathMaxExpansions: 8000,
        /** Grid cells a follower's long search may expand in all, over several decisions, before the goal counts as too far. */
        pathLongMaxExpansions: 200000,
        /**
         * How greedily a search heads for its goal: 1 finds the shortest path, larger
         * values search fewer cells for a longer path (it is smoothed afterwards). With
         * this and `pathHeuristicWeightFar`, paths on the normal map came out about 4%
         * longer in total than the shortest ones, and 30% longer at worst.
         */
        pathHeuristicWeight: 1.3,
        /**
         * The same for goals farther than `pathFarDistance` units: long searches around
         * rivers and town blocks get much cheaper for a path a few percent longer.
         */
        pathHeuristicWeightFar: 2,
        /** Goals farther than this many units use `pathHeuristicWeightFar` instead of `pathHeuristicWeight`. */
        pathFarDistance: 150,
        /** Seconds a "no path from here to there" answer is remembered, so the same hopeless search is not repeated each decision. */
        unreachableMemory: 2,
        /** A goal inside a wall or a crate is moved to the nearest walkable spot within this many units. */
        goalSnapRadius: 8,
        /** Extra path cost, in units of distance, of each grid cell under a closed door (it has to be opened first). */
        doorCost: 3,
        /** Walking one unit through water counts as this many units, so paths prefer bridges and dry land. */
        waterCost: 1.6,
        /** Extra path cost, in units of distance, of each grid cell under a breakable obstacle when a path may break through. */
        breakableCost: 30,
        /** Obstacles with at most this much health (crates, barrels, fences) may be broken through; sturdier ones are walls to the path finder. */
        breakableMaxHealth: 200,
        /** A walking player that moves less than `stuckDistance` units in this many seconds is considered stuck. */
        stuckTime: 0.6,
        /** See `stuckTime`, in units. */
        stuckDistance: 1.2,
        /** Seconds spent stepping sideways to get free after a re-plan did not help. */
        sidestepTime: 0.4,
        /**
         * Recoveries without progress before the follower gives up and reports the goal
         * unreachable. Progress means getting closer to the goal along the path; a fresh
         * plan alone does not count.
         */
        maxRecoveries: 4,
        /** Seconds a follower may stand at the same door, waiting for it to be opened, before it plans around that door. */
        doorWaitTime: 2,
        /** Seconds a follower may stand at the same breakable obstacle without its health going down before it counts as stuck. */
        breakWaitTime: 3,
        /** Seconds without getting any closer to a goal that is not moving before the follower gives up on it, whatever else it tries. */
        noProgressTime: 10,
        /** A goal closer than this many units counts as reached. */
        arriveDistance: 1.5,
        /** A closed door or a breakable obstacle on the path is reported once it is closer than this many units. */
        reportDistance: 8,
        /** Whether intact windows let sight through. Bullets break them rather than pass, but perception treats glass as see-through. */
        seeThroughWindows: true
    },

    /** The village map. Its layout is fixed in the map definition; these are the numbers around it. */
    village: {
        /** Seconds after the start during which real players can still join. */
        joinWindow: 25,
        /**
         * Where players start: a random point in a band around the edge of the land. `inner` and
         * `outer` are the band's distances in from the land's edge (where the beach ends), in game
         * units. `spacing` is the distance kept from every living player when one spawns; it is
         * lowered a little at a time only if the band has no such point left.
         */
        edgeSpawn: { inner: 4, outer: 44, spacing: 50 },
        /** Radius of the gas circle before the first stage, as a fraction of the map's size (0.71 reaches the corners). */
        gasStartRadius: 0.76,
        /**
         * The gas, one entry per stage: wait, then shrink to `radius` (a fraction of the
         * map's size, as in the default table) over `shrink` seconds, with `dps` damage
         * per second to anyone outside. The whole table is about five minutes.
         */
        gas: [
            { wait: 70, shrink: 40, radius: 0.5, dps: 1 },
            { wait: 30, shrink: 30, radius: 0.32, dps: 2 },
            { wait: 22, shrink: 24, radius: 0.2, dps: 4 },
            { wait: 16, shrink: 20, radius: 0.1, dps: 7 },
            { wait: 12, shrink: 30, radius: 0, dps: 12 }
        ],
        /**
         * Where the zone finally closes: a random point in the village core with `clearance` game
         * units of open ground around it (no water, walls, roofs or blocking obstacles), tried up to
         * `attempts` times.
         */
        gasFinal: { clearance: 10, attempts: 200 },
        /**
         * Random filler placed after everything fixed, as counts of objects per match by kind of
         * area (the areas are in `VillageLand`, server/src/data/villageMap.ts):
         * - `woodTrees`: trees in each wood, scaled by the wood's own share;
         * - `outcropRocks`: rocks in each rock outcrop;
         * - `openTrees`, `rocks`, `bushes`: a thin scatter anywhere inside the tree line;
         * - `crates`, `barrels`, `superBarrels`, `boxes`: loot and cover in the village core (more
         *   crates and barrels stand at the places and along the tracks, in fixed spots).
         */
        filler: { woodTrees: 30, outcropRocks: 5, openTrees: 22, rocks: 14, bushes: 26, crates: 2, barrels: 5, superBarrels: 2, boxes: 0 },
        /** Game units between neighbouring trees of the tree line around the edge of the land. */
        treeLineStep: 17,
        /**
         * Loot containers a building outside the core keeps; the rest of its furniture stays in
         * place with nothing in it (bins, plants and boxes are emptied first). `smallStructure` is for
         * tents, huts, sheds, toilets and the hunting stand. With the wrecks this holds the map
         * to about 12 loot containers per participant.
         */
        outskirtsContainers: { building: 2, smallStructure: 1 }
    }
};

export type TuningValues = typeof DefaultTuning;

/** Paths of the values that were overridden, for the start-up log (for example `zombies.initialCount = 50`). */
export const TuningOverrides: string[] = [];
/** Overrides that were ignored, and why. */
export const TuningProblems: string[] = [];

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

function applyOverrides(target: Record<string, unknown>, overrides: unknown, path: string, source: string): void {
    if (overrides === undefined || overrides === null) return;
    if (!isPlainObject(overrides)) {
        TuningProblems.push(`${source}: ${path || "the tuning value"} must be an object`);
        return;
    }

    for (const [key, value] of Object.entries(overrides)) {
        const here = path ? `${path}.${key}` : key;
        if (!(key in target)) {
            TuningProblems.push(`${source}: unknown name ${here}`);
            continue;
        }

        const current = target[key];
        if (isPlainObject(current)) {
            applyOverrides(current, value, here, source);
        } else if (Array.isArray(current) ? !Array.isArray(value) : typeof value !== typeof current) {
            TuningProblems.push(`${source}: ${here} must be ${Array.isArray(current) ? "a list" : `a ${typeof current}`}`);
        } else {
            target[key] = value;
            TuningOverrides.push(`${here} = ${JSON.stringify(value)}`);
        }
    }
}

function build(): TuningValues {
    const values = structuredClone(DefaultTuning);

    applyOverrides(values, Config.tuning, "", "config file");

    const fromEnv = process.env.TUNING?.trim();
    if (fromEnv) {
        try {
            applyOverrides(values, JSON.parse(fromEnv) as unknown, "", "TUNING");
        } catch {
            TuningProblems.push("TUNING: not valid JSON, ignored");
        }
    }

    return values;
}

/** The values in force for this server process. Read from here, never from `DefaultTuning`. */
export const Tuning: TuningValues = build();
