import { type TeamMode } from "@common/constants";
import { CustomTeamMessages, type CustomTeamMessage, type CustomTeamPlayerInfo } from "@common/typings";
import { removeFrom } from "@common/utils/misc";
import { random } from "@common/utils/random";
import type { GameContainer, GameManager } from "./gameManager";
import { type Player } from "./objects/player";
import { serverError, serverLog } from "./utils/serverHelpers";
import { Tuning } from "./data/tuning";
import { randomBytes } from "node:crypto";

export class Team {
    readonly id: number;

    private readonly _players: Player[] = [];
    get players(): readonly Player[] { return this._players; }

    readonly _indexMapping = new Map<Player, number>();

    kills = 0;

    readonly autoFill: boolean;

    constructor(id: number, autoFill = true) {
        this.id = id;
        this.autoFill = autoFill;
    }

    addPlayer(player: Player): void {
        player.colorIndex = this.getNextAvailableColorIndex();
        this._indexMapping.set(player, this._players.push(player) - 1);
        this.setDirty();
    }

    removePlayer(player: Player): boolean {
        const index = this._indexMapping.get(player);
        const exists = index !== undefined;
        if (exists) {
            this._players.splice(index, 1);
            this._indexMapping.delete(player);

            /*
                [a, b, c, d, e, f] // -> player array
                [
                    a -> 0,
                    b -> 1,
                    c -> 2,
                    d -> 3,
                    e -> 4,
                    f -> 5
                ]

                remove player c

                [a, b, d, e, f]
                [
                    a -> 0,
                    b -> 1,
                    c -> 2,
                    d -> 3,
                    e -> 4,
                    f -> 5
                ]

                now we just need to refresh the mappings, but we skip 0, 1, and 2

                [a, b, d, e, f]
                [
                    a -> 0,
                    b -> 1,
                    d -> 3 - 1,
                    e -> 4 - 1,
                    f -> 5 - 1
                ]

                which gives
                [a, b, d, e, f]
                [
                    a -> 0,
                    b -> 1,
                    d -> 2,
                    e -> 3,
                    f -> 4
                ]

                which is correct

                this obviously only works with a specific configuration of the array and map (that
                being the one used in the example), but since we control the insertion of data into
                those collections, we can ensure that it always finds itself in such a configuration
                (which also just so happens to be the easiest and simplest)

                it could possibly to use a sparse array with a list of vacant indices in order to
                minimize array resizes with push and splice, but i can't be bothered to implement that
                haha
            */
            for (const [player, mapped] of this._indexMapping.entries()) { // refresh mapping
                if (mapped <= index) continue;
                this._indexMapping.set(player, mapped - 1);
                this.reassignColorIndexes();
            }
        }

        return exists;
    }

    setDirty(): void {
        for (const player of this.players) {
            player.dirty.teammates = true;
        }
    }

    // Team color indexes must be checked and updated in order not to have duplicates.
    getNextAvailableColorIndex(): number {
        const existingIndexes = this.players.map(player => player.colorIndex);
        let newIndex = 0;
        while (existingIndexes.includes(newIndex)) {
            newIndex++;
        }
        return newIndex;
    }

    reassignColorIndexes(): void {
        this.players.forEach((player, index) => {
            player.colorIndex = index;
        });
    }

    hasLivingPlayers(): boolean {
        return this.players.some(player => !player.dead && !player.disconnected);
    }

    getLivingPlayers(): Player[] {
        return this.players.filter(player => !player.dead && !player.disconnected);
    }
}

/**
 * Called when a party lobby is created and when a player joins an existing
 * lobby by its code. `playerId` is the anonymous player id from the token the
 * client sent with the lobby request, or undefined when it sent none or a bad
 * one. Empty by default; whatever records these events assigns them. They are
 * called from the primary process: they must return quickly, and anything they
 * throw or reject with is logged, never passed on.
 */
export const PartyHooks: {
    created: (playerId: string | undefined, teamCode: string) => void
    joined: (playerId: string | undefined, teamCode: string) => void
} = {
    created() { /* assigned by the analytics module */ },
    joined() { /* assigned by the analytics module */ }
};

/** Calls a party hook without letting an error in it reach the caller. */
export function callPartyHook(hook: keyof typeof PartyHooks, playerId: string | undefined, teamCode: string): void {
    try {
        const result = PartyHooks[hook](playerId, teamCode) as unknown;
        if (result instanceof Promise) {
            result.catch((e: unknown) => serverError(`Party hook "${hook}" failed:`, e));
        }
    } catch (e) {
        serverError(`Party hook "${hook}" failed:`, e);
    }
}

/** What a lobby socket carries from the upgrade request to the moment it opens. */
export interface LobbyRequest {
    readonly ip: string
    /** `addressKey` of `ip`, under which a new lobby counts against `maxCustomTeams` */
    readonly creatorKey: string
    /** Code of the lobby to join; undefined to create a new one */
    readonly teamID?: string
    /** A page rejoining its own lobby after a reload; not an invite joined */
    readonly rejoin: boolean
    readonly name: string
    readonly skin: string
    readonly badge?: string
    readonly nameColor?: number
    /** Anonymous player id from a verified token */
    readonly playerId?: string
}

export interface CustomTeamPlayerContainer {
    readonly request: LobbyRequest
    /** Set once the socket is open and the player is in a lobby */
    player?: CustomTeamPlayer
    /** Messages received in the current one-second window */
    messageCount: number
    messageWindowStart: number
}

/** How a member's lobby socket ended: a choice to leave, a removal by the leader, or a lost page (a reload, a dropped connection) */
export type LeaveKind = "left" | "kicked" | "lost";

/** A new key to a party's match: 128 random bits, URL-safe */
function newPartyKey(): string {
    return randomBytes(16).toString("base64url");
}

/**
 * A party lobby in the primary process. When its leader starts, the party is
 * sent to a game of its own team mode (`teamMode`), where it plays as one team:
 * an unstarted game of that mode with room for everyone, or a new one.
 *
 * The leader's Start waits for members whose pages are still loading what a
 * match needs (they say so with `Loaded`), for at most `parties.readyWait`
 * seconds; Start again starts at once. Each member is sent a key of their own
 * to the match, which the game accepts once; a Start while that match has not
 * begun starts nothing new (see `_topUp`). A lobby that loses its leader, or its
 * last member, or any member while the Start waits, keeps that place for
 * `parties.keepPlaceFor` seconds for the same player (by verified anonymous id)
 * to come back to.
 */
export class CustomTeam {
    /** Length of a lobby code; codes use `a-z` and `0-9` */
    static readonly codeLength = 6;
    private static readonly _idChars = "abcdefghijklmnopqrstuvwxyz0123456789";
    private static readonly _idCharMax = this._idChars.length - 1;

    /** Makes a code that `taken` does not reject. */
    static newCode(taken: (code: string) => boolean): string {
        let code: string;
        do {
            code = Array.from(
                { length: CustomTeam.codeLength },
                () => CustomTeam._idChars.charAt(random(0, CustomTeam._idCharMax))
            ).join("");
        } while (taken(code));
        return code;
    }

    /** Members in order; the first is the leader. A member whose page is gone but whose place is kept is `away`. */
    readonly players: CustomTeamPlayer[] = [];

    autoFill = false;
    locked = false;
    /** On by default: the leader's Start starts the game without waiting for everyone to be ready */
    forceStart = true;

    /** Called once the lobby has nobody left, not even a kept place; the server then forgets it */
    onEmpty?: (team: CustomTeam) => void;
    /** Called when a member's page goes or comes back, so the server can tell whether anyone is here (`present`) */
    onPresence?: (team: CustomTeam) => void;

    /**
     * The party's game, remembered while it takes joins, with when this lobby was
     * handed it (`Date.now()`)
     */
    private _game?: { readonly container: GameContainer, readonly generation: number, readonly at: number };
    /**
     * Keys to the party's current game: by member, and by the anonymous id of the
     * member it was given to, so a member who comes back after a reload gets a new one
     */
    private readonly _keys = new Map<CustomTeamPlayer, string>();
    private readonly _keysById = new Map<string, string>();
    private _starting = false;
    /** The leader's Start waiting for members still loading: when it starts anyway */
    private _wait?: { readonly until: number, readonly timer: ReturnType<typeof setTimeout> };
    private _disposed = false;
    private readonly _keepAliveInterval: ReturnType<typeof setInterval>;

    /**
     * Id of the party's game while that same game still takes joins, so a member
     * who is slow to follow still gets in; undefined otherwise. Asking does not
     * keep the game: an unstarted game nobody has connected to goes once it is
     * idle (see `GameContainer.idle`), and the leader must start again. For
     * `idleSlotReuseMs` after this lobby was handed the game it stays the party's
     * even if idle (an unstarted game an earlier party left), so the members can
     * connect; the hand-out holds nothing, so the slot may still be rebuilt for
     * someone else meanwhile (`GameManager.newGame`), which ends it here too.
     * Forgetting the game here (a lookup by the lobby's code, or its next Start)
     * writes one line to the server log with the game's slot and the reason;
     * closing the lobby or a new Start that replaces the game writes nothing.
     */
    get gameID(): number | undefined {
        const game = this._game;
        if (game === undefined) return undefined;

        const { container, generation, at } = game;
        let reason: string | undefined;
        if (
            this.gameManager.games[container.id] !== container
            || container.generation !== generation
            || container.creating
            || container.teamMode !== this.teamMode
        ) {
            reason = "its slot was rebuilt";
        } else if (!container.allowJoin) {
            reason = "it no longer takes joins";
        } else if (container.idle && !container.handedOutWithin(at)) {
            reason = "it sat empty and unstarted for 15 s";
        }
        if (reason !== undefined) {
            // The lobby's code and the players' names stay out of the log
            serverLog(`A party lobby forgot game ${container.id}: ${reason}`);
            this._forgetGame();
            return undefined;
        }
        return container.id;
    }

    /** Members whose page is here (not away) */
    get present(): CustomTeamPlayer[] {
        return this.players.filter(p => !p.away);
    }

    /** Whether the leader's Start is waiting for members still loading */
    get waiting(): boolean { return this._wait !== undefined; }

    constructor(
        readonly gameManager: GameManager,
        readonly id: string,
        /** Team mode of the games this party is sent to */
        readonly teamMode: TeamMode,
        /** Key of the address that opened the lobby (`addressKey`), for the per-address lobby limit */
        readonly creatorKey: string
    ) {
        // Send a keep alive message every minute so the WebSocket connection isn't terminated
        this._keepAliveInterval = setInterval(() => {
            this._publishMessage({ type: CustomTeamMessages.KeepAlive });
        }, 60000);
    }

    /** The member whose place is kept for this anonymous id, if any */
    awayMember(playerId: string | undefined): CustomTeamPlayer | undefined {
        if (playerId === undefined) return undefined;
        return this.players.find(p => p.away && p.playerId === playerId);
    }

    addPlayer(player: CustomTeamPlayer): void {
        this.players.push(player);
        this._welcome(player);
        this.onPresence?.(this);
    }

    /**
     * Gives a kept place back to its member, on a new socket: the same place in
     * the list, so a leader leads again.
     */
    reclaim(player: CustomTeamPlayer, socket: Bun.ServerWebSocket<CustomTeamPlayerContainer>): void {
        clearTimeout(player.awayTimer);
        player.awayTimer = undefined;
        player.away = false;
        player.socket = socket;
        this._welcome(player);
        this.onPresence?.(this);
    }

    private _welcome(player: CustomTeamPlayer): void {
        player.sendMessage({
            type: CustomTeamMessages.Join,
            teamID: this.id,
            isLeader: player.isLeader,
            autoFill: this.autoFill,
            locked: this.locked,
            forceStart: this.forceStart
        });
        this._publishPlayerUpdate();
        this._offerKey(player);
    }

    /**
     * A member's socket closed. A lost page of the leader, of the last member here,
     * or of any member while the leader's Start waits (a slow page reloading), keeps
     * its place for `parties.keepPlaceFor` seconds when the member has an anonymous
     * id to come back with; anything else removes the member.
     */
    memberLeft(player: CustomTeamPlayer, kind: LeaveKind): void {
        if (this._disposed || !this.players.includes(player) || player.away) return;
        player.socket = undefined;

        const keep = kind === "lost"
            && player.playerId !== undefined
            && (player.isLeader || this.present.length === 1 || this._wait !== undefined);
        if (!keep) {
            this.removePlayer(player, kind);
            return;
        }

        player.away = true;
        player.loaded = undefined;
        player.awayTimer = setTimeout(() => {
            player.awayTimer = undefined;
            if (player.away) this.removePlayer(player, "lost");
        }, Tuning.parties.keepPlaceFor * 1000);
        // Nobody can start for a leader who is not here
        if (player.isLeader) this._endWait();
        this._publishPlayerUpdate();
        this.onPresence?.(this);
    }

    /**
     * Takes a member out of the lobby. A member who left or was removed keeps no
     * key to the party's match; one whose page was lost gets a new key if they
     * come back while the match takes joins.
     */
    removePlayer(player: CustomTeamPlayer, kind: LeaveKind = "kicked"): void {
        if (!this.players.includes(player)) return;
        removeFrom(this.players, player);
        clearTimeout(player.awayTimer);
        player.awayTimer = undefined;
        player.away = false;

        const key = this._keys.get(player);
        if (key !== undefined) {
            this._keys.delete(player);
            this._game?.container.admitParty(this.id, [], [key]);
            if (kind !== "lost" && player.playerId !== undefined && this._keysById.get(player.playerId) === key) {
                this._keysById.delete(player.playerId);
            }
        }

        if (!this.players.length) {
            this.dispose();
            this.onEmpty?.(this);
            return;
        }

        if (this._wait !== undefined && (!this.players[0] || this.players[0].away)) this._endWait();
        this._publishPlayerUpdate();
        this.onPresence?.(this);
        this._startIfEveryoneLoaded();
    }

    /** Stops the lobby's timers. */
    dispose(): void {
        this._disposed = true;
        clearInterval(this._keepAliveInterval);
        clearTimeout(this._wait?.timer);
        this._wait = undefined;
        for (const player of this.players) {
            clearTimeout(player.awayTimer);
            player.awayTimer = undefined;
        }
        this._forgetGame();
    }

    /**
     * Handles a parsed message from a member's socket. Nothing in it is trusted:
     * a message of the wrong shape is ignored. Never throws or rejects.
     */
    handleMessage(player: CustomTeamPlayer, message: unknown): void {
        this._onMessage(player, message).catch((e: unknown) => {
            serverError("Error handling a party lobby message. Details:", e);
        });
    }

    private async _onMessage(player: CustomTeamPlayer, message: unknown): Promise<void> {
        if (typeof message !== "object" || message === null) return;
        const data = message as Record<string, unknown>;
        if (this._disposed || player.away || !this.players.includes(player)) return;

        switch (data.type) {
            case CustomTeamMessages.Settings: {
                if (!player.isLeader) break; // Only leader can change settings

                const { autoFill, locked, forceStart } = data;
                for (const value of [autoFill, locked, forceStart]) {
                    if (value !== undefined && typeof value !== "boolean") return;
                }

                if (typeof autoFill === "boolean") this.autoFill = autoFill;
                if (typeof locked === "boolean") this.locked = locked;
                if (typeof forceStart === "boolean") {
                    this.forceStart = player.ready = forceStart;
                    this._publishPlayerUpdate();
                }

                this._publishMessage({
                    type: CustomTeamMessages.Settings,
                    autoFill: this.autoFill,
                    locked: this.locked,
                    forceStart: this.forceStart
                });
                break;
            }
            case CustomTeamMessages.KickPlayer: {
                if (!player.isLeader) break;

                const id = data.playerId;
                if (typeof id !== "number" || !Number.isInteger(id)) break;
                const toRemove = this.players[id];
                if (!toRemove || toRemove.isLeader) break;

                const socket = toRemove.socket;
                this.removePlayer(toRemove, "kicked");
                socket?.close(1000, "kicked");
                break;
            }
            case CustomTeamMessages.Loaded: {
                if (typeof data.loaded !== "boolean" || data.loaded === player.loaded) break;
                player.loaded = data.loaded;
                this._publishPlayerUpdate();
                this._startIfEveryoneLoaded();
                break;
            }
            case CustomTeamMessages.Start: {
                if (this._gameNotBegun() !== undefined) {
                    // The party's match was started and has not begun: a Start again
                    // (a double tap, a stray message) starts nothing new
                    this._topUp(player);
                } else if (player.isLeader && this.forceStart) {
                    if (this._wait !== undefined) {
                        // Start again while waiting: start now, whoever is still loading
                        this._endWait();
                        await this._startGame();
                    } else if (this._notLoaded() === 0) {
                        await this._startGame();
                    } else {
                        this._beginWait();
                    }
                } else {
                    player.ready = !player.ready;
                    if (this.players.every(p => p.ready)) {
                        await this._startGame();
                    }
                }
                this._publishPlayerUpdate();
                break;
            }
        }
    }

    /**
     * Members still loading: those here whose pages said so, and those whose page
     * is gone for a moment (a reload), whose place is kept
     */
    private _notLoaded(): number {
        return this.players.filter(p => p.away || p.loaded === false).length;
    }

    /** The party's game, while it takes joins and its match has not begun */
    private _gameNotBegun(): GameContainer | undefined {
        if (this.gameID === undefined || this._game === undefined) return undefined;
        const { container } = this._game;
        return container.started ? undefined : container;
    }

    /**
     * A Start while the party's match has not begun: keys only for the members
     * here who have none (they joined the lobby after the start), and a new one
     * for the member who sent it if they used theirs and have left the match
     * since (before it began). Nobody else is sent anything: their keys stay
     * valid, so no place is held twice.
     */
    private _topUp(sender: CustomTeamPlayer): void {
        const container = this._gameNotBegun();
        if (container === undefined) return;
        const fresh = this.present.filter(member => {
            const key = this._keys.get(member);
            return key === undefined
                || (member === sender && container.spentKeys.has(key) && !container.keysInUse.has(key));
        });
        if (!fresh.length) return;

        const keys: string[] = [];
        for (const member of fresh) {
            const key = newPartyKey();
            keys.push(key);
            this._keys.set(member, key);
            if (member.playerId !== undefined) this._keysById.set(member.playerId, key);
        }
        container.admitParty(this.id, keys);
        for (const member of fresh) {
            member.sendMessage({ type: CustomTeamMessages.Started, key: this._keys.get(member) });
        }
    }

    private _beginWait(): void {
        const waitMs = Tuning.parties.readyWait * 1000;
        const timer = setTimeout(() => {
            this._wait = undefined;
            this._startGame()
                .then(() => this._publishPlayerUpdate())
                .catch((e: unknown) => serverError("Starting a party's match failed:", e));
        }, waitMs);
        this._wait = { until: Date.now() + waitMs, timer };
        this._publishPlayerUpdate();
    }

    private _endWait(): void {
        if (this._wait === undefined) return;
        clearTimeout(this._wait.timer);
        this._wait = undefined;
    }

    /** While the leader's Start waits: starts as soon as nobody here is still loading. */
    private _startIfEveryoneLoaded(): void {
        if (this._wait === undefined || this._notLoaded() > 0) return;
        this._endWait();
        this._startGame()
            .then(() => this._publishPlayerUpdate())
            .catch((e: unknown) => serverError("Starting a party's match failed:", e));
    }

    /**
     * Forgets the party's game. Keys nobody used are taken back while that same
     * game is still in its slot (an unstarted game gone idle, a match the party
     * moved on from), so they hold no places there.
     */
    private _forgetGame(): void {
        const game = this._game;
        if (game !== undefined && this._keys.size > 0) {
            const { container, generation } = game;
            if (this.gameManager.games[container.id] === container && container.generation === generation && !container.dead) {
                container.admitParty(this.id, [], [...this._keys.values()]);
            }
        }
        this._game = undefined;
        this._keys.clear();
        this._keysById.clear();
    }

    private async _startGame(): Promise<void> {
        // A second Start while a game is being found would ask for two games
        if (this._starting) return;
        this._starting = true;

        let gameID: number | undefined;
        try {
            gameID = await this.gameManager.findGame(this.teamMode, { unstarted: true, room: this.players.length });
        } finally {
            this._starting = false;
        }
        if (!this.players.length || this._disposed) return; // everyone left while the game was being found

        for (const player of this.players) {
            player.ready = false;
        }

        const container = gameID === undefined ? undefined : this.gameManager.games[gameID];
        if (container === undefined || container.teamMode !== this.teamMode) {
            // Every slot is busy: say so, and keep the lobby so the leader can try again
            this._forgetGame();
            this._publishMessage({ type: CustomTeamMessages.NoGame, reason: "no_game_available" });
            return;
        }

        // Keys of an earlier Start that nobody used are taken back first
        this._forgetGame();
        this._game = { container, generation: container.generation, at: Date.now() };

        // Every member, here or away, gets a key of their own; the game lets in
        // the holders of these keys with the party's code, each once, and nobody else
        for (const player of this.players) {
            const key = newPartyKey();
            this._keys.set(player, key);
            if (player.playerId !== undefined) this._keysById.set(player.playerId, key);
        }
        container.admitParty(this.id, [...this._keys.values()]);
        for (const player of this.players) {
            player.sendMessage({ type: CustomTeamMessages.Started, key: this._keys.get(player) });
        }
    }

    /**
     * A member who had a key to the party's match, coming back (a reload) while
     * it still takes joins: a new key for them, the old one taken back if unused.
     */
    private _offerKey(player: CustomTeamPlayer): void {
        if (player.playerId === undefined) return;
        const old = this._keysById.get(player.playerId);
        if (old === undefined || this.gameID === undefined || this._game === undefined) return;

        const key = newPartyKey();
        for (const [member, value] of this._keys) {
            if (value === old) this._keys.delete(member);
        }
        this._keys.set(player, key);
        this._keysById.set(player.playerId, key);
        this._game.container.admitParty(this.id, [key], [old]);
        player.sendMessage({ type: CustomTeamMessages.Started, key });
    }

    private _publishPlayerUpdate(): void {
        if (this._disposed) return;
        const players: CustomTeamPlayerInfo[] = [];
        for (let id = 0, len = this.players.length; id < len; id++) {
            const p = this.players[id];
            players.push({
                id,
                isLeader: p.isLeader,
                ready: p.ready,
                name: p.name,
                skin: p.skin,
                badge: p.badge,
                nameColor: p.nameColor,
                loaded: p.loaded === false ? false : undefined,
                away: p.away || undefined
            });
        }

        const waitMs = this._wait === undefined ? undefined : Math.max(0, this._wait.until - Date.now());
        for (const player of this.players) {
            player.sendMessage({
                type: CustomTeamMessages.Update,
                players,
                isLeader: player.isLeader,
                ready: player.ready,
                forceStart: this.forceStart,
                waitMs
            });
        }
    }

    private _publishMessage(message: CustomTeamMessage): void {
        for (const player of this.players) {
            player.sendMessage(message);
        }
    }
}

export class CustomTeamPlayer {
    get id(): number { return this.team.players.indexOf(this); }
    get isLeader(): boolean { return this.id === 0; }
    socket?: Bun.ServerWebSocket<CustomTeamPlayerContainer>;
    ready = false;
    /** Whether the page has what a match needs; undefined until it says (older pages never do, and count as ready) */
    loaded?: boolean;
    /** The page is gone and the place is kept until `awayTimer` fires */
    away = false;
    awayTimer?: ReturnType<typeof setTimeout>;

    constructor(
        readonly ip: string,
        readonly team: CustomTeam,
        readonly name: string,
        readonly skin: string,
        readonly badge?: string,
        readonly nameColor?: number,
        /** Anonymous player id from a verified token, if the client sent one */
        readonly playerId?: string
    ) {}

    sendMessage(message: CustomTeamMessage): void {
        this.socket?.send(JSON.stringify(message));
    }
}
