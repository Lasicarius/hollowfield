import { type Layer } from "@common/constants";
import { CircleHitbox } from "@common/utils/hitbox";
import { Tuning } from "../../data/tuning";
import { type Obstacle } from "../../objects/obstacle";
import { type Player } from "../../objects/player";
import { Blocker, NO_STAIR, obstacleBlocker } from "./navGrid";
import { type NavPath, type Navigation, type NavPoint, type PathOptions } from "./navigation";

/*
    Walks one player along a path.

    The brain sets a goal (as often as it likes) and calls `step` once per
    decision. `step` returns the direction to walk now; the brain sends it as a
    touch player's movement:

        const s = follower.step(game.now);
        player.processInputs({
            ..., isMobile: true,
            mobile: { moving: s.angle !== undefined, angle: s.angle ?? 0 },
            actions: s.doorInReach ? [{ type: InputActions.Interact }] : []
        });

    What it does by itself:
    - plans a path when it has none, within the per-tick budget (`Tuning.ai.pathsPerTick`);
      when the budget is used up it says `waiting` and plans on a later call;
    - walks leg by leg, and skips ahead as soon as a later corner is in straight reach;
    - follows a moving goal: walks straight at it when nothing is in between, and
      otherwise re-plans at most every `Tuning.ai.pathRefresh` seconds;
    - follows the layer through stairs (the engine changes it; the path knows where);
    - notices when it is stuck (less than `stuckDistance` in `stuckTime`) and
      recovers: re-plans from where it is, steps aside one way, then the other; after
      `maxRecoveries` attempts without progress it reports `unreachable` and drops
      the goal, so the brain can choose another.

    What it leaves to the brain:
    - `door`: a door in the way within `Tuning.ai.reportDistance`: a closed one, or
      an open one whose leaf stands across the path. When `doorInReach` is true an
      Interact action toggles it (the engine opens doors away from the player, so
      a leaf in the way is swung shut and then opened the other way). Do not send
      Interact when no door is reported: Interact toggles, and would close a door
      that is open and out of the way.
    - `blocker`: a breakable obstacle in the way: on the path when the options
      allow breaking (`follower.options = { breaking: true }`), or the one the body
      is stuck against. Hit it when `blockerInReach`: hold the attack and keep
      walking, facing the nearest point of its hitbox. While a door or blocker is in
      reach the follower does not count the standing still as being stuck.
*/

export interface FollowStep {
    /** Direction to walk now, in radians (`Math.atan2(dy, dx)`); undefined means stand still. */
    readonly angle?: number
    /** The goal is reached (or as close as another body allows); the goal is kept until changed. */
    readonly arrived: boolean
    /** No way to the goal was found, or walking failed repeatedly. The goal has been dropped. */
    readonly unreachable: boolean
    /** Waiting for a path search slot this tick; the angle is still given when it is safe. */
    readonly waiting: boolean
    /** A door ahead on the path: closed, or open with its leaf across the path. */
    readonly door?: Obstacle
    /** The door is within the engine's interact range now. */
    readonly doorInReach: boolean
    /** A breakable obstacle in the way. */
    readonly blocker?: Obstacle
    /** The blocker is close enough to hit with fists (within 1.5 units of the body). */
    readonly blockerInReach: boolean
}

const IDLE: FollowStep = { arrived: false, unreachable: false, waiting: false, doorInReach: false, blockerInReach: false };

export class PathFollower {
    private _goal?: NavPoint;
    private _path?: NavPath;
    /** Index of the point being walked to. */
    private _index = 0;
    /** The goal the current path was planned for. */
    private _plannedGoal?: NavPoint;
    private _plannedAt = -Infinity;
    private _forcePlan = false;

    private _arrived = false;

    // stuck detection
    private _anchorX = 0;
    private _anchorY = 0;
    private _anchorTime = 0;
    private _recoveries = 0;
    private _sidestepUntil = 0;
    private _sidestepAngle = 0;
    private _lastAngle?: number;
    private _lastX = 0;
    private _lastY = 0;
    private _lastTime = 0;

    private readonly _interactProbe = new CircleHitbox(3);

    /** Options used for every plan. */
    options: PathOptions = {};

    constructor(readonly nav: Navigation, readonly player: Player) {}

    get goal(): NavPoint | undefined { return this._goal; }
    get path(): NavPath | undefined { return this._path; }
    /** Index into `path.points` of the corner being walked to. */
    get index(): number { return this._index; }

    /** Sets or changes the goal; `undefined` stops. Cheap to call every decision. */
    setGoal(goal: NavPoint | undefined): void {
        if (goal === undefined) {
            this._goal = undefined;
            this._path = undefined;
            this._arrived = false;
            return;
        }
        const old = this._goal;
        this._goal = goal;
        if (old === undefined || old.layer !== goal.layer || Math.hypot(old.x - goal.x, old.y - goal.y) > 0.01) {
            this._arrived = false;
            if (old === undefined) this._resetStuck(this._lastTime);
        }
    }

    /** Drops the path so the next `step` plans again (for example after a door was opened). */
    replan(): void {
        this._forcePlan = true;
    }

    /** Call once per decision with `game.now` (milliseconds). */
    step(now: number): FollowStep {
        const goal = this._goal;
        const player = this.player;
        const px = player.position.x;
        const py = player.position.y;
        const layer = player.layer as Layer;

        const moved = Math.hypot(px - this._lastX, py - this._lastY);
        const prevAngle = this._lastAngle;
        this._lastX = px;
        this._lastY = py;
        this._lastTime = now;

        if (goal === undefined) return this._out(IDLE);

        const nav = this.nav;
        const here: NavPoint = { x: px, y: py, layer };
        const target = this._path?.goal ?? goal;
        const distGoal = Math.hypot(target.x - px, target.y - py);

        // Arrival: close enough, or just walked past it
        if (
            this._arrived
            || (layer === target.layer && (
                distGoal <= Tuning.ai.arriveDistance
                || (prevAngle !== undefined && distGoal < moved
                    && Math.cos(prevAngle) * (target.x - px) + Math.sin(prevAngle) * (target.y - py) < 0)
            ))
        ) {
            this._arrived = true;
            this._path = undefined;
            return this._out({ ...IDLE, arrived: true });
        }

        // Moving goal: walk straight when nothing is in between, otherwise re-plan now and then
        const planned = this._plannedGoal;
        const goalMoved = planned !== undefined
            && (planned.layer !== goal.layer || Math.hypot(planned.x - goal.x, planned.y - goal.y) > nav.grid.cellSize);
        if (this._path !== undefined && goalMoved) {
            if (goal.layer === layer && nav.canWalkStraight(here, goal)) {
                this._path = { points: [here, goal], goal, doors: [], breakables: [], length: Math.hypot(goal.x - px, goal.y - py) };
                this._index = 1;
                this._plannedGoal = goal;
            } else if (now - this._plannedAt >= Tuning.ai.pathRefresh * 1000) {
                this._forcePlan = true;
            }
        }

        // Keep up with the layer: the engine may switch it a little before or after the planned point
        if (this._path !== undefined && !this._forcePlan) {
            const pts = this._path.points;
            if (pts[this._index].layer !== layer) {
                let found = -1;
                for (let k = this._index + 1; k < Math.min(pts.length, this._index + 6); k++) {
                    if (pts[k].layer === layer) { found = k; break; }
                }
                if (found !== -1) this._index = found;
                else if (pts[this._index - 1]?.layer !== layer) this._forcePlan = true;
            }
        }

        if (this._path === undefined || this._forcePlan) {
            if (!nav.planBudgetLeft()) {
                // keep walking the old path if there is one; otherwise wait
                if (this._path === undefined) return this._out({ ...IDLE, waiting: true });
            } else {
                this._forcePlan = false;
                this._plannedAt = now;
                this._plannedGoal = goal;
                const path = nav.findPath(here, goal, this.options);
                if (path === undefined) return this._giveUp();
                this._path = path;
                this._index = 1;
            }
        }

        const path = this._path;
        if (path === undefined) return this._out({ ...IDLE, waiting: true });
        const pts = path.points;

        // Advance through reached corners, and skip ahead when a later one is in straight reach
        const reach = Math.max(nav.grid.cellSize * 0.75, moved * 0.6);
        let shortcuts = 0;
        while (this._index < pts.length - 1) {
            const wp = pts[this._index];
            const d = Math.hypot(wp.x - px, wp.y - py);
            const passed = prevAngle !== undefined && d < moved + 1
                && Math.cos(prevAngle) * (wp.x - px) + Math.sin(prevAngle) * (wp.y - py) < 0;
            if (d <= reach || passed) {
                this._index++;
                this._progress(now, px, py);
                continue;
            }
            const next = pts[this._index + 1];
            if (shortcuts < 2 && wp.layer === layer && next.layer === layer) {
                shortcuts++;
                if (nav.canWalkStraight(here, next)) {
                    this._index++;
                    this._progress(now, px, py);
                    continue;
                }
            }
            break;
        }

        const wp = pts[this._index];
        let angle = Math.atan2(wp.y - py, wp.x - px);

        // What is ahead: a door, or a breakable obstacle
        const ahead = this._lookAhead(px, py, layer, pts, this._index);
        const door = ahead.door;
        // Something breakable the body is pressed against, in the walking direction, comes first
        const blocker = ahead.blocker === undefined
            ? undefined
            : this._breakableTouching(px, py, layer, angle) ?? ahead.blocker;
        const doorInReach = door?.hitbox.collidesWith(this._probeAt(px, py, 3)) ?? false;
        // While the brain is opening a door or hitting a crate the player stands still: not stuck
        const busy = doorInReach || (blocker?.hitbox.collidesWith(this._probeAt(px, py, this.nav.grid.playerRadius + 1.5)) ?? false);

        // Stuck?
        let blockerOut = blocker;
        if (now < this._sidestepUntil) {
            angle = this._sidestepAngle;
        } else if (now - this._anchorTime >= Tuning.ai.stuckTime * 1000) {
            const progress = Math.hypot(px - this._anchorX, py - this._anchorY);
            if (progress < Tuning.ai.stuckDistance && !busy) {
                // Another body on the goal: close enough
                if (layer === target.layer && distGoal <= Tuning.ai.arriveDistance + 2 * nav.grid.playerRadius + 0.5) {
                    this._arrived = true;
                    this._path = undefined;
                    return this._out({ ...IDLE, arrived: true });
                }
                blockerOut ??= this._breakableAhead(px, py, layer, angle);
                const r = ++this._recoveries;
                if (r > Tuning.ai.maxRecoveries) return this._giveUp();
                if (r === 1 || r === 4) {
                    this._forcePlan = true;
                } else {
                    // step aside, left first, then right
                    this._sidestepAngle = angle + (r % 2 === 0 ? -Math.PI / 2 : Math.PI / 2);
                    this._sidestepUntil = now + Tuning.ai.sidestepTime * 1000;
                    this._forcePlan = true;
                    angle = this._sidestepAngle;
                }
            }
            this._anchorX = px;
            this._anchorY = py;
            this._anchorTime = now;
        }

        return this._out({
            angle,
            arrived: false,
            unreachable: false,
            waiting: false,
            door,
            doorInReach,
            blocker: blockerOut,
            blockerInReach: blockerOut?.hitbox.collidesWith(this._probeAt(px, py, this.nav.grid.playerRadius + 1.5)) ?? false
        });
    }

    private _probeAt(x: number, y: number, radius: number): CircleHitbox {
        const p = this._interactProbe;
        p.radius = radius;
        p.position.x = x;
        p.position.y = y;
        return p;
    }

    private _out(s: FollowStep): FollowStep {
        this._lastAngle = s.angle;
        if (s.angle === undefined) this._resetStuck(this._lastTime);
        return s;
    }

    private _progress(now: number, x: number, y: number): void {
        this._recoveries = 0;
        this._anchorX = x;
        this._anchorY = y;
        this._anchorTime = now;
    }

    private _resetStuck(now: number): void {
        this._anchorX = this.player.position.x;
        this._anchorY = this.player.position.y;
        this._anchorTime = now;
        this._recoveries = 0;
        this._sidestepUntil = 0;
    }

    private _giveUp(): FollowStep {
        this._goal = undefined;
        this._path = undefined;
        return this._out({ ...IDLE, unreachable: true });
    }

    /** The first door or breakable obstacle on the next legs, within `reportDistance`. */
    private _lookAhead(
        px: number, py: number, layer: Layer, pts: readonly NavPoint[], index: number
    ): { door?: Obstacle, blocker?: Obstacle } {
        const grid = this.nav.grid;
        const lg = grid.gridFor(layer);
        if (lg === undefined) return {};
        let budget = Tuning.ai.reportDistance;
        let ax = px;
        let ay = py;
        const { cellSize: cs } = grid;

        for (let i = index; i < pts.length && budget > 0; i++) {
            const p = pts[i];
            if (p.layer !== layer) break;
            const len = Math.hypot(p.x - ax, p.y - ay);
            const use = Math.min(len, budget);
            const steps = Math.max(1, Math.ceil(use / (cs * 0.5)));
            for (let s = 0; s <= steps; s++) {
                const t = len > 0 ? (use * s / steps) / len : 0;
                const c = grid.cellOf(ax + (p.x - ax) * t, ay + (p.y - ay) * t);
                const b = lg.blockers[c];
                if (b === Blocker.None) continue;
                if (b & Blocker.Door) {
                    const door = lg.doors.get(c);
                    if (door && !door.dead && door.door) return { door };
                }
                if ((b & Blocker.Break) && this.options.breaking) {
                    const o = this._nearestBreakable(c, layer, px, py);
                    if (o) return { blocker: o };
                }
            }
            budget -= use;
            ax = p.x;
            ay = p.y;
        }
        return {};
    }

    /** The nearest breakable obstacle within hitting reach and roughly ahead (within 70 degrees of `angle`). */
    private _breakableTouching(px: number, py: number, layer: Layer, angle: number): Obstacle | undefined {
        const probe = this._probeAt(px, py, this.nav.grid.playerRadius + 1.5);
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        let best: Obstacle | undefined;
        let bestD = Infinity;
        for (const o of this.nav.game.grid.intersectsHitbox(probe, layer)) {
            if (!o.isObstacle || o.dead || !o.collidable || o.definition.isStair) continue;
            if (obstacleBlocker(o) !== Blocker.Break || !o.hitbox.collidesWith(probe)) continue;
            const dx = o.position.x - px;
            const dy = o.position.y - py;
            const d = Math.hypot(dx, dy);
            if (d > 0 && (dx * cos + dy * sin) / d < 0.34) continue;
            if (d < bestD) {
                bestD = d;
                best = o;
            }
        }
        return best;
    }

    /** Of the breakable obstacles covering a cell (crates are often stacked), the one nearest the player. */
    private _nearestBreakable(cell: number, layer: Layer, px: number, py: number): Obstacle | undefined {
        const grid = this.nav.grid;
        const probe = this._probeAt(grid.centerX(cell), grid.centerY(cell), grid.bodyRadius);
        let best: Obstacle | undefined;
        let bestD = Infinity;
        for (const o of this.nav.game.grid.intersectsHitbox(probe, layer)) {
            if (!o.isObstacle || o.dead || !o.collidable || o.definition.isStair) continue;
            if (obstacleBlocker(o) !== Blocker.Break || !o.hitbox.collidesWith(probe)) continue;
            const d = Math.hypot(o.position.x - px, o.position.y - py);
            if (d < bestD) {
                bestD = d;
                best = o;
            }
        }
        return best;
    }

    /** A breakable obstacle right in front of the player, if walking has stalled against one. */
    private _breakableAhead(px: number, py: number, layer: Layer, angle: number): Obstacle | undefined {
        const grid = this.nav.grid;
        const lg = grid.gridFor(layer);
        if (lg === undefined) return undefined;
        for (let d = 1; d <= 4; d++) {
            const c = grid.cellOf(px + Math.cos(angle) * d * 1.5, py + Math.sin(angle) * d * 1.5);
            if ((lg.blockers[c] & Blocker.Break) !== 0) {
                const o = this._nearestBreakable(c, layer, px, py);
                if (o) return o;
            }
            if (lg.stairTo[c] !== NO_STAIR) break;
        }
        return undefined;
    }
}
