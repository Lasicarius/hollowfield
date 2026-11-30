import { TeamMode } from "@common/constants";
import { platformTag } from "@common/handshake";
import { DamageSources } from "@common/packets/killPacket";
import { type AnalyticsEvent } from "../analytics";
import { type Player } from "../objects/player";
import { GamePlugin } from "../pluginManager";
import { type Team } from "../team";
import { datedLogFor } from "../utils/datedLog";
import { sendWorkerEvent } from "../utils/serverHelpers";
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
    /** Random id of the match, the same for every player in it (see `Game.matchId`) */
    readonly matchId: string
    /** True when the player came with a party (its lobby code is never written) */
    readonly party: boolean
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
    /**
     * Median round-trip time of the player's connection in whole milliseconds,
     * from WebSocket pings every 5 s; null before the first answer
     */
    readonly rttMs: number | null
}

type MatchEnd = Extract<AnalyticsEvent, { kind: "match_end" }>;

/**
 * How long the result of a player who left is held before it is sent, in ms:
 * a player whose connection dropped and who comes back into the same match
 * within this time keeps one match, with the result of their return.
 */
export const rejoinGraceMs = 10000;

/**
 * A `match_end` not sent yet. `until` is when it goes out as it is; a dead
 * party member's result waits for their `team` instead (`until` is then
 * infinite), and becomes a win if the team wins.
 */
interface HeldResult {
    readonly player: Player
    readonly event: MatchEnd
    readonly at: number
    until: number
    team?: Team
}

/** Whether a real player came into a team game with a party (a lobby code the primary admitted). */
function inParty(teamMode: TeamMode, player: Player): boolean {
    return teamMode !== TeamMode.Solo && Boolean(player.socket?.data?.teamID);
}

/**
 * Built-in plugin, loaded for every game: writes each real player's result to
 * the match log and to stdout, and tells the primary when a real player starts
 * a match (`match_start`) and when their result is decided (`match_end`), for
 * the analytics the primary keeps.
 *
 * The match log is JSON lines in one file per UTC day: a configured `matchLog`
 * (or `MATCH_LOG`) of `/data/matches.jsonl` means files such as
 * `/data/matches-2026-11-30.jsonl`. Files older than `LOG_RETENTION_DAYS`
 * (default 90) are deleted (see utils/datedLog.ts).
 *
 * This is the hook progression and cross-device linking will read from later.
 * It only listens to events; it changes nothing in the game.
 */
export default class MatchLogPlugin extends GamePlugin {
    /**
     * Ids with a `match_start` sent in this match and no `match_end` sent yet:
     * a player who joins again under one of them is still in the same match.
     */
    private readonly _open = new Set<string>();

    /** Results not sent yet, by player id (by player for those without one) */
    private readonly _held = new Map<string | Player, HeldResult>();

    /** Set once the match is over: results are then sent at once */
    private _ended = false;

    protected override initListeners(): void {
        // Creates the log (and starts its daily pruning) once per process
        if (matchLogPath !== undefined) datedLogFor(matchLogPath);

        // A real player is in the match: their join packet was accepted
        this.on("player_did_join", ({ player }) => {
            if (player.socket === undefined) return;
            const pid = player.playerId;
            if (pid !== undefined && this._open.has(pid)) {
                // Back in the same match (a dropped connection, a reload): still
                // one match, and the result that counts is the one of this return
                this._held.delete(pid);
                return;
            }
            if (pid !== undefined) this._open.add(pid);
            sendWorkerEvent({
                kind: "match_start",
                pid,
                matchId: this.game.matchId,
                platform: platformName(player),
                party: inParty(this.game.teamMode, player)
            }, this.game.now);
        });

        this.on("player_did_win", player => {
            this.record(player, "won", 1);

            // Team-mates who died before the win waited for it: they won too
            if (player.team === undefined) return;
            for (const [key, held] of this._held) {
                if (held.team !== player.team) continue;
                this._held.delete(key);
                this._send({ ...held.event, rank: 1, won: true }, held.at);
            }
        });

        // A result waits for at most the rejoin time, or for the team's fate
        this.on("game_tick", () => {
            if (this._held.size === 0) return;
            const now = this.game.now;
            for (const [key, held] of this._held) {
                if (held.team?.players.some(member => !member.dead)) continue;
                if (held.team === undefined && now < held.until) continue;
                this._held.delete(key);
                this._send(held.event, held.at);
            }
        });

        // The match is over (won, emptied, or stopped by the server): every
        // result still waiting goes out as it stands
        this.on("game_end", () => {
            this._ended = true;
            for (const [key, held] of this._held) {
                this._held.delete(key);
                this._send(held.event, held.at);
            }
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
            // A dead party member waiting for the team who leaves gets no win:
            // their loss goes out unless they come back in time
            const held = this._held.get(player.playerId ?? player);
            if (held?.player === player && held.team !== undefined) {
                held.team = undefined;
                held.until = this.game.now + rejoinGraceMs;
            }

            if (player.dead) return;
            this.record(player, "left", null);
        });
    }

    /** Sends a `match_end`, at most one per player id for each `match_start` */
    private _send(event: MatchEnd, at: number): void {
        if (event.pid !== undefined) {
            if (!this._open.has(event.pid)) return;
            this._open.delete(event.pid);
        }
        sendWorkerEvent(event, at);
    }

    record(player: Player, outcome: MatchResult["outcome"], rank: number | null, cause?: string, killerId?: string): void {
        // Server-side bots have no socket and are not players in this sense. Neither
        // is a connection that was refused or closed before it joined: the game
        // still "kills" it on the way out, but it never played.
        if (player.socket === undefined || !player.joined || player.resultLogged) return;
        player.resultLogged = true;

        const game = this.game;
        const party = inParty(game.teamMode, player);
        const result: MatchResult = {
            time: new Date(game.now).toISOString(),
            region: region.id,
            game: game.id,
            matchId: game.matchId,
            party,
            map: game.mapName,
            teamMode: game.teamMode,
            playerId: player.playerId ?? null,
            name: player.name,
            platform: platformName(player),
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
            killerId,
            rttMs: player.socket.data?.link?.medianMs() ?? null
        };

        game.log(
            `Result: "${result.name}" ${outcome}`,
            rank === null ? "" : `rank ${rank}`,
            `kills ${result.kills}, zombies ${result.zombieKills}, ${result.timeAlive}s`,
            `[${result.platform}, id ${result.playerId ?? "none"}, match ${game.matchId}${party ? ", party" : ""},`,
            `rtt ${result.rttMs === null ? "-" : `${result.rttMs} ms`}]`
        );

        if (matchLogPath !== undefined) datedLogFor(matchLogPath).append(result, game.now);

        // Participants: everyone who joined this match, so the rank always fits.
        // A player who left a map where leaving does not kill has no placement:
        // they count as placed among those still in the match.
        const participants = Math.max(1, game.realPlayersJoined + game.botsJoined);
        const event: MatchEnd = {
            kind: "match_end",
            pid: player.playerId,
            matchId: game.matchId,
            platform: result.platform,
            rank: Math.min(participants, Math.max(1, rank ?? game.aliveCount + 1)),
            participants,
            duration: Math.min(86_400, Math.max(0, result.timeAlive)),
            won: outcome === "won",
            party
        };

        // Held back: the result of a player who left (they may come back into
        // this match), and the result of a party member who died while a
        // team-mate fights on (the team may still win)
        const team = outcome === "died" && game.isTeamMode
            && player.team?.players.some(member => member !== player && !member.dead)
            ? player.team
            : undefined;
        if (!this._ended && (outcome === "left" || team !== undefined)) {
            this._held.set(player.playerId ?? player, {
                player,
                event,
                at: game.now,
                until: team === undefined ? game.now + rejoinGraceMs : Infinity,
                team
            });
            return;
        }
        this._send(event, game.now);
    }
}

/** The player's platform tag for logs and analytics, `unknown` before their join packet */
function platformName(player: Player): string {
    return player.platform === undefined ? "unknown" : platformTag(player.platform);
}
