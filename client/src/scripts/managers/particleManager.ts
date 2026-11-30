import { Layer } from "@common/constants";
import { TintedParticles } from "@common/definitions/obstacles";
import { Numeric } from "@common/utils/math";
import { random, randomRotation } from "@common/utils/random";
import { Vec, type Vector } from "@common/utils/vector";
import { type Container } from "pixi.js";
import { SuroiSprite, toPixiCoords } from "../utils/pixi";
import { CameraManager } from "./cameraManager";

/**
 * Sprites for short-lived effects (particles, bullet trails), kept for reuse instead of
 * being created and destroyed one by one. A sprite that is given back stays hidden in the
 * container it was drawn in and is handed out again for that container first.
 */
export class SpritePool {
    private readonly _free = new Map<Container, SuroiSprite[]>();

    /** @param maxPerContainer hidden sprites kept per container; more are destroyed */
    constructor(readonly maxPerContainer = 256) {}

    /** A visible sprite in `parent`, showing `frame`, with every property at its default. */
    take(frame: string, parent: Container): SuroiSprite {
        const free = this._free.get(parent);
        let sprite = free?.pop();
        while (sprite !== undefined && (sprite.destroyed || sprite.parent !== parent)) {
            if (!sprite.destroyed) sprite.destroy();
            sprite = free?.pop();
        }
        if (sprite === undefined) {
            sprite = new SuroiSprite(frame);
            parent.addChild(sprite);
            return sprite;
        }
        sprite.setFrame(frame);
        sprite.anchor.set(0.5);
        sprite.scale.set(1);
        sprite.pivot.set(0, 0);
        sprite.position.set(0, 0);
        sprite.rotation = 0;
        sprite.alpha = 1;
        sprite.tint = 0xffffff;
        sprite.skew.set(0, 0);
        sprite.zIndex = 0;
        sprite.blendMode = "normal";
        // a bullet seen through a floor is masked by its building: the next user is not
        sprite.mask = null;
        if (sprite.filters !== null && sprite.filters !== undefined) sprite.filters = [];
        sprite.visible = true;
        return sprite;
    }

    /** Takes a sprite back (hides it); a sprite outside any container is destroyed. */
    give(sprite: SuroiSprite): void {
        if (sprite.destroyed) return;
        const parent = sprite.parent;
        if (parent === null) {
            sprite.destroy();
            return;
        }
        let free = this._free.get(parent);
        if (free === undefined) this._free.set(parent, free = []);
        if (free.length >= this.maxPerContainer) {
            sprite.destroy();
            return;
        }
        sprite.visible = false;
        // let go of a building's mask now, not when the sprite is next used
        sprite.mask = null;
        free.push(sprite);
    }

    /** Sprites kept for reuse. */
    get size(): number {
        let size = 0;
        for (const free of this._free.values()) size += free.length;
        return size;
    }

    /** Destroys every kept sprite (at the end of a match). */
    clear(): void {
        for (const free of this._free.values()) {
            for (const sprite of free) {
                if (!sprite.destroyed) sprite.destroy();
            }
        }
        this._free.clear();
    }
}

/**
 * Particles that live longer than this (blood pools on the ground, drifting ambient
 * particles, a lamp's glow) are lasting: they look the same whether or not frames were drawn
 * while they aged. Shorter ones (sparks, smoke, debris, ripples) are short.
 */
export const LASTING_PARTICLE_MS = 5000;

/** True for a lifetime that makes a short effect (see {@link LASTING_PARTICLE_MS}). */
export function isShortLived(lifetime: number): boolean {
    return !(lifetime > LASTING_PARTICLE_MS);
}

class ParticleManagerClass {
    readonly particles = new Set<Particle>();
    readonly emitters = new Set<ParticleEmitter>();

    /** Shared by particles and bullet trails. */
    readonly sprites = new SpritePool();

    /**
     * True while the page is hidden: no frame is drawn then, so short effects started now
     * would only pile up and play out all at once when it is shown again. They are not
     * started; lasting ones still are.
     */
    paused = false;

    update(delta: number): void {
        for (const particle of this.particles) {
            particle.update(delta);

            if (particle.dead) {
                this.particles.delete(particle);
                particle.release();
                particle.options.onDeath?.(particle);
            }
        }

        for (const emitter of this.emitters) {
            if (emitter.dead) {
                this.emitters.delete(emitter);
                continue;
            }

            if (emitter.active && emitter.lastSpawn + emitter.delay < Date.now()) {
                this.spawnParticle(emitter.spawnOptions());
                emitter.lastSpawn = Date.now();
            }
        }
    }

    spawnParticle(options: ParticleOptions): Particle {
        const particle = new Particle(options, this.paused && isShortLived(options.lifetime));
        if (!particle.dead) this.particles.add(particle);
        return particle;
    }

    spawnParticles(count: number, options: () => ParticleOptions): void {
        for (let i = 0; i < count; i++) this.spawnParticle(options());
    }

    /**
     * Ends every short particle at once (when the page is shown again). Lasting ones carry
     * on: their age runs on the clock, so they already look as they should now.
     */
    clearShortLived(): void {
        for (const particle of this.particles) {
            if (isShortLived(particle.options.lifetime)) particle.kill();
        }
    }

    addEmitter(options: EmitterOptions): ParticleEmitter {
        const emitter = new ParticleEmitter(options);
        this.emitters.add(emitter);
        return emitter;
    }

    reset(): void {
        for (const particle of this.particles) particle.release();
        this.particles.clear();
        this.emitters.clear();
        this.sprites.clear();
    }
}

export const ParticleManager = new ParticleManagerClass();

export type ParticleProperty = {
    readonly start: number
    readonly end: number
    readonly ease?: (x: number) => number
} | number;

export interface ParticleOptions {
    readonly frames: string | readonly string[]
    readonly position: Vector
    readonly speed: Vector
    readonly lifetime: number
    readonly zIndex: number
    readonly layer?: Layer
    readonly scale?: ParticleProperty
    readonly alpha?: ParticleProperty
    readonly rotation?: ParticleProperty
    readonly tint?: number
    readonly onDeath?: (particle: Particle) => void
}

export class Particle {
    position: Vector;
    layer: Layer;
    /** Undefined only for a particle that was never drawn. */
    readonly image!: SuroiSprite;
    private _released = false;

    private readonly _spawnTime = Date.now();
    get spawnTime(): number { return this._spawnTime; }

    private readonly _deathTime = Date.now();
    get deathTime(): number { return this._deathTime; }

    private _dead = false;
    get dead(): boolean { return this._dead; }

    readonly options: ParticleOptions;

    scale: number;
    alpha: number;
    rotation: number;

    /**
     * @param stillborn true for a particle that is never drawn (one started while the page
     * is hidden): it has no sprite and is dead from the start
     */
    constructor(options: ParticleOptions, stillborn = false) {
        this._deathTime = this._spawnTime + options.lifetime;
        this.position = options.position;
        this.layer = options.layer ?? Layer.Ground;
        this.options = options;
        this.scale = this.alpha = 1;
        this.rotation = 0;
        if (stillborn) {
            this._dead = true;
            this._released = true;
            return;
        }
        const frames = options.frames;
        const frame = typeof frames === "string" ? frames : frames[random(0, frames.length - 1)];
        const tintedParticle = TintedParticles[frame];
        this.image = ParticleManager.sprites.take(tintedParticle?.base ?? frame, CameraManager.getContainer(this.layer));
        this.image.tint = options.tint ?? tintedParticle?.tint ?? 0xffffff;

        this.scale = typeof options.scale === "number" ? options.scale : options.scale?.start ?? 1;
        this.alpha = typeof options.alpha === "number" ? options.alpha : options.alpha?.start ?? 1;
        this.rotation = typeof options.rotation === "number" ? options.rotation : options.rotation?.start ?? randomRotation();

        this._updateImage();
    }

    update(delta: number): void {
        this.position = Vec.add(this.position, Vec.scale(this.options.speed, delta / 1e3));
        const options = this.options;

        const now = Date.now();
        let interpFactor: number;
        if (now >= this._deathTime) {
            this._dead = true;
            interpFactor = 1;
        } else {
            interpFactor = (now - this._spawnTime) / options.lifetime;
        }

        if (typeof options.scale === "object") {
            this.scale = Numeric.lerp(options.scale.start, options.scale.end, (options.scale.ease ?? (t => t))(interpFactor));
        }

        if (typeof options.alpha === "object") {
            this.alpha = Numeric.lerp(options.alpha.start, options.alpha.end, (options.alpha.ease ?? (t => t))(interpFactor));
        }

        if (typeof options.rotation === "object") {
            this.rotation = Numeric.lerp(options.rotation.start, options.rotation.end, (options.rotation.ease ?? (t => t))(interpFactor));
        }

        this._updateImage();
    }

    protected _updateImage(): void {
        if (this._released) return;
        this.image
            .setZIndex(this.options.zIndex)
            .setVPos(toPixiCoords(this.position))
            .setScale(this.scale)
            .setRotation(this.rotation)
            .setAlpha(this.alpha);
    }

    /** Ends the particle now; its `onDeath` runs as for one that ran its course. */
    kill(): void {
        this._dead = true;
        const live = ParticleManager.particles.delete(this);
        this.release();
        if (live) this.options.onDeath?.(this);
    }

    /** Gives the sprite back to the pool, once. */
    release(): void {
        if (this._released) return;
        this._released = true;
        ParticleManager.sprites.give(this.image);
    }
}

export interface EmitterOptions {
    readonly delay: number
    readonly active: boolean
    readonly spawnOptions: () => ParticleOptions
}

export class ParticleEmitter {
    private _dead = false;
    get dead(): boolean { return this._dead; }

    lastSpawn = 0;
    delay: number;
    active: boolean;
    readonly spawnOptions: () => ParticleOptions;

    constructor(options: EmitterOptions) {
        this.delay = options.delay;
        this.active = options.active;
        this.spawnOptions = options.spawnOptions;
    }

    destroy(): void {
        this._dead = true;
    }
}
