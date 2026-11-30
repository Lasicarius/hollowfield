import { platformTag } from "@common/handshake";
import { DamageSources } from "@common/packets/killPacket";
import { appendFile, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { type Player } from "../objects/player";
import { GamePlugin } from "../pluginManager";
import { matchLogPath, region } from "../utils/net";

/**
 * One line per player per match in the match log.
 *
 * `playerId` is the server-issued anonymous id (null when the client had no
 * valid token). Nothing here identifies a person: no IP address, no account.
 */
interface MatchResult {
    /** ISO timestamp of when the result was decided */
    readonly time: string
    readonly region: string
    readonly game: number
    readonly map: string
    readonly teamMode: number
    readonly playerId: string | null
    readonly name: string
    readonly platform: string
    readonly input: "touch" | "keyboard+mouse"
    readonly build: string
    /**
     * How the player's match ended. `left` means the player closed the connection
     * while still alive, whatever the game did with the body afterwards.
     */
    readonly outcome: "won" | "died" | "left"
    /** Final placement; 1 is the winner. Null when the player left a map where leaving does not kill */
    readonly rank: number | null
    /** Kills of participants (real players and bots) */
    readonly kills: number
    /** Zombies killed; these are not in `kills` */
    readonly zombieKills: number
    /** Real players that had joined this match when the result was decided, this player included */
    readonly realPlayers: number
    /** Bots that had joined this match when the result was decided */
    readonly bots: number
    readonly damageDone: number
    readonly damageTaken: number
    /** Seconds between joining and the result */
    readonly timeAlive: number
    /**
     * What killed the player: for `died`, and for `left` on maps where leaving kills
     * (`disconnect`, or the attacker's kind when an attacker gets the credit). The
     * attacker's kind is `player` (a real player), `bot` or `zombie`; `self` is the
     * player's own doing; the rest are damage sources such as `gas`.
     */
    readonly cause?: string
    /** The killer's anonymous id, when another identified real player got the kill */
    readonly killerId?: string
}

/**
 * Built-in plugin, loaded for every game: writes each real player's result to
 * the match log (`matchLog` in the server config, JSON lines) and to stdout.
 *
 * This is the hook progression and cross-device linking will read from later.
 * It only listens to events; it changes nothing in the game.
 */
export default class MatchLogPlugin extends GamePlugin {
    protected override initListeners(): void {
        if (matchLogPath !== undefined) {
            try {
                mkdirSync(dirname(matchLogPath), { recursive: true });
            } catch (e) {
                this.game.warn(`Match log directory for ${matchLogPath} could not be created:`, e);
            }
        }

        this.on("player_did_win", player => {
            this.record(player, "won", 1);
        });

        this.on("player_did_die", ({ player, source }) => {
            let cause: string | undefined;
            let killerId: string | undefined;
            if (typeof source === "number") {
                cause = DamageSources[source]?.toLowerCase();
            } else if (source !== undefined && "isPlayer" in source && source.isPlayer) {
                const killer = source as Player;
                if (killer === player) {
                    cause = "self";
                } else if (killer.isZombie) {
                    cause = "zombie";
                } else if (killer.isBot) {
                    cause = "bot";
                } else {
                    cause = "player";
                    killerId = killer.playerId;
                }
            } else if (source !== undefined) {
                cause = "object";
            }

            // Leaving normally kills the player (see Game.removePlayer), and the
            // connection is marked gone before that death: such a death is a
            // departure, not a defeat.
            this.record(player, player.disconnected ? "left" : "died", this.game.aliveCount + 1, cause, killerId);
        });

        // This catches the other departures: maps with a fixed spawn, where leaving does not kill.
        this.on("player_disconnect", player => {
            if (player.dead) return;
            this.record(player, "left", null);
        });
    }

    record(player: Player, outcome: MatchResult["outcome"], rank: number | null, cause?: string, killerId?: string): void {
        // Server-side bots have no socket and are not players in this sense. Neither
        // is a connection that was refused or closed before it joined: the game
        // still "kills" it on the way out, but it never played.
        if (player.socket === undefined || !player.joined || player.resultLogged) return;
        player.resultLogged = true;

        const game = this.game;
        const result: MatchResult = {
            time: new Date(game.now).toISOString(),
            region: region.id,
            game: game.id,
            map: game.mapName,
            teamMode: game.teamMode,
            playerId: player.playerId ?? null,
            name: player.name,
            platform: player.platform === undefined ? "unknown" : platformTag(player.platform),
            input: player.isMobile ? "touch" : "keyboard+mouse",
            build: player.buildId ?? "",
            outcome,
            rank,
            kills: player.kills,
            zombieKills: player.zombieKills,
            realPlayers: game.realPlayersJoined,
            bots: game.botsJoined,
            damageDone: Math.round(player.damageDone),
            damageTaken: Math.round(player.damageTaken),
            timeAlive: Math.round((game.now - player.joinTime) / 100) / 10,
            cause,
            killerId
        };

        game.log(
            `Result: "${result.name}" ${outcome}`,
            rank === null ? "" : `rank ${rank}`,
            `kills ${result.kills}, zombies ${result.zombieKills}, ${result.timeAlive}s`,
            `[${result.platform}, id ${result.playerId ?? "none"}]`
        );

        if (matchLogPath === undefined) return;
        appendFile(matchLogPath, `${JSON.stringify(result)}\n`, err => {
            if (err) game.warn(`Could not write to match log ${matchLogPath}:`, err.message);
        });
    }
}
