import { GameConstants, Layer, ObjectCategory } from "@common/constants";
import { DefinitionType } from "@common/utils/objectDefinitions";
import { randomFloat } from "@common/utils/random";
import { Tuning } from "../data/tuning";
import { type Game } from "../game";
import { type Obstacle } from "../objects/obstacle";
import { type Player } from "../objects/player";
import { GamePlugin } from "../pluginManager";
import { type Agent, type MutablePoint } from "./agent";
import { BotAgent } from "./bot";
import { BotNames } from "./names";
import { Navigation } from "./nav/navigation";
import { removeAiPlayer, spawnBot, spawnZombie } from "./participants";
import { MapPlaces, openGround, planZombieSpots } from "./placement";
import { ZombieAgent, ZombieState } from "./zombie";

/** Bins, bags, dumpsters and potted plants: bots do not stop to break them. */
const scrapsOnly = /^(trash_can|trash_bag|dumpster|potted_plant)$/;

/*
    The controller for every zombie and bot in one game.

    It is a plugin, loaded by the game itself when the map's definition has an `ai`
    entry (see `MapDefinition.ai`). It creates zombies and bots, decides what each
    does about ten times a second, feeds the result to `player.processInputs` (the
    path a network input takes) and lets go of them when they die. It never touches
    the tick loop, physics or the network code: all of its work happens in the
    `game_tick` event, which the tick log reports as `ai`.

    Life of a game:
    - Nothing happens until the first real player (one with a socket) joins: an
      empty game costs nothing. Then the path finder is built, the first zombies
      are placed (a few per tick), and after `match.botFillDelay` bots start
      arriving, one every `match.botFillInterval`, until real players plus bots
      reach `match.targetParticipants` or the game stops taking joins.
    - Once the match is under way, zombies trickle in from the edge of the map.
    - If every real player leaves before the match starts, the bots and zombies are
      removed after `match.closeWhenEmptyAfter` seconds and the game is as new; the
      next real player gets a fresh fill. (A started match with no real player
      left is closed by the game itself.)

    Scheduling: each agent decides `ai.decisionsPerSecond` times a second when a
    real player is within `ai.farFromHumans`, otherwise `ai.slowDecisionsPerSecond`.
    Decision times are staggered, so each tick handles a slice of the agents. Path
    searches are metered by the path finder (`ai.pathsPerTick`).

    Perception is done here, not with the engine's visibility (socketless players
    do not keep it): squared distances over the living players first, line of
    sight only for those already in range.
*/

const registry = new WeakMap<Game, AiPlugin>();

/** Running totals of the controller's own work, for tests and logs. */
export interface AiStats {
    decisions: number
    /** Milliseconds spent in `game_tick`, in all. */
    time: number
    ticks: number
    worstTick: number
    /** Exceptions caught inside the controller; each one cost a single agent a single decision, or one tick's population work. */
    errors: number
}

export class AiPlugin extends GamePlugin {
    /** The controller of a game, if it has one. */
    static of(game: Game): AiPlugin | undefined {
        return registry.get(game);
    }

    /** Whether this game fills itself with bots and zombies (its map asks for it), or only drives agents handed to it. */
    get populate(): { readonly zombies: boolean, readonly bots: boolean } {
        const ai = this.game.map.mapDef.ai;
        return { zombies: ai?.zombies ?? false, bots: ai?.bots ?? false };
    }

    private _nav?: Navigation;
    private _places?: MapPlaces;

    readonly zombies = new Map<Player, ZombieAgent>();
    readonly bots = new Map<Player, BotAgent>();
    /** Every agent, in a stable order for the scheduler. */
    private readonly _agents: Agent[] = [];

    /** Real players' positions this tick (living ones, and whoever a dead one is watching). */
    private readonly _humans: MutablePoint[] = [];
    private _humanCount = 0;

    /** Shots fired since the last tick. */
    private readonly _shots: Array<{ x: number, y: number, layer: Layer, shooter: Player }> = [];
    private _shotCount = 0;

    // population
    private _active = false;
    private readonly _zombieQueue: MutablePoint[] = [];
    private _fillFrom = 0;
    private _nextFill = 0;
    private _botsAdded = 0;
    private readonly _usedNames = new Set<string>();
    private _nextTrickle = 0;
    private _emptySince?: number;
    private _clearing = false;

    readonly stats: AiStats = { decisions: 0, time: 0, ticks: 0, worstTick: 0, errors: 0 };

    /** Points handed to the line of sight check, filled in place. */
    private readonly _seeA: MutablePoint = { x: 0, y: 0, layer: Layer.Ground };
    private readonly _seeB: MutablePoint = { x: 0, y: 0, layer: Layer.Ground };

    constructor(game: Game) {
        super(game);
        registry.set(game, this);
    }

    /**
     * The path finder; built on first use (about 25 MB for the village), dropped when the
     * game is reset. This plugin keeps its grid up to date (see the obstacle events below).
     */
    get navigation(): Navigation {
        return this._nav ??= new Navigation(this.game, { subscribe: false });
    }

    get places(): MapPlaces {
        return this._places ??= new MapPlaces(this.game);
    }

    private _containers?: Obstacle[];
    /**
     * Obstacles worth breaking for their loot: not explosive, not too sturdy, with something
     * inside, and not a bin, a bag, a dumpster or a potted plant, which hold scraps at most.
     */
    get containers(): readonly Obstacle[] {
        return this._containers ??= [...this.game.grid.pool.getCategory(ObjectCategory.Obstacle)].filter(o => {
            const def = o.definition;
            return def.hasLoot === true && def.explosion === undefined && def.indestructible !== true && !o.isDoor
                && o.loot.length > 0 && o.maxHealth <= Tuning.bots.containerMaxHealth && !scrapsOnly.test(def.idString);
        });
    }

    get started(): boolean {
        return this.game.startedTime !== Number.MAX_VALUE;
    }

    protected override initListeners(): void {
        this.on("player_did_join", ({ player }) => {
            if (player.socket === undefined) return;
            this._onRealPlayer();
        });

        // Every gunshot (melee swings and grenades emit this too)
        this.on("inv_item_use", item => {
            if (!item.isGun) return;
            const owner = item.owner;
            if (owner.isZombie) return;
            const shots = this._shots;
            const shot = shots[this._shotCount] ??= { x: 0, y: 0, layer: Layer.Ground, shooter: owner };
            shot.x = owner.position.x;
            shot.y = owner.position.y;
            shot.layer = owner.layer;
            shot.shooter = owner;
            this._shotCount++;
        });

        this.on("player_did_piercing_damaged", ({ player, source, weaponUsed }) => {
            if (player.socket !== undefined || player.isZombie) return;
            const bot = this.bots.get(player);
            if (bot !== undefined && typeof source === "object" && source !== null && "isPlayer" in source && source.isPlayer) {
                // A melee weapon (bots only ever have fists): see `BotAgent.hitBy`
                const byFists = weaponUsed !== undefined && "definition" in weaponUsed && weaponUsed.definition.defType === DefinitionType.Melee;
                bot.hitBy(source as Player, this.game.now, byFists);
            }
        });

        this.on("player_did_die", ({ player }) => this._drop(player));
        this.on("player_disconnect", player => this._drop(player));

        // Keep the path finder's grid in step with doors, crates and walls
        this.on("obstacle_did_destroy", ({ obstacle }) => this._nav?.obstacleChanged(obstacle));
        this.on("obstacle_did_damage", ({ obstacle }) => this._nav?.obstacleChanged(obstacle));
        this.on("obstacle_did_interact", ({ obstacle }) => this._nav?.obstacleChanged(obstacle));
        this.on("obstacle_did_generate", obstacle => this._nav?.obstacleChanged(obstacle));

        this.on("game_tick", () => this._tick());
    }

    // ------------------------------------------------------------------ agents

    /** Starts driving a zombie created elsewhere; it idles around `anchor` (default: where it stands). */
    adoptZombie(player: Player, anchor?: MutablePoint): ZombieAgent {
        const agent = new ZombieAgent(this, player, anchor ?? { x: player.position.x, y: player.position.y, layer: player.layer });
        agent.nextDecision = this.game.now + Math.random() * 1000 / Tuning.ai.decisionsPerSecond;
        this.zombies.set(player, agent);
        this._agents.push(agent);
        return agent;
    }

    /** Starts driving a bot created elsewhere. */
    adoptBot(player: Player): BotAgent {
        const agent = new BotAgent(this, player);
        agent.nextDecision = this.game.now + Math.random() * 1000 / Tuning.ai.decisionsPerSecond;
        this.bots.set(player, agent);
        this._agents.push(agent);
        return agent;
    }

    /** Loot containers a bot is heading for or breaking, and that bot. */
    private readonly _claims = new Map<Obstacle, BotAgent>();

    /** How many containers are claimed; for tests. */
    get claimCount(): number { return this._claims.size; }

    claimContainer(o: Obstacle, bot: BotAgent): void {
        this._claims.set(o, bot);
    }

    releaseContainer(o: Obstacle, bot: BotAgent): void {
        if (this._claims.get(o) === bot) this._claims.delete(o);
    }

    /** Whether another living bot has claimed this container. */
    claimedByOther(o: Obstacle, bot: BotAgent): boolean {
        const owner = this._claims.get(o);
        if (owner === undefined || owner === bot) return false;
        if (owner.player.dead || owner.player.disconnected) {
            this._claims.delete(o);
            return false;
        }
        return true;
    }

    agentOf(player: Player): Agent | undefined {
        return this.zombies.get(player) ?? this.bots.get(player);
    }

    private _drop(player: Player): void {
        const agent = this.zombies.get(player) ?? this.bots.get(player);
        if (agent === undefined) return;
        this.zombies.delete(player);
        this.bots.delete(player);
        const i = this._agents.indexOf(agent);
        if (i !== -1) {
            // order does not matter to the scheduler
            this._agents[i] = this._agents[this._agents.length - 1];
            this._agents.pop();
        }
        agent.dispose();
    }

    // ------------------------------------------------------------------ perception

    /** Squared distance from a point to the nearest real player this tick (Infinity when there is none). */
    distanceToHumansSq(x: number, y: number): number {
        let best = Infinity;
        for (let i = 0; i < this._humanCount; i++) {
            const h = this._humans[i];
            const d = (h.x - x) ** 2 + (h.y - y) ** 2;
            if (d < best) best = d;
        }
        return best;
    }

    /** Whether `b` is in `a`'s line of sight (walls, closed doors and the ground between layers block it). */
    canSee(a: Player, b: Player): boolean {
        const pa = this._seeA;
        const pb = this._seeB;
        pa.x = a.position.x;
        pa.y = a.position.y;
        pa.layer = a.layer;
        pb.x = b.position.x;
        pb.y = b.position.y;
        pb.layer = b.layer;
        return this.navigation.hasLineOfSight(pa, pb);
    }

    /**
     * The nearest participant (a real player or a bot, never a zombie) within `range` that
     * `viewer` can see. `current` is kept unless another visible one is closer than `ratio`
     * times its distance. `notice`, when given, can rule out a candidate before its line of
     * sight is checked (it gets the squared distance). Bots farther than `botRange` are not
     * candidates at all, except `exempt` (so a crowd of far bots cannot use up the checks before
     * a real player is reached). At most `ai.sightChecks` line of sight checks are made besides
     * the one for `current`.
     */
    nearestVisibleParticipant(
        viewer: Player,
        range: number,
        current?: Player,
        ratio = 1,
        notice?: (other: Player, distanceSq: number) => boolean,
        botRange = range,
        exempt?: Player
    ): Player | undefined {
        const vx = viewer.position.x;
        const vy = viewer.position.y;
        const range2 = range * range;
        const botRange2 = botRange * botRange;
        let currentD = Infinity;
        if (current !== undefined && !current.dead && !current.disconnected) {
            const d = (current.position.x - vx) ** 2 + (current.position.y - vy) ** 2;
            if (d <= range2 && (notice === undefined || notice(current, d)) && this.canSee(viewer, current)) currentD = d;
        }
        // Closest first: try candidates in order of distance, one line of sight check each
        const best: Player | undefined = currentD < Infinity ? current : undefined;
        const bound = currentD < Infinity ? currentD * ratio * ratio : range2;
        let floor = -1;
        let checks = Tuning.ai.sightChecks;
        // Ruled out without a sight check: cheaper, but still bounded
        let skips = checks * 2;
        while (checks > 0) {
            let next: Player | undefined;
            let nextD = bound;
            for (const p of this.game.livingPlayers) {
                if (p === viewer || p === current || p.isZombie || p.dead) continue;
                const d = (p.position.x - vx) ** 2 + (p.position.y - vy) ** 2;
                if (d > botRange2 && p.isBot && p !== exempt) continue;
                if (d > floor && d < nextD) {
                    nextD = d;
                    next = p;
                }
            }
            if (next === undefined) return best;
            floor = nextD;
            if (notice !== undefined && !notice(next, nextD)) {
                if (--skips <= 0) return best;
                continue;
            }
            checks--;
            if (this.canSee(viewer, next)) return next;
        }
        return best;
    }

    /**
     * A walkable point inside the next safe zone, within `fraction` of its radius from its
     * centre, on the ground; undefined if none was found in a few tries.
     */
    pointInZone(fraction: number): MutablePoint | undefined {
        const gas = this.game.gas;
        const nav = this.navigation;
        const r = gas.newRadius * fraction;
        for (let i = 0; i < 8; i++) {
            const a = Math.random() * Math.PI * 2;
            const d = Math.sqrt(Math.random()) * r;
            const p = nav.nearestWalkable({ x: gas.newPosition.x + Math.cos(a) * d, y: gas.newPosition.y + Math.sin(a) * d, layer: Layer.Ground }, 4);
            if (p !== undefined && openGround(nav, p.x, p.y, p.layer)) return { x: p.x, y: p.y, layer: p.layer };
        }
        return undefined;
    }

    // ------------------------------------------------------------------ the tick

    private _tick(): void {
        const start = performance.now();
        const game = this.game;
        const now = game.now;

        // A mistake in here must not end the match: the game schedules its next tick only
        // after this event returns, and an uncaught exception takes the game down
        try {
            this._updateHumans();
            this._population(now);
        } catch (error) {
            this._fault(error, "population");
        }

        if (this._agents.length > 0) {
            try {
                this._hearShots(now);
            } catch (error) {
                this._fault(error, "hearing");
            }
            this._think(now);
        }
        this._shotCount = 0;

        const spent = performance.now() - start;
        const stats = this.stats;
        stats.time += spent;
        stats.ticks++;
        if (spent > stats.worstTick) stats.worstTick = spent;
    }

    private _updateHumans(): void {
        let n = 0;
        const humans = this._humans;
        for (const p of this.game.connectedPlayers) {
            if (p.socket === undefined) continue;
            const seen = p.dead ? p.spectating : p;
            if (seen === undefined) continue;
            const h = humans[n] ??= { x: 0, y: 0, layer: Layer.Ground };
            h.x = seen.position.x;
            h.y = seen.position.y;
            h.layer = seen.layer;
            n++;
        }
        this._humanCount = n;
    }

    private _think(now: number): void {
        const fast = 1000 / Tuning.ai.decisionsPerSecond;
        const slow = 1000 / Tuning.ai.slowDecisionsPerSecond;
        const far2 = Tuning.ai.farFromHumans ** 2;
        for (const agent of this._agents) {
            if (now < agent.nextDecision) continue;
            const p = agent.player;
            if (p.dead || p.disconnected) continue;
            const near = this.distanceToHumansSq(p.position.x, p.position.y) <= far2;
            // Keep the stagger: step from the planned time, unless it fell far behind
            const interval = near ? fast : slow;
            agent.nextDecision = Math.max(agent.nextDecision + interval, now + interval * 0.5);
            try {
                agent.decide(now);
            } catch (error) {
                // That agent stands still until its next decision; the others carry on
                this._fault(error, p.isZombie ? "a zombie's decision" : "a bot's decision");
                try {
                    agent.standStill();
                } catch { /* nothing more to do for it this time */ }
            }
            this.stats.decisions++;
        }
    }

    /** Counts an exception caught in the controller; logs the first in full, then one line per hundred. */
    private _fault(error: unknown, where: string): void {
        const n = ++this.stats.errors;
        if (n === 1) {
            this.game.error(`AI controller: an exception in ${where} was caught; the match goes on.`, error instanceof Error ? error.stack ?? error.message : error);
        } else if (n % 100 === 0) {
            this.game.error(`AI controller: ${n} exceptions caught so far (the latest in ${where}: ${error instanceof Error ? error.message : String(error)})`);
        }
    }

    /** Gunshots pull in idle and investigating zombies within earshot. */
    private _hearShots(now: number): void {
        const n = this._shotCount;
        if (n === 0 || this.zombies.size === 0) return;
        const range2 = Tuning.zombies.noiseRange ** 2;
        const acrossBunker = Tuning.zombies.noiseReachesBunker;
        for (let s = 0; s < n; s++) {
            const shot = this._shots[s];
            // Several shots from one shooter in a tick count once
            let repeat = false;
            for (let k = s + 1; k < n; k++) if (this._shots[k].shooter === shot.shooter) { repeat = true; break; }
            if (repeat) continue;
            // Everything under the ground (the bunker and its stairs) is "below"
            const below = shot.layer < Layer.Ground;
            for (const zombie of this.zombies.values()) {
                if (zombie.state !== ZombieState.Idle && zombie.state !== ZombieState.Investigate) continue;
                const z = zombie.player;
                if (!acrossBunker && (z.layer < Layer.Ground) !== below) continue;
                if ((z.position.x - shot.x) ** 2 + (z.position.y - shot.y) ** 2 > range2) continue;
                zombie.hear(shot.x, shot.y, shot.layer, now);
            }
        }
    }

    // ------------------------------------------------------------------ population

    private _onRealPlayer(): void {
        if (this._clearing) return;
        this._emptySince = undefined;
        if (this._active) return;
        this._active = true;
        const now = this.game.now;

        if (this.populate.zombies) {
            const avoid: MutablePoint[] = [];
            for (let i = 0; i < this._humanCount; i++) avoid.push({ ...this._humans[i] });
            for (const p of this.game.livingPlayers) avoid.push({ x: p.position.x, y: p.position.y, layer: p.layer });
            const spots = planZombieSpots(this.places, this.navigation, Tuning.zombies.initialCount, avoid);
            this._zombieQueue.push(...spots);
        }
        if (this.populate.bots) {
            this._fillFrom = now + Tuning.match.botFillDelay * 1000;
            this._nextFill = this._fillFrom;
            this._botsAdded = 0;
        }
        this._nextTrickle = 0;
    }

    private _population(now: number): void {
        const game = this.game;
        if (!this._active) return;

        // A lobby every real player left before the start: empty it after a while
        if (!this.started && game.realPlayerCount === 0) {
            this._emptySince ??= now;
            if (now - this._emptySince >= Tuning.match.closeWhenEmptyAfter * 1000) this._clearing = true;
        } else {
            this._emptySince = undefined;
        }
        if (this._clearing) {
            this._clearLobby();
            return;
        }
        if (game.over) return;

        let spawns = Tuning.ai.spawnsPerTick;

        // The first zombies, a few per tick
        while (spawns > 0 && this._zombieQueue.length > 0) {
            const spot = this._zombieQueue.shift() as MutablePoint;
            if (game.livingZombies.size >= Tuning.zombies.maxAlive) {
                this._zombieQueue.length = 0;
                break;
            }
            const zombie = spawnZombie(game, { position: spot, layer: spot.layer });
            if (zombie !== undefined) this.adoptZombie(zombie, spot);
            spawns--;
        }

        // Bots, one at a time, until the match is full or closed to joins (and only while
        // a real player is there to play with them)
        if (this.populate.bots && game.allowJoin && game.realPlayerCount > 0 && now >= this._nextFill && spawns > 0) {
            // Set first: a spawn that throws is then retried at the next interval, not every tick
            this._nextFill = now + Tuning.match.botFillInterval * 1000;
            if (game.realPlayerCount + this._botsAdded < Tuning.match.targetParticipants) {
                const bot = spawnBot(game, this._botName());
                // A bot the game refused does not count: the next try fills its place
                if (bot !== undefined) {
                    this._botsAdded++;
                    this.adoptBot(bot);
                }
                spawns--;
            }
        }

        // Zombies walking in from the edge once the match is under way
        const T = Tuning.zombies.trickle;
        if (this.populate.zombies && this.started && spawns > 0) {
            if (this._nextTrickle === 0) this._nextTrickle = game.startedTime + T.startAfter * 1000;
            if (now >= this._nextTrickle) {
                this._nextTrickle = now + T.interval * 1000;
                for (let i = 0; i < T.perWave && game.livingZombies.size < Tuning.zombies.maxAlive; i++) {
                    const from = this._edgeSpot();
                    if (from === undefined) break;
                    const zombie = spawnZombie(game, { position: from, layer: from.layer });
                    if (zombie === undefined) break;
                    const agent = this.adoptZombie(zombie);
                    const to = this.pointInZone(0.6);
                    if (to !== undefined) agent.travelTo(to, now);
                }
            }
        }
    }

    private _botName(): string {
        const free = BotNames.filter(name => !this._usedNames.has(name));
        let name = free.length > 0 ? free[Math.floor(Math.random() * free.length)] : undefined;
        if (name === undefined) {
            let i = 2;
            const base = BotNames[Math.floor(Math.random() * BotNames.length)].slice(0, GameConstants.player.nameMaxLength - 3);
            while (this._usedNames.has(name = `${base} ${i}`)) i++;
        }
        this._usedNames.add(name);
        return name;
    }

    /** A point near the edge of the land, far from and out of sight of every real player. */
    private _edgeSpot(): MutablePoint | undefined {
        const { width, height } = this.game.map;
        const nav = this.navigation;
        const band = this.places.edgeBand;
        const min2 = Tuning.zombies.trickle.minDistance ** 2;
        for (let i = 0; i < 20; i++) {
            const depth = randomFloat(band - 30, band);
            const along = Math.random();
            let x: number;
            let y: number;
            switch (Math.floor(Math.random() * 4)) {
                case 0: x = depth; y = along * height; break;
                case 1: x = width - depth; y = along * height; break;
                case 2: x = along * width; y = depth; break;
                default: x = along * width; y = height - depth; break;
            }
            const p = nav.nearestWalkable({ x, y, layer: Layer.Ground }, 4);
            if (p === undefined || !openGround(nav, p.x, p.y, p.layer)) continue;
            if (this.distanceToHumansSq(p.x, p.y) < min2) continue;
            let seen = false;
            for (let h = 0; h < this._humanCount && !seen; h++) seen = nav.hasLineOfSight(this._humans[h], p);
            if (seen) continue;
            return { x: p.x, y: p.y, layer: p.layer };
        }
        return undefined;
    }

    /** Takes the bots and zombies out of a lobby that every real player left, a few per tick, then resets. */
    private _clearLobby(): void {
        this._zombieQueue.length = 0;
        let budget = Tuning.ai.removalsPerTick;
        for (const agent of [...this._agents]) {
            if (budget-- <= 0) return;
            const player = agent.player;
            this._drop(player);
            removeAiPlayer(this.game, player);
        }
        if (this._agents.length > 0) return;
        // As new: nothing left to drive, no path finder held, a fresh fill for the next real player
        this._clearing = false;
        this._active = false;
        this._emptySince = undefined;
        this._nav = undefined;
        this._places = undefined;
        this._containers = undefined;
        this._claims.clear();
        this._usedNames.clear();
        this._botsAdded = 0;
        // Someone arrived while the lobby was being emptied: they get a fresh fill
        if (this.game.realPlayerCount > 0) this._onRealPlayer();
    }
}
