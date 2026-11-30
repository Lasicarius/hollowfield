import { HitboxType, type Hitbox } from "@common/utils/hitbox";
import { type Vector } from "@common/utils/vector";

/*
    Allocation-free segment tests against hitboxes, used by the path finder and
    by line of sight. The engine's own `intersectsLine` allocates, and throws for
    polygons; these do neither.
*/

/** Squared distance from point (px, py) to the segment a-b. */
export function pointSegmentDistSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
    const dx = bx - ax;
    const dy = by - ay;
    const len = dx * dx + dy * dy;
    let t = len > 0 ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const cx = ax + dx * t - px;
    const cy = ay + dy * t - py;
    return cx * cx + cy * cy;
}

/** Squared distance from point (px, py) to the axis-aligned rectangle (0 inside it). */
export function pointRectDistSq(px: number, py: number, min: Vector, max: Vector): number {
    const cx = px < min.x ? min.x : px > max.x ? max.x : px;
    const cy = py < min.y ? min.y : py > max.y ? max.y : py;
    const dx = px - cx;
    const dy = py - cy;
    return dx * dx + dy * dy;
}

/** Whether the segment a-b touches the axis-aligned rectangle (slab method). */
export function segmentHitsRect(ax: number, ay: number, bx: number, by: number, min: Vector, max: Vector): boolean {
    let t0 = 0;
    let t1 = 1;
    const dx = bx - ax;
    const dy = by - ay;

    if (dx === 0) {
        if (ax < min.x || ax > max.x) return false;
    } else {
        let ta = (min.x - ax) / dx;
        let tb = (max.x - ax) / dx;
        if (ta > tb) { const t = ta; ta = tb; tb = t; }
        if (ta > t0) t0 = ta;
        if (tb < t1) t1 = tb;
        if (t0 > t1) return false;
    }

    if (dy === 0) {
        if (ay < min.y || ay > max.y) return false;
    } else {
        let ta = (min.y - ay) / dy;
        let tb = (max.y - ay) / dy;
        if (ta > tb) { const t = ta; ta = tb; tb = t; }
        if (ta > t0) t0 = ta;
        if (tb < t1) t1 = tb;
        if (t0 > t1) return false;
    }

    return true;
}

/** Whether two segments a-b and c-d cross or touch. */
export function segmentsCross(
    ax: number, ay: number, bx: number, by: number,
    cx: number, cy: number, dx: number, dy: number
): boolean {
    const d1 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
    const d2 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
    const d3 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const d4 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
    if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
    // Collinear or touching cases: treat as crossing when an endpoint lies on the other segment
    const eps = 1e-9;
    return (Math.abs(d1) < eps && pointSegmentDistSq(ax, ay, cx, cy, dx, dy) < eps)
        || (Math.abs(d2) < eps && pointSegmentDistSq(bx, by, cx, cy, dx, dy) < eps)
        || (Math.abs(d3) < eps && pointSegmentDistSq(cx, cy, ax, ay, bx, by) < eps)
        || (Math.abs(d4) < eps && pointSegmentDistSq(dx, dy, ax, ay, bx, by) < eps);
}

/**
 * Whether a circle of the given radius swept along a-b would overlap the hitbox.
 * With `radius` 0 this is a plain segment test, which is what line of sight uses.
 * Polygons are tested exactly for sight and by their bounding box for a body.
 */
export function segmentHitsHitbox(ax: number, ay: number, bx: number, by: number, radius: number, hitbox: Hitbox): boolean {
    switch (hitbox.type) {
        case HitboxType.Circle: {
            const r = hitbox.radius + radius;
            return pointSegmentDistSq(hitbox.position.x, hitbox.position.y, ax, ay, bx, by) < r * r;
        }
        case HitboxType.Rect: {
            const { min, max } = hitbox;
            if (segmentHitsRect(ax, ay, bx, by, min, max)) return true;
            if (radius <= 0) return false;
            const r2 = radius * radius;
            return pointRectDistSq(ax, ay, min, max) < r2
                || pointRectDistSq(bx, by, min, max) < r2
                || pointSegmentDistSq(min.x, min.y, ax, ay, bx, by) < r2
                || pointSegmentDistSq(max.x, min.y, ax, ay, bx, by) < r2
                || pointSegmentDistSq(min.x, max.y, ax, ay, bx, by) < r2
                || pointSegmentDistSq(max.x, max.y, ax, ay, bx, by) < r2;
        }
        case HitboxType.Group: {
            for (const child of hitbox.hitboxes) {
                if (segmentHitsHitbox(ax, ay, bx, by, radius, child)) return true;
            }
            return false;
        }
        case HitboxType.Polygon: {
            if (radius > 0) {
                const rect = hitbox.toRectangle();
                return segmentHitsHitbox(ax, ay, bx, by, radius, rect);
            }
            const points = hitbox.points;
            const n = points.length;
            for (let i = 0; i < n; i++) {
                const p = points[i];
                const q = points[(i + 1) % n];
                if (segmentsCross(ax, ay, bx, by, p.x, p.y, q.x, q.y)) return true;
            }
            // Wholly inside: one endpoint inside is enough
            return hitbox.isPointInside({ x: ax, y: ay });
        }
    }
}
