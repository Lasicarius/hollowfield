import { GasState, Layer } from "@common/constants";
import { Emotes, type EmoteDefinition } from "@common/definitions/emotes";
import { randomFloat } from "@common/utils/random";
import { Tuning } from "../data/tuning";
import { type Player } from "../objects/player";
import { Agent, type MutablePoint } from "./agent";
import { type AiPlugin } from "./brain";
import { setZombieSpeed } from "./participants";

/*
    A zombie, state by state:

    - Idle: shambles at `idleSpeed` between random walkable points within
      `wanderRadius` of its anchor, pausing in between. With `followZone`, an idle
      zombie whose anchor is outside the next safe zone takes a new anchor inside
      it and walks there.
    - Chase: a participant (a real player or a bot) within `sightRange` and in line
      of sight is chased at `chaseSpeed` and clawed once within `attackRange`. Sight
      is checked at every decision, into buildings as anywhere else; the target is
      kept unless another is clearly closer (`switchTargetRatio`). Without sight it
      heads for where it last saw the target; after `loseSightAfter` seconds the
      chase ends. In team modes a downed player (helpless, waiting for a revive)
      is left alone: it is never chosen, and a chase whose target goes down ends.
    - Search: after a chase, walks at `idleSpeed` to the last place the target was
      seen (for at most `searchTime` seconds), then idles there.
    - Investigate: a gunshot within `noiseRange` pulls an idle (or already
      investigating) zombie to where the shot was fired, at `chaseSpeed`, for at
      most `noiseMemory` seconds, then it idles there. A chasing or searching zombie
      does not hear shots. With `noiseReachesBunker` off, a shot under the ground
      (the bunker and its stairs) is heard only by zombies under the ground, and a
      shot above it only by zombies above (see `AiPlugin`, which hears the shots).
      It shows the zombie face emote once, when it first hears the shot.

    Doors in the way are hit (a melee hit opens a door). A goal the follower cannot
    reach is dropped and the zombie idles where it is.
*/

export const enum ZombieState {
    Idle,
    Chase,
    Search,
    Investigate
}

let alertEmote: EmoteDefinition | undefined;

/** Zombies leave downed players alone. */
const standing = (other: Player): boolean => !other.downed;

export class ZombieAgent extends Agent {
    state = ZombieState.Idle;
    /** Game time the current state began. */
    stateSince = 0;

    readonly anchor: MutablePoint;
    /** Heading for a new anchor (the safe zone, or the village when walking in from the edge). */
    travelling = false;
    private _pauseUntil = 0;
    private _wanderGoal = false;

    target?: Player;
    readonly lastSeen: MutablePoint = { x: 0, y: 0, layer: Layer.Ground };
    lastSeenAt = 0;

    readonly noise: MutablePoint = { x: 0, y: 0, layer: Layer.Ground };
    private _until = 0;

    /** Times this zombie showed the alert emote; for tests. */
    alerts = 0;

    private _speed = -1;

    constructor(brain: AiPlugin, player: Player, anchor: MutablePoint) {
        super(brain, player);
        this.anchor = { x: anchor.x, y: anchor.y, layer: anchor.layer };
        this._setSpeed(Tuning.zombies.idleSpeed);
    }

    private _setSpeed(fraction: number): void {
        if (fraction === this._speed) return;
        this._speed = fraction;
        setZombieSpeed(this.player, fraction);
    }

    private _enter(state: ZombieState, now: number): void {
        this.state = state;
        this.stateSince = now;
        this._wanderGoal = false;
        this.clearGoal();
    }

    /** Idles where it stands, which becomes its anchor. */
    idleHere(now: number): void {
        const p = this.player;
        this.anchor.x = p.position.x;
        this.anchor.y = p.position.y;
        this.anchor.layer = p.layer;
        this.travelling = false;
        this.target = undefined;
        this._enter(ZombieState.Idle, now);
        this._pauseUntil = now + randomFloat(Tuning.zombies.idlePause.min, Tuning.zombies.idlePause.max) * 1000;
    }

    /** Sends the zombie to a new anchor, walking there at idle speed. */
    travelTo(point: MutablePoint, now: number): void {
        this.anchor.x = point.x;
        this.anchor.y = point.y;
        this.anchor.layer = point.layer;
        this.travelling = true;
        this._enter(ZombieState.Idle, now);
    }

    /**
     * A gunshot was heard. Turns at once toward it and runs; the emote shows only when
     * this is a new alert, not another shot of the same one.
     */
    hear(x: number, y: number, layer: Layer, now: number): void {
        const fresh = this.state !== ZombieState.Investigate;
        this.noise.x = x;
        this.noise.y = y;
        this.noise.layer = layer;
        this._until = now + Tuning.zombies.noiseMemory * 1000;
        if (fresh) {
            this._enter(ZombieState.Investigate, now);
            this.alerts++;
            alertEmote ??= Emotes.fromString("zombie_face");
            this.player.sendEmote(alertEmote, true);
        }
        this.nextDecision = now;
    }

    decide(now: number): void {
        const brain = this.brain;
        const p = this.player;
        const Z = Tuning.zombies;
        const px = p.position.x;
        const py = p.position.y;

        // Sight, at every decision. Only team modes have downed players to pass over.
        const seen = brain.nearestVisibleParticipant(
            p,
            Z.sightRange,
            this.state === ZombieState.Chase ? this.target : undefined,
            Z.switchTargetRatio,
            p.game.isTeamMode ? standing : undefined
        );
        if (seen !== undefined) {
            if (this.state !== ZombieState.Chase) this._enter(ZombieState.Chase, now);
            this.target = seen;
            this.lastSeen.x = seen.position.x;
            this.lastSeen.y = seen.position.y;
            this.lastSeen.layer = seen.layer;
            this.lastSeenAt = now;
        }

        let attacking = false;
        let direct: number | undefined;

        switch (this.state) {
            case ZombieState.Chase: {
                const t = this.target;
                if (t === undefined || t.dead || t.disconnected || t.downed) {
                    this.idleHere(now);
                    break;
                }
                if (seen === undefined && now - this.lastSeenAt > Z.loseSightAfter * 1000) {
                    // The chase is over: walk to where the target was last seen, then idle there
                    this._enter(ZombieState.Search, now);
                    this._until = now + Z.searchTime * 1000;
                    this.setGoal(this.lastSeen.x, this.lastSeen.y, this.lastSeen.layer);
                    break;
                }
                this._setSpeed(Z.chaseSpeed);
                this.setGoal(this.lastSeen.x, this.lastSeen.y, this.lastSeen.layer, 1);
                if (seen !== undefined) {
                    const dx = t.position.x - px;
                    const dy = t.position.y - py;
                    if (dx * dx + dy * dy <= Z.attackRange * Z.attackRange) {
                        attacking = true;
                        direct = Math.atan2(dy, dx);
                    }
                }
                break;
            }
            case ZombieState.Search: {
                this._setSpeed(Z.idleSpeed);
                if (now > this._until) this.idleHere(now);
                else this.setGoal(this.lastSeen.x, this.lastSeen.y, this.lastSeen.layer);
                break;
            }
            case ZombieState.Investigate: {
                this._setSpeed(Z.chaseSpeed);
                if (now > this._until) this.idleHere(now);
                else this.setGoal(this.noise.x, this.noise.y, this.noise.layer, 1);
                break;
            }
            case ZombieState.Idle: {
                this._setSpeed(Z.idleSpeed);
                this._idle(now);
                break;
            }
        }

        if (this.goal === undefined) {
            this.send(undefined, attacking, direct);
            return;
        }

        const step = this.step(now);
        if (step.unreachable) {
            // Zombies break nothing to get through: give up and idle where they are
            if (this.state === ZombieState.Idle && !this.travelling) {
                this._wanderGoal = false;
                this.clearGoal();
                this._pauseUntil = now + Z.idlePause.max * 1000;
            } else {
                this.idleHere(now);
            }
            this.send(undefined, attacking, direct);
            return;
        }
        if (step.arrived) {
            switch (this.state) {
                case ZombieState.Search:
                case ZombieState.Investigate:
                    this.idleHere(now);
                    break;
                case ZombieState.Idle:
                    this.travelling = false;
                    this._wanderGoal = false;
                    this.clearGoal();
                    this._pauseUntil = now + randomFloat(Z.idlePause.min, Z.idlePause.max) * 1000;
                    break;
            }
        }

        let angle = step.angle;
        let rotation: number | undefined;
        if (step.doorInReach && step.door !== undefined) {
            // A closed door: hit it, which opens it
            attacking = true;
            rotation = Math.atan2(step.door.position.y - py, step.door.position.x - px);
        }
        if (direct !== undefined) {
            // In reach of the target: keep pressing in and clawing
            angle = direct;
            rotation = direct;
        }
        this.send(angle, attacking, rotation);
    }

    private _idle(now: number): void {
        const brain = this.brain;
        const gas = brain.game.gas;
        const anchor = this.anchor;
        if (Tuning.zombies.followZone && gas.state !== GasState.Inactive) {
            const dx = anchor.x - gas.newPosition.x;
            const dy = anchor.y - gas.newPosition.y;
            const r = gas.newRadius;
            if (dx * dx + dy * dy > r * r) {
                const point = brain.pointInZone(0.7);
                if (point !== undefined) {
                    this.travelTo(point, now);
                    this.setGoal(point.x, point.y, point.layer);
                    return;
                }
            }
        }

        if (this.travelling) {
            this.setGoal(anchor.x, anchor.y, anchor.layer);
            return;
        }
        if (this._wanderGoal || now < this._pauseUntil) return;

        // The search measures in whole cells and arrival is not exact: keep a margin inside the radius
        const point = brain.navigation.randomWalkableNear(anchor, Math.max(1, Tuning.zombies.wanderRadius - 2 * brain.navigation.grid.cellSize));
        if (point === undefined) {
            this._pauseUntil = now + Tuning.zombies.idlePause.max * 1000;
            return;
        }
        this._wanderGoal = true;
        this.setGoal(point.x, point.y, point.layer);
    }
}
