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
    NoGame = 7
}

export interface CustomTeamPlayerInfo {
    id: number
    isLeader?: boolean
    ready: boolean
    name: string
    skin: string
    badge?: string
    nameColor?: number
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
        type: CustomTeamMessages.Start | CustomTeamMessages.Started | CustomTeamMessages.KeepAlive
    }
    | {
        type: CustomTeamMessages.NoGame
        /** Why, for logs and future clients; currently always "no_game_available" */
        reason: string
    };
