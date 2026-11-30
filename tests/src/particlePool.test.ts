// The client's reuse of effect sprites, and which particles a hidden page skips or drops.
// Run with `bun test src/particlePool.test.ts` from tests/.
//
// The particle module draws through the camera and the game's sprite class; both are
// replaced here by plain Pixi objects, so the test needs no page and no textures.
// Bun only: it replaces modules (`mock.module`).
import { beforeAll, describe, expect, mock, test } from "bun:test";

// Loaded by a path the type checker does not follow: the client's sources and Pixi's
// browser typings are checked with the client, not with the tests.
const PIXI = "pixi.js";
const CLIENT = "../../client/src/scripts";

interface Point { x: number, y: number, set: (x: number, y?: number) => void }
interface Node {
    mask: unknown
    blendMode: string
    skew: Point
    alpha: number
    visible: boolean
    addChild: (child: Node) => void
}
interface Pool {
    take: (frame: string, parent: Node) => Node
    give: (sprite: Node) => void
}
interface ParticleOptions {
    frames: string
    position: { x: number, y: number }
    speed: { x: number, y: number }
    lifetime: number
    zIndex: number
    onDeath?: () => void
}
interface Particle { dead: boolean, image: Node, kill: () => void }
interface Module {
    SpritePool: new () => Pool
    LASTING_PARTICLE_MS: number
    isShortLived: (lifetime: number) => boolean
    ParticleManager: {
        particles: Set<Particle>
        paused: boolean
        spawnParticle: (options: ParticleOptions) => Particle
        clearShortLived: () => void
        reset: () => void
    }
}

let P: Module;
let Container: new () => Node;
let Graphics: new () => Node;

beforeAll(async() => {
    (globalThis as Record<string, unknown>).IS_CLIENT = true;
    const pixi = await import(PIXI) as { Container: new () => Node, Graphics: new () => Node, Sprite: new () => Node & { zIndex: number, rotation: number, scale: Point } };
    Container = pixi.Container;
    Graphics = pixi.Graphics;
    class TestSprite extends pixi.Sprite {
        frame = "";
        setFrame(frame: string): this { this.frame = frame; return this; }
        setZIndex(z: number): this { this.zIndex = z; return this; }
        setVPos(): this { return this; }
        setScale(scale: number): this { this.scale.set(scale); return this; }
        setRotation(rotation: number): this { this.rotation = rotation; return this; }
        setAlpha(alpha: number): this { this.alpha = alpha; return this; }
    }
    const layer = new Container();
    // the particle module draws through the camera and the game's sprite class
    await mock.module(`${CLIENT}/utils/pixi`, () => ({ SuroiSprite: TestSprite, toPixiCoords: (v: unknown) => v }));
    await mock.module(`${CLIENT}/managers/cameraManager`, () => ({ CameraManager: { getContainer: () => layer } }));
    P = await import(`${CLIENT}/managers/particleManager`) as Module;
});

function particle(lifetime: number, onDeath?: () => void): ParticleOptions {
    return { frames: "spark", position: { x: 0, y: 0 }, speed: { x: 0, y: 0 }, lifetime, zIndex: 0, onDeath };
}

describe("SpritePool", () => {
    test("a sprite handed out again carries no mask from its last use", () => {
        const pool = new P.SpritePool();
        const parent = new Container();
        const first = pool.take("bullet", parent);
        // a bullet seen through a floor gets its building's mask
        const buildingMask = new Graphics();
        parent.addChild(buildingMask);
        first.mask = buildingMask;
        pool.give(first);
        const again = pool.take("spark", parent);
        expect(again).toBe(first);
        expect(again.mask ?? null).toBeNull();
    });

    test("a kept sprite lets go of the mask as soon as it is given back", () => {
        const pool = new P.SpritePool();
        const parent = new Container();
        const sprite = pool.take("bullet", parent);
        sprite.mask = new Graphics();
        pool.give(sprite);
        expect(sprite.mask ?? null).toBeNull();
    });

    test("blend mode and skew are back to normal", () => {
        const pool = new P.SpritePool();
        const parent = new Container();
        const sprite = pool.take("a", parent);
        sprite.blendMode = "add";
        sprite.skew.set(0.3, 0.2);
        sprite.alpha = 0.2;
        pool.give(sprite);
        const again = pool.take("b", parent);
        expect(again).toBe(sprite);
        expect(again.blendMode).toBe("normal");
        expect(again.skew.x).toBe(0);
        expect(again.skew.y).toBe(0);
        expect(again.alpha).toBe(1);
        expect(again.visible).toBe(true);
    });
});

describe("particles and a hidden page", () => {
    test("short and lasting lifetimes", () => {
        expect(P.isShortLived(400)).toBe(true);
        expect(P.isShortLived(P.LASTING_PARTICLE_MS)).toBe(true);
        expect(P.isShortLived(6000)).toBe(false);
        expect(P.isShortLived(60000)).toBe(false);
        expect(P.isShortLived(Number.POSITIVE_INFINITY)).toBe(false);
    });

    test("while hidden, short particles are not started; blood pools and ambient ones are", () => {
        const manager = P.ParticleManager;
        manager.reset();
        manager.paused = true;
        try {
            const spark = manager.spawnParticle(particle(600));
            const blood = manager.spawnParticle(particle(60000));
            const ambient = manager.spawnParticle(particle(30000));
            const glow = manager.spawnParticle(particle(Number.POSITIVE_INFINITY));
            expect(spark.dead).toBe(true);
            expect(blood.dead).toBe(false);
            expect(ambient.dead).toBe(false);
            expect(glow.dead).toBe(false);
            expect(manager.particles.size).toBe(3);
        } finally {
            manager.paused = false;
            manager.reset();
        }
    });

    test("when shown again, only short particles are dropped, and their onDeath runs", () => {
        const manager = P.ParticleManager;
        manager.reset();
        const died: string[] = [];
        manager.spawnParticle(particle(600, () => died.push("spark")));
        manager.spawnParticle(particle(3500, () => died.push("smoke")));
        const blood = manager.spawnParticle(particle(60000, () => died.push("blood")));
        const ambient = manager.spawnParticle(particle(12000));
        const glow = manager.spawnParticle(particle(Number.POSITIVE_INFINITY));
        manager.clearShortLived();
        expect(died.sort()).toEqual(["smoke", "spark"]);
        expect([...manager.particles]).toEqual([blood, ambient, glow]);
        expect(blood.image.visible).toBe(true);
        manager.reset();
    });

    test("killing a particle runs its onDeath once", () => {
        const manager = P.ParticleManager;
        manager.reset();
        let deaths = 0;
        const decal = manager.spawnParticle(particle(60000, () => deaths++));
        decal.kill();
        decal.kill();
        expect(deaths).toBe(1);
        expect(manager.particles.size).toBe(0);
        manager.reset();
    });
});
