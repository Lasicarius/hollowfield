import { GameConstants, Layer, MapObjectSpawnMode, ObjectCategory, TeamMode } from "@common/constants";
import { Bullets, type BulletDefinition } from "@common/definitions/bullets";
import { type ExplosionDefinition } from "@common/definitions/explosions";
import type { SingleGunNarrowing } from "@common/definitions/items/guns";
import { PerkData, PerkIds } from "@common/definitions/items/perks";
import { Scopes } from "@common/definitions/items/scopes";
import { Loots, type LootDefinition } from "@common/definitions/loots";
import { MapPings, type MapPing } from "@common/definitions/mapPings";
import { ModeDefinition, ModeName, Modes } from "@common/definitions/modes";
import { Obstacles, type ObstacleDefinition } from "@common/definitions/obstacles";
import { SyncedParticles, type SyncedParticleDefinition } from "@common/definitions/syncedParticles";
import { checkVersion, DisconnectCode, platformTag } from "@common/handshake";
import { type JoinData } from "@common/packets/joinPacket";
import { JoinedPacket } from "@common/packets/joinedPacket";
import { DamageSources } from "@common/packets/killPacket";
import { PacketDataIn, PacketType } from "@common/packets/packet";
import { PacketStream } from "@common/packets/packetStream";
import { MapIndicatorSerialization, type PingSerialization } from "@common/packets/updatePacket";
import { CircleHitbox, type Hitbox } from "@common/utils/hitbox";
import { ColorStyles, Logger, styleText } from "@common/utils/logging";
import { Angle, Geometry, Numeric, Statistics } from "@common/utils/math";
import { removeFrom, Timeout } from "@common/utils/misc";
import { DefinitionType, type ReferenceTo, type ReifiableDef } from "@common/utils/objectDefinitions";
import { pickRandomInArray, randomPointInsideCircle, randomRotation } from "@common/utils/random";
import { SuroiByteStream } from "@common/utils/suroiByteStream";
import { Vec, type Vector } from "@common/utils/vector";

import { DecalDefinition } from "@common/definitions/decals";
import { GAME_SPAWN_WINDOW } from "./data/gasStages";
import { Tuning } from "./data/tuning";
import { MapName, Maps } from "./data/maps";
import { type GameData } from "./gameManager";
import { Gas } from "./gas";
import { GunItem } from "./inventory/gunItem";
import type { MeleeItem } from "./inventory/meleeItem";
import { ThrowableItem } from "./inventory/throwableItem";
import { GameMap, MapOptions } from "./map";
import { Bullet, type DamageRecord, type ServerBulletOptions } from "./objects/bullet";
import { Decal } from "./objects/decal";
import { type Emote } from "./objects/emote";
import { Explosion } from "./objects/explosion";
import { type BaseGameObject, type GameObject } from "./objects/gameObject";
import { Loot, type ItemData } from "./objects/loot";
import { Obstacle } from "./objects/obstacle";
import { Parachute } from "./objects/parachute";
import { Player, type PlayerSocketData } from "./objects/player";
import { Projectile, ProjectileParams } from "./objects/projectile";
import { SyncedParticle } from "./objects/syncedParticle";
import { PluginManager } from "./pluginManager";
import MatchLogPlugin from "./plugins/matchLogPlugin";
import { AiPlugin } from "./ai/brain";
import { Team } from "./team";
import { Config } from "./utils/config";
import { Grid } from "./utils/grid";
import { IDAllocator } from "./utils/idAllocator";
import { Cache, getAllLoots, getSpawnableLoots, ItemRegistry } from "./utils/lootHelpers";
import { cleanUsername, modeFromMap } from "./utils/misc";
import { verifyPlayerToken, versionInfo } from "./utils/net";
import { MapIndicator } from "./objects/mapIndicator";
import { randomBytes } from "node:crypto";

/** How far from a living team-mate a player joining a team starts, in units, on maps with the edge spawn. */
const TEAM_SPAWN_MIN_DISTANCE = 6;
const TEAM_SPAWN_MAX_DISTANCE = 12;

/**
 * Most packets the game reads from one WebSocket frame. The client sends one
 * packet per frame; a frame with more than this closes the connection, so that
 * one client cannot make the game decode an unbounded amount in one go.
 */
export const maxPacketsPerFrame = 4;

/** Text a player sees when the game closes their connection for sending too much */
export const tooMuchTrafficReason = "Disconnected: your game sent more data than the server accepts.";

/** Text a player sees when the game closes their connection for sending something it cannot read */
export const unreadableReason = "Disconnected: your game sent data the server cannot read.";

/** Close reason with `DisconnectCode.TooManyFromAddress` (the page shows its own translated text) */
export const tooManyFromAddressReason = "Too many players are connected from your network. Try again when one of them has left.";

/** Close reason with `DisconnectCode.GameFull` */
export const gameFullReason = "This match is full.";

export class Game implements GameData {
    public readonly id: number;

    /**
     * Identifies this match in the match log and analytics: 12 random URL-safe
     * characters, so that it differs across matches in the same slot and across
     * server restarts. Never sent to clients.
     */
    readonly matchId = randomBytes(9).toString("base64url");

    readonly map: GameMap;
    readonly gas: Gas;
    readonly grid: Grid;
    readonly pluginManager = new PluginManager(this);

    /** The map this game was created with, including any parameters (`name:param`). */
    readonly mapName: string;
    readonly modeName: ModeName;
    readonly mode: ModeDefinition;

    readonly partialDirtyObjects = new Set<BaseGameObject>();
    readonly fullDirtyObjects = new Set<BaseGameObject>();

    lastAirdropTime = 0;

    updateObjects = false;

    /** Every living player-entity, zombies included: this set drives `Player.update`. */
    readonly livingPlayers = new Set<Player>();
    /** The zombies in `livingPlayers`. They are not participants; see `aliveCount`. */
    readonly livingZombies = new Set<Player>();
    readonly connectedPlayers = new Set<Player>();
    /** Participants that can be watched. Zombies are never added. */
    readonly spectatablePlayers: Player[] = [];

    /** True once a zombie has been in this game. Until then the zombie-kill counter is not sent. */
    hadZombies = false;

    private _realPlayerCount = 0;
    /**
     * Real players (joined with a socket) still connected to this game, playing or
     * watching. This is what `/api/serverInfo` reports as `playerCount`.
     */
    get realPlayerCount(): number { return this._realPlayerCount; }

    /** Real players that have joined this game so far, including those who left. */
    realPlayersJoined = 0;
    /** Bots that have joined this game so far, including those removed. */
    botsJoined = 0;
    /**
     * New players created this tick
     */
    readonly newPlayers: Player[] = [];
    /**
    * Players deleted this tick
    */
    readonly deletedPlayers: number[] = [];

    /**
     * Packets created this tick that will be sent to all players
     */
    readonly packets: PacketDataIn[] = [];

    readonly teamMode: TeamMode;

    readonly isTeamMode: boolean;

    readonly teams = new (class SetArray<T> extends Set<T> {
        private _valueCache?: T[];
        get valueArray(): T[] {
            return this._valueCache ??= Array.from(super.values());
        }

        add(value: T): this {
            super.add(value);
            this._valueCache = undefined;
            return this;
        }

        delete(value: T): boolean {
            const ret = super.delete(value);
            this._valueCache = undefined;
            return ret;
        }

        clear(): void {
            super.clear();
            this._valueCache = undefined;
        }

        values(): SetIterator<T> {
            const iterator = this.values();
            this._valueCache ??= Array.from(iterator);

            return iterator;
        }
    })<Team>();

    /**
     * The id for a new team: the lowest from 1 to 255 that no team of this game and no
     * player still on the map holds. 0 means "no team" on the wire (zombies), and ids are
     * sent as one byte, so ids of teams that are gone are reused rather than counting up.
     * Only a free id is returned; the caller adds the team to `teams` at once.
     */
    get nextTeamID(): number {
        const taken = new Set<number>();
        for (const team of this.teams.valueArray) taken.add(team.id);
        for (const team of this.customTeams.values()) taken.add(team.id);
        // A dead player keeps its team's id (its grenade may still be in the air)
        for (const player of this.grid.pool.getCategory(ObjectCategory.Player)) {
            if (player.teamID !== undefined) taken.add(player.teamID);
        }
        for (let id = 1; id <= 255; id++) {
            if (!taken.has(id)) return id;
        }
        // Never expected: more than 255 teams and bodies at once. Share an id with a body.
        for (let id = 1; id <= 255; id++) {
            if (!this.teams.valueArray.some(team => team.id === id)) return id;
        }
        return 255;
    }

    /**
     * Puts a player without a team into a new team of its own (a bot in a team game).
     * Call before `activatePlayer`, so the joined packet and the start count it.
     * Does nothing outside team modes or for a player that already has a team.
     */
    giveOwnTeam(player: Player): void {
        if (!this.isTeamMode || player.team !== undefined) return;
        const team = new Team(this.nextTeamID, false);
        this.teams.add(team);
        player.team = team;
        player.teamID = team.id;
        team.addPlayer(player);
    }

    /** Removes `player` from its team, and the team from the game once it is empty. */
    private _leaveTeam(player: Player): void {
        const team = player.team;
        if (team === undefined) return;
        team.removePlayer(player);
        if (!team.players.length) this.teams.delete(team);
    }

    readonly customTeams: globalThis.Map<string, Team> = new globalThis.Map<string, Team>();

    readonly explosions: Explosion[] = [];
    readonly emotes: Emote[] = [];
    readonly unlockableDoors: Obstacle[] = [];

    /**
     * All bullets that currently exist
     */
    readonly bullets = new Set<Bullet>();
    /**
     * All bullets created this tick
     */
    readonly newBullets: Bullet[] = [];

    /**
     * All airdrops
     */
    readonly airdrops: Airdrop[] = [];

    /**
     * All planes this tick
     */
    readonly planes: Array<{
        readonly position: Vector
        readonly direction: number
    }> = [];

    /**
     * All map pings this tick
     */
    readonly mapPings: PingSerialization[] = [];

    readonly mapIndicatorIDAllocator = new IDAllocator(8);
    get nextMapIndicatorID(): number {
        return this.mapIndicatorIDAllocator.takeNext();
    }

    readonly mapIndicators: MapIndicatorSerialization[] = [];

    killLeader: Player | undefined;
    killLeaderDirty = false;

    private readonly _spawnableItemTypeCache = [] as Cache;

    private _spawnableLoots: ItemRegistry | undefined;
    get spawnableLoots(): ItemRegistry {
        return this._spawnableLoots ??= getSpawnableLoots(this.modeName, this.map.mapDef, this._spawnableItemTypeCache);
    }

    private readonly _allItemsTypeCache = [] as Cache;

    private _allLoots: ItemRegistry | undefined;
    get allLoots(): ItemRegistry {
        return this._allLoots ??= getAllLoots(this._allItemsTypeCache);
    }

    private readonly _timeouts = new Set<Timeout>();

    addTimeout(callback: () => void, delay = 0): Timeout {
        const timeout = new Timeout(callback, this.now + delay);
        this._timeouts.add(timeout);
        return timeout;
    }

    /**
     * The participant whose gas hit this tick is held back, if any: see `_pickGasSpared`.
     * `Player.update` records the hit in `_heldGasHit` instead of applying it.
     */
    gasSpared: Player | undefined;

    /** The gas hit `gasSpared` would have taken this tick; settled by `_settleHeldGasHit`. */
    private _heldGasHit: number | undefined;

    /** Called by `Player.update` for `gasSpared` instead of applying its gas hit. */
    holdGasHit(amount: number): void {
        this._heldGasHit = amount;
    }

    /**
     * After every player has moved and taken its gas hit: the held hit is dropped
     * only if its player is now the one participant alive (everyone else in the gas
     * died to theirs), or in team modes if its team is the one team left. Otherwise,
     * because someone left the gas or survived the hit after all, it lands as it
     * would have, and the match ends as it would have.
     */
    private _settleHeldGasHit(): void {
        const player = this.gasSpared;
        const amount = this._heldGasHit;
        this.gasSpared = this._heldGasHit = undefined;
        if (player === undefined || amount === undefined || player.dead) return;
        if (this.livingTeamCount <= 1 && this.livingPlayers.has(player)) return;
        player.piercingDamage({ amount, source: DamageSources.Gas });
    }

    /** The participants a match named its winners; nothing hurts them until the game stops. */
    private readonly _winners = new Set<Player>();

    /** Whether `player` has won this match: from then on it takes no damage. */
    hasWon(player: Player): boolean {
        return this._winners.has(player);
    }

    /**
     * Whether a match must still name a winner: the same conditions the win
     * check in `tick` waits for (started, not over, past its first 5 seconds).
     */
    private get _mustNameWinner(): boolean {
        return this._started
            && !this.over
            && (Config.minTeamsToStart ?? 2) > 1
            && this.now - this.startedTime > 5000;
    }

    /**
     * When this tick's gas hit would kill every participant alive, all of them in
     * the gas, the one with the most health (ties: more kills, then the one who
     * joined first) has its hit held back, so the win check names it the winner.
     * This is decided before anyone moves; `_settleHeldGasHit` lands the hit after
     * all if not everyone else died.
     *
     * In team modes the same holds for teams: it is enough that every standing
     * player's hit is lethal, since a team whose standing players all fall is
     * wiped (a hit that would down a player leaves it with no standing team-mate
     * by then). Downed players are never the one spared.
     */
    private _pickGasSpared(): Player | undefined {
        if (!this._mustNameWinner || this.livingTeamCount < 2) return undefined;

        let spared: Player | undefined;
        for (const player of this.livingPlayers) {
            if (player.isZombie) continue;
            const amount = player.gasDamageThisTick();
            if (player.invulnerable) return undefined;
            // Nobody is downed outside team modes
            if (player.downed) continue;
            if (amount < player.health + player.shield) return undefined;
            if (
                spared === undefined
                || player.health > spared.health
                || (player.health === spared.health && (
                    player.kills > spared.kills
                    || (player.kills === spared.kills && (
                        player.joinTime < spared.joinTime
                        || (player.joinTime === spared.joinTime && player.id < spared.id)
                    ))
                ))
            ) spared = player;
        }
        return spared;
    }

    /**
     * Whether `player`'s death, about to happen, is called off because it would
     * leave the match with no participant alive (in team modes: no team alive):
     * the player keeps 1 health and the win check names it the winner. Never for a
     * zombie, a player who has left or is being removed, a downed player (its
     * bleed-out or finishing blow), before the match has started or after it is over.
     */
    sparesLastParticipant(player: Player, source: unknown): boolean {
        return !player.isZombie
            && !player.disconnected
            && !player.downed
            && source !== DamageSources.Disconnect
            && this._mustNameWinner
            && this.livingPlayers.has(player)
            && (this.isTeamMode ? !this._anyTeamOutlives(player) : this.aliveCount <= 1);
    }

    /**
     * Whether a team would still be alive after `player` died: another team with a
     * participant alive, or a standing team-mate (downed team-mates die with the
     * last standing one).
     */
    private _anyTeamOutlives(player: Player): boolean {
        const team = player.team;
        for (const other of this.livingPlayers) {
            if (other === player || other.isZombie) continue;
            if (team === undefined || other.team !== team) return true;
            if (!other.downed && !other.disconnected) return true;
        }
        return false;
    }

    private _started = false;
    private _stopped = false;
    /** When the started match last had no real player connected; undefined while it has one. */
    private _emptySince?: number;

    startedTime = Number.MAX_VALUE; // Default of Number.MAX_VALUE makes it so games that haven't started yet are joined first
    allowJoin = false;
    over = false;

    /**
     * Participants alive: real players and bots. Zombies are in `livingPlayers` so
     * that they are updated, but never count here, so this one number keeps them
     * out of players alive, the start and win conditions, placement and `findGame`'s
     * capacity check.
     */
    get aliveCount(): number {
        return this.livingPlayers.size - this.livingZombies.size;
    }

    /**
     * Real players whose socket was accepted but whose join has not been handled
     * yet. Their places are taken already, so neither another player nor a bot
     * can fill them meanwhile.
     */
    joinsInFlight = 0;

    /**
     * Places promised to party members who have not connected yet (party keys the
     * lobby issued and nobody has used), set by the game process.
     */
    get reservedPlaces(): number { return this._reservedPlaces; }
    set reservedPlaces(places: number) {
        if (places === this._reservedPlaces) return;
        this._reservedPlaces = places;
        this._reportReserved();
    }

    private _reservedPlaces = 0;

    /** Sockets accepted with a place since the game was built (see `GameData.accepted`) */
    private _accepted = 0;

    /** Tells the main server how many places are held besides the participants alive */
    private _reportReserved(): void {
        this.updateGameData({ reserved: this.joinsInFlight + this._reservedPlaces, accepted: this._accepted });
    }

    /** Participants alive, joins in flight and promised places: what counts against `maxPlayersPerGame`. */
    get placesTaken(): number {
        return this.aliveCount + this.joinsInFlight + this.reservedPlaces;
    }

    /** Whether one more participant fits in this match: never more than `maxPlayersPerGame`. */
    get hasRoom(): boolean {
        const max = Config.maxPlayersPerGame;
        return max === undefined || !(max > 0) || this.placesTaken < max;
    }

    /** Counts a newly accepted socket as a join in flight (see `joinsInFlight`). */
    holdJoin(data: PlayerSocketData): void {
        if (data.inFlightIn !== undefined) return;
        data.inFlightIn = this;
        this.joinsInFlight++;
        this._accepted++;
        this._reportReserved();
    }

    /** Ends what `holdJoin` started: the join was handled, or the socket closed first. */
    releaseJoin(data: PlayerSocketData): void {
        if (data.inFlightIn !== this) return;
        data.inFlightIn = undefined;
        this.joinsInFlight = Math.max(0, this.joinsInFlight - 1);
        this._reportReserved();
    }

    /**
     * Teams with a participant alive (downed players count as alive). Outside team
     * modes every participant is its own team, so this is `aliveCount`; in team modes
     * a participant without a team counts on its own.
     */
    get livingTeamCount(): number {
        if (!this.isTeamMode) return this.aliveCount;
        const teams = new Set<Team | Player>();
        for (const player of this.livingPlayers) {
            if (player.isZombie) continue;
            teams.add(player.team ?? player);
        }
        return teams.size;
    }

    /**
     * Whether the match may start (or keep its start timer): enough participants,
     * and at least one of them a real player, so bots alone never start a match.
     */
    get canStart(): boolean {
        if ((this.isTeamMode ? this.teams.size : this.aliveCount) < (Config.minTeamsToStart ?? 2)) return false;
        return this.hasLivingRealPlayer;
    }

    /** Whether at least one real player (joined with a socket) is alive. */
    get hasLivingRealPlayer(): boolean {
        for (const player of this.livingPlayers) {
            if (player.socket !== undefined) return true;
        }
        return false;
    }

    aliveCountDirty = false;

    spawnWindow: number;

    /**
     * The value of `Date.now()`, as of the start of the tick.
     */
    private _now = Date.now();
    get now(): number { return this._now; }

    startTimeout?: Timeout;

    private readonly _start = this._now;
    get start(): number { return this._start; }

    private readonly idealDt = 1000 / (Config.tps ?? GameConstants.tps);

    /**
     * Game Tick delta time
     */
    private _dt = this.idealDt;
    get dt(): number { return this._dt; }

    private readonly _tickTimes: number[] = [];
    /** Time spent in `game_tick` plugin handlers, one entry per tick, matching `_tickTimes` */
    private readonly _pluginTimes: number[] = [];
    /** Tick-line windows in a row with no real player and no tick over budget */
    private _quietWindows = 0;

    /**
     * Sends to players' sockets that were queued because the client reads slower
     * than it is sent (backpressure) or dropped: since the last tick line, and
     * over the whole match.
     */
    private readonly _sends = { queued: 0, dropped: 0, matchQueued: 0, matchDropped: 0 };

    /** Counts the result of one socket send (see LinkStats.noteSend in utils/linkStats.ts). */
    noteSend(result: number): void {
        if (result === -1) {
            this._sends.queued++;
            this._sends.matchQueued++;
        } else if (result === 0) {
            this._sends.dropped++;
            this._sends.matchDropped++;
        }
    }

    /** The match's send counts for the log line written when it ends */
    private _endedLine(): string {
        return `Ended (sends over the match: ${this._sends.matchQueued} queued, ${this._sends.matchDropped} dropped)`;
    }

    private readonly _idAllocator = new IDAllocator(16);

    /**
     * **Warning**: This is a getter _with side effects_! Make
     * sure to either use the id returned by this getter or
     * to return it.
     */
    get nextObjectID(): number {
        return this._idAllocator.takeNext();
    }

    constructor(id: number, teamMode: TeamMode, map: string, mapOptions: MapOptions = {}) {
        this.id = id;
        this.teamMode = teamMode;
        this.isTeamMode = this.teamMode > TeamMode.Solo;
        this.updateGameData({
            aliveCount: 0,
            realPlayerCount: 0,
            allowJoin: false,
            over: false,
            startedTime: Number.MAX_VALUE // Makes it so games that haven't started yet are joined first
        });

        this.mapName = map;
        this.mode = Modes[this.modeName = modeFromMap(map)];

        this.spawnWindow = mapOptions.gameSpawnWindow ?? GAME_SPAWN_WINDOW;

        void this.pluginManager.loadPlugins();
        // Always on: records every player's result against their anonymous id
        this.pluginManager.loadPlugin(MatchLogPlugin);

        const { width, height } = Maps[map.split(":")[0] as MapName];
        this.grid = new Grid(this, width, height);
        this.map = new GameMap(this, map, mapOptions);
        this.gas = new Gas(this);

        // Zombies and bots, for maps that ask for them. Loaded here, synchronously, so it
        // sees the first player join.
        if (this.map.mapDef.ai !== undefined) this.pluginManager.loadPlugin(AiPlugin);

        this.pluginManager.emit("game_created", this);
        this.log(`Created in ${Date.now() - this._start} ms (match ${this.matchId})`);

        // Start the tick loop
        this.tick();
    }

    log(...message: unknown[]): void {
        Logger.log(styleText(`[Game ${this.id}]`, ColorStyles.foreground.green.normal), ...message);
    }

    warn(...message: unknown[]): void {
        Logger.problem(styleText(`[Game ${this.id}] [WARNING]`, ColorStyles.foreground.yellow.normal), ...message);
    }

    error(...message: unknown[]): void {
        Logger.problem(styleText(`[Game ${this.id}] [ERROR]`, ColorStyles.foreground.red.normal), ...message);
    }

    onMessage(player: Player | undefined, message: ArrayBuffer): void {
        if (!player || player.disconnected) return;

        const packetStream = new PacketStream(new SuroiByteStream(message));
        for (let count = 1; ; count++) {
            let packet: ReturnType<typeof packetStream.deserialize>;
            try {
                packet = packetStream.deserialize();
            } catch (e) {
                // Not a packet this server knows: an outdated or a hostile client.
                // One short line, not a stack trace for every such frame.
                this.warn(`"${player.name}" sent a frame the game cannot read (${e instanceof Error ? e.name : typeof e}); closing the connection`);
                player.disconnect(unreadableReason, DisconnectCode.TooMuchTraffic);
                return;
            }
            if (packet === undefined) break;

            if (count > maxPacketsPerFrame) {
                this.warn(`"${player.name}" sent more than ${maxPacketsPerFrame} packets in one frame; closing the connection`);
                player.disconnect(tooMuchTrafficReason, DisconnectCode.TooMuchTraffic);
                return;
            }

            switch (packet.type) {
                case PacketType.Join:
                    this.activatePlayer(player, packet);
                    break;
                case PacketType.Input:
                    // Ignore input packets from players that haven't finished joining, dead players, or if the game is over
                    if (!player.joined || player.dead || this.over) break;
                    player.processInputs(packet);
                    break;
                case PacketType.Spectate:
                    player.spectate(packet);
                    break;
                case PacketType.Debug:
                    if (process.env.NODE_ENV === "development") {
                        player.processDebugPacket(packet);
                    }
                    break;
            }
        }
    }

    tick(): void {
        const now = Date.now();
        const tickStart = performance.now();
        this._dt = now - this._now;
        this._now = now;

        // execute timeouts
        for (const timeout of this._timeouts) {
            if (timeout.killed) {
                this._timeouts.delete(timeout);
                continue;
            }

            if (this.now > timeout.end) {
                timeout.callback();
                this._timeouts.delete(timeout);
            }
        }

        if (this.mode.summonAirdropsInterval !== undefined && (this.now - this.lastAirdropTime) >= this.mode.summonAirdropsInterval) {
            this.summonAirdrop(
                this.map.getRandomPosition(
                    new CircleHitbox(15),
                    {
                        maxAttempts: 500,
                        spawnMode: MapObjectSpawnMode.GrassAndSand,
                        collides: position => Geometry.distanceSquared(position, this.gas.currentPosition) >= this.gas.newRadius ** 2
                    }
                ) ?? this.gas.newPosition
            );
            this.lastAirdropTime = this.now;
        }

        for (const loot of this.grid.pool.getCategory(ObjectCategory.Loot)) {
            loot.update();
        }

        for (const parachute of this.grid.pool.getCategory(ObjectCategory.Parachute)) {
            parachute.update();
        }

        for (const projectile of this.grid.pool.getCategory(ObjectCategory.Projectile)) {
            projectile.update();
        }

        for (const syncedParticle of this.grid.pool.getCategory(ObjectCategory.SyncedParticle)) {
            syncedParticle.update();
        }

        // Update bullets
        let records: DamageRecord[] = [];
        for (const bullet of this.bullets) {
            records = records.concat(bullet.update());

            if (bullet.dead) {
                if (!bullet.reflected) {
                    const { onHitExplosion } = bullet.definition;
                    if (onHitExplosion) {
                        this.addExplosion(
                            onHitExplosion,
                            bullet.position,
                            bullet.shooter,
                            bullet.layer,
                            bullet.sourceGun instanceof GunItem ? bullet.sourceGun : undefined
                        );
                    }
                }
                this.bullets.delete(bullet);
            }
        }

        /*
            Do the damage after updating all bullets
            This is to make sure bullets hitting the same object on the same tick will all die so
            they don't de-sync with the client

            Example: a shotgun insta-killing a crate—on the client all bullets will hit the crate,
            while on the server, the usual approach of dealing damage on-update would cause some
            bullets to pass through unhindered since the crate would have been destroyed by the
            first pellets.
        */
        for (const { object, damage, source, weapon, position } of records) {
            object.damage({
                amount: damage,
                source,
                weaponUsed: weapon,
                position: position
            });

            const { onHitProjectile, enemySpeedMultiplier, removePerk } = weapon.definition.ballistics;

            if (
                onHitProjectile
                && !(
                    "definition" in object
                    && (object.definition.noCollisions || object.definition.noBulletCollision)
                )
            ) {
                const proj = this.addProjectile({
                    owner: source,
                    position,
                    definition: onHitProjectile,
                    height: 0,
                    velocity: Vec(0, 0),
                    layer: object.layer,
                    rotation: randomRotation()
                });

                if (object.isPlayer) {
                    (object.stuckProjectiles ??= new Map()).set(proj, Angle.betweenPoints(position, object.position) - object.rotation);
                }
            }

            if (
                enemySpeedMultiplier
                && object.isPlayer
                && source.isPlayer
                && (!this.isTeamMode || object.teamID !== source.teamID || object.id === source.id)
            ) {
                object.effectSpeedMultiplier = enemySpeedMultiplier.multiplier;
                object.effectSpeedTimeout?.kill();
                object.effectSpeedTimeout = this.addTimeout(() => object.effectSpeedMultiplier = 1, enemySpeedMultiplier.duration);
            }

            if (object.isPlayer && removePerk) {
                object.removePerk(removePerk);
                if (removePerk === PerkIds.Infected) { // evil
                    const immunity = PerkData[PerkIds.Immunity];
                    object.addPerk(immunity);
                    object.immunityTimeout?.kill();
                    object.immunityTimeout = this.addTimeout(() => object.removePerk(immunity), immunity.duration);
                    object.setDirty();
                }
            }

            if (object.isPlayer && source.isPlayer && source.hasPerk(PerkIds.HollowPoints)) {
                (source.recentlyHitPlayers ??= new Map<Player, number>())
                    .set(object, this.now);

                if (source.highlightedIndicators?.get(object) === undefined && source.id !== object.id) {
                    (source.highlightedIndicators ??= new Map<Player, MapIndicator>())
                        .set(object, new MapIndicator(this, "player_indicator", object.position));
                }
            }
        }

        // Handle explosions
        for (const explosion of this.explosions) {
            explosion.explode();
        }

        // Update gas
        this.gas.tick();
        this.gasSpared = this.gas.doDamage ? this._pickGasSpared() : undefined;

        // First loop over players: movement, animations, & actions
        for (const player of this.livingPlayers) {
            player.update();
        }
        this._settleHeldGasHit();

        // Serialize dirty objects
        for (const partialObject of this.partialDirtyObjects) {
            if (this.fullDirtyObjects.has(partialObject)) continue;
            partialObject.serializePartial();
        }
        for (const fullObject of this.fullDirtyObjects) {
            fullObject.serializeFull();
        }

        // Second loop over players: calculate visible objects & send updates
        for (const player of this.connectedPlayers) {
            player.secondUpdate();
        }

        // Third loop over players: clean up after all packets have been sent
        for (const player of this.connectedPlayers) {
            player.postPacket();
        }

        for (const indicator of this.mapIndicators) {
            if (indicator.dead) {
                this.mapIndicatorIDAllocator.give(indicator.id);
                removeFrom(this.mapIndicators, indicator);
                continue;
            }
            indicator.positionDirty = false;
            indicator.definitionDirty = false;
        }

        // Reset everything
        this.fullDirtyObjects.clear();
        this.partialDirtyObjects.clear();
        this.newBullets.length = 0;
        this.explosions.length = 0;
        this.emotes.length = 0;
        this.newPlayers.length = 0;
        this.deletedPlayers.length = 0;
        this.packets.length = 0;
        this.planes.length = 0;
        this.mapPings.length = 0;
        this.killLeaderDirty = false;
        this.aliveCountDirty = false;
        this.gas.dirty = false;
        this.gas.completionRatioDirty = false;
        this.updateObjects = false;

        // A started match with only bots and zombies left would otherwise run until
        // the bots finish each other off: close it once no real player has been
        // connected (playing or watching) for a while
        if (this._started && !this.over) {
            if (this._realPlayerCount > 0) {
                this._emptySince = undefined;
            } else if (this._emptySince === undefined) {
                this._emptySince = this.now;
            } else if (this.now - this._emptySince >= Tuning.match.closeWhenEmptyAfter * 1000) {
                this.log("No real player left: closing the match");
                this.pluginManager.emit("game_end", this);
                this.setGameData({ allowJoin: false, over: true });
                // Nobody is left to tell; bots and zombies stop with the game
                this._stopped = true;
                this.log(this._endedLine());
            }
        }

        // Winning logic
        if (
            this._started
            && !this.over
            && (Config.minTeamsToStart ?? 2) > 1
            && (this.isTeamMode ? this.livingTeamCount <= 1 : this.aliveCount <= 1)
            && this.now - this.startedTime > 5000
        ) {
            for (const player of this.livingPlayers) {
                // Zombies still walking about have not won anything
                if (player.isZombie) continue;
                const { movement } = player;
                movement.up = movement.down = movement.left = movement.right = false;
                player.attacking = false;
                player.sendEmote(player.loadout.emotes[6], true);
                player.sendGameOverPacket(true);
                // A winner stays alive for the second until the game ends: a death
                // now would send it a second, losing game-over packet
                this._winners.add(player);
                this.pluginManager.emit("player_did_win", player);
            }

            // A dead member of the winning team who is not watching anyone (a watcher
            // gets the card above) still learns that the team won
            if (this.isTeamMode) {
                for (const team of new Set([...this._winners].map(player => player.team))) {
                    for (const member of team?.players ?? []) {
                        if (member.dead && !member.disconnected && member.spectating === undefined) {
                            member.sendGameOverPacket(true);
                        }
                    }
                }
            }

            this.pluginManager.emit("game_end", this);

            this.setGameData({ allowJoin: false, over: true });

            // End the game in 1 second
            this.addTimeout(() => {
                for (const player of this.connectedPlayers) {
                    player.disconnect("Game ended", DisconnectCode.GameEnded);
                }
                this._stopped = true;
                this.log(this._endedLine());
            }, 1000);
        }

        // Record performance and start the next tick
        // THIS TICK COUNTER IS WORKING CORRECTLY!
        // It measures the time it takes to calculate a tick, not the time between ticks.
        // Measured with the high-resolution clock: at 40 TPS the budget is 25 ms,
        // and whole milliseconds are too coarse to see how much of it is used.
        // Plugins run their per-tick work (the AI among them) in `game_tick`, after
        // the tick proper; that time is measured separately and reported as `ai`.
        const tickTime = performance.now() - tickStart;
        const pluginStart = performance.now();

        this.pluginManager.emit("game_tick", this);

        const pluginTime = performance.now() - pluginStart;
        this._tickTimes.push(tickTime);
        this._pluginTimes.push(pluginTime);

        if (this._tickTimes.length >= 200) {
            const mspt = Statistics.average(this._tickTimes);
            const stddev = Statistics.stddev(this._tickTimes);
            const worst = Math.max(...this._tickTimes);
            const aiAverage = Statistics.average(this._pluginTimes);
            const aiWorst = Math.max(...this._pluginTimes);
            // The budget is for the whole tick: the tick proper plus the plugins
            const overBudget = this._tickTimes.filter((time, i) => time + this._pluginTimes[i] > this.idealDt).length;
            // A game with no real player in it logs its tick line once a minute
            // (every twelfth), not every five seconds, unless a tick ran over
            this._quietWindows = this._realPlayerCount > 0 || overBudget > 0 ? 0 : this._quietWindows + 1;
            if (this._quietWindows === 0 || this._quietWindows % 12 === 1) {
                this.log(
                    `ms/tick: ${mspt.toFixed(2)} ± ${stddev.toFixed(2)} | max ${worst.toFixed(2)}`
                    + ` | ai ${aiAverage.toFixed(2)} max ${aiWorst.toFixed(2)}`
                    + ` | over ${this.idealDt} ms budget: ${overBudget}/${this._tickTimes.length}`
                    + ` | Load: ${(((mspt + aiAverage) / this.idealDt) * 100).toFixed(1)}% | players: ${this.connectedPlayers.size}`
                    + ` | sends queued ${this._sends.queued} dropped ${this._sends.dropped}`
                );
                this._sends.queued = this._sends.dropped = 0;
            }
            this._tickTimes.length = 0;
            this._pluginTimes.length = 0;
        }

        if (!this._stopped) {
            setTimeout(this.tick.bind(this), this.idealDt - (Date.now() - now));
        }
    }

    setGameData(data: Partial<Omit<GameData, "aliveCount" | "realPlayerCount" | "reserved" | "accepted">>): void {
        for (const [key, value] of Object.entries(data)) {
            // HACK this is kinda really fkin dumb, i dunno why this isn't working
            this[key as keyof typeof data] = value as never;
        }
        this.updateGameData(data);
    }

    updateGameData(data: Partial<GameData>): void {
        process.send?.(data);
    }

    kill(): void {
        for (const player of this.connectedPlayers) {
            player.disconnect("Game killed", DisconnectCode.GameKilled);
        }

        // A match stopped by the server ends here: plugins get to close their books
        if (!this.over) this.pluginManager.emit("game_end", this);

        this.setGameData({
            allowJoin: false,
            over: true
        });
        this._stopped = true;

        this.log("Killed");
    }

    updateKillLeader(player: Player): void {
        // A zombie is never kill leader
        if (player.isZombie) return;

        const killLeader = this.killLeader;

        if (
            player.kills > (killLeader?.kills ?? (GameConstants.player.killLeaderMinKills - 1))
            && !player.dead
            && player !== killLeader
        ) {
            this.killLeader = player;
            this.killLeaderDirty = true;
        } else if (player === killLeader) {
            this.killLeaderDirty = true;
        }
    }

    findNewKillLeader(): void {
        let mostKills = GameConstants.player.killLeaderMinKills - 1;
        let newKillLeader: Player | undefined;
        for (const player of this.livingPlayers) {
            if (player.isZombie) continue;
            if (player.kills > mostKills) {
                mostKills = player.kills;
                newKillLeader = player;
            } else if (player.kills === mostKills) { // multiple players with the same kills means no leader
                newKillLeader = undefined;
            }
        }
        this.killLeader = newKillLeader;
        this.killLeaderDirty = true;
    }

    /**
     * Creates a player for a new connection, or a server-side one when `socket` is
     * undefined. The player is not in the game until `activatePlayer` runs.
     *
     * In team modes a socket that carries a team code joins the team of that code
     * (a new one if it has none yet, is full, or has nobody left alive); a socket
     * without a code gets a team of its own, never someone else's. A player without
     * a socket gets no team here: a bot is given its own with `giveOwnTeam`, and a
     * zombie never has one.
     * @param at An exact place to put the player, skipping the spawn search. Only for
     * players without a socket (see `ai/participants.ts`).
     */
    addPlayer(socket?: Bun.ServerWebSocket<PlayerSocketData>, at?: { readonly position: Vector, readonly layer?: Layer }): Player | undefined {
        const rejectedBy = this.pluginManager.emit("player_will_connect");
        if (rejectedBy) {
            socket?.close(1000, `Connection rejected by server plugin '${rejectedBy.constructor.name}'`);
            return;
        }

        if (at !== undefined && socket === undefined) {
            const player = new Player(this, undefined, Vec.clone(at.position), at.layer ?? Layer.Ground);
            this.pluginManager.emit("player_did_connect", player);
            return player;
        }

        let spawnPosition;
        let spawnLayer;

        let team: Team | undefined;
        if (this.isTeamMode && socket !== undefined) {
            const { teamID, autoFill } = socket.data;

            if (teamID) {
                team = this.customTeams.get(teamID);

                // A member who left (a page reload kills them) no longer holds a place:
                // without this a full party could never take them back
                if (team !== undefined) {
                    for (const member of [...team.players]) {
                        if (member.disconnected) this._leaveTeam(member);
                    }
                    if (!this.teams.has(team)) team = undefined;
                }

                if (
                    !team // team doesn't exist
                    || (team.players.length && !team.hasLivingPlayers()) // team isn't empty but has no living players
                    || team.players.length >= (this.teamMode as number) // team is full
                ) {
                    this.teams.add(team = new Team(this.nextTeamID, autoFill));
                    this.customTeams.set(teamID, team);
                }
            } else {
                // Alone: a team of one that nobody is filled into
                this.teams.add(team = new Team(this.nextTeamID, false));
            }
        }

        const spawnOptions = !Config.spawn || Config.spawn.mode === "default"
            ? this.map.mapDef.spawn ?? { mode: "random" }
            : Config.spawn;
        switch (spawnOptions.mode) {
            case "random": {
                const hitbox = new CircleHitbox(5);
                const gasPosition = this.gas.newPosition;
                const gasRadius = this.gas.newRadius ** 2;
                const teamPosition = this.isTeamMode && team
                    ? pickRandomInArray(team.getLivingPlayers())?.position
                    : undefined;

                let foundPosition = false;
                const maxTries = 200;
                const spawnDistance = 160;
                const distanceInterval = 20;
                const reduceDistanceAmount = 10;
                for (let tries = 0; !foundPosition && tries < maxTries; tries++) {
                    const position = this.map.getRandomPosition(
                        hitbox,
                        {
                            maxAttempts: 500,
                            spawnMode: MapObjectSpawnMode.GrassAndSand,
                            getPosition: this.isTeamMode && teamPosition
                                ? () => randomPointInsideCircle(teamPosition, 20, 10)
                                : undefined,
                            collides: position => Geometry.distanceSquared(position, gasPosition) >= gasRadius
                        }
                    );

                    // Break if the above code couldn't find a valid position, as it's unlikely that subsequent loops will
                    if (!position) break;
                    spawnPosition = position;

                    const minSpawnDist = Numeric.clamp(spawnDistance - (Math.floor(tries / distanceInterval) * reduceDistanceAmount), 0, spawnDistance);

                    foundPosition = true;
                    const radiusHitbox = new CircleHitbox(minSpawnDist, spawnPosition);
                    for (const object of this.grid.intersectsHitbox(radiusHitbox)) {
                        if (
                            object.isPlayer
                            && !object.dead
                            && (!this.isTeamMode || !team?.players.includes(object))
                        ) {
                            foundPosition = false;
                        }
                    }
                }

                // Spawn on top of a random teammate if a valid position couldn't be found
                if (!foundPosition && teamPosition) spawnPosition = teamPosition;

                break;
            }
            case "edge": {
                // Next to a team-mate already in the game, if there is one
                const mates = team?.getLivingPlayers() ?? [];
                const mate = mates.find(p => p.joined) ?? mates[0];
                if (mate !== undefined) {
                    spawnLayer = mate.layer;
                    spawnPosition = (mate.layer === Layer.Ground
                        ? this.map.getSpawnPositionNear(mate.position, TEAM_SPAWN_MIN_DISTANCE, TEAM_SPAWN_MAX_DISTANCE)
                        : undefined) ?? Vec.clone(mate.position);
                    break;
                }
                // Otherwise a point in a band around the edge of the land, away from
                // living players of other teams
                spawnPosition = this.map.getEdgeSpawnPosition(spawnOptions, team);
                break;
            }
            case "fixed":
            default: {
                const [x, y, layer] = spawnOptions?.position ?? [];

                const position = Vec(
                    x ?? this.map.width / 2,
                    y ?? this.map.height / 2
                );

                if (spawnOptions?.radius) {
                    spawnPosition = randomPointInsideCircle(position, spawnOptions.radius);
                } else {
                    spawnPosition = position;
                }

                spawnLayer = layer ?? Layer.Ground;
                break;
            }
        }

        // this should never happen
        spawnPosition ??= Vec(0, 0);

        // Player is added to the players array when a JoinPacket is received from the client
        const player = new Player(this, socket, spawnPosition, spawnLayer, team);
        this.pluginManager.emit("player_did_connect", player);
        return player;
    }

    // Called when a JoinPacket is sent by the client
    activatePlayer(player: Player, packet: JoinData): void {
        if (player.joined) return;

        // Versions first. If the protocol differs, the packet was only decoded
        // up to its frozen prefix, so nothing else in it may be touched (and no
        // plugin may see it).
        const versions = versionInfo();
        const verdict = packet.compatible
            ? checkVersion({ protocolVersion: packet.protocolVersion, buildId: packet.buildId }, versions)
            : "protocol";
        if (verdict !== "ok") {
            const who = `${platformTag(packet.platform)}, build ${packet.buildId || "-"}, protocol ${packet.protocolVersion}`;
            if (verdict === "protocol") {
                this.warn(`Refused join: protocol mismatch (${who}; server protocol ${versions.protocolVersion})`);
                player.disconnect(
                    `Update required: server protocol ${versions.protocolVersion}, yours ${packet.protocolVersion}`,
                    DisconnectCode.ProtocolMismatch
                );
            } else {
                this.warn(`Refused join: outdated build (${who}; expected build ${versions.clientBuildId})`);
                player.disconnect(
                    `Update required: current build ${versions.clientBuildId}, yours ${packet.buildId || "unknown"}`,
                    DisconnectCode.ClientOutdated
                );
            }
            return;
        }

        const rejectedBy = this.pluginManager.emit("player_will_join", { player, joinPacket: packet });
        if (rejectedBy) {
            player.disconnect(`Connection rejected by server plugin '${rejectedBy.constructor.name}'`, DisconnectCode.Rejected);
            return;
        }

        if (!player.noName) {
            player.name = cleanUsername(packet.name);
        }

        player.platform = packet.platform;
        player.buildId = packet.buildId;
        // A missing or forged token is not an error: the player simply stays anonymous
        player.playerId = verifyPlayerToken(packet.playerToken);

        player.isMobile = packet.isMobile;
        // A touch player starts on the closer of the two views everyone holds (see the tuning module)
        if (player.isMobile) {
            const scope = Scopes.fromStringSafe(Tuning.match.touchStartScope);
            if (scope !== undefined && player.inventory.items.hasItem(scope.idString)) {
                player.inventory.scope = scope;
                player.effectiveScope = scope;
            }
        }
        const skin = packet.skin;
        if (
            skin.defType === DefinitionType.Skin
            && !skin.hideFromLoadout
            && (
                skin.rolesRequired === undefined
                || (skin.rolesRequired.includes as (_?: string) => boolean)(player.role)
            )
        ) {
            player.loadout.skin = skin;
        }

        const badge = packet.badge;
        if (!badge?.roles?.length || (player.role !== undefined && badge.roles.includes(player.role))) {
            player.loadout.badge = badge;
        }
        player.loadout.emotes = packet.emotes;

        // The place held since the socket was accepted becomes this participant
        if (player.socket !== undefined) this.releaseJoin(player.socket.data);

        this.livingPlayers.add(player);
        if (player.isZombie) {
            this.livingZombies.add(player);
        } else {
            this.spectatablePlayers.push(player);
        }
        this.connectedPlayers.add(player);
        if (player.socket !== undefined) {
            this._realPlayerCount++;
            this.realPlayersJoined++;
        } else if (!player.isZombie) {
            this.botsJoined++;
        }
        this.newPlayers.push(player);
        this.grid.addObject(player);
        player.setDirty();
        this.aliveCountDirty = true;
        this.updateObjects = true;
        this.updateGameData({ aliveCount: this.aliveCount, realPlayerCount: this._realPlayerCount });

        player.joined = true;

        player.sendPacket(
            JoinedPacket.create(
                {
                    teamMode: this.teamMode,
                    teamID: player.teamID ?? 0,
                    emotes: player.loadout.emotes
                }
            )
        );

        player.sendData(this.map.buffer);

        this.addTimeout(() => { player.disableInvulnerability(); }, 5000);

        if (
            this.canStart
            && !this._started
            && this.startTimeout === undefined
        ) {
            this.startTimeout = this.addTimeout(() => {
                this.startTimeout = undefined;
                // Checked again: the only real player may have died during the
                // countdown, and bots alone never start a match. The next player
                // to join starts a new countdown. (Participants dying during the
                // countdown does not stop it, as before: a lone survivor wins.)
                if (!this.hasLivingRealPlayer) return;

                this._started = true;
                this.setGameData({ startedTime: this.now });
                this.gas.advanceGasStage();

                this.addTimeout(() => {
                    this.log("Preventing new players from joining");
                    this.setGameData({ allowJoin: false });
                }, (this.spawnWindow * 1000) - 3000);
            }, 3000);
        }

        this.log(
            `"${player.name}" joined`,
            player.socket === undefined
                ? (player.isZombie ? "[zombie]" : "[bot]")
                : `[${platformTag(packet.platform)}, ${packet.isMobile ? "touch" : "keyboard+mouse"}, build ${packet.buildId || "-"}, id ${player.playerId ?? "none"}]`
        );
        // Access log to store usernames for this connection
        if (Config.apiServer) {
            const username = player.name;
            if (username) {
                fetch(
                    `${Config.apiServer.url}/accesslog/${player.ip || "none"}`,
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            "api-key": Config.apiServer.apiKey || "none"
                        },
                        body: JSON.stringify({ username })
                    }
                ).catch(console.error);
            }
        }
        this.pluginManager.emit("player_did_join", { player, joinPacket: packet });
    }

    removePlayer(player: Player, reason?: string, code?: DisconnectCode): void {
        if (player.disconnected) return;
        player.disconnected = true;
        this.aliveCountDirty = true;
        this.connectedPlayers.delete(player);
        if (player.socket !== undefined && player.joined) {
            this._realPlayerCount--;
            this.updateGameData({ realPlayerCount: this._realPlayerCount });
        }

        // Zombies come and go by the dozen: no log line for them
        if (!player.isZombie) this.log(`"${player.name}" left`);

        if (player === this.killLeader) {
            this.findNewKillLeader();
        }

        const combatLogInfo = player.lastDamagedBy;
        const selfKillWithinThreshold =
            player.lastSelfKillTime !== undefined
            && player.lastSelfKillTime - player.joinTime <= 30000;
        const selfDownWithinThreshold =
            player.lastSelfDownTime !== undefined
            && player.lastSelfDownTime - player.joinTime <= 30000;

        if (!player.dead && player.game.map.mapDef.spawn?.mode !== "fixed") {
            player.health = 0;
            if (
                combatLogInfo
                && combatLogInfo.player !== player
                && !combatLogInfo.player.disconnected
                && this.now - combatLogInfo.time <= GameConstants.player.combatLogTimeoutMs
            ) {
                player.die({
                    source: combatLogInfo.player,
                    weaponUsed: combatLogInfo.weapon
                });
            } else {
                player.die({ source: DamageSources.Disconnect });
            }
        }

        if (this.isTeamMode && combatLogInfo === undefined && (selfKillWithinThreshold || selfDownWithinThreshold)) {
            if (player.team) {
                this._leaveTeam(player);
                player.team = undefined;
                player.teamID = undefined;
            }
        }

        if (player.canDespawn) {
            this.livingPlayers.delete(player);
            this.livingZombies.delete(player);
            this.removeObject(player);
            this.deletedPlayers.push(player.id);
            removeFrom(this.spectatablePlayers, player);
            this.updateGameData({ aliveCount: this.aliveCount });

            if (this.isTeamMode) {
                this._leaveTeam(player);
                player.teamWipe();
                player.beingRevivedBy?.action?.cancel();
            }
        } else {
            player.rotation = 0;
            player.movement.up = player.movement.down = player.movement.left = player.movement.right = false;
            player.attacking = false;
            player.setPartialDirty();

            if (this.isTeamMode && this.now - player.joinTime < 10000) {
                this._leaveTeam(player);
            }
        }

        if (player.spectating !== undefined) {
            player.spectating.spectators.delete(player);
        }

        if (!this._started && !this.canStart) {
            this.startTimeout?.kill();
            this.startTimeout = undefined;
        }

        try {
            if (reason) {
                // The code is what clients act on; the text is for people and logs.
                // A close reason may be at most 123 bytes.
                player.socket?.close(code ?? 1000, reason.slice(0, 120));
            } else {
                player.socket?.close();
            }
        } catch {
            // not a really big deal if we can't close the socket (when does this ever fail?)
        }
        this.pluginManager.emit("player_disconnect", player);
    }

    /**
     * Takes a player without a socket (a bot or a zombie) out of the game for good:
     * out of every player set, out of the grid, its id freed and sent to clients in
     * the deleted players list. Does nothing for real players or for a player
     * already removed. Dead bots and zombies are removed this way on the tick
     * after they die.
     *
     * A living one never dies to the combat-log rule that `removePlayer` applies
     * to leaving players, so whoever hit it last gets no kill and no zombie kill:
     * - a zombie disappears at once, silently;
     * - a bot nobody has touched yet (`canDespawn`) disappears at once too, like a
     *   player leaving before anything happened to them;
     * - any other bot dies as a plain disconnect (a kill-feed line, no credit) and
     *   is taken off the map on the next tick, so the kill packet can name it.
     */
    removeAiPlayer(player: Player): void {
        if (player.socket !== undefined) return;

        if (!player.disconnected) {
            player.disconnected = true;
            this.aliveCountDirty = true;
            this.connectedPlayers.delete(player);
            player.spectating?.spectators.delete(player);
            // Zombies come and go by the dozen: only bots are worth a log line
            if (!player.isZombie) this.log(`"${player.name}" left`);
            this.pluginManager.emit("player_disconnect", player);

            if (!player.dead && !player.isZombie && !player.canDespawn) {
                player.health = 0;
                player.die({ source: DamageSources.Disconnect });
                // Its death schedules the rest for the next tick
                return;
            }
        }

        // Already gone (removed twice, or by the game ending)
        if (!this.grid.pool.getCategory(ObjectCategory.Player).has(player)) return;

        const wasLiving = this.livingPlayers.delete(player);
        if (wasLiving) this.aliveCountDirty = true;
        this.livingZombies.delete(player);
        removeFrom(this.spectatablePlayers, player);
        if (player === this.killLeader) this.findNewKillLeader();
        this.removeObject(player);
        this.deletedPlayers.push(player.id);
        // A bot's team of one goes with it
        this._leaveTeam(player);
        this.updateGameData({ aliveCount: this.aliveCount });

        // Whoever was watching it moves on: to the nearest living team-mate of their
        // own, if any; otherwise to its killer if that is still in play, otherwise to
        // any participant. Zombies are never watched.
        if (player.spectators.size > 0) {
            const killer = player.killedBy;
            const next = killer !== undefined && !killer.dead && this.spectatablePlayers.includes(killer)
                ? killer
                : this.spectatablePlayers.length > 0 ? pickRandomInArray(this.spectatablePlayers) : undefined;

            for (const spectator of player.spectators) {
                const mates = this.isTeamMode
                    ? (spectator.team?.getLivingPlayers() ?? []).filter(p => p !== spectator && this.spectatablePlayers.includes(p))
                    : [];
                const target = mates.length > 0
                    ? mates.reduce((a, b) => Geometry.distanceSquared(a.position, spectator.position) <= Geometry.distanceSquared(b.position, spectator.position) ? a : b)
                    : next;
                spectator.spectating = target;
                if (target === undefined) continue;
                target.spectators.add(spectator);
                // Full player data for the new target on the next update
                spectator.startedSpectating = true;
                spectator.updateObjects = true;
            }
            player.spectators.clear();
        }

        // Like a player leaving before the start; a body taken away changes nothing
        if (wasLiving && !this._started && this.startTimeout !== undefined && !this.canStart) {
            this.startTimeout.kill();
            this.startTimeout = undefined;
        }
    }

    // !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
    // ! The implementation signature is the correct signature, but due to some TS strangeness,
    // ! ReifiableDef<Def> has been expanded out into Def | ReferenceTo<Def> (as per its definition),
    // ! and each constituent of the union has been given an overload. This doesn't actually change
    // ! which calls succeed and which ones don't, but without it, the inference for Def breaks.
    // ! Indeed, for some reason, directly using the implementation signature causes TS to infer
    // ! the generic Def as never for calls resembling addLoot(SomeSchema.fromString("some_string"), …)
    // !
    // ! For anyone reading this, try removing the two overloads, and test if the code
    // ! this.addLoot(HealingItems.fromString("cola"), Vec(0, 0), Layer.Ground) does two things:
    // ! a) it does not raise type errors
    // ! b) Def is inferred as HealingItemDefinition
    // biome-ignore lint/style/useUnifiedTypeSignatures: we're ignoring this for now
    addLoot<Def extends LootDefinition = LootDefinition>(
        definition: Def,
        position: Vector,
        layer: Layer,
        opts?: { readonly count?: number, readonly pushVel?: number, readonly jitterSpawn?: boolean, readonly data?: ItemData<Def> }
    ): Loot<Def> | undefined;
    addLoot<Def extends LootDefinition = LootDefinition>(
        definition: ReferenceTo<Def>,
        position: Vector,
        layer: Layer,
        opts?: { readonly count?: number, readonly pushVel?: number, readonly jitterSpawn?: boolean, readonly data?: ItemData<Def> }
    ): Loot<Def> | undefined;
    // ! and for any calling code using ReifiableDef, we gotta support that too
    // ! yes, this is a duplicate of the implementation signature
    addLoot<Def extends LootDefinition = LootDefinition>(
        definition: ReifiableDef<Def>,
        position: Vector,
        layer: Layer,
        opts?: { readonly count?: number, readonly pushVel?: number, readonly jitterSpawn?: boolean, readonly data?: ItemData<Def> }
    ): Loot<Def> | undefined;
    // !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
    /**
     * Adds a `Loot` item to the game world
     * @param definition The type of loot to add. Prefer passing `LootDefinition` if possible
     * @param position The position to spawn this loot at
     * @param count Optionally define an amount of this loot (note that this does not equate spawning
     * that many `Loot` objects, but rather how many the singular `Loot` object will contain)
     * @returns The created loot object
     */
    addLoot<Def extends LootDefinition = LootDefinition>(
        definition: ReifiableDef<Def>,
        position: Vector,
        layer: Layer,
        { count, pushVel, jitterSpawn = true, data }: {
            readonly count?: number
            readonly pushVel?: number
            /**
             * Whether to add a random offset to the given position
             */
            readonly jitterSpawn?: boolean
            readonly data?: ItemData<Def>
        } = {}
    ): Loot<Def> | undefined {
        const args = {
            position,
            layer,
            count,
            pushVel,
            jitterSpawn,
            data
        };

        definition = Loots.reify<Def>(definition);

        // no ephemeral shit
        if (definition.defType === DefinitionType.Ammo && definition.ephemeral && count !== 1) return;

        if (
            this.pluginManager.emit(
                "loot_will_generate",
                {
                    definition,
                    ...args
                }
            )
        ) return;

        const loot = new Loot<Def>(
            this,
            definition,
            jitterSpawn
                ? Vec.add(
                    position,
                    randomPointInsideCircle(Vec(0, 0), GameConstants.lootSpawnMaxJitter)
                )
                : position,
            layer,
            {
                count,
                pushVel,
                data
            }
        );
        this.grid.addObject(loot);

        this.pluginManager.emit(
            "loot_did_generate",
            { loot, ...args }
        );

        return loot;
    }

    removeLoot(loot: Loot): void {
        loot.dead = true;
        if (loot.mapIndicator) loot.mapIndicator.dead = true;
        this.removeObject(loot);
    }

    addBullet(
        source: GunItem | Explosion,
        shooter: GameObject,
        options: Omit<ServerBulletOptions, "idString"> & { readonly idString?: ReferenceTo<BulletDefinition> }
    ): Bullet | undefined {
        const reference = source instanceof GunItem && source.definition.isDual
            ? Loots.fromString<SingleGunNarrowing>(source.definition.singleVariant)
            : source.definition;

        const idString = options.idString ?? `${reference.idString}_bullet`;

        const def = Bullets.fromString(idString);
        let range = def.range * (options.modifiers?.range ?? 1);
        if (def.allowRangeOverride && options.rangeOverride !== undefined) {
            range = Numeric.clamp(options.rangeOverride, 0, range);
        }
        if (range < 0) return;

        const bullet = new Bullet(
            this,
            source,
            shooter,
            {
                ...options,
                idString
            }
        );

        this.bullets.add(bullet);
        this.newBullets.push(bullet);

        return bullet;
    }

    addExplosion(
        type: ReifiableDef<ExplosionDefinition>,
        position: Vector,
        source: GameObject,
        layer: Layer,
        weapon?: GunItem | MeleeItem | ThrowableItem,
        damageMod = 1,
        objectsToIgnore?: Set<GameObject>
    ): Explosion {
        const explosion = new Explosion(this, type, position, source, layer, weapon, damageMod, objectsToIgnore);
        this.explosions.push(explosion);
        return explosion;
    }

    addProjectile(params: ProjectileParams): Projectile {
        const projectile = new Projectile(
            this,
            params
        );
        this.grid.addObject(projectile);
        return projectile;
    }

    removeProjectile(projectile: Projectile): void {
        projectile.destroy();
        this.removeObject(projectile);
    }

    addSyncedParticle(
        definition: ReifiableDef<SyncedParticleDefinition>,
        position: Vector,
        endPosition?: Vector,
        layer: Layer | number = 0,
        creatorID?: number
    ): SyncedParticle {
        const syncedParticle = new SyncedParticle(this, SyncedParticles.reify(definition), position, endPosition, layer, creatorID);
        this.grid.addObject(syncedParticle);
        return syncedParticle;
    }

    removeSyncedParticle(syncedParticle: SyncedParticle): void {
        this.removeObject(syncedParticle);
        syncedParticle.dead = true;
    }

    addSyncedParticles(def: ReifiableDef<SyncedParticleDefinition>, position: Vector, layer: Layer | number): void {
        const { idString, spawner, velocity: { duration } } = SyncedParticles.reify(def);
        if (!spawner) {
            throw new Error("Attempted to spawn synced particles without a spawner");
        }
        const { count, radius, staggering } = spawner;

        const spawnParticles = (amount = 1): void => {
            for (let i = 0; i++ < amount; i++) {
                const endPosition = randomPointInsideCircle(position, radius);
                if (duration) {
                    this.addSyncedParticle(idString, position, endPosition, layer);
                } else {
                    this.addSyncedParticle(idString, endPosition, undefined, layer);
                }
            }
        };

        if (staggering) {
            const { delay, initialAmount = 0 } = staggering;
            spawnParticles(initialAmount);

            for (let i = initialAmount, j = 1; i < count; i++, j++) {
                this.addTimeout(() => spawnParticles(1), j * delay);
            }
        } else {
            spawnParticles(count);
        }
    }

    addDecal(def: ReifiableDef<DecalDefinition>, position: Vector, rotation?: number, layer?: Layer): Decal {
        const decal = new Decal(this, def, position, rotation, layer);
        this.grid.addObject(decal);
        return decal;
    }

    /**
     * Delete an object and give the id back to the allocator
     * @param object The object to delete
     */
    removeObject(object: GameObject): void {
        this.grid.removeObject(object);
        this._idAllocator.give(object.id);
        this.updateObjects = true;
    }

    summonAirdrop(position: Vector, forceGold = false): void {
        if (this.pluginManager.emit("airdrop_will_summon", { position })) return;

        const paddingFactor = 1.25;

        const str = forceGold && this.modeName === "halloween" ? "pumpkin_airdrop_locked" : `airdrop_crate_locked${forceGold ? "_force" : ""}`;

        const crateDef = Obstacles.fromString(str);
        const crateHitbox = (crateDef.spawnHitbox ?? crateDef.hitbox).clone();
        let thisHitbox = crateHitbox.clone();

        let collided = true;
        let attempts = 0;
        let randomInt: number | undefined;

        while (collided) {
            if (attempts === 500) {
                switch (true) {
                    case position.x < this.map.height / 2 && position.y < this.map.height / 2:
                        randomInt = [1, 2, 3][Math.floor(Math.random() * 3)];
                        break;
                    case position.x > this.map.height / 2 && position.y < this.map.height / 2:
                        randomInt = [1, 4, 5][Math.floor(Math.random() * 3)];
                        break;
                    case position.x < this.map.height / 2 && position.y > this.map.height / 2:
                        randomInt = [3, 6, 7][Math.floor(Math.random() * 3)];
                        break;
                    case position.x > this.map.height / 2 && position.y > this.map.height / 2:
                        randomInt = [4, 6, 8][Math.floor(Math.random() * 3)];
                        break;
                }
            }

            if (randomInt !== undefined) {
                const distance = crateHitbox.toRectangle().max.x * 2 * paddingFactor;

                switch (randomInt) {
                    case 1:
                        position.y = position.y + distance;
                        break;
                    case 2:
                        position.x = position.x + distance;
                        position.y = position.y + distance;
                        break;
                    case 3:
                        position.x = position.x + distance;
                        break;
                    case 4:
                        position.x = position.x - distance;
                        break;
                    case 5:
                        position.x = position.x - distance;
                        position.y = position.y + distance;
                        break;
                    case 6:
                        position.y = position.y - distance;
                        break;
                    case 7:
                        position.y = position.y - distance;
                        position.x = position.x + distance;
                        break;
                    case 8:
                        position.y = position.y - distance;
                        position.x = position.x - distance;
                        break;
                }
            }

            attempts++;
            collided = false;

            for (const airdrop of this.airdrops) {
                thisHitbox = crateHitbox.transform(position);
                const thatHitbox = (airdrop.type.spawnHitbox ?? airdrop.type.hitbox).transform(airdrop.position);
                thatHitbox.scale(paddingFactor);

                if (Vec.equals(thisHitbox.getCenter(), thatHitbox.getCenter())) {
                    /*
                        when dealing with airdrops exactly superimposed, the normal collision
                        method makes them line up all in one direction; ideally, we'd want them
                        to scatter around the original point. to influence the collider, we'll
                        nudge one of the hitboxes
                    */
                    thisHitbox = thisHitbox.transform(Vec.fromPolar(randomRotation(), 0.01));
                }

                if (thisHitbox.collidesWith(thatHitbox)) {
                    collided = true;
                    if (attempts >= 500) continue;
                    thisHitbox.resolveCollision(thatHitbox);
                }
                position = thisHitbox.getCenter();
            }

            thisHitbox = crateHitbox.transform(position);

            {
                const padded = thisHitbox.clone();
                padded.scale(paddingFactor);
                for (const object of this.grid.intersectsHitbox(padded, Layer.Ground)) {
                    let hitbox: Hitbox;
                    if (
                        object.isObstacle
                        && !object.dead
                        && object.definition.indestructible
                        && ((hitbox = object.spawnHitbox.clone()).scale(paddingFactor), hitbox.collidesWith(thisHitbox))
                    ) {
                        collided = true;
                        if (attempts >= 500) continue;
                        thisHitbox.resolveCollision(object.spawnHitbox);
                    }
                    position = thisHitbox.getCenter();
                }
            }

            thisHitbox = crateHitbox.transform(position);

            {
                const padded = thisHitbox.clone();
                padded.scale(paddingFactor);
                // second loop, buildings
                for (const object of this.grid.intersectsHitbox(thisHitbox, Layer.Ground)) {
                    if (
                        (object.isBuilding
                            && object.scopeHitbox
                            && (object.definition.wallsToDestroy === undefined || object.definition.hasDamagedCeiling))
                    ) {
                        const hitbox = object.scopeHitbox.clone();
                        hitbox.scale(paddingFactor);
                        if (!thisHitbox.collidesWith(hitbox)) continue;
                        collided = true;
                        if (attempts >= 500) continue;
                        thisHitbox.resolveCollision(object.scopeHitbox);
                    }
                    position = thisHitbox.getCenter();
                }
            }

            thisHitbox = crateHitbox.transform(position);

            const { min, max } = thisHitbox.toRectangle();
            const width = max.x - min.x;
            const height = max.y - min.y;
            position.x = Numeric.clamp(position.x, width, this.map.width - width);
            position.y = Numeric.clamp(position.y, height, this.map.height - height);
        }

        const direction = randomRotation();

        const planePos = Vec.add(
            position,
            Vec.fromPolar(direction, -GameConstants.maxPosition)
        );

        const airdrop = { position, type: crateDef };

        this.airdrops.push(airdrop);

        this.planes.push({ position: planePos, direction });

        this.addTimeout(() => {
            const parachute = new Parachute(this, position, airdrop);
            this.grid.addObject(parachute);
            this.mapPings.push({
                definition: MapPings.fromString<MapPing>("airdrop_ping"),
                position
            });
        }, GameConstants.airdrop.flyTime);

        this.pluginManager.emit("airdrop_did_summon", { airdrop, position });
    }
}

export interface Airdrop {
    readonly position: Vector
    readonly type: ObstacleDefinition
}
