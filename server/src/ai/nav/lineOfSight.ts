import { type Layer } from "@common/constants";
import { HitboxType, RectangleHitbox, type Hitbox } from "@common/utils/hitbox";
import { equivLayer } from "@common/utils/layer";
import { resolveStairInteraction } from "@common/utils/math";
import { type Orientation } from "@common/typings";
import { Tuning } from "../../data/tuning";
import { type Game } from "../../game";
import { type Building } from "../../objects/building";
import { type Obstacle } from "../../objects/obstacle";
import { segmentHitsHitbox, segmentHitsRect } from "./geometry";

/*
    Line of sight, with the rules bullets follow (`BaseBullet.updateAndGetCollisions`
    and `Bullet.update`):

    - An obstacle or building blocks sight when a bullet would stop on it: it is
      damageable, not dead, has no `noBulletCollision`, and `equivLayer` accepts the
      layer the line is on at that point. Buildings block with their walls.
    - Obstacles a bullet passes through (`noCollisions`: bushes, tables and other
      low furniture) do not block sight.
    - Intact windows stop bullets (they break them), but glass is see-through:
      with `Tuning.ai.seeThroughWindows` (the default) windows do not block sight.
    - A stair changes the line's layer where it crosses it, as it changes a
      bullet's, so a player at the top of a bunker stair can see down it and nobody
      sees through the ground into a basement elsewhere.
    - The far end is seen when its layer equals or neighbours the line's layer
      there, which is when a bullet could hit a player standing there.
    - Players never block sight.
*/

interface Crossing {
    readonly t: number
    readonly object: Obstacle | Building
}

/** Where along a-b (0..1) the segment first enters the hitbox's bounding rectangle. */
function entryT(ax: number, ay: number, bx: number, by: number, hitbox: Hitbox): number {
    const { min, max } = hitbox.type === HitboxType.Rect ? hitbox : hitbox.toRectangle();
    let t0 = 0;
    const dx = bx - ax;
    const dy = by - ay;
    if (dx !== 0) {
        const ta = (min.x - ax) / dx;
        const tb = (max.x - ax) / dx;
        t0 = Math.max(t0, Math.min(ta, tb));
    }
    if (dy !== 0) {
        const ta = (min.y - ay) / dy;
        const tb = (max.y - ay) / dy;
        t0 = Math.max(t0, Math.min(ta, tb));
    }
    return t0;
}

export function hasLineOfSight(
    game: Game,
    ax: number, ay: number, aLayer: Layer,
    bx: number, by: number, bLayer: Layer
): boolean {
    const query = RectangleHitbox.fromLine({ x: ax, y: ay }, { x: bx, y: by });
    const seeThroughWindows = Tuning.ai.seeThroughWindows;

    const crossings: Crossing[] = [];
    let anyStair = false;

    for (const object of game.grid.intersectsHitbox(query)) {
        if (!object.isObstacle && !object.isBuilding) continue;
        const hitbox = object.hitbox;
        if (hitbox === undefined) continue;

        if (object.isObstacle) {
            const def = object.definition;
            if (def.isStair) {
                if (!segmentHitsHitbox(ax, ay, bx, by, 0, hitbox)) continue;
                anyStair = true;
                crossings.push({ t: entryT(ax, ay, bx, by, hitbox), object });
                continue;
            }
            if (
                object.dead
                || def.noBulletCollision
                || def.noCollisions
                || (seeThroughWindows && def.isWindow)
            ) continue;
        } else if (!object.damageable || object.dead) continue;

        if (!segmentHitsHitbox(ax, ay, bx, by, 0, hitbox)) continue;
        crossings.push({ t: entryT(ax, ay, bx, by, hitbox), object });
    }

    if (!anyStair) {
        // One layer along the whole line: no ordering needed
        if (Math.abs(aLayer - bLayer) > 1) return false;
        const line = { layer: aLayer };
        for (const { object } of crossings) {
            if (equivLayer(object, line)) return false;
        }
        return true;
    }

    crossings.sort((p, q) => p.t - q.t);
    const line = { layer: aLayer };
    const dx = bx - ax;
    const dy = by - ay;
    const point = { x: 0, y: 0 };

    for (const { object, t } of crossings) {
        if (object.isObstacle && object.definition.isStair) {
            // Take the layer the stair gives at the point the line leaves it (or at b, if b is on it)
            const hitbox = object.hitbox as RectangleHitbox;
            let tExit = 1;
            if (dx !== 0) tExit = Math.min(tExit, Math.max((hitbox.min.x - ax) / dx, (hitbox.max.x - ax) / dx));
            if (dy !== 0) tExit = Math.min(tExit, Math.max((hitbox.min.y - ay) / dy, (hitbox.max.y - ay) / dy));
            point.x = ax + dx * tExit;
            point.y = ay + dy * tExit;
            if (
                Math.abs(line.layer - object.layer) <= 1
                && segmentHitsRect(ax + dx * t, ay + dy * t, point.x, point.y, hitbox.min, hitbox.max)
            ) {
                line.layer = resolveStairInteraction(
                    object.definition,
                    object.rotation as Orientation,
                    hitbox,
                    object.layer,
                    point
                );
            }
            continue;
        }
        if (equivLayer(object, line)) return false;
    }

    return Math.abs(line.layer - bLayer) <= 1;
}
