import { GasState, Layer, ObjectCategory, PlayerActions } from "@common/constants";
import { ArmorType } from "@common/definitions/items/armors";
import { type GunDefinition } from "@common/definitions/items/guns";
import { HealType, HealingItems, type HealingItemDefinition } from "@common/definitions/items/healingItems";
import { Melees, type MeleeDefinition } from "@common/definitions/items/melees";
import { type InputAction } from "@common/packets/inputPacket";
import { InputActions } from "@common/constants";
import { getMeleeHitbox } from "@common/utils/gameHelpers";
import { CircleHitbox, HitboxType, type Hitbox } from "@common/utils/hitbox";
import { DefinitionType } from "@common/utils/objectDefinitions";
import { randomFloat } from "@common/utils/random";
import { Tuning } from "../data/tuning";
import { type GunItem } from "../inventory/gunItem";
import { type Loot } from "../objects/loot";
import { type Obstacle } from "../objects/obstacle";
import { type Player } from "../objects/player";
import { Actions, Agent, type MutablePoint } from "./agent";
import { type AiPlugin } from "./brain";
import { type FollowStep } from "./nav/pathFollower";
import { type Place } from "./placement";

/*
    A bot plays like a new player who should lose to an average human. At every
    decision it does the first of these that applies:

    1. The zone: outside the next safe zone, in the gas, or too near the zone's edge
       while the gas moves, it walks in (toward a point part-way to the centre). It
       treats the next zone as at least `zoneFloor` of the current circle, so when the
       last circle closes to nothing the bots spread over what is left of it. It still
       shoots at an enemy it has reacted to on the way.
    2. A fight: an enemy participant it can see within `sightRange` (another bot only
       within `botSightRange`), a zombie in sight closer than `zombieRange`, or whoever
       just hit it, if it can see them: at any distance when there is nobody else,
       otherwise when they are at most about 1.2 times as far as the one it would pick
       (always, for a bot without a gun whose pick is one it would leave alone). Only
       after its own reaction time does it turn to the enemy, with its own aiming
       error (larger against a moving target, and no leading), and fire in short
       bursts when its gun has ammunition and the enemy is within `maxFiringRange`
       and the gun's range, stepping sideways now and then. With no usable gun it
       punches an unarmed participant or a zombie closer than `fistRange` (a
       participant only if this bot is a brawler, see `brawlChance`, or that
       participant has just hit it; a zombie farther away only if it has just hit
       it), and backs away from one holding a gun that is closer than `fleeRange` or
       has just hit it; anyone else it leaves alone and goes on with what follows
       (healing included). It does not notice a participant inside a building it is
       not in unless closer than `sightIntoBuildings` (from outside one sees the
       roof), or that participant has just hit it.
    3. Healing: below `healBelow` health with no enemy it would fight (a bot without a
       gun heals with an armed participant it leaves alone in view), it uses its best
       healing item and stands still while it works.
    4. Loot: it walks to useful loot it can see within `lootRange` and picks it up,
       and breaks open loot containers (not explosive ones) with its fists, facing
       the nearest point of the container and only once its fist reaches it.
    5. Exploring: it heads for a building it has not been in, goes inside and looks
       around, then moves on; passing the church it sometimes goes down into the
       bunker (`enterBunkerChance`) and comes back up.

    After every decision, whatever it did: a bot that has not moved more than 3 units
    for `giveUpAfter` seconds (time spent fighting, healing or punching a container
    does not count) drops the loot, container, building (while exploring) and zone
    point it was going for and picks again. A goal the path finder cannot reach is dropped at once.

    It opens doors with the interact action (unless loot lies nearer, which the
    action would pick up instead), uses its best gun, reloads an empty gun when
    nobody is close, and switches to fists when it has no ammunition left. One
    decision asks for at most one weapon: the first request wins. Something
    breakable in its way (not explosive) is punched through with fists; one that
    does not lose health for `hitGiveUp` seconds is left alone. It never swings its
    fists while another participant (not the one it is fighting) is in the swing,
    and does not turn while a swing is landing.
*/

export const enum BotTask {
    None,
    Zone,
    Fight,
    Heal,
    Loot,
    Break,
    Explore
}

const DEG = Math.PI / 180;
/** Directions tried, relative to straight away from the enemy, when that way is blocked. */
const BACK_AWAY_TURNS: readonly number[] = [0.8, -0.8, 1.6, -1.6];
const fistsDefinition = Melees.fromString("fists");
const EMPTY_MOVE = { angle: undefined as number | undefined, attack: false, rotation: undefined as number | undefined, distance: undefined as number | undefined };

/** A rough value of a gun: its tier first, then its damage per second. */
function gunScore(def: GunDefinition): number {
    const dps = def.ballistics.damage * (def.bulletCount ?? 1) * 1000 / Math.max(def.fireDelay, 1);
    return (5 - def.tier) * 1000 + Math.min(dps, 999);
}

/** Writes into `out` the point of `hitbox` nearest to (x, y). */
function nearestPointOn(hitbox: Hitbox, x: number, y: number, out: { x: number, y: number }): void {
    switch (hitbox.type) {
        case HitboxType.Circle: {
            const dx = x - hitbox.position.x;
            const dy = y - hitbox.position.y;
            const d = Math.hypot(dx, dy);
            if (d <= hitbox.radius) {
                out.x = x;
                out.y = y;
            } else {
                out.x = hitbox.position.x + dx / d * hitbox.radius;
                out.y = hitbox.position.y + dy / d * hitbox.radius;
            }
            return;
        }
        case HitboxType.Rect:
            out.x = Math.min(Math.max(x, hitbox.min.x), hitbox.max.x);
            out.y = Math.min(Math.max(y, hitbox.min.y), hitbox.max.y);
            return;
        case HitboxType.Group: {
            let best = Infinity;
            let bx = x;
            let by = y;
            for (const part of hitbox.hitboxes) {
                nearestPointOn(part, x, y, out);
                const d = (out.x - x) ** 2 + (out.y - y) ** 2;
                if (d < best) {
                    best = d;
                    bx = out.x;
                    by = out.y;
                }
            }
            out.x = bx;
            out.y = by;
            return;
        }
        default: {
            // Polygons: their bounding box is close enough to aim a punch at
            const { min, max } = hitbox.toRectangle();
            out.x = Math.min(Math.max(x, min.x), max.x);
            out.y = Math.min(Math.max(y, min.y), max.y);
        }
    }
}

/** Standard normal sample (Box-Muller), no allocation. */
function gauss(): number {
    const u = Math.max(Math.random(), 1e-9);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
}

const healingByPreference = (["medikit", "gauze", "tablets", "cola"] as const).map(id => HealingItems.fromString(id));
const useActions = new Map<HealingItemDefinition, InputAction>(
    healingByPreference.map(item => [item, Object.freeze({ type: InputActions.UseItem, item }) as InputAction])
);

export class BotAgent extends Agent {
    /** This bot's delay between seeing an enemy and reacting to it, in ms. */
    readonly reaction: number;
    /** This bot's aiming mistake relative to the tuned one. */
    readonly aimFactor: number;
    /** Whether this bot, without a gun, starts fist fights with unarmed participants (`brawlChance`). */
    readonly brawler: boolean;

    task = BotTask.None;
    /** The obstacle the bot is punching at this decision (a loot container or something in its way); for tests. */
    hitting?: Obstacle;
    /** Fist attacks held back because someone else stood in the swing; for tests. */
    swingsHeld = 0;

    // ---- fighting
    enemy?: Player;
    private _enemySince = 0;
    private _ex = 0;
    private _ey = 0;
    private _eAt = 0;
    private _attacker?: Player;
    private _attackerUntil = 0;
    private _firing = false;
    private _burstUntil = 0;
    private _strafe = 0;
    private _strafeUntil = 0;

    // ---- loot
    private _loot?: Loot;
    private _lootTries = 0;
    /** Pieces of other loot picked up out of the way of the loot wanted (see `_goLoot`). */
    private _lootCleared = 0;
    private _container?: Obstacle;
    private _containerHealth = 0;
    private _containerSince = 0;
    private _nextScan = 0;
    /** Things not to go for again until the given time: loot, containers, places. */
    private readonly _ignore = new Map<object, number>();

    // ---- exploring
    private readonly _visited = new Set<Place>();
    private _place?: Place;
    private _placePoint?: MutablePoint;
    private _lookUntil = 0;
    private _looking = false;
    private _wantBunker = false;
    private _wanderPoint?: MutablePoint;

    // ---- the zone
    private _zonePoint?: MutablePoint;
    private _zoneStage = -1;

    // ---- progress
    private _watchX = 0;
    private _watchY = 0;
    private _watchAt = 0;
    private _lastDoorAt = 0;

    // ---- punching obstacles: the one being hit, and since when its health has not gone down
    private _hitObject?: Obstacle;
    private _hitHealth = 0;
    private _hitSince = 0;
    private _hitLast = 0;

    /** The weapon slot asked for in this decision (-1: none yet); a later request in the same decision is ignored. */
    private _requested = -1;
    /** The participant this decision's fist attack is meant for, if any (others must not be in the swing). */
    private _punching?: Player;
    /** Where this bot is (a building or none) at this decision, for what it can see. */
    private _here?: Place;
    private _now = 0;

    private readonly _probe = new CircleHitbox(1);
    private readonly _move = { ...EMPTY_MOVE };
    private readonly _from: MutablePoint = { x: 0, y: 0, layer: Layer.Ground };
    private readonly _to: MutablePoint = { x: 0, y: 0, layer: Layer.Ground };
    private readonly _near = { x: 0, y: 0 };
    /** Stands in for the player in `getMeleeHitbox`, turned to where a punch would go. */
    private readonly _stance = { position: { x: 0, y: 0 }, rotation: 0, sizeMod: 1 };
    /** Whether a participant this bot has in sight counts as noticed (see `_noticed`); made once. */
    private readonly _notice = (other: Player, distanceSq: number): boolean => this._noticed(other, distanceSq);
    /** The same for a bot without a gun that can fire: only those it would act on count; made once. */
    private readonly _noticeGunless = (other: Player, distanceSq: number): boolean =>
        this._gunlessFights(other, this._now) && this._noticed(other, distanceSq);

    constructor(brain: AiPlugin, player: Player) {
        super(brain, player);
        const B = Tuning.bots;
        this.reaction = randomFloat(B.reactionTime.min, B.reactionTime.max) * 1000;
        this.aimFactor = randomFloat(1 - B.aimErrorSpread, 1 + B.aimErrorSpread);
        this.brawler = Math.random() < B.brawlChance;
    }

    /**
     * Someone hurt this bot: it fights back for a while if it can see them. A punch from a bot
     * that was swinging at something else (a crate, a zombie) is not taken as a challenge:
     * fists are answered only when they come from a real player or from a bot that is
     * fighting this one.
     */
    hitBy(attacker: Player, now: number, byFists = false): void {
        if (attacker === this.player) return;
        if (byFists && attacker.isBot) {
            const other = this.brain.bots.get(attacker);
            if (other === undefined || other.enemy !== this.player || other.task !== BotTask.Fight) return;
        }
        this._attacker = attacker;
        this._attackerUntil = now + Tuning.bots.hitMemory * 1000;
    }

    decide(now: number): void {
        const p = this.player;
        if (p.dead) return;
        const B = Tuning.bots;
        this._requested = -1;
        this.hitting = undefined;
        this._punching = undefined;
        this._now = now;

        // With a gun every enemy in sight is fought; without one only some are, and the
        // bot otherwise carries on as if they were not there
        const gun = this._bestGun();
        const enemy = this._perceive(now, gun === -1);
        const reacted = enemy !== undefined && now - this._enemySince >= this.reaction;
        const move = this._move;
        move.angle = undefined;
        move.attack = false;
        move.rotation = undefined;
        move.distance = undefined;

        const fightable = enemy !== undefined && (gun !== -1 || this._gunlessFights(enemy, now));

        const zone = this._zoneGoal();
        let step: FollowStep | undefined;

        if (zone !== undefined) {
            this._setTask(BotTask.Zone);
            this.setGoal(zone.x, zone.y, zone.layer, 2);
            step = this.step(now);
            if (step.unreachable) this._zonePoint = undefined;
            move.angle = step.angle;
            if (!this._hitBlocker(step, now)) {
                const shooting = reacted && fightable && enemy !== undefined && this._shoot(enemy, now, false, gun);
                if (!shooting) this._upkeep(false, gun);
            }
        } else if (reacted && fightable && enemy !== undefined) {
            this._setTask(BotTask.Fight);
            step = this._fight(enemy, now, gun);
        } else if (p.health < B.healBelow && !fightable && this._heal()) {
            this._setTask(BotTask.Heal);
        } else {
            if (now >= this._nextScan) {
                this._nextScan = now + B.lootScanInterval * 1000;
                this._scan(now);
            }
            if (this._loot !== undefined) {
                this._setTask(BotTask.Loot);
                step = this._goLoot(now);
            } else if (this._container !== undefined) {
                this._setTask(BotTask.Break);
                step = this._goBreak(now);
            } else {
                this._setTask(BotTask.Explore);
                step = this._explore(now);
            }
            // Something breakable in the way is settled first, so the weapon asked for is fists
            if (!this._hitBlocker(step, now) && this.task !== BotTask.Break) this._upkeep(true, gun);
        }

        if (
            step?.doorInReach && step.door !== undefined && now - this._lastDoorAt > 800 && !move.attack
            // The interact action takes the nearest thing it can: with loot nearer than the
            // door it would pick that up instead of opening the door
            && !this._lootNearerThan(step.door.position.x, step.door.position.y)
        ) {
            this._lastDoorAt = now;
            this.actions.push(Actions.interact);
            this.follower.replan();
        }

        // Never swing fists while someone other than the one being fought is in reach of them
        if (move.attack && p.inventory.activeWeaponIndex === 2 && !this._swingClear(move.rotation ?? move.angle ?? p.rotation)) {
            move.attack = false;
            this.swingsHeld++;
        }
        // A fist swing already under way lands the melee hit delay after it started, facing
        // wherever the bot faces then: turning before it lands would aim it at whoever stands
        // there, unchecked. Keep facing the way it was checked for until it has landed
        if (p.inventory.activeWeaponIndex === 2) {
            const fist = p.activeItem;
            const def = fist.definition;
            if (def.defType === DefinitionType.Melee && now - fist.lastUse < (def.hitDelay ?? 50)) move.rotation = p.rotation;
        }

        this._watchProgress(now);
        this.send(move.angle, move.attack, move.rotation, move.distance);
    }

    /** Drops the bot's claim on its container (see `AiPlugin.claimContainer`) when it is removed. */
    override dispose(): void {
        this._setContainer(undefined);
        super.dispose();
    }

    private _setContainer(o: Obstacle | undefined): void {
        const old = this._container;
        if (old === o) return;
        if (old !== undefined) this.brain.releaseContainer(old, this);
        this._container = o;
        if (o !== undefined) this.brain.claimContainer(o, this);
    }

    /**
     * Whether a fist swing turned to `rotation` would touch no participant but the one being
     * fought (`_punching`): the engine's melee hitbox, widened by `bots.swingClearance` for
     * whoever walks into it before the next decision. Zombies do not count.
     */
    private _swingClear(rotation: number): boolean {
        const p = this.player;
        const melee = p.inventory.weapons[2]?.definition;
        const def = melee?.defType === DefinitionType.Melee ? melee as MeleeDefinition : fistsDefinition;
        const stance = this._stance;
        stance.position.x = p.position.x;
        stance.position.y = p.position.y;
        stance.rotation = rotation;
        stance.sizeMod = p.sizeMod;
        const swing = getMeleeHitbox(stance as unknown as Player, def);
        swing.radius += Tuning.bots.swingClearance;
        for (const object of this.brain.game.grid.intersectsHitbox(swing, p.layer)) {
            if (!object.isPlayer || object === p || object.dead || object.isZombie || object === this._punching) continue;
            if (object.hitbox.collidesWith(swing)) return false;
        }
        return true;
    }

    /**
     * Whether a bot with no gun that can fire takes on this enemy: it punches a zombie that is
     * close, and an unarmed participant that is close if it is a brawler or that participant has
     * just hit it; it backs away from one holding a gun that is close or has just hit it. Anyone
     * else it leaves alone.
     */
    private _gunlessFights(enemy: Player, now: number): boolean {
        const p = this.player;
        const B = Tuning.bots;
        const d2 = (enemy.position.x - p.position.x) ** 2 + (enemy.position.y - p.position.y) ** 2;
        const close = d2 < B.fistRange * B.fistRange;
        const hitMe = enemy === this._attacker && now <= this._attackerUntil;
        if (enemy.isZombie) return close || hitMe;
        if (!enemy.activeItem.isGun) return close && (this.brawler || hitMe);
        return hitMe || d2 < B.fleeRange * B.fleeRange;
    }

    /**
     * Punches a breakable obstacle the follower reports in reach (not an explosive one, and not
     * one that has stopped losing health), facing its nearest point. Returns whether it did.
     */
    private _hitBlocker(step: FollowStep | undefined, now: number): boolean {
        if (step === undefined || !step.blockerInReach || step.blocker === undefined) return false;
        // A door in reach is opened first
        if (step.doorInReach && step.door !== undefined) return false;
        const o = step.blocker;
        if (o.dead || o.definition.explosion !== undefined || this._ignored(o, now)) return false;
        if (!this._stillHurting(o, now)) {
            this._forget(o, now, 10);
            return false;
        }
        const p = this.player;
        const near = this._near;
        nearestPointOn(o.hitbox, p.position.x, p.position.y, near);
        this._equip(2);
        // Keep walking into it (the follower's direction) while punching
        this._move.rotation = Math.atan2(near.y - p.position.y, near.x - p.position.x);
        this._move.attack = p.inventory.activeWeaponIndex === 2;
        this.hitting = o;
        return true;
    }

    /**
     * Whether punching `o` is still worth it: false once its health has not gone down for
     * `hitGiveUp` seconds of punching.
     */
    private _stillHurting(o: Obstacle, now: number): boolean {
        // A new target, a hit that landed, or punching again after a while: count from now
        if (o !== this._hitObject || o.health < this._hitHealth || now - this._hitLast > 1000) {
            this._hitObject = o;
            this._hitHealth = o.health;
            this._hitSince = now;
        }
        this._hitLast = now;
        return now - this._hitSince < Tuning.bots.hitGiveUp * 1000;
    }

    private _setTask(task: BotTask): void {
        if (task === this.task) return;
        this.task = task;
        this._watchAt = this.player.game.now;
        this._watchX = this.player.position.x;
        this._watchY = this.player.position.y;
    }

    // ------------------------------------------------------------------ perception

    /**
     * Picks the enemy for this decision. A bot without a gun that can fire (`gunless`) picks
     * among those it would act on (see `_gunlessFights`), so someone it leaves alone standing
     * nearer does not hide a zombie clawing it, an armed player or whoever is hitting it.
     */
    private _perceive(now: number, gunless: boolean): Player | undefined {
        const brain = this.brain;
        const p = this.player;
        const B = Tuning.bots;
        const px = p.position.x;
        const py = p.position.y;

        this._here = brain.places.placeAt(px, py, p.layer);
        const a = this._attacker;
        if (a !== undefined && (now > this._attackerUntil || a.dead || a.disconnected)) this._attacker = undefined;
        const hitBy = this._attacker;
        const current = this.enemy?.isZombie ? undefined : this.enemy;
        let best = brain.nearestVisibleParticipant(p, B.sightRange, current, 0.7, gunless ? this._noticeGunless : this._notice, B.botSightRange, hitBy);
        // Whether `best` is one this bot acts on (always, with a gun)
        let bestActs = best !== undefined;
        // Nobody it would act on: the nearest one it leaves alone is still kept in mind, so the
        // reaction time is not started over each time they come and go out of reach
        if (gunless && best === undefined) best = brain.nearestVisibleParticipant(p, B.sightRange, current, 0.7, this._notice, B.botSightRange, hitBy);
        let bestD = best === undefined ? Infinity : (best.position.x - px) ** 2 + (best.position.y - py) ** 2;

        // Zombies only when they get close
        const zr2 = B.zombieRange * B.zombieRange;
        for (const z of brain.game.livingZombies) {
            if (z.dead) continue;
            const d = (z.position.x - px) ** 2 + (z.position.y - py) ** 2;
            if (d > zr2) continue;
            const acts = !gunless || this._gunlessFights(z, now);
            // One it acts on comes before one it does not, whatever the distance
            if (acts !== bestActs ? !acts : d >= bestD) continue;
            if (!brain.canSee(p, z)) continue;
            best = z;
            bestD = d;
            bestActs = acts;
        }

        // Whoever just hurt it, if it can see them, however far: a hit is always worth an answer
        if (hitBy !== undefined && hitBy !== best) {
            const d = (hitBy.position.x - px) ** 2 + (hitBy.position.y - py) ** 2;
            if ((d < bestD * 1.5 || (gunless && !bestActs)) && brain.canSee(p, hitBy)) {
                best = hitBy;
                bestD = d;
            }
        }

        if (best !== this.enemy) {
            // A new enemy: the reaction time starts now
            this.enemy = best;
            this._enemySince = now;
            if (best !== undefined) {
                this._ex = best.position.x;
                this._ey = best.position.y;
                this._eAt = now;
                // Think again exactly when the reaction time is up, not at the next decision after it
                const at = now + this.reaction;
                if (at < this.nextDecision) this.nextDecision = at;
            }
        }
        return best;
    }

    /**
     * Whether a participant in its line of sight counts as seen: from outside a roofed building
     * one sees the roof, so someone inside a building the bot is not in is noticed only up
     * close, unless they have just hit the bot.
     */
    private _noticed(other: Player, distanceSq: number): boolean {
        const B = Tuning.bots;
        if (distanceSq < B.sightIntoBuildings * B.sightIntoBuildings) return true;
        if (other === this._attacker && this._now <= this._attackerUntil) return true;
        // Bots pay less attention to each other than to real players (see `botSightRange`)
        if (other.isBot && distanceSq > B.botSightRange * B.botSightRange) return false;
        const there = this.brain.places.placeAt(other.position.x, other.position.y, other.layer);
        return there === undefined || there === this._here;
    }

    // ------------------------------------------------------------------ the zone

    private _zoneGoal(): MutablePoint | undefined {
        const gas = this.brain.game.gas;
        if (gas.state === GasState.Inactive) return undefined;
        const p = this.player;
        // The last circle closes to nothing: aim for a share of the current one instead, or every
        // bot would head for the same point and stand there until the gas ends the match
        const r = Math.max(gas.newRadius, gas.currentRadius * Tuning.bots.zoneFloor);
        const dx = p.position.x - gas.newPosition.x;
        const dy = p.position.y - gas.newPosition.y;
        const d = Math.hypot(dx, dy);
        const needed = gas.isInGas(p.position)
            || d > r
            || (gas.state === GasState.Advancing && d > r * Tuning.bots.zoneMargin);
        if (!needed) {
            this._zonePoint = undefined;
            return undefined;
        }
        if (this._zonePoint === undefined || this._zoneStage !== gas.stage) {
            this._zoneStage = gas.stage;
            // Toward the centre, not exactly to it: a point part-way in, a little to one side
            const nav = this.brain.navigation;
            const base = Math.atan2(dy, dx);
            for (let i = 0; i < 8; i++) {
                const a = base + randomFloat(-0.7, 0.7);
                const rr = r * Tuning.bots.zoneInner * randomFloat(0.5, 1);
                const q = nav.nearestWalkable({ x: gas.newPosition.x + Math.cos(a) * rr, y: gas.newPosition.y + Math.sin(a) * rr, layer: Layer.Ground }, 6);
                if (q !== undefined) {
                    this._zonePoint = { x: q.x, y: q.y, layer: q.layer };
                    break;
                }
            }
            this._zonePoint ??= { x: gas.newPosition.x, y: gas.newPosition.y, layer: Layer.Ground };
        }
        return this._zonePoint;
    }

    // ------------------------------------------------------------------ fighting

    /** The slot of the best gun that can still fire (loaded first, then with ammunition to load), or -1. */
    private _bestGun(): number {
        const inv = this.player.inventory;
        let best = -1;
        let bestScore = -Infinity;
        for (let slot = 0; slot < 2; slot++) {
            const item = inv.weapons[slot];
            if (item === undefined || !item.isGun) continue;
            const gun = item as GunItem;
            const reserve = inv.items.getItem(gun.definition.ammoType);
            if (gun.ammo <= 0 && reserve <= 0) continue;
            const score = gunScore(gun.definition) + (gun.ammo > 0 ? 10000 : 0);
            if (score > bestScore) {
                bestScore = score;
                best = slot;
            }
        }
        return best;
    }

    /** Whether the gun in a slot can fire, now or after a reload. */
    private _canFire(slot: number): boolean {
        const inv = this.player.inventory;
        const item = inv.weapons[slot];
        if (item === undefined || !item.isGun) return false;
        const gun = item as GunItem;
        return gun.ammo > 0 || inv.items.getItem(gun.definition.ammoType) > 0;
    }

    /**
     * Asks for the weapon in `slot`. The first request of a decision wins: two different
     * requests in one decision would both be sent, each switch restarting the switch delay.
     */
    private _equip(slot: number): void {
        if (this._requested !== -1) return;
        const inv = this.player.inventory;
        if (inv.weapons[slot] === undefined) return;
        this._requested = slot;
        if (inv.activeWeaponIndex !== slot) this.actions.push(Actions.equip[slot]);
    }

    /** Outside a fight: hold the best gun (`slot`, from `_bestGun`), reload an empty one. */
    private _upkeep(allowReload: boolean, slot: number): void {
        const p = this.player;
        if (slot === -1) {
            this._equip(2);
            return;
        }
        this._equip(slot);
        const item = p.inventory.weapons[slot];
        if (allowReload && item?.isGun && (item as GunItem).ammo <= 0 && p.action?.type !== PlayerActions.Reload && p.inventory.activeWeaponIndex === slot) {
            this.actions.push(Actions.reload);
        }
    }

    /** Aims at the enemy with this bot's error and fires in bursts; fills `_move`'s attack and rotation. */
    private _aim(enemy: Player, now: number): number {
        const p = this.player;
        const dx = enemy.position.x - p.position.x;
        const dy = enemy.position.y - p.position.y;
        // How fast the enemy moves, from where it was at the last look
        const dt = Math.max(now - this._eAt, 1);
        const speed = Math.hypot(enemy.position.x - this._ex, enemy.position.y - this._ey) / dt * 1000;
        this._ex = enemy.position.x;
        this._ey = enemy.position.y;
        this._eAt = now;
        const E = Tuning.bots.aimError;
        const err = (speed > 3 ? E.moving : E.standing) * this.aimFactor * DEG;
        this._move.rotation = Math.atan2(dy, dx) + gauss() * err;
        this._move.distance = Math.hypot(dx, dy);
        return this._move.distance;
    }

    private _burst(now: number): boolean {
        const B = Tuning.bots.burst;
        if (now >= this._burstUntil) {
            this._firing = !this._firing;
            const range = this._firing ? B.fire : B.pause;
            this._burstUntil = now + randomFloat(range.min, range.max) * 1000;
        }
        return this._firing;
    }

    /**
     * Shoots at the enemy if the gun can: in range, loaded. Returns false when it cannot,
     * so the caller decides what to do instead. `inFight` allows reloading behind cover-less
     * retreat; on the way into the zone the bot only shoots.
     */
    private _shoot(enemy: Player, now: number, inFight: boolean, slot: number): boolean {
        const p = this.player;
        if (slot === -1) return false;
        this._equip(slot);
        const gun = p.inventory.weapons[slot] as GunItem;
        const d = this._aim(enemy, now);
        if (gun.ammo <= 0) {
            if (p.action?.type !== PlayerActions.Reload && p.inventory.activeWeaponIndex === slot) this.actions.push(Actions.reload);
            return !inFight;
        }
        const range = Math.min(Tuning.bots.maxFiringRange, gun.definition.ballistics.range);
        if (d > range) return false;
        if (p.inventory.activeWeaponIndex === slot) this._move.attack = this._burst(now);
        return true;
    }

    /** Fights `enemy` with the gun in `slot` (from `_bestGun`), or without one when it is -1. */
    private _fight(enemy: Player, now: number, slot: number): FollowStep | undefined {
        const p = this.player;
        const B = Tuning.bots;
        const move = this._move;
        const dx = enemy.position.x - p.position.x;
        const dy = enemy.position.y - p.position.y;
        const d = Math.hypot(dx, dy);
        const toward = Math.atan2(dy, dx);

        if (slot !== -1) {
            const gun = p.inventory.weapons[slot] as GunItem;
            if (gun.ammo <= 0) {
                // Empty: reload, backing off first if the enemy is close
                this._equip(slot);
                this._aim(enemy, now);
                if (p.action?.type !== PlayerActions.Reload && p.inventory.activeWeaponIndex === slot) this.actions.push(Actions.reload);
                if (d < B.reloadSafeDistance) return this._backAway(enemy, now);
                move.angle = this._strafeAngle(toward, now);
                return undefined;
            }
            if (this._shoot(enemy, now, true, slot)) {
                // In range: stand still to shoot (moving spreads the shots and spoils the aim),
                // step sideways now and then between bursts; keep zombies at arm's length
                move.angle = enemy.isZombie && d < 7
                    ? toward + Math.PI
                    : move.attack ? undefined : this._strafeAngle(toward, now);
                return undefined;
            }
            // Out of range: close in on a participant; leave far zombies alone
            if (enemy.isZombie) return this._explore(now);
            this.setGoal(enemy.position.x, enemy.position.y, enemy.layer, 3);
            const step = this.step(now);
            move.angle = step.angle;
            return step;
        }

        // No gun that can fire (and an enemy worth the trouble, see `_gunlessFights`): fists
        // against a close, unarmed one, otherwise back away
        this._equip(2);
        const unarmed = enemy.isZombie || !enemy.activeItem.isGun;
        if (unarmed && d < B.fistRange) {
            this._punching = enemy;
            move.rotation = toward;
            move.attack = d < 5;
            if (d < 5) {
                move.angle = toward;
                return undefined;
            }
            // Close in along a path, so a crate or a corner between them is walked round
            this.setGoal(enemy.position.x, enemy.position.y, enemy.layer, 3);
            const step = this.step(now);
            move.angle = step.angle;
            return step;
        }
        return this._backAway(enemy, now);
    }

    /** Sideways now and then, or standing; never into a wall. */
    private _strafeAngle(toward: number, now: number): number | undefined {
        const B = Tuning.bots;
        if (now >= this._strafeUntil) {
            this._strafeUntil = now + randomFloat(B.strafeTime.min, B.strafeTime.max) * 1000;
            this._strafe = Math.random() < B.strafeChance ? (Math.random() < 0.5 ? -1 : 1) : 0;
        }
        if (this._strafe === 0) return undefined;
        const angle = toward + this._strafe * Math.PI / 2;
        if (!this._clear(angle, 3)) {
            this._strafe = -this._strafe;
            const other = toward + this._strafe * Math.PI / 2;
            return this._clear(other, 3) ? other : undefined;
        }
        return angle;
    }

    /** Whether a body can walk `distance` units in a straight line that way. */
    private _clear(angle: number, distance: number): boolean {
        const p = this.player;
        const from = this._from;
        const to = this._to;
        from.x = p.position.x;
        from.y = p.position.y;
        from.layer = p.layer;
        to.x = p.position.x + Math.cos(angle) * distance;
        to.y = p.position.y + Math.sin(angle) * distance;
        to.layer = p.layer;
        return this.brain.navigation.canWalkStraight(from, to);
    }

    private _backAway(enemy: Player, now: number): FollowStep | undefined {
        const p = this.player;
        const away = Math.atan2(p.position.y - enemy.position.y, p.position.x - enemy.position.x);
        if (this._clear(away, 4)) {
            this._move.angle = away;
            return undefined;
        }
        // Cornered: go anywhere that is not toward the enemy
        for (const turn of BACK_AWAY_TURNS) {
            if (this._clear(away + turn, 4)) {
                this._move.angle = away + turn;
                return undefined;
            }
        }
        return this._explore(now);
    }

    // ------------------------------------------------------------------ healing

    private _heal(): boolean {
        const p = this.player;
        if (p.action?.type === PlayerActions.UseItem) return true;
        const items = p.inventory.items;
        const missing = p.maxHealth - p.health;
        let choice: HealingItemDefinition | undefined;
        for (const item of healingByPreference) {
            if (!items.hasItem(item.idString)) continue;
            if (item.healType === HealType.Adrenaline) {
                if (p.adrenaline >= p.maxAdrenaline * 0.9) continue;
            } else if (item.idString === "medikit" && missing < 50 && items.hasItem("gauze")) {
                continue;
            }
            choice = item;
            break;
        }
        if (choice === undefined) return false;
        this.clearGoal();
        this.actions.push(useActions.get(choice) as InputAction);
        return true;
    }

    // ------------------------------------------------------------------ loot

    private _ignored(thing: object, now: number): boolean {
        const until = this._ignore.get(thing);
        if (until === undefined) return false;
        if (now < until) return true;
        this._ignore.delete(thing);
        return false;
    }

    private _forget(thing: object, now: number, seconds: number): void {
        this._ignore.set(thing, now + seconds * 1000);
        if (this._ignore.size > 200) {
            for (const [k, until] of this._ignore) if (until < now) this._ignore.delete(k);
        }
    }

    /** How much the bot wants a piece of loot (0: not at all). */
    private _want(loot: Loot): number {
        const p = this.player;
        const inv = p.inventory;
        const def = loot.definition;
        switch (def.defType) {
            case DefinitionType.Gun: {
                if (inv.weapons[0] !== undefined && inv.weapons[1] !== undefined && !this._canFire(0) && !this._canFire(1)) {
                    // Both slots hold guns it cannot fire: another gun is worth a try, most of all
                    // one it has ammunition for; not one it has just dropped, or it would swap
                    // back and forth. (The bot is on fists then, so the engine does not offer the
                    // swap until it holds the gun to drop; see `_goLoot`.)
                    if (def === inv.weapons[0].definition || def === inv.weapons[1].definition || this._ignored(def, this._now)) return 0;
                    return inv.items.getItem(def.ammoType) > 0 ? 3 : 2;
                }
                if (loot.canInteract(p) !== true) return 0;
                if (inv.weapons[0] === undefined || inv.weapons[1] === undefined) return 3;
                const worst = Math.min(
                    gunScore((inv.weapons[0] as GunItem).definition),
                    gunScore((inv.weapons[1] as GunItem).definition)
                );
                return gunScore(def) > worst + 500 ? 2 : 0;
            }
            case DefinitionType.Ammo: {
                for (let slot = 0; slot < 2; slot++) {
                    const item = inv.weapons[slot];
                    if (item?.isGun && (item as GunItem).definition.ammoType === def.idString) {
                        return loot.canInteract(p) === true ? 1.5 : 0;
                    }
                }
                return 0;
            }
            case DefinitionType.HealingItem:
                return def.healType !== HealType.Special && loot.canInteract(p) === true ? 1.2 : 0;
            case DefinitionType.Armor: {
                const current = def.armorType === ArmorType.Helmet ? inv.helmet : inv.vest;
                return def.level > (current?.level ?? 0) ? 2 : 0;
            }
            case DefinitionType.Backpack:
                return def.level > inv.backpack.level ? 1.5 : 0;
            case DefinitionType.Scope:
                return inv.items.hasItem(def.idString) ? 0 : 1;
            default:
                return 0;
        }
    }

    /** Looks for the nearest wanted loot it can see, else the nearest container worth breaking. */
    private _scan(now: number): void {
        const brain = this.brain;
        const p = this.player;
        const px = p.position.x;
        const py = p.position.y;
        const B = Tuning.bots;
        const range2 = B.lootRange * B.lootRange;

        if (this._loot !== undefined && (this._loot.dead || this._want(this._loot) === 0)) this._loot = undefined;
        if (this._container?.dead) this._setContainer(undefined);

        // Nearest wanted and visible loot; a few line of sight checks at most
        let best: Loot | undefined;
        let floor = -1;
        const from = this._from;
        const to = this._to;
        for (let tries = 0; tries < Tuning.ai.sightChecks; tries++) {
            let next: Loot | undefined;
            let nextD = range2;
            for (const loot of brain.game.grid.pool.getCategory(ObjectCategory.Loot)) {
                if (loot.dead || loot.layer !== p.layer) continue;
                const d = (loot.position.x - px) ** 2 + (loot.position.y - py) ** 2;
                if (d <= floor || d >= nextD) continue;
                if (this._ignored(loot, now) || this._want(loot) === 0) continue;
                next = loot;
                nextD = d;
            }
            if (next === undefined) break;
            from.x = px;
            from.y = py;
            from.layer = p.layer;
            to.x = next.position.x;
            to.y = next.position.y;
            to.layer = next.layer;
            if (nextD < 9 || brain.navigation.hasLineOfSight(from, to)) {
                best = next;
                break;
            }
            floor = nextD;
        }
        if (best !== this._loot) {
            this._loot = best;
            this._lootTries = 0;
            this._lootCleared = 0;
        }
        if (best !== undefined) return;

        // A container in the same building, or a crate in the open close by
        if (this._container !== undefined) return;
        const place = brain.places.placeAt(px, py, p.layer);
        let container: Obstacle | undefined;
        let cd = range2;
        for (const o of brain.containers) {
            if (o.dead || o.layer !== p.layer || this._ignored(o, now)) continue;
            // Another bot is on its way to it or breaking it: two at one crate punch each other
            if (brain.claimedByOther(o, this)) continue;
            const d = (o.position.x - px) ** 2 + (o.position.y - py) ** 2;
            if (d >= cd) continue;
            const inside = o.parentBuilding !== undefined && place !== undefined && o.parentBuilding === place.building;
            if (!inside && d > 400) continue;
            container = o;
            cd = d;
        }
        if (container !== undefined) {
            this._setContainer(container);
            this._containerHealth = container.health;
            this._containerSince = now;
        }
    }

    private _goLoot(now: number): FollowStep | undefined {
        const p = this.player;
        const loot = this._loot as Loot;
        if (loot.dead) {
            this._loot = undefined;
            return this._explore(now);
        }
        const d = Math.hypot(loot.position.x - p.position.x, loot.position.y - p.position.y);
        // Close enough to reach (or as close as the path finder gets): try to pick it up
        if (d < 2.6 || (d < 4 && this.follower.goal !== undefined && this.follower.path === undefined)) {
            if (++this._lootTries > 3) {
                // It would not come: something else is in the way of picking it up
                this._forget(loot, now, 30);
                this._loot = undefined;
                return undefined;
            }
            const def = loot.definition;
            if (def.defType === DefinitionType.Gun) {
                const inv = p.inventory;
                if (inv.weapons[0] !== undefined && inv.weapons[1] !== undefined) {
                    // Swap out the worse gun (the one held is the one dropped)
                    const s0 = gunScore((inv.weapons[0] as GunItem).definition) + (this._canFire(0) ? 10000 : 0);
                    const s1 = gunScore((inv.weapons[1] as GunItem).definition) + (this._canFire(1) ? 10000 : 0);
                    const drop = s0 <= s1 ? 0 : 1;
                    // The engine takes a gun with both slots full only while a gun is held: hold the
                    // one to drop first, and judge what the action would take from the next decision
                    if (inv.activeWeaponIndex !== drop) {
                        this._equip(drop);
                        this._lootTries--;
                        return undefined;
                    }
                    // The action takes the nearest loot within reach, not this one. Something else
                    // the bot can take (ammunition beside the gun, say) is picked up out of the
                    // way; otherwise get closer, or the gun given up would be swapped for that
                    const taken = this._lootTaken();
                    if (taken !== loot) {
                        if (
                            taken !== undefined && taken.definition.defType !== DefinitionType.Gun
                            && taken.canInteract(p) === true && ++this._lootCleared <= 4
                        ) {
                            this._lootTries--;
                            this._equip(drop);
                            this.actions.push(Actions.loot);
                            return undefined;
                        }
                        this._move.angle = Math.atan2(loot.position.y - p.position.y, loot.position.x - p.position.x);
                        return undefined;
                    }
                    // Not wanted back for a while
                    this._forget((inv.weapons[drop] as GunItem).definition, now, 60);
                    this._equip(drop);
                }
            }
            this.actions.push(Actions.loot);
            return undefined;
        }
        this.setGoal(loot.position.x, loot.position.y, loot.layer, 1);
        const step = this.step(now);
        if (step.unreachable || (step.arrived && ++this._lootTries > 3)) {
            this._forget(loot, now, 30);
            this._loot = undefined;
        }
        this._move.angle = step.angle;
        return step;
    }

    /**
     * The loot the loot action would take now: of the loot touching the engine's pick-up circle,
     * the nearest one the bot can take, else the nearest at all (see `Player`, `InputActions.Loot`).
     */
    private _lootTaken(): Loot | undefined {
        const p = this.player;
        const probe = this._probe;
        probe.radius = 3 * p.sizeMod;
        probe.position.x = p.position.x;
        probe.position.y = p.position.y;
        const reach2 = (probe.radius + 6) ** 2;
        let take: Loot | undefined;
        let takeD = Infinity;
        let other: Loot | undefined;
        let otherD = Infinity;
        for (const loot of this.brain.game.grid.pool.getCategory(ObjectCategory.Loot)) {
            if (loot.dead || loot.layer !== p.layer) continue;
            const d = (loot.position.x - p.position.x) ** 2 + (loot.position.y - p.position.y) ** 2;
            if (d > reach2 || !loot.hitbox.collidesWith(probe)) continue;
            if (loot.canInteract(p) === true) {
                if (d < takeD) { take = loot; takeD = d; }
            } else if (d < otherD) {
                other = loot;
                otherD = d;
            }
        }
        return take ?? other;
    }

    /**
     * Whether loot the bot can take lies within the interact action's reach and nearer than the
     * point (x, y): the action would then pick it up instead of using what is at (x, y).
     */
    private _lootNearerThan(x: number, y: number): boolean {
        const p = this.player;
        const probe = this._probe;
        probe.radius = 3 * p.sizeMod;
        probe.position.x = p.position.x;
        probe.position.y = p.position.y;
        const limit = (x - p.position.x) ** 2 + (y - p.position.y) ** 2;
        for (const loot of this.brain.game.grid.pool.getCategory(ObjectCategory.Loot)) {
            if (loot.dead || loot.layer !== p.layer) continue;
            const d = (loot.position.x - p.position.x) ** 2 + (loot.position.y - p.position.y) ** 2;
            if (d >= limit || !loot.hitbox.collidesWith(probe)) continue;
            if (loot.canInteract(p) === true) return true;
        }
        return false;
    }

    /** Whether a punch turned to `rotation` would reach `o` (the hitbox the engine uses for a swing). */
    private _fistReaches(o: Obstacle, rotation: number): boolean {
        const p = this.player;
        const melee = p.inventory.weapons[2]?.definition;
        const def = melee?.defType === DefinitionType.Melee ? melee as MeleeDefinition : fistsDefinition;
        const stance = this._stance;
        stance.position.x = p.position.x;
        stance.position.y = p.position.y;
        stance.rotation = rotation;
        stance.sizeMod = p.sizeMod;
        return o.hitbox.collidesWith(getMeleeHitbox(stance as unknown as Player, def));
    }

    private _goBreak(now: number): FollowStep | undefined {
        const p = this.player;
        const o = this._container as Obstacle;
        if (o.dead) {
            this._setContainer(undefined);
            // What fell out is looked for at once
            this._nextScan = now;
            return undefined;
        }
        if (o.health < this._containerHealth) {
            this._containerHealth = o.health;
            this._containerSince = now;
        } else if (now - this._containerSince > Tuning.ai.breakWaitTime * 1000 * 3) {
            this._forget(o, now, 60);
            this._setContainer(undefined);
            return undefined;
        }
        // Face the nearest point of it, and punch only once the fist reaches it from here
        const near = this._near;
        nearestPointOn(o.hitbox, p.position.x, p.position.y, near);
        const face = Math.atan2(near.y - p.position.y, near.x - p.position.x);
        if (this._fistReaches(o, face)) {
            if (!this._stillHurting(o, now)) {
                // Punching it does nothing (something else takes the blows): leave it
                this._forget(o, now, 60);
                this._setContainer(undefined);
                return undefined;
            }
            this._equip(2);
            this._move.rotation = face;
            this._move.attack = p.inventory.activeWeaponIndex === 2;
            this.hitting = o;
            return undefined;
        }
        this.setGoal(o.position.x, o.position.y, o.layer, 1);
        const step = this.step(now);
        if (step.unreachable) {
            this._forget(o, now, 60);
            this._setContainer(undefined);
        }
        // Where the path ends short of reach, keep walking straight at it
        this._move.angle = step.arrived ? face : step.angle;
        return step;
    }

    // ------------------------------------------------------------------ exploring

    private _explore(now: number): FollowStep | undefined {
        const brain = this.brain;
        const p = this.player;
        const places = brain.places;

        if (places.places.length === 0) return this._wander(now);

        const here = places.placeAt(p.position.x, p.position.y, p.layer);
        let place = this._place;
        if (place !== undefined && here === place && !this._looking) {
            // Inside: look around for a while
            this._visited.add(place);
            if (place === places.church && places.bunker !== undefined && Math.random() < Tuning.bots.enterBunkerChance) {
                this._wantBunker = true;
            }
            this._looking = true;
            const L = Tuning.bots.lookAroundTime;
            this._lookUntil = now + randomFloat(L.min, L.max) * 1000;
            this._placePoint = places.pointInside(brain.navigation, place);
        }
        if (this._looking && now >= this._lookUntil) {
            this._looking = false;
            this._place = place = undefined;
        }

        if (place === undefined) {
            place = this._pickPlace(now);
            this._place = place;
            this._looking = false;
            this._placePoint = place === undefined ? undefined : places.pointInside(brain.navigation, place);
            if (place !== undefined && this._placePoint === undefined) {
                this._forget(place, now, 30);
                this._place = undefined;
            }
        }
        const point = this._placePoint;
        if (place === undefined || point === undefined) return this._wander(now);

        this.setGoal(point.x, point.y, point.layer, 1);
        const step = this.step(now);
        if (step.unreachable) {
            this._forget(place, now, 60);
            this._place = undefined;
            this._looking = false;
        } else if (step.arrived) {
            if (this._looking) {
                // Somewhere else in the room
                this._placePoint = places.pointInside(brain.navigation, place) ?? point;
            } else if (here !== place) {
                // The point was not inside after all (an odd footprint): count it as seen
                this._visited.add(place);
                this._place = undefined;
            }
        }
        this._move.angle = step.angle;
        return step;
    }

    private _pickPlace(now: number): Place | undefined {
        const places = this.brain.places;
        const p = this.player;
        if (this._wantBunker && places.bunker !== undefined) {
            this._wantBunker = false;
            if (!this._ignored(places.bunker, now)) return places.bunker;
        }
        let first: Place | undefined;
        let second: Place | undefined;
        let d1 = Infinity;
        let d2 = Infinity;
        for (let round = 0; round < 2 && first === undefined; round++) {
            for (const place of places.places) {
                if (place === places.bunker || this._visited.has(place) || this._ignored(place, now)) continue;
                const c = place.building.position;
                const d = (c.x - p.position.x) ** 2 + (c.y - p.position.y) ** 2;
                if (d < d1) {
                    second = first;
                    d2 = d1;
                    first = place;
                    d1 = d;
                } else if (d < d2) {
                    second = place;
                    d2 = d;
                }
            }
            // Seen them all: start again
            if (first === undefined) this._visited.clear();
        }
        return second !== undefined && Math.random() < 0.35 ? second : first;
    }

    private _wander(now: number): FollowStep | undefined {
        const p = this.player;
        if (this._wanderPoint === undefined) {
            const q = this.brain.navigation.randomWalkableNear({ x: p.position.x, y: p.position.y, layer: p.layer }, 40);
            if (q === undefined) return undefined;
            this._wanderPoint = { x: q.x, y: q.y, layer: q.layer };
        }
        const w = this._wanderPoint;
        this.setGoal(w.x, w.y, w.layer, 1);
        const step = this.step(now);
        if (step.arrived || step.unreachable) this._wanderPoint = undefined;
        this._move.angle = step.angle;
        return step;
    }

    // ------------------------------------------------------------------ progress

    /** No progress for `giveUpAfter` seconds while wanting to move: drop what it was going for. */
    private _watchProgress(now: number): void {
        const p = this.player;
        const moved = Math.hypot(p.position.x - this._watchX, p.position.y - this._watchY);
        const busy = this.task === BotTask.Fight || this.task === BotTask.Heal || (this.task === BotTask.Break && this._move.attack);
        if (moved > 3 || busy) {
            this._watchX = p.position.x;
            this._watchY = p.position.y;
            this._watchAt = now;
            return;
        }
        if (now - this._watchAt < Tuning.bots.giveUpAfter * 1000) return;
        this._watchAt = now;
        if (this._loot !== undefined) { this._forget(this._loot, now, 30); this._loot = undefined; }
        if (this._container !== undefined) { this._forget(this._container, now, 60); this._setContainer(undefined); }
        if (this._place !== undefined && this.task === BotTask.Explore) { this._forget(this._place, now, 60); this._place = undefined; this._looking = false; }
        this._zonePoint = undefined;
        this._wanderPoint = undefined;
        this.clearGoal();
    }
}
