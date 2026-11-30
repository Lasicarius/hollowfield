import { TeamMode } from "@common/constants";
import { ModeName } from "@common/definitions/modes";
import { pickRandomInArray } from "@common/utils/random";
import Cluster, { type Worker } from "node:cluster";
import { Game } from "./game";
import { PlayerSocketData } from "./objects/player";
import { resetTeams } from "./server";
import { Config } from "./utils/config";
import { modeFromMap } from "./utils/misc";
import { isOriginAllowed } from "./utils/net";
import { getIP, getPunishment, parseRole, RateLimiter, serverLog, serverWarn, StaticOrSwitched, Switcher } from "./utils/serverHelpers";

export enum WorkerMessages {
    /** No longer sent: each game's mode now travels with `NewGame`. Kept so the numbers below do not move. */
    UpdateTeamMode,
    UpdateMap,
    UpdateMapOptions,
    NewGame,
    /** Lets a party into the worker's current game: how many of its members may join it */
    PartyPlaces
}

export type WorkerMessage =
    | {
        readonly type: WorkerMessages.UpdateTeamMode
        readonly teamMode: TeamMode
    }
    | {
        readonly type: WorkerMessages.UpdateMap
        readonly map: string
    }
    | {
        readonly type: WorkerMessages.UpdateMapOptions
        readonly mapScaleRange: number
    }
    | {
        readonly type: WorkerMessages.NewGame
        /** Team mode of the game to build in the slot */
        readonly teamMode: TeamMode
    }
    | {
        readonly type: WorkerMessages.PartyPlaces
        /** The party's lobby code, which its members send as `teamID` */
        readonly teamID: string
        /** Members the party had when it was sent to this game */
        readonly places: number
    };

export interface GameData {
    /** Participants alive: real players and bots, never zombies */
    aliveCount: number
    /** Real players connected (with a socket), playing or watching */
    realPlayerCount: number
    allowJoin: boolean
    over: boolean
    startedTime: number
}

/** What a worker reports to the primary: its game's data, and the team mode of each game it builds. */
export interface WorkerReport extends GameData {
    teamMode: TeamMode
}

/** Tells the primary which team mode a worker's new game was built in, so it can check it got what it asked for. */
function reportTeamMode(game: Game): void {
    process.send?.({ teamMode: game.teamMode } satisfies Partial<WorkerReport>);
}

/** What a caller of `GameManager.findGame` needs from a game besides its team mode. */
export interface FindGameOptions {
    /** Only a game that has not started its match yet */
    readonly unstarted?: boolean
    /** Places needed in the game, for a party arriving together (default 1) */
    readonly room?: number
}

/**
 * How long a game being built may take to report itself joinable, in
 * milliseconds. A worker that has not done so by then is stopped, and callers
 * waiting for it are told there is no game.
 */
const creationTimeoutMs = 30000;

/**
 * How long an unstarted game must have had no player, and not been handed to
 * anyone, before its slot may be rebuilt in another team mode, in milliseconds.
 * Long enough for a player who was just given the game to connect to it.
 */
export const idleSlotReuseMs = 15000;

export class GameContainer {
    readonly worker: Worker;

    /** Callers waiting for the game being built in this slot; `undefined` if it came out wrong */
    readonly promiseCallbacks: Array<(game: GameContainer | undefined) => void> = [];

    private _data: WorkerReport;

    /**
     * Team mode of the game in this slot: the mode the primary asked for while
     * the game is being built, then the mode the worker reports.
     */
    teamMode: TeamMode;

    /** True from the moment a game is asked for until the worker reports it joinable */
    creating = true;

    /** Counts the games built in this slot, so a remembered game is not mistaken for a later one */
    generation = 0;

    /** Set once the worker process has exited; the slot is then free for a new worker */
    dead = false;

    /** When the game was last handed to a caller or last had a player (`Date.now()`) */
    lastBusy = Date.now();

    private _creationTimer?: ReturnType<typeof setTimeout>;

    get aliveCount(): number { return this._data.aliveCount; }
    get realPlayerCount(): number { return this._data.realPlayerCount; }
    get allowJoin(): boolean { return this._data.allowJoin; }
    get over(): boolean { return this._data.over; }
    get startedTime(): number { return this._data.startedTime; }

    /** Whether the match has begun (the game reports `Number.MAX_VALUE` until it does) */
    get started(): boolean { return this._data.startedTime > 0 && this._data.startedTime < Number.MAX_VALUE; }

    constructor(
        readonly id: number,
        gameManager: GameManager,
        teamMode: TeamMode,
        resolve: (game: GameContainer | undefined) => void
    ) {
        this.teamMode = teamMode;
        this._data = {
            aliveCount: 0,
            realPlayerCount: 0,
            allowJoin: false,
            over: false,
            startedTime: -1,
            teamMode
        };
        this.promiseCallbacks.push(resolve);
        this._watchCreation();
        this.worker = Cluster.fork({
            id,
            teamMode,
            map: gameManager.map.current,
            mapScaleRange: gameManager.mapScaleRange
        }).on("message", (data: Partial<WorkerReport>): void => {
            this._data = { ...this._data, ...data };
            if (this._data.realPlayerCount > 0) this.lastBusy = Date.now();

            if (data.teamMode !== undefined && data.teamMode !== this.teamMode) {
                serverWarn(`Game ${id} reports team mode ${data.teamMode}, but ${this.teamMode} was asked for`);
                this.teamMode = data.teamMode;
                this._mismatched = true;
            }

            if (data.allowJoin === true && this.creating) { // This means the game was just created
                this.creating = false;
                clearTimeout(this._creationTimer);
                this.lastBusy = Date.now();
                gameManager.finishedCreating(this);
                // A caller must never get a game of a mode it did not ask for
                const game = this._mismatched ? undefined : this;
                this._mismatched = false;
                for (const resolve of this.promiseCallbacks) resolve(game);
                this.promiseCallbacks.length = 0;
            }
        }).on("exit", (code: number | null, signal: string | null): void => {
            // A worker that dies, while building a game or during a match, must
            // not hold its slot or leave anyone waiting: the slot gets a new
            // worker when a game is next needed
            this.dead = true;
            this.creating = false;
            clearTimeout(this._creationTimer);
            serverWarn(`Game ${id} worker exited (${signal ?? `code ${code}`})`);
            gameManager.workerExited(this);
            for (const resolve of this.promiseCallbacks) resolve(undefined);
            this.promiseCallbacks.length = 0;
        }).on("error", (e: Error): void => {
            serverWarn(`Game ${id} worker error:`, e);
        });
    }

    private _mismatched = false;

    /** Stops a worker that takes too long to build its game (its exit then frees the slot). */
    private _watchCreation(): void {
        clearTimeout(this._creationTimer);
        this._creationTimer = setTimeout(() => {
            if (!this.creating || this.dead) return;
            serverWarn(`Game ${this.id} was not ready within ${creationTimeoutMs / 1000} s; stopping its worker`);
            this.worker.kill("SIGKILL");
        }, creationTimeoutMs);
    }

    /**
     * Whether the slot holds a game nobody uses that may be rebuilt in another
     * mode: not started, no player, and not handed to anyone for a while.
     */
    get idle(): boolean {
        return !this.dead
            && !this.creating
            && !this.over
            && !this.started
            && this.realPlayerCount === 0
            && Date.now() - this.lastBusy >= idleSlotReuseMs;
    }

    /** Builds a new game of the given mode in this slot, whose last game is over. */
    rebuild(teamMode: TeamMode): void {
        this.teamMode = teamMode;
        this.creating = true;
        this.generation++;
        this._mismatched = false;
        this.lastBusy = Date.now();
        this._watchCreation();
        this.sendMessage({ type: WorkerMessages.NewGame, teamMode });
    }

    /** Lets up to `places` players with the party code `teamID` into the current game. */
    admitParty(teamID: string, places: number): void {
        this.sendMessage({ type: WorkerMessages.PartyPlaces, teamID, places });
    }

    sendMessage(message: WorkerMessage): void {
        if (this.dead) return;
        try {
            this.worker.send(message);
        } catch (e) {
            serverWarn(`Could not send a message to game ${this.id}:`, e);
        }
    }
}

export class GameManager {
    readonly games: Array<GameContainer | undefined> = [];

    /**
     * The game being built for each team mode, if any. Kept per mode: a caller
     * waiting for a solo game must never be handed a squad game, or the reverse.
     */
    private readonly _creating = new Map<TeamMode, GameContainer>();

    /** A game being built, of any mode (for status reports) */
    get creating(): GameContainer | undefined {
        return this._creating.values().next().value;
    }

    /** Called by a container when its game has become joinable. */
    finishedCreating(game: GameContainer): void {
        for (const [mode, creating] of this._creating) {
            if (creating === game) this._creating.delete(mode);
        }
    }

    /** Called by a container whose worker has exited: frees its slot. */
    workerExited(game: GameContainer): void {
        this.finishedCreating(game);
        if (this.games[game.id] === game) this.games[game.id] = undefined;
    }

    /** Real players in games that are not over. Bots and zombies are not counted; `findGame` counts bots as capacity. */
    get playerCount(): number {
        return this.games.filter(g => !g?.over).reduce((a, b) => (a + (b?.realPlayerCount ?? 0)), 0);
    }

    teamMode: Switcher<TeamMode>;
    map: Switcher<string>;
    mode: ModeName;
    nextMode?: ModeName;
    mapScaleRange = -1;

    constructor() {
        const stringToTeamMode = (teamMode: string): TeamMode => {
            switch (teamMode) {
                case "solo": default: return TeamMode.Solo;
                case "duo": return TeamMode.Duo;
                case "squad": return TeamMode.Squad;
            }
        };

        let teamModeSchedule: StaticOrSwitched<TeamMode>;
        if (typeof Config.teamMode === "string") {
            teamModeSchedule = stringToTeamMode(Config.teamMode);
        } else {
            const { rotation, cron } = Config.teamMode;
            teamModeSchedule = { rotation: rotation.map(t => stringToTeamMode(t)), cron };
        }

        const humanReadableTeamModes = {
            [TeamMode.Solo]: "solos",
            [TeamMode.Duo]: "duos",
            [TeamMode.Squad]: "squads"
        };

        // The matchmaking mode of plain Play. Games already running keep their
        // mode; each new game is built in the mode it is asked for (`newGame`),
        // so party games are not touched by a switch.
        this.teamMode = new Switcher("teamMode", teamModeSchedule, teamMode => {
            serverLog(`Switching to ${humanReadableTeamModes[teamMode] ?? `team mode ${teamMode}`}`);
        });

        this.map = new Switcher("map", Config.map, (map, nextMap) => {
            this.mode = modeFromMap(map);
            this.nextMode = modeFromMap(nextMap);

            for (const game of this.games) {
                game?.sendMessage({ type: WorkerMessages.UpdateMap, map });
            }

            resetTeams();

            serverLog(`Switching to "${map}" map`);
        });

        this.mode = modeFromMap(this.map.current);
        this.nextMode = this.map.next ? modeFromMap(this.map.next) : undefined;
    }

    /**
     * Finds a joinable game of the given team mode (by default the matchmaking
     * mode of plain Play), creating one if none is free. Resolves with its id, or
     * undefined when every slot is busy. Never returns a game of another mode.
     */
    async findGame(teamMode: TeamMode = this.teamMode.current, options: FindGameOptions = {}): Promise<number | undefined> {
        const room = Math.max(1, options.room ?? 1);
        const maxPlayers = Config.maxPlayersPerGame ?? Infinity;

        const eligibleGames = this.games.filter((g?: GameContainer): g is GameContainer =>
            g !== undefined
            && !g.dead
            && !g.creating
            && g.teamMode === teamMode
            && g.allowJoin
            && g.aliveCount + room <= maxPlayers
            && !(options.unstarted && g.started)
        );

        const game = eligibleGames.length
            ? pickRandomInArray(eligibleGames)
            : await this.newGame(teamMode);
        if (game) game.lastBusy = Date.now();
        return game?.id;
    }

    /**
     * Creates a game of the given team mode in a free slot (`id` picks the slot).
     * A caller arriving while a game of the same mode is being built waits for
     * that one; a game of another mode being built is never handed out.
     * Resolves with undefined when no slot is free.
     */
    newGame(teamMode: TeamMode, id?: number): Promise<GameContainer | undefined> {
        return new Promise<GameContainer | undefined>(resolve => {
            const creating = this._creating.get(teamMode);
            if (creating) {
                creating.promiseCallbacks.push(resolve);
                return;
            }

            if (id === undefined) {
                const maxGames = Config.maxGames;
                for (let i = 0; i < maxGames; i++) {
                    const game = this.games[i];
                    serverLog(
                        "Game", i,
                        "exists:", !!game,
                        "mode:", game?.teamMode ?? "-",
                        "over:", game?.over ?? "-",
                        "runtime:", game?.started ? `${Math.round((Date.now() - game.startedTime) / 1000)}s` : "-",
                        "aliveCount:", game?.aliveCount ?? "-"
                    );
                    if (!game || (game.over && !game.creating)) {
                        id = i;
                        break;
                    }
                }
                // No slot is free: take one whose unstarted game nobody has used for
                // a while, so an idle game of one mode cannot keep the other out
                if (id === undefined) {
                    for (let i = 0; i < maxGames; i++) {
                        if (this.games[i]?.idle) {
                            id = i;
                            serverLog(`Game ${i} is unstarted and unused; rebuilding it`);
                            break;
                        }
                    }
                }
                if (id === undefined) {
                    serverWarn("Unable to create new game, no slots left");
                    resolve(undefined);
                    return;
                }
            }

            serverLog(`Creating new game with ID ${id} (team mode ${teamMode})`);
            const game = this.games[id];
            if (!game) {
                this._creating.set(teamMode, this.games[id] = new GameContainer(id, this, teamMode, resolve));
            } else if ((game.over && !game.creating) || game.idle) {
                game.promiseCallbacks.push(resolve);
                game.rebuild(teamMode);
                this._creating.set(teamMode, game);
            } else {
                serverWarn(`Game with ID ${id} already exists`);
                resolve(game.teamMode === teamMode && !game.creating ? game : undefined);
            }
        });
    }

    updateMapScaleRange(): void {
        const mapScaleRanges = Config.mapScaleRanges;
        if (!mapScaleRanges) return;

        const playerCount = this.playerCount;
        this.mapScaleRange = -1;
        for (let i = 0, len = mapScaleRanges.length; i < len; i++) {
            const { minPlayers, maxPlayers } = mapScaleRanges[i];
            if (playerCount < minPlayers || playerCount > maxPlayers) continue;
            this.mapScaleRange = i;
        }

        for (const game of this.games) {
            game?.sendMessage({ type: WorkerMessages.UpdateMapOptions, mapScaleRange: this.mapScaleRange });
        }
    }
}

if (!Cluster.isPrimary) {
    const data = process.env as {
        readonly id: string
        readonly teamMode: string
        readonly map: string
        readonly mapScaleRange: string
    };
    const id = parseInt(data.id);
    let teamMode = parseInt(data.teamMode);
    let map = data.map;
    let mapOptions = data.mapScaleRange ? Config.mapScaleRanges?.[parseInt(data.mapScaleRange)] : undefined;

    let game = new Game(id, teamMode, map, mapOptions);
    reportTeamMode(game);

    /**
     * Parties the primary has sent to the current game, by lobby code: how many
     * members may join (the party's size when it started) and how many have.
     * In a team game a join with a code goes onto that party's team, so only a
     * code the primary sent here is accepted, and only while fewer players with
     * it are connected than the party had members. A socket that closes gives
     * its place back, so a member whose connection dropped can come back.
     */
    interface PartyPlaces { allowed: number, admitted: number }
    let partyPlaces = new Map<string, PartyPlaces>();
    const placeTaken = new WeakMap<PlayerSocketData, PartyPlaces>();

    process.on("uncaughtException", e => {
        game.error("An unhandled error occurred. Details:", e);
        game.kill();
        // TODO Gracefully shut down the game
    });

    process.on("message", (message: WorkerMessage) => {
        switch (message.type) {
            case WorkerMessages.UpdateTeamMode: {
                teamMode = message.teamMode;
                break;
            }
            case WorkerMessages.UpdateMap: {
                map = message.map;
                game.kill();
                break;
            }
            case WorkerMessages.UpdateMapOptions: {
                mapOptions = Config.mapScaleRanges?.[message.mapScaleRange];
                break;
            }
            case WorkerMessages.NewGame: {
                // Each game is built in the mode the primary asks for: one
                // process serves a solo match, then perhaps a party's squad match
                teamMode = message.teamMode ?? teamMode;
                partyPlaces = new Map();
                game.kill();
                game = new Game(id, teamMode, map, mapOptions);
                reportTeamMode(game);
                game.setGameData({ allowJoin: true });
                break;
            }
            case WorkerMessages.PartyPlaces: {
                if (typeof message.teamID !== "string" || !Number.isInteger(message.places)) break;
                const places = partyPlaces.get(message.teamID);
                if (places) places.allowed = Math.max(places.allowed, message.places);
                else partyPlaces.set(message.teamID, { allowed: message.places, admitted: 0 });
                break;
            }
        }
    });

    setInterval(() => {
        const memoryUsage = process.memoryUsage().rss;
        game.log(`RAM usage: ${Math.round(memoryUsage / 1024 / 1024 * 100) / 100} MB`);
    }, 60000);

    const { maxSimultaneousConnections, maxJoinAttempts } = Config;
    const simultaneousConnections = maxSimultaneousConnections
        ? new RateLimiter(maxSimultaneousConnections)
        : undefined;
    const joinAttempts = maxJoinAttempts
        ? new RateLimiter(maxJoinAttempts.count, maxJoinAttempts.duration)
        : undefined;

    Bun.serve({
        hostname: Config.hostname,
        port: Config.port + id + 1,
        routes: {
            "/play": async(req, res) => {
                if (!isOriginAllowed(req.headers.get("origin"))) {
                    return new Response("403 Forbidden", { status: 403 });
                }

                if (!game.allowJoin) {
                    return new Response("403 Forbidden");
                }

                const ip = getIP(req, res);
                const searchParams = new URLSearchParams(req.url.slice(req.url.indexOf("?")));

                if (simultaneousConnections?.isLimited(ip)) {
                    game.warn(ip, "exceeded maximum simultaneous connections");
                    return new Response("403 Forbidden");
                }
                if (joinAttempts?.isLimited(ip)) {
                    game.warn(ip, "exceeded maximum join attempts");
                    return new Response("403 Forbidden");
                }
                joinAttempts?.increment(ip);

                const punishment = await getPunishment(ip);
                if (punishment && punishment.message !== "noname") {
                    return new Response("403 Forbidden");
                }

                // A party's code only counts in a team game, for that party's
                // members: a code this game was not given, or one whose places are
                // all taken (a kicked member, a stranger holding the code), is refused
                let teamID = searchParams.get("teamID") || undefined;
                let places: PartyPlaces | undefined;
                if (teamID !== undefined) {
                    if (game.teamMode === TeamMode.Solo) {
                        teamID = undefined;
                    } else {
                        places = partyPlaces.get(teamID);
                        if (!places || places.admitted >= places.allowed) {
                            return new Response("403 Forbidden", { status: 403 });
                        }
                        places.admitted++;
                    }
                }

                const { role, isDev, nameColor } = parseRole(searchParams);
                const socketData = {
                    ip,
                    teamID,
                    autoFill: Boolean(searchParams.get("autoFill")),
                    noName: punishment?.message === "noname",
                    role,
                    isDev,
                    nameColor,
                    lobbyClearing: searchParams.get("lobbyClearing") === "true",
                    weaponPreset: searchParams.get("weaponPreset") ?? ""
                } satisfies PlayerSocketData;
                if (places) placeTaken.set(socketData, places);
                if (!res.upgrade(req, { data: socketData }) && places) {
                    places.admitted--;
                    placeTaken.delete(socketData);
                }
            }
        },
        websocket: {
            open(socket: Bun.ServerWebSocket<PlayerSocketData>) {
                const data = socket.data;
                data.player = game.addPlayer(socket);
                if (data.player === undefined) return;

                simultaneousConnections?.increment(data.ip);
                // data.player.sendGameOverPacket(false); // uncomment to test game over screen
            },

            message(socket: Bun.ServerWebSocket<PlayerSocketData>, message: Buffer) {
                try {
                    game.onMessage(socket.data.player, message.buffer as ArrayBuffer);
                } catch (e) {
                    console.warn("Error parsing message:", e);
                }
            },

            close(socket: Bun.ServerWebSocket<PlayerSocketData>) {
                const { player, ip } = socket.data;

                const places = placeTaken.get(socket.data);
                if (places) {
                    places.admitted = Math.max(0, places.admitted - 1);
                    placeTaken.delete(socket.data);
                }

                if (player) game.removePlayer(player);
                if (ip) simultaneousConnections?.decrement(ip);
            }
        }
    });

    game.setGameData({ allowJoin: true });
    game.log(`Listening on ${Config.hostname}:${Config.port + id + 1}`);
}
