import { TeamMode } from "@common/constants";
import { DisconnectCode } from "@common/handshake";
import { ModeName } from "@common/definitions/modes";
import { pickRandomInArray } from "@common/utils/random";
import Cluster, { type Worker } from "node:cluster";
import type { AnalyticsEvent } from "./analytics";
import { Game, gameFullReason, tooManyFromAddressReason, tooMuchTrafficReason, unreadableReason } from "./game";
import { PlayerSocketData } from "./objects/player";
import { resetTeams } from "./server";
import { Tuning } from "./data/tuning";
import { Config, Supervision } from "./utils/config";
import { modeFromMap } from "./utils/misc";
import { LinkStats, linkPingIntervalMs } from "./utils/linkStats";
import { isOriginAllowed } from "./utils/net";
import { getIP, getPunishment, isWorkerEvent, parseRole, RateLimiter, serverError, serverLog, serverWarn, StaticOrSwitched, Switcher } from "./utils/serverHelpers";

export enum WorkerMessages {
    /** No longer sent: each game's mode now travels with `NewGame`. Kept so the numbers below do not move. */
    UpdateTeamMode,
    UpdateMap,
    UpdateMapOptions,
    NewGame,
    /** Lets a party into the worker's current game: how many of its members may join it */
    PartyPlaces,
    /**
     * The server is shutting down: the worker ends its game the way a map
     * switch does (every player leaves through the game, so results are
     * recorded) and answers `{ type: "stopped" }` once that is done.
     */
    Shutdown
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
        /** Members the party had when it was sent to this game (kept for older senders; the keys decide) */
        readonly places: number
        /** Keys the lobby gave its members: each admits one connection with the code, once */
        readonly keys?: readonly string[]
        /** Keys taken back before they were used (a member removed from the party, a key replaced) */
        readonly revoke?: readonly string[]
    }
    | {
        readonly type: WorkerMessages.Shutdown
    };

/** A worker's answer to `WorkerMessages.Shutdown`: its game has ended and everything it had to send was sent */
const stoppedMessage = { type: "stopped" } as const;

function isStoppedMessage(message: unknown): boolean {
    return typeof message === "object" && message !== null && (message as { type?: unknown }).type === stoppedMessage.type;
}

/**
 * Sent by a game process when a socket let in with a party key opens (`open`
 * true) and when it closes, so the party's lobby knows whether the member it was
 * given to is in the match or has left it
 */
interface KeyUseMessage { readonly type: "keyUse", readonly key: string, readonly open: boolean }

function isKeyUse(message: unknown): message is KeyUseMessage {
    return typeof message === "object" && message !== null
        && (message as { type?: unknown }).type === "keyUse"
        && typeof (message as { key?: unknown }).key === "string"
        && typeof (message as { open?: unknown }).open === "boolean";
}

/**
 * Sent by every game process every `Supervision.heartbeatMs`, from a timer of
 * its own: a process whose event loop is stuck stops sending it.
 */
const heartbeatMessage = { type: "heartbeat" } as const;

function isHeartbeat(message: unknown): boolean {
    return typeof message === "object" && message !== null && (message as { type?: unknown }).type === heartbeatMessage.type;
}

export interface GameData {
    /** Participants alive: real players and bots, never zombies */
    aliveCount: number
    /** Real players connected (with a socket), playing or watching */
    realPlayerCount: number
    allowJoin: boolean
    over: boolean
    startedTime: number
    /**
     * Places taken besides the participants alive: joins in flight and places
     * promised to party members who have not connected yet (`Game.joinsInFlight`,
     * `Game.reservedPlaces`)
     */
    reserved?: number
    /** Sockets the game has accepted with a place since it was built */
    accepted?: number
}

/** What a worker reports to the primary: its game's data, and the team mode of each game it builds. */
export interface WorkerReport extends GameData {
    teamMode: TeamMode
}

/** The keys of a worker's status report; anything else in a message is never merged into a game's status */
const reportKeys = ["aliveCount", "realPlayerCount", "allowJoin", "over", "startedTime", "teamMode", "reserved", "accepted"] as const;

/** The status-report part of a message from a worker, without any other key */
function statusReport(message: unknown): Partial<WorkerReport> {
    const report: Partial<Record<keyof WorkerReport, unknown>> = {};
    if (typeof message !== "object" || message === null) return report as Partial<WorkerReport>;
    for (const key of reportKeys) {
        if (key in message) report[key] = (message as Record<string, unknown>)[key];
    }
    return report as Partial<WorkerReport>;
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
 * waiting for it are told there is no game. `GAME_CREATION_TIMEOUT_MS`.
 */
const creationTimeoutMs = Supervision.creationTimeoutMs;

/**
 * A game whose process has not been heard from for this long is not handed to
 * new players (it may be stuck), in milliseconds: three missed heartbeats, or
 * the silence limit if that is shorter.
 */
const staleAfterMs = Math.min(Supervision.silenceMs, Supervision.heartbeatMs * 3);

/**
 * How late a supervision timer may fire before the main server is taken to
 * have been paused (a frozen host, a long synchronous block), in milliseconds.
 * After such a pause the game processes' messages are still waiting in their
 * channels, and a timer that runs first would judge healthy games silent.
 */
const pausedAfterMs = 1000;

/**
 * How long an unstarted game must have had no player, and not been handed to
 * anyone, before its slot may be rebuilt in another team mode, in milliseconds.
 * Long enough for a player who was just given the game to connect to it.
 */
export const idleSlotReuseMs = 15000;

/**
 * How long after a game is first handed to a party later party hand-outs still
 * count as use, in milliseconds. A second party sent to the same unstarted game
 * gets its own time to connect within it; after it, only a connected player
 * keeps the game from being idle, so pressing Start again and again cannot hold
 * an empty game for ever. A party handed the game after this time gets no hold:
 * the slot stays free for anyone `newGame` needs it for, but the party's lobby
 * still keeps the game for `idleSlotReuseMs` even if it is idle (see
 * `CustomTeam.gameID`), so its members can connect.
 */
export const partyHoldMs = 30000;

/**
 * Longest a game process waits, after a stop signal, for the primary to end its
 * match and stop it, in milliseconds. Above the primary's own grace on shutdown.
 */
const workerSignalGraceMs = 5000;

/**
 * Largest frame a game socket may send, in bytes. The client writes every
 * packet into a 1024-byte buffer and sends one packet per frame; the largest it
 * sends is its join packet, about 115 bytes with every field at its longest.
 * A larger frame closes the socket with `DisconnectCode.TooMuchTraffic`.
 */
export const maxFrameBytes = 1024;

/** Frames above this size are refused by Bun before they reach the game (a backstop for `maxFrameBytes`) */
const hardMaxFrameBytes = 16 * 1024;

/**
 * Frames per second one game socket may send on average. The client sends at
 * most one input per server update (40 a second) plus the odd other packet.
 */
export const framesPerSecond = 80;

/** Frames a game socket may send at once when it has just opened */
export const frameStartBudget = 160;

/**
 * Most frames a game socket can save up while it sends nothing, and then send
 * at once. A client answers every update with an input, so one whose
 * connection stalled works through the updates that piled up and sends one
 * input for each, all at once: 40 a second of stall. Saving at
 * `framesPerSecond` for 60 s covers a stall of 120 s, the time after which
 * the transport gives up on a silent connection anyway.
 */
export const frameBurst = framesPerSecond * 60;

/** Messages whose handling fails on one socket before it is closed */
const maxMessageErrors = 5;

/** What `GameManager.health` reports */
export interface GameHealth {
    /** Whether a call to matchmaking now would get a game (one joinable, being built, or a free slot) */
    readonly canHandOut: boolean
    /**
     * Why not: `full` when every slot holds a live game nobody can join,
     * `stalled` when a game process is silent, being killed, or overdue
     */
    readonly reason?: "full" | "stalled"
    readonly games: {
        /** Slots (`maxGames`) */
        readonly max: number
        /** Games whose match is not over, joinable or not */
        readonly running: number
        /** Games of the matchmaking mode a player can join now */
        readonly joinable: number
        /** Games being built */
        readonly creating: number
    }
}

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

    /** When the current game was first handed to a party (`Date.now()`); undefined until then */
    partyHandOutAt?: number;

    /** When the worker last sent anything, a heartbeat or a status report (`Date.now()`) */
    lastHeard = Date.now();

    /** When the game now being built was asked for (`Date.now()`) */
    creatingSince = Date.now();

    /** Set once the worker has been killed for silence or a slow creation, so it is killed once */
    killed = false;

    /** Whether the worker has been heard from recently enough to be handed new players */
    get fresh(): boolean { return Date.now() - this.lastHeard <= staleAfterMs; }

    private _creationTimer?: ReturnType<typeof setTimeout>;

    get aliveCount(): number { return this._data.aliveCount; }
    /** Places the game holds for joins in flight and promised party places, as it last reported */
    get reserved(): number { return this._data.reserved ?? 0; }
    /** Sockets the current game has accepted with a place, as it last reported */
    get accepted(): number { return this._data.accepted ?? 0; }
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
        }).on("message", (message: unknown): void => {
            this.lastHeard = Date.now();
            if (isHeartbeat(message)) return;

            if (isStoppedMessage(message)) {
                for (const resolve of this._stopWaiters) resolve();
                this._stopWaiters.length = 0;
                return;
            }

            if (isKeyUse(message)) {
                this.spentKeys.add(message.key);
                if (message.open) this.keysInUse.add(message.key);
                else this.keysInUse.delete(message.key);
                return;
            }

            // An analytics event is handed to the primary's store, never merged
            // into the game's status
            if (isWorkerEvent(message)) {
                try {
                    gameManager.onEvent?.(message.event, message.at);
                } catch (e) {
                    serverWarn(`Game ${id}: an analytics event could not be recorded:`, e);
                }
                return;
            }

            const data = statusReport(message);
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
            for (const resolve of this._stopWaiters) resolve();
            this._stopWaiters.length = 0;
            serverWarn(`Game ${id} worker exited (${signal ?? `code ${code}`})`);
            gameManager.workerExited(this);
            for (const resolve of this.promiseCallbacks) resolve(undefined);
            this.promiseCallbacks.length = 0;
        }).on("error", (e: Error): void => {
            // Typically a message sent just as the worker died; its exit follows
            serverWarn(`Game ${id} worker error:`, e);
        });
    }

    /**
     * Ends the worker at once (`SIGKILL`), for one that is stuck. Its exit then
     * frees the slot and answers anyone waiting for it.
     */
    kill(why: string): void {
        if (this.dead || this.killed) return;
        this.killed = true;
        serverError(`Game ${this.id}: ${why}; killing its process`);
        try {
            this.worker.kill("SIGKILL");
        } catch (e) {
            serverWarn(`Game ${this.id}: could not kill its process:`, e);
        }
    }

    private _mismatched = false;

    private readonly _stopWaiters: Array<() => void> = [];

    /**
     * Asks the worker to end its game, so that every player in it leaves through
     * the game and their results are sent here. Resolves when the worker says it
     * is done, when it exits, or after `timeoutMs`, whichever comes first.
     */
    stop(timeoutMs: number): Promise<void> {
        if (this.dead) return Promise.resolve();
        return new Promise<void>(resolve => {
            const timer = setTimeout(resolve, timeoutMs);
            this._stopWaiters.push(() => {
                clearTimeout(timer);
                resolve();
            });
            this.sendMessage({ type: WorkerMessages.Shutdown });
        });
    }

    /** Stops a worker that takes too long to build its game (its exit then frees the slot). */
    private _watchCreation(): void {
        clearTimeout(this._creationTimer);
        this.creatingSince = Date.now();
        let deferred = false;
        const check = (): void => {
            if (!this.creating || this.dead) return;
            // Fired late: the main server was paused, and the worker's report
            // may be waiting behind this timer. Look again once it is read.
            const late = Date.now() - this.creatingSince - creationTimeoutMs;
            if (late > pausedAfterMs && !deferred) {
                deferred = true;
                this._creationTimer = setTimeout(check, pausedAfterMs);
                return;
            }
            this.kill(`the game was not ready within ${creationTimeoutMs / 1000} s`);
        };
        this._creationTimer = setTimeout(check, creationTimeoutMs);
    }

    /** Kills the worker if it has been silent for longer than `Supervision.silenceMs`. */
    checkHeartbeat(now = Date.now()): void {
        if (this.dead || this.killed) return;
        const silent = now - this.lastHeard;
        if (silent > Supervision.silenceMs) {
            this.kill(`no word from its process for ${Math.round(silent / 1000)} s`);
        }
    }

    /**
     * Whether the slot holds a game nobody uses that may be rebuilt in another
     * mode: not started, no player, and not handed to anyone for a while.
     */
    get idle(): boolean {
        return !this.dead
            && !this.killed
            && !this.creating
            && !this.over
            && !this.started
            && this.realPlayerCount === 0
            && Date.now() - this.lastBusy >= idleSlotReuseMs;
    }

    /**
     * Whether a hand-out made at `at` (`Date.now()`) is recent enough for its
     * receiver to still be connecting: within `idleSlotReuseMs`. A party lobby
     * keeps a game it was handed this long even if the game is idle.
     */
    handedOutWithin(at: number): boolean {
        return Date.now() - at < idleSlotReuseMs;
    }

    /** Builds a new game of the given mode in this slot, whose last game is over. */
    rebuild(teamMode: TeamMode): void {
        this.teamMode = teamMode;
        this.creating = true;
        this.generation++;
        this.partyHandOutAt = undefined;
        this._handOuts.length = 0;
        this.spentKeys.clear();
        this.keysInUse.clear();
        this._data = { ...this._data, reserved: 0, accepted: 0 };
        this._mismatched = false;
        this.lastBusy = Date.now();
        this._watchCreation();
        this.sendMessage({ type: WorkerMessages.NewGame, teamMode });
    }

    /** Party keys the current game has let a socket in with (reported by its process) */
    readonly spentKeys = new Set<string>();
    /** Of those, the keys whose socket is still open */
    readonly keysInUse = new Set<string>();

    /**
     * Lets the holders of `keys` into the current game with the party code
     * `teamID`, each key once, and takes back the unused keys in `revoke`.
     */
    admitParty(teamID: string, keys: readonly string[], revoke: readonly string[] = []): void {
        this.sendMessage({ type: WorkerMessages.PartyPlaces, teamID, places: keys.length, keys, revoke });
    }

    /**
     * Places handed out and not yet seen arriving, for `handOutHold`: one entry
     * per place, with when it was handed out and how many sockets the game had
     * accepted by then
     */
    private readonly _handOuts: Array<{ readonly at: number, readonly accepted: number }> = [];

    /**
     * Counts `count` places of this game as taken until that many more sockets
     * have arrived at it, or for at most `Tuning.match.handOutHold` seconds: the
     * game's own count reaches the main server only once the players connect.
     */
    holdPlaces(count: number): void {
        const entry = { at: Date.now(), accepted: this.accepted };
        for (let i = 0; i < count; i++) this._handOuts.push(entry);
    }

    /** Places handed out that have not arrived yet (within `handOutHold` seconds) */
    get heldPlaces(): number {
        const since = Date.now() - Tuning.match.handOutHold * 1000;
        while (this._handOuts.length && this._handOuts[0].at < since) this._handOuts.shift();
        if (!this._handOuts.length) return 0;
        // Sockets that arrived since the oldest hand-out still held fill those places
        return Math.max(0, this._handOuts.length - (this.accepted - this._handOuts[0].accepted));
    }

    sendMessage(message: WorkerMessage): void {
        // Nothing is sent to a process that has died or is being killed: in this
        // Bun a send to a closed channel raises an `error` event
        if (this.dead || this.killed || this.worker.isDead()) return;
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
     * Receives the analytics events game processes send (`match_start`,
     * `match_end`), with the time they happened. Set by the primary when
     * analytics are on; events are dropped otherwise.
     */
    onEvent?: (event: AnalyticsEvent, at: number) => void;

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

    /** Checks every game process's heartbeat; started by `supervise` */
    private _supervisor?: ReturnType<typeof setInterval>;

    /**
     * Starts watching the game processes: one silent for longer than
     * `Supervision.silenceMs` is killed, and its slot freed by its exit. Called
     * once by the primary.
     */
    supervise(): void {
        if (this._supervisor) return;
        const every = Math.max(100, Math.min(Supervision.heartbeatMs, 5000));
        let lastRound = Date.now();
        this._supervisor = setInterval(() => {
            const now = Date.now();
            const late = now - lastRound - every;
            lastRound = now;
            if (late > Math.max(every, pausedAfterMs)) {
                // The main server itself did not run for a while: the game
                // processes' heartbeats from that time are still unread. Count
                // silence from now rather than kill every game.
                serverWarn(`Game supervision ran ${Math.round(late / 1000)} s late (the main server was paused); silence is counted from now`);
                for (const game of this.games) {
                    if (game) game.lastHeard = now;
                }
                return;
            }
            for (const game of this.games) {
                try {
                    game?.checkHeartbeat(now);
                } catch (e) {
                    serverError(`Checking game ${game?.id} failed:`, e);
                }
            }
        }, every);
    }

    /**
     * Whether matchmaking can hand out a game of the matchmaking mode now, or
     * create one: what `GET /api/health` reports. Counts only, no player data.
     */
    health(): GameHealth {
        const now = Date.now();
        const mode = this.teamMode.current;
        const maxPlayers = Config.maxPlayersPerGame ?? Infinity;
        const maxGames = Config.maxGames;
        let running = 0;
        let joinable = 0;
        let creating = 0;
        let freeSlot = false;
        let stuck = false;

        for (let i = 0; i < maxGames; i++) {
            const game = this.games[i];
            if (!game || game.dead) {
                freeSlot = true;
                continue;
            }
            const silent = now - game.lastHeard > staleAfterMs;
            if (game.killed || silent) stuck = true;
            if (game.creating) {
                creating++;
                if (now - game.creatingSince > creationTimeoutMs) stuck = true;
                else if (game.teamMode === mode && !game.killed) freeSlot = true; // its callers will get it
                continue;
            }
            if (!game.over) running++;
            if (game.killed || silent) continue;
            if (game.over || game.idle) freeSlot = true;
            else if (game.teamMode === mode && game.allowJoin && game.aliveCount + game.reserved + game.heldPlaces + 1 <= maxPlayers) joinable++;
        }

        const canHandOut = joinable > 0 || freeSlot;
        return {
            canHandOut,
            reason: canHandOut ? undefined : stuck ? "stalled" : "full",
            games: { max: maxGames, running, joinable, creating }
        };
    }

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
            && !g.killed
            && g.fresh
            && !g.creating
            && g.teamMode === teamMode
            && g.allowJoin
            && g.aliveCount + g.reserved + g.heldPlaces + room <= maxPlayers
            && !(options.unstarted && g.started)
        );

        const game = eligibleGames.length
            ? pickRandomInArray(eligibleGames)
            : await this.newGame(teamMode);
        if (game) {
            // The places count as taken until the game's own count has them. A
            // party's places are held by the keys its lobby sends the game at once.
            if (!options.unstarted) game.holdPlaces(room);
            // Handed out: not idle for a while, so the caller can connect. For
            // parties only within `partyHoldMs` of the first party hand-out.
            const now = Date.now();
            if (options.unstarted) game.partyHandOutAt ??= now;
            if (!options.unstarted || now - (game.partyHandOutAt ?? now) < partyHoldMs) game.lastBusy = now;
        }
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
                    if (!game || (game.over && !game.creating && !game.killed)) {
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
            } else if ((game.over && !game.creating && !game.killed) || game.idle) {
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
     * Parties the primary has sent to the current game, by lobby code: the keys
     * their lobby gave its members that nobody has used yet. In a team game a
     * join with a code goes onto that party's team, so it is accepted only with
     * one of that party's keys, and each key only once. A member who comes back
     * after a reload gets a new key from the lobby. Unused keys hold their places
     * (see `Game.reservedPlaces`) while the game takes joins.
     */
    let partyKeys = new Map<string, Set<string>>();
    const countReserved = (): void => {
        let reserved = 0;
        for (const keys of partyKeys.values()) reserved += keys.size;
        game.reservedPlaces = reserved;
    };

    process.on("uncaughtException", e => {
        game.error("An unhandled error occurred. Details:", e);
        game.kill();
        // TODO Gracefully shut down the game
    });

    // In this Bun an unhandled promise rejection ends the process unless a
    // handler is registered (the `uncaughtException` handler is not called for
    // it). A rejection is most often one failed write or request: log it and
    // keep the match going rather than end it for every player in it.
    process.on("unhandledRejection", reason => {
        game.error("An unhandled promise rejection occurred. Details:", reason);
    });

    // A stop signal for the whole process group (Ctrl+C in a terminal, systemd
    // stopping a unit) reaches this process as well as the primary. While the
    // primary is there it ends the match first (`Shutdown`, so every player in
    // it gets a result) and then stops this process: the signal waits for that,
    // for at most `workerSignalGraceMs`. Once the match was ended, or without a
    // primary, a signal ends the process at once. (The process also ends when
    // its channel to the primary closes.)
    let shutdownDone = false;
    let signalled = false;
    const onStopSignal = (): void => {
        if (shutdownDone || !process.connected) process.exit(0);
        if (signalled) return;
        signalled = true;
        setTimeout(() => process.exit(0), workerSignalGraceMs);
    };
    process.on("SIGTERM", onStopSignal);
    process.on("SIGINT", onStopSignal);

    // Tells the primary this process is alive, from a timer of its own: a stuck
    // event loop stops it, and the primary then kills the process
    setInterval(() => {
        try {
            process.send?.(heartbeatMessage);
        } catch { /* the primary is gone; this process ends with it */ }
    }, Supervision.heartbeatMs);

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
                partyKeys = new Map();
                game.kill();
                try {
                    game = new Game(id, teamMode, map, mapOptions);
                } catch (e) {
                    // A game that cannot be built leaves nothing to serve: exit, so
                    // the primary frees the slot and answers its callers at once
                    game.error("The new game could not be built. Details:", e);
                    process.exit(1);
                }
                reportTeamMode(game);
                game.setGameData({ allowJoin: true });
                break;
            }
            case WorkerMessages.Shutdown: {
                game.kill();
                // The channel to the primary is ordered: this arrives after
                // every result the game just sent
                try {
                    process.send?.(stoppedMessage);
                } catch { /* the primary is gone already */ }
                shutdownDone = true;
                // Asked to stop by a signal already: the primary stops this
                // process next; leave on our own shortly if it does not
                if (signalled) setTimeout(() => process.exit(0), 1000);
                break;
            }
            case WorkerMessages.PartyPlaces: {
                if (typeof message.teamID !== "string") break;
                let keys = partyKeys.get(message.teamID);
                if (keys === undefined) partyKeys.set(message.teamID, keys = new Set());
                for (const key of Array.isArray(message.revoke) ? message.revoke : []) keys.delete(key);
                for (const key of Array.isArray(message.keys) ? message.keys : []) {
                    if (typeof key === "string" && key !== "") keys.add(key);
                }
                countReserved();
                break;
            }
        }
    });

    setInterval(() => {
        const memoryUsage = process.memoryUsage().rss;
        game.log(`RAM usage: ${Math.round(memoryUsage / 1024 / 1024 * 100) / 100} MB`);
    }, 60000);

    /**
     * What one game socket carries besides the player: its budget of frames
     * (see `framesPerSecond`), and whether it is already being closed for
     * sending too much.
     */
    interface GameSocketData extends PlayerSocketData {
        frameBudget: number
        frameBudgetAt: number
        /** Messages whose handling threw */
        errors: number
        closing: boolean
        /** Set when the socket is accepted only to be closed at once with this code and reason */
        refusal?: { readonly code: DisconnectCode, readonly reason: string }
        /** The party key this socket was let in with */
        partyKey?: string
    }

    /** Closes a game socket that sent more than the limits allow, with a reason a player can read. */
    const closeForTraffic = (socket: Bun.ServerWebSocket<GameSocketData>, what: string, reason = tooMuchTrafficReason): void => {
        const data = socket.data;
        if (data.closing) return;
        data.closing = true;
        const { player } = data;
        game.warn(`${player ? `"${player.name}"` : "A connection"} ${what}; closing the connection`);
        if (player) {
            player.disconnect(reason, DisconnectCode.TooMuchTraffic);
        } else {
            try {
                socket.close(DisconnectCode.TooMuchTraffic, reason);
            } catch { /* already closed */ }
        }
    };

    /**
     * Refusals because of the per-address limits are logged without the
     * address, and at most once a minute per limit, with the number refused.
     */
    const refusals = { sockets: 0, joins: 0, loggedAt: 0 };
    const noteRefusal = (kind: "sockets" | "joins"): void => {
        refusals[kind]++;
        const now = Date.now();
        if (now - refusals.loggedAt < 60000) return;
        game.warn(
            `Refused connections from one address over its limit: ${refusals.sockets} for open sockets,`,
            `${refusals.joins} for join attempts (since the last report)`
        );
        refusals.sockets = refusals.joins = 0;
        refusals.loggedAt = now;
    };

    const { maxSimultaneousConnections, maxJoinAttempts } = Config;
    const simultaneousConnections = maxSimultaneousConnections
        ? new RateLimiter(maxSimultaneousConnections)
        : undefined;
    const joinAttempts = maxJoinAttempts
        ? new RateLimiter(maxJoinAttempts.count, maxJoinAttempts.duration)
        : undefined;

    // Every game socket is pinged with a WebSocket control frame every few
    // seconds; the pongs give each player's round-trip time (see LinkStats).
    // Control frames are not part of the game's byte stream.
    const openSockets = new Set<Bun.ServerWebSocket<GameSocketData>>();
    setInterval(() => {
        for (const socket of openSockets) socket.data.link?.ping(socket);
    }, linkPingIntervalMs);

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

                // Over a per-address limit: the socket is accepted and closed at once
                // with a code of its own, because a browser cannot read the status of a
                // refused upgrade and would only see a socket that never opened. It
                // does not count as an open socket of that address.
                let refusal: { code: DisconnectCode, reason: string } | undefined;
                if (simultaneousConnections?.isLimited(ip)) {
                    noteRefusal("sockets");
                    refusal = { code: DisconnectCode.TooManyFromAddress, reason: tooManyFromAddressReason };
                } else if (joinAttempts?.isLimited(ip)) {
                    noteRefusal("joins");
                    refusal = { code: DisconnectCode.TooManyFromAddress, reason: tooManyFromAddressReason };
                }
                if (refusal === undefined) joinAttempts?.increment(ip);

                const punishment = refusal === undefined ? await getPunishment(ip) : undefined;
                if (punishment && punishment.message !== "noname") {
                    return new Response("403 Forbidden");
                }
                // The game may have stopped taking joins during that wait
                if (!game.allowJoin) {
                    return new Response("403 Forbidden");
                }

                // A party's code only counts in a team game, and only with a key its
                // lobby gave one of its members, once: a member removed from the party,
                // a stranger holding the code or a key used already is refused. A solo
                // game ignores a code alone, but refuses a party member's key: party
                // games are never solo, so the slot was rebuilt for plain Play after the
                // member was sent here, and the member must not play alone
                let teamID = searchParams.get("teamID") || undefined;
                let key: string | undefined;
                if (teamID !== undefined && refusal === undefined) {
                    if (game.teamMode === TeamMode.Solo) {
                        if (searchParams.has("key")) return new Response("403 Forbidden", { status: 403 });
                        teamID = undefined;
                    } else {
                        key = searchParams.get("key") ?? undefined;
                        if (key === undefined || !partyKeys.get(teamID)?.has(key)) {
                            return new Response("403 Forbidden", { status: 403 });
                        }
                    }
                }

                // Never more participants than the limit, counting bots, joins in
                // flight and places promised to party members (a key holder's own
                // place is among the latter)
                const max = Config.maxPlayersPerGame;
                if (refusal === undefined && max > 0 && game.placesTaken - (key === undefined ? 0 : 1) >= max) {
                    refusal = { code: DisconnectCode.GameFull, reason: gameFullReason };
                }

                const { role, isDev, nameColor } = parseRole(searchParams);
                const socketData: GameSocketData = {
                    ip,
                    teamID,
                    autoFill: Boolean(searchParams.get("autoFill")),
                    noName: punishment?.message === "noname",
                    role,
                    isDev,
                    nameColor,
                    lobbyClearing: searchParams.get("lobbyClearing") === "true",
                    weaponPreset: searchParams.get("weaponPreset") ?? "",
                    frameBudget: frameStartBudget,
                    frameBudgetAt: Date.now(),
                    errors: 0,
                    closing: false,
                    refusal,
                    partyKey: refusal === undefined ? key : undefined
                };

                // The socket counts against its address from the moment the upgrade
                // is accepted (a burst of upgrades cannot slip past the limit before
                // any of them opens); `close` gives it back. Its place in the match is
                // held from now on as well, and a party key is spent. A socket that is
                // to be refused takes none of these.
                const spendKey = (spend: boolean): void => {
                    if (key === undefined || teamID === undefined) return;
                    if (spend) partyKeys.get(teamID)?.delete(key);
                    else partyKeys.get(teamID)?.add(key);
                    countReserved();
                };
                if (refusal === undefined) {
                    simultaneousConnections?.increment(ip);
                    game.holdJoin(socketData);
                    spendKey(true);
                }
                if (!res.upgrade(req, { data: socketData })) {
                    if (refusal === undefined) {
                        simultaneousConnections?.decrement(ip);
                        game.releaseJoin(socketData);
                        spendKey(false);
                    }
                    return new Response("Expected a WebSocket upgrade", { status: 426 });
                }
                // The lobby learns the key is used, and later when its socket closes: a
                // member who left the match before it began needs a new one
                if (refusal === undefined && key !== undefined) {
                    process.send?.({ type: "keyUse", key, open: true } satisfies KeyUseMessage);
                }
            }
        },
        websocket: {
            // Frames larger than this are dropped by Bun itself (the socket is
            // closed); frames up to it are checked against `maxFrameBytes` below,
            // which closes with a reason the player can read
            maxPayloadLength: hardMaxFrameBytes,

            open(socket: Bun.ServerWebSocket<GameSocketData>) {
                const data = socket.data;
                if (data.refusal !== undefined) {
                    data.closing = true;
                    socket.close(data.refusal.code, data.refusal.reason);
                    return;
                }
                data.link = new LinkStats();
                openSockets.add(socket);
                data.player = game.addPlayer(socket);
                // data.player?.sendGameOverPacket(false); // uncomment to test game over screen
            },

            message(socket: Bun.ServerWebSocket<GameSocketData>, message: Buffer | string) {
                const data = socket.data;
                if (data.closing) return;

                if (typeof message === "string" || message.byteLength > maxFrameBytes) {
                    closeForTraffic(socket, typeof message === "string" ? "sent a text frame" : `sent a frame of ${message.byteLength} bytes`);
                    return;
                }

                // A budget of frames that refills at `framesPerSecond`, up to `frameBurst`
                // (it starts at `frameStartBudget`)
                const now = Date.now();
                data.frameBudget = Math.min(frameBurst, data.frameBudget + (now - data.frameBudgetAt) * framesPerSecond / 1000);
                data.frameBudgetAt = now;
                if (data.frameBudget < 1) {
                    closeForTraffic(socket, `sent more than ${framesPerSecond} frames a second`);
                    return;
                }
                data.frameBudget--;

                try {
                    // Read exactly the frame, even if its buffer is shared with others
                    const buffer = message.byteOffset === 0 && message.byteLength === message.buffer.byteLength
                        ? message.buffer as ArrayBuffer
                        : message.buffer.slice(message.byteOffset, message.byteOffset + message.byteLength) as ArrayBuffer;
                    game.onMessage(data.player, buffer);
                } catch (e) {
                    // A message the game read but could not handle: the first one
                    // is logged in full, the rest of that socket's only counted,
                    // and a socket that keeps doing it is closed
                    data.errors++;
                    if (data.errors === 1) game.warn("Error handling a message:", e);
                    if (data.errors >= maxMessageErrors) {
                        closeForTraffic(socket, `sent ${data.errors} messages the game could not handle`, unreadableReason);
                    }
                }
            },

            pong(socket, data) {
                // Typed loosely like Bun's default; the data is a GameSocketData
                (socket.data as unknown as GameSocketData | undefined)?.link?.pong(data);
            },

            close(socket: Bun.ServerWebSocket<GameSocketData>) {
                const { player, ip } = socket.data;
                // Refused at once: it was never counted anywhere
                if (socket.data.refusal !== undefined) return;
                openSockets.delete(socket);

                // A join still in flight gives its place back
                socket.data.inFlightIn?.releaseJoin(socket.data);

                if (player) game.removePlayer(player);
                const { partyKey } = socket.data;
                if (partyKey !== undefined) process.send?.({ type: "keyUse", key: partyKey, open: false } satisfies KeyUseMessage);
                // Counted when the upgrade was accepted, under whatever address it had
                simultaneousConnections?.decrement(ip);
            }
        }
    });

    game.setGameData({ allowJoin: true });
    game.log(`Listening on ${Config.hostname}:${Config.port + id + 1}`);
}
