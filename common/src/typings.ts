export type Orientation = 0 | 1 | 2 | 3;
export type Variation = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface PlayerModifiers {
    // Multiplicative
    maxHealth: number
    maxAdrenaline: number
    maxShield: number
    baseSpeed: number
    size: number
    reload: number
    fireRate: number
    adrenDrain: number

    // Additive
    minAdrenaline: number
    hpRegen: number
    shieldRegen: number
}

export interface PunishmentMessage {
    readonly message: "warn" | "temp" | "perma" | "vpn" | "noname"
    readonly reason?: string
    readonly reportID?: string
}

/**
 * Message types of the party lobby socket (`/team`, JSON text frames). The
 * numbers travel in the JSON, so a new type is appended at the end with the next
 * number; never insert, reorder or reuse one, or lobbies break between builds.
 */
export const enum CustomTeamMessages {
    Join = 0,
    Update = 1,
    Settings = 2,
    KickPlayer = 3,
    Start = 4,
    Started = 5,
    KeepAlive = 6,
    /**
     * Server to client: the leader started but no game could be had (every game
     * slot is busy). The lobby stays open and the leader may start again.
     */
    NoGame = 7,
    /**
     * Client to server: whether this member's page has everything a match needs
     * (`loaded`). A page that never sends it is taken to be ready, so older pages
     * are never waited for.
     */
    Loaded = 8
}

/**
 * Close code a page sends on its lobby socket when the player leaves the party
 * on purpose. Any other end (a reload, a lost connection) may keep the place of
 * a leader or of the last member for a while (see the server's `parties` tuning).
 */
export const LOBBY_LEAVE_CODE = 4100;

export interface CustomTeamPlayerInfo {
    id: number
    isLeader?: boolean
    ready: boolean
    name: string
    skin: string
    badge?: string
    nameColor?: number
    /** False while this member's page is still loading what a match needs; absent or true when it is ready */
    loaded?: boolean
    /** True while the member's page is gone (a reload) and their place is kept for them */
    away?: boolean
}

export type CustomTeamMessage =
    | {
        type: CustomTeamMessages.Join
        teamID: string
        isLeader: boolean
        autoFill: boolean
        locked: boolean
        forceStart: boolean
    }
    | {
        type: CustomTeamMessages.Update
        players: CustomTeamPlayerInfo[]
        isLeader: boolean
        ready: boolean
        forceStart: boolean
        /**
         * Present while the leader's Start waits for members whose pages are still
         * loading: milliseconds left before the match starts anyway. The leader can
         * start at once by pressing Start again.
         */
        waitMs?: number
    }
    | {
        type: CustomTeamMessages.Settings
        autoFill?: boolean
        locked?: boolean
        forceStart?: boolean
    }
    | {
        type: CustomTeamMessages.KickPlayer
        playerId: number
    }
    | {
        type: CustomTeamMessages.Start | CustomTeamMessages.KeepAlive
    }
    | {
        type: CustomTeamMessages.Started
        /**
         * This member's own key to the party's match, sent as `key` on `/play`
         * with the party's code. Each key admits one connection, once; a member
         * the lobby has no key for (one who joined after the start) gets none.
         */
        key?: string
    }
    | {
        type: CustomTeamMessages.NoGame
        /** Why, for logs and future clients; currently always "no_game_available" */
        reason: string
    }
    | {
        type: CustomTeamMessages.Loaded
        loaded: boolean
    };
