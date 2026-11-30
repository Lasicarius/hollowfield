import { GameConstants, GasState, Layer, MapObjectSpawnMode } from "@common/constants";
import { CircleHitbox } from "@common/utils/hitbox";
import { Geometry, Numeric } from "@common/utils/math";
import { randomFloat, randomPointInsideCircle } from "@common/utils/random";
import { Vec, type Vector } from "@common/utils/vector";
import { Config } from "./utils/config";
import { GasStage, GasStages } from "./data/gasStages";
import { Game } from "./game";
import { MapPing, MapPings } from "@common/definitions/mapPings";
import { runOrWait } from "./utils/misc";

export class Gas {
    stage = 0;
    state = GasState.Inactive;
    currentDuration = 0;
    countdownStart = 0;
    completionRatio = 0;
    finalStage = false;

    oldPosition: Vector;
    newPosition: Vector;
    currentPosition: Vector;

    oldRadius: number;
    newRadius: number;
    currentRadius: number;

    dps = 0;
    private _lastDamageTimestamp;

    dirty = false;
    completionRatioDirty = false;

    private _doDamage = false;
    get doDamage(): boolean { return this._doDamage; }

    readonly game: Game;
    readonly mapSize: number;

    /** The stage list in use: the map's own, or the default one. */
    readonly stages: readonly GasStage[];

    /**
     * Where the zone finally closes, when the map asks for it to close somewhere inside a given
     * area. Every circle is then chosen so that it lies inside the one before it and still
     * contains this point.
     */
    readonly finalPosition?: Vector;

    constructor(game: Game) {
        this.game = game;
        this.mapSize = (this.game.map.width + this.game.map.height) / 2;

        const mapGas = this.game.map.mapDef.gas;
        this.stages = mapGas?.stages ?? GasStages;
        if (mapGas?.finalArea) {
            // Close on open ground: a final point under a roof, in a wall or in an obstacle leaves
            // the last players walled apart or the circle closing where nobody can stand
            const { min, max } = mapGas.finalArea;
            const clearance = mapGas.finalClearance ?? 10;
            const attempts = mapGas.finalAttempts ?? 50;
            let position = Vec(randomFloat(min.x, max.x), randomFloat(min.y, max.y));
            for (let i = 0; i < attempts && !this._isOpenGround(position, clearance); i++) {
                position = Vec(randomFloat(min.x, max.x), randomFloat(min.y, max.y));
            }
            this.finalPosition = position;
        }

        const firstStage = this.stages[0];
        this.oldRadius = firstStage.oldRadius * this.mapSize;
        this.newRadius = firstStage.newRadius * this.mapSize;
        this.currentRadius = firstStage.oldRadius * this.mapSize;

        this.oldPosition = Vec(game.map.width / 2, game.map.height / 2);
        this.newPosition = Vec.clone(this.oldPosition);
        this.currentPosition = Vec.clone(this.oldPosition);
        this._lastDamageTimestamp = this.game.now;
    }

    tick(): void {
        if (this.state !== GasState.Inactive) {
            this.completionRatio = (this.game.now - this.countdownStart) / (1000 * this.currentDuration);
            this.completionRatioDirty = true;
        }

        this._doDamage = false;

        if (this.game.now - this._lastDamageTimestamp >= 1000) {
            this._lastDamageTimestamp = this.game.now;
            this._doDamage = true;

            if (this.state === GasState.Advancing) {
                this.currentPosition = Vec.lerp(this.oldPosition, this.newPosition, this.completionRatio);
                this.currentRadius = Numeric.lerp(this.oldRadius, this.newRadius, this.completionRatio);
            }
        }
    }

    scaledDamage(position: Vector): number {
        const distIntoGas = Geometry.distance(position, this.currentPosition) - this.currentRadius;
        return this.dps + Numeric.clamp(distIntoGas - GameConstants.gas.unscaledDamageDist, 0, Infinity) * GameConstants.gas.damageScaleFactor;
    }

    advanceGasStage(): void {
        const gas = Config.gas;
        if (gas?.disabled) return;

        const currentStage = this.stages[this.stage + 1];
        if (currentStage === undefined) return;

        const duration = gas?.forceDuration !== undefined && currentStage.duration !== 0
            ? gas.forceDuration
            : currentStage.duration;

        this.stage++;
        this.state = currentStage.state;
        this.currentDuration = duration;
        this.completionRatio = 1;
        this.countdownStart = this.game.now;
        this.finalStage = currentStage.finalStage ?? false;

        // Hunted Mode: Bunker doors
        if (this.game.mode.unlockStage !== undefined && this.stage === this.game.mode.unlockStage) {
            const doors = this.game.unlockableDoors;
            for (let i = 0, len = doors.length; i < len; i++) {
                const obstacle = doors[i];
                runOrWait(this.game, () => {
                    if (obstacle.door !== undefined) {
                        obstacle.door.locked = false;
                        obstacle.interact();
                    }

                    this.game.mapPings.push({
                        definition: MapPings.fromString<MapPing>("unlock_ping"),
                        position: obstacle.position
                    });
                }, i * 250);
            }
        }

        if (this.game.mode.forcedGoldAirdropStage !== undefined && this.stage === this.game.mode.forcedGoldAirdropStage) {
            this.game.summonAirdrop(
                this.game.map.getRandomPosition(
                    new CircleHitbox(15),
                    {
                        maxAttempts: 500,
                        spawnMode: MapObjectSpawnMode.GrassAndSand,
                        collides: position => Geometry.distanceSquared(position, this.currentPosition) >= this.newRadius ** 2
                    }
                ) ?? this.newPosition, true
            );
        }

        if (currentStage.state === GasState.Waiting) {
            this.oldPosition = Vec.clone(this.newPosition);
            if (currentStage.newRadius !== 0) {
                const { width, height } = this.game.map;
                if (gas?.forcePosition) {
                    const [x, y] = typeof gas.forcePosition === "boolean" ? [width / 2, height / 2] : gas.forcePosition;
                    this.newPosition = Vec(x, y);
                } else if (this.finalPosition) {
                    this.newPosition = this._nestedPosition(
                        this.finalPosition,
                        currentStage.oldRadius * this.mapSize,
                        currentStage.newRadius * this.mapSize
                    );
                } else {
                    const { oldRadius, newRadius } = currentStage;
                    const { x, y } = randomPointInsideCircle(
                        this.oldPosition,
                        (oldRadius - newRadius) * this.mapSize
                    );
                    const radius = newRadius * 0.75; // ensure at least 75% of the safe zone will be inside map bounds
                    this.newPosition = Vec(
                        Numeric.clamp(x, radius, width - radius),
                        Numeric.clamp(y, radius, height - radius)
                    );
                }
            } else {
                // The last circle closes on the chosen final point, which the previous circle contains
                this.newPosition = this.finalPosition && !gas?.forcePosition
                    ? Vec.clone(this.finalPosition)
                    : Vec.clone(this.oldPosition);
            }
            this.currentPosition = Vec.clone(this.oldPosition);
            this.currentRadius = currentStage.oldRadius * this.mapSize;
        }

        this.oldRadius = currentStage.oldRadius * this.mapSize;
        this.newRadius = currentStage.newRadius * this.mapSize;
        this.dps = currentStage.dps;
        this.dirty = true;
        this.completionRatioDirty = true;

        if (currentStage.summonAirdrop && this.game.mode.summonAirdropsInterval === undefined) {
            this.game.summonAirdrop(
                this.game.map.getRandomPosition(
                    new CircleHitbox(15),
                    {
                        maxAttempts: 500,
                        spawnMode: MapObjectSpawnMode.GrassAndSand,
                        collides: position => Geometry.distanceSquared(position, this.currentPosition) >= this.newRadius ** 2
                    }
                ) ?? this.newPosition
            );
        }

        // Start the next stage
        if (duration !== 0) {
            this.game.addTimeout(() => this.advanceGasStage(), duration * 1000);
        }
    }

    /**
     * A random centre for the next circle (radius `newRadius`) that keeps it inside the current one
     * (centred on `oldPosition`, radius `oldRadius`) and keeps `final` inside it. Such centres lie
     * within `oldRadius - newRadius` of the old centre and within `newRadius` of the final point;
     * the point on the way to `final` is always one of them while `final` is inside the current circle.
     */
    private _nestedPosition(final: Vector, oldRadius: number, newRadius: number): Vector {
        const step = Numeric.max(oldRadius - newRadius, 0);
        for (let i = 0; i < 50; i++) {
            const candidate = randomPointInsideCircle(this.oldPosition, step);
            if (Geometry.distanceSquared(candidate, final) <= newRadius ** 2) return candidate;
        }

        const distance = Geometry.distance(this.oldPosition, final);
        if (distance <= step) return Vec.clone(final);
        return Vec.add(this.oldPosition, Vec.scale(Vec.sub(final, this.oldPosition), step / distance));
    }

    /**
     * True if a circle of the given radius around the point is clear of water, of every ground-floor
     * building's walls and roofed inside, and of every obstacle that blocks movement.
     */
    private _isOpenGround(position: Vector, radius: number): boolean {
        if (this.game.map.isInWater(position)) return false;
        const probe = new CircleHitbox(radius, position);
        for (const object of this.game.grid.intersectsHitbox(probe, Layer.Ground)) {
            if (object.layer !== Layer.Ground) continue;
            if (object.isBuilding) {
                if (object.scopeHitbox?.collidesWith(probe) || object.hitbox?.collidesWith(probe)) return false;
            } else if (object.isObstacle) {
                if (object.collidable && !object.dead && object.hitbox.collidesWith(probe)) return false;
            }
        }
        return true;
    }

    isInGas(position: Vector): boolean {
        return Geometry.distanceSquared(position, this.currentPosition) >= this.currentRadius ** 2;
    }

    getDef(): GasStage {
        return this.stages[this.stage];
    }
}
