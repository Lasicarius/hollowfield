import { type TeamMode } from "@common/constants";
import { CustomTeamMessages, type CustomTeamMessage, type CustomTeamPlayerInfo } from "@common/typings";
import { removeFrom } from "@common/utils/misc";
import { random } from "@common/utils/random";
import type { GameContainer, GameManager } from "./gameManager";
import { type Player } from "./objects/player";
import { serverError } from "./utils/serverHelpers";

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

/**
 * A party lobby in the primary process. When its leader starts, the party is
 * sent to a game of its own team mode (`teamMode`), where it plays as one team:
 * an unstarted game of that mode with room for everyone, or a new one.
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

    readonly players: CustomTeamPlayer[] = [];

    autoFill = false;
    locked = false;
    /** On by default: the leader's Start starts the game without waiting for everyone to be ready */
    forceStart = true;

    /** The party's game, remembered while it takes joins */
    private _game?: { readonly container: GameContainer, readonly generation: number };
    private _starting = false;
    private readonly _keepAliveInterval: ReturnType<typeof setInterval>;

    /**
     * Id of the party's game while that same game still takes joins, so a member
     * who is slow to follow still gets in; undefined otherwise. Asking does not
     * keep the game: an unstarted game nobody has connected to goes once it is
     * idle (see `GameContainer.idle`), and the leader must start again.
     */
    get gameID(): number | undefined {
        const game = this._game;
        if (game === undefined) return undefined;

        const { container, generation } = game;
        if (
            this.gameManager.games[container.id] !== container
            || container.generation !== generation
            || container.creating
            || !container.allowJoin
            || container.teamMode !== this.teamMode
            || container.idle
        ) {
            this._game = undefined;
            return undefined;
        }
        return container.id;
    }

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

    addPlayer(player: CustomTeamPlayer): void {
        this.players.push(player);
        player.sendMessage({
            type: CustomTeamMessages.Join,
            teamID: this.id,
            isLeader: player.isLeader,
            autoFill: this.autoFill,
            locked: this.locked,
            forceStart: this.forceStart
        });
        this._publishPlayerUpdate();
    }

    removePlayer(player: CustomTeamPlayer): void {
        if (!this.players.includes(player)) return;
        removeFrom(this.players, player);

        if (!this.players.length) {
            this.dispose();
            return;
        }

        this._publishPlayerUpdate();
    }

    /** Stops the lobby's timers. */
    dispose(): void {
        clearInterval(this._keepAliveInterval);
        this._game = undefined;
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

                this.removePlayer(toRemove);
                toRemove.socket?.close(1000, "kicked");
                break;
            }
            case CustomTeamMessages.Start: {
                if (player.isLeader && this.forceStart) {
                    await this._startGame();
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
        if (!this.players.length) return; // everyone left while the game was being found

        for (const player of this.players) {
            player.ready = false;
        }

        const container = gameID === undefined ? undefined : this.gameManager.games[gameID];
        if (container === undefined || container.teamMode !== this.teamMode) {
            // Every slot is busy: say so, and keep the lobby so the leader can try again
            this._game = undefined;
            this._publishMessage({ type: CustomTeamMessages.NoGame, reason: "no_game_available" });
            return;
        }

        this._game = { container, generation: container.generation };
        // The game lets in this many members with the party's code, and no more:
        // one kicked before the start, or anyone else holding the code, is refused
        container.admitParty(this.id, this.players.length);
        this._publishMessage({ type: CustomTeamMessages.Started });
    }

    private _publishPlayerUpdate(): void {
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
                nameColor: p.nameColor
            });
        }

        for (const player of this.players) {
            player.sendMessage({
                type: CustomTeamMessages.Update,
                players,
                isLeader: player.isLeader,
                ready: player.ready,
                forceStart: this.forceStart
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
