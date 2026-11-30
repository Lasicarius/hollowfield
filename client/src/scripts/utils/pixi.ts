import { type ModeName } from "@common/definitions/modes";
import { type Hitbox, HitboxType } from "@common/utils/hitbox";
import { Vec, type Vector } from "@common/utils/vector";
import { Assets, type ColorSource, getResolutionOfUrl, Graphics, type Renderer, RendererType, Sprite, Spritesheet, type SpritesheetData, Texture, type WebGLRenderer } from "pixi.js";
import type { ImageSpritesheetImporter } from "../../../vite/plugins/image-spritesheet-plugin";
import { Boot, DownloadFailed, sheetFiles, withRetries } from "./boot";
import { PIXI_SCALE } from "./constants";

export let spritesheetsLoaded = false;

const textures: Record<string, Texture> = {};

const spritesheetCallbacks: Array<() => void> = [];

// biome-ignore lint/suspicious/useAwait: we're returning a Promise here
export async function spritesheetLoadPromise(): Promise<void> {
    if (spritesheetsLoaded) return;
    return new Promise(resolve => spritesheetCallbacks.push(resolve));
}

const importSheets = async(modeName: ModeName, highResolution: boolean): Promise<readonly SpritesheetData[]> => {
    // A failed module is asked for again a few times before a match is given up on
    const { spritesheets } = await withRetries(async() => {
        const { importSpritesheet } = (
            highResolution
                ? await import("virtual:image-spritesheets-importer-high-res")
                : await import("virtual:image-spritesheets-importer-low-res")
        ) as ImageSpritesheetImporter;
        return await importSpritesheet(modeName);
    });
    const data = sheetFiles(Boot.manifest, { mode: modeName, soundSet: "", highRes: highResolution })?.data;
    if (data !== undefined) Boot.fileArrived(data.f, "map");
    return spritesheets;
};

/** The sprite sheet set started early (see `prefetchSpritesheets`). */
let prefetched: { readonly mode: ModeName, readonly highRes: boolean, readonly images: Promise<readonly string[]> } | undefined;

/**
 * Starts downloading the sprite sheets this device will use, before the renderer exists
 * and before the server has said which mode it runs, so that they arrive in parallel with
 * the menu's own files. `loadSpritesheets` picks up the downloads; a guess that turns out
 * wrong is cancelled there.
 */
export function prefetchSpritesheets(modeName: ModeName, highResolution: boolean): void {
    if (prefetched !== undefined) return;
    const known = sheetFiles(Boot.manifest, { mode: modeName, soundSet: "", highRes: highResolution });
    Boot.expectMatchFiles(known, undefined);
    const images = known !== undefined
        ? Promise.resolve(known.images.map(image => image.f))
        : importSheets(modeName, highResolution).then(sheets => sheets.map(sheet => sheet.meta.image ?? "").filter(Boolean));
    // The frame data module, fetched now rather than after the images
    if (known !== undefined) void importSheets(modeName, highResolution).catch(() => { /* loadSpritesheets tries again */ });
    void images.then(list => {
        for (const image of list) void Boot.download(image, "map", { priority: "low" });
    }).catch(() => { /* loadSpritesheets tries again */ });
    prefetched = { mode: modeName, highRes: highResolution, images };
}

/** The largest texture the device's WebGL takes, or undefined without WebGL. Uses a throwaway context. */
export function maxTextureSize(): number | undefined {
    try {
        const canvas = document.createElement("canvas");
        const gl = (canvas.getContext("webgl2") ?? canvas.getContext("webgl")) as WebGLRenderingContext | null;
        if (gl === null) return undefined;
        const size = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
        gl.getExtension("WEBGL_lose_context")?.loseContext();
        return size;
    } catch {
        return undefined;
    }
}

/**
 * Loads the sprite sheets of a mode into textures. When a sheet's data or image cannot be
 * had in this page (missing on the server, a module the browser will not fetch again), a
 * match cannot start: `Boot.failMatch` is told and the promise rejects.
 */
export async function loadSpritesheets(modeName: ModeName, renderer: Renderer, highResolution: boolean): Promise<void> {
    // If device doesn't support 4096x4096 textures, force low resolution textures since they are 2048x2048
    if (renderer.type as RendererType === RendererType.WEBGL) {
        const gl = (renderer as WebGLRenderer).gl;
        if (gl.getParameter(gl.MAX_TEXTURE_SIZE) < 4096) {
            highResolution = false;
        }
    }

    let spritesheets: readonly SpritesheetData[];
    try {
        spritesheets = await importSheets(modeName, highResolution);
    } catch (error) {
        Boot.failMatch("the sprite sheet data");
        throw error;
    }

    // Downloads started for another mode or resolution are not needed
    if (prefetched !== undefined && (prefetched.mode !== modeName || prefetched.highRes !== highResolution)) {
        const wanted = new Set(spritesheets.map(sheet => sheet.meta.image));
        const wrong = prefetched.images;
        void wrong.then(list => {
            for (const image of list) if (!wanted.has(image)) Boot.cancel(image);
        }).catch(() => { /* never started */ });
        Boot.expectMatchFiles(sheetFiles(Boot.manifest, { mode: modeName, soundSet: "", highRes: highResolution }), undefined);
    }

    let resolved = 0;
    let missing: string | undefined;
    const count = spritesheets.length;

    await Promise.all(spritesheets.map(async spritesheet => {
        // biome-ignore lint/style/noNonNullAssertion: this is defined via vite-spritesheet-plugin, so it is never nullish
        const image = spritesheet.meta.image!;

        try {
            // Fetched by the boot module (bytes counted as they arrive), then handed to the
            // texture loader as a local object address with the resolution of the real path
            let bytes: ArrayBuffer;
            try {
                // Taken, not kept: once a texture, the file is not held by the boot module
                bytes = await Boot.take(image, "map", { priority: "low" });
            } catch (error) {
                if (error instanceof DownloadFailed) missing = image;
                throw error;
            }
            const url = URL.createObjectURL(new Blob([bytes], { type: image.endsWith(".png") ? "image/png" : "image/webp" }));
            let sheetTexture: Texture;
            try {
                sheetTexture = await Assets.load<Texture>({
                    src: url,
                    loadParser: "loadTextures",
                    data: { resolution: getResolutionOfUrl(image) }
                });
            } finally {
                URL.revokeObjectURL(url);
            }
            await renderer.prepare.upload(sheetTexture);
            const spritesheetTextures = await new Spritesheet(sheetTexture, spritesheet).parse();
            Object.assign(textures, spritesheetTextures);

            console.log(`Atlas ${image} loaded (${++resolved} / ${count})`);
        } catch (e) {
            ++resolved;
            console.error(`Atlas ${image} failed to load. Details:`, e);
        }
    }));

    // A sheet missing on the server: the map would be drawn without it
    if (missing !== undefined) {
        Boot.failMatch(missing);
        throw new Error(`Sprite sheet ${missing} is missing`);
    }

    spritesheetsLoaded = true;
    for (const resolve of spritesheetCallbacks) resolve();
}

export class SuroiSprite extends Sprite {
    static getTexture(frame: string): Texture {
        if (!textures[frame]) {
            console.warn(`Texture not found: "${frame}"`);
            frame = "_missing_texture";
        }
        return textures[frame];
    }

    constructor(frame?: string) {
        super(frame ? SuroiSprite.getTexture(frame) : undefined);
        this.anchor.set(0.5);
        this.setPos(0, 0);
    }

    setFrame(frame: string): this {
        this.texture = SuroiSprite.getTexture(frame);
        return this;
    }

    setAnchor(anchor: Vector): this {
        this.anchor.copyFrom(anchor);
        return this;
    }

    setPivot(pivot: Vector): this {
        this.pivot.copyFrom(pivot);
        return this;
    }

    setPos(x: number, y: number): this {
        this.position.set(x, y);
        return this;
    }

    setVPos(pos: Vector): this {
        this.position.set(pos.x, pos.y);
        return this;
    }

    setVisible(visible: boolean): this {
        this.visible = visible;
        return this;
    }

    setAngle(angle?: number): this {
        this.angle = angle ?? 0;
        return this;
    }

    setRotation(rotation?: number): this {
        this.rotation = rotation ?? 0;
        return this;
    }

    setScale(scaleX?: number, scaleY?: number): this {
        this.scale = Vec(scaleX ?? 1, scaleY ?? scaleX ?? 1);
        return this;
    }

    setTint(tint: ColorSource): this {
        this.tint = tint;
        return this;
    }

    setZIndex(zIndex: number): this {
        this.zIndex = zIndex;
        return this;
    }

    setAlpha(alpha: number): this {
        this.alpha = alpha;
        return this;
    }
}

export function toPixiCoords(pos: Vector): Vector {
    return Vec.scale(pos, PIXI_SCALE);
}

export function drawGroundGraphics(hitbox: Hitbox, graphics: Graphics, scale = PIXI_SCALE): void {
    switch (hitbox.type) {
        case HitboxType.Rect: {
            graphics.rect(
                hitbox.min.x * scale,
                hitbox.min.y * scale,
                (hitbox.max.x - hitbox.min.x) * scale,
                (hitbox.max.y - hitbox.min.y) * scale
            );
            break;
        }
        case HitboxType.Circle:
            graphics.arc(
                hitbox.position.x * scale,
                hitbox.position.y * scale,
                hitbox.radius * scale,
                0,
                Math.PI * 2
            );
            break;
        case HitboxType.Polygon:
            graphics.poly(
                hitbox.points.map(v => Vec.scale(v, scale))
            );
            break;
        case HitboxType.Group:
            for (const hitBox of hitbox.hitboxes) {
                drawGroundGraphics(hitBox, graphics, scale);
            }
            break;
    }
};

export function traceHitbox<T extends Graphics>(hitbox: Hitbox, graphics: T): T {
    switch (hitbox.type) {
        case HitboxType.Rect: {
            const min = toPixiCoords(hitbox.min);
            const max = toPixiCoords(hitbox.max);
            graphics
                .moveTo(min.x, min.y)
                .lineTo(max.x, min.y)
                .lineTo(max.x, max.y)
                .lineTo(min.x, max.y)
                .lineTo(min.x, min.y);
            break;
        }
        case HitboxType.Circle: {
            const pos = toPixiCoords(hitbox.position);
            graphics.arc(pos.x, pos.y, hitbox.radius * PIXI_SCALE, 0, Math.PI * 2);
            break;
        }
        case HitboxType.Polygon:
            graphics.poly(hitbox.points.map(point => toPixiCoords(point)));
            break;
    }
    return graphics;
}

export function drawHitbox<T extends Graphics>(hitbox: Hitbox, color: ColorSource, graphics: T, alpha = 1): T {
    if (alpha === 0) return graphics;

    graphics.setStrokeStyle({
        color,
        width: 2,
        alpha
    });
    graphics.beginPath();

    if (hitbox.type === HitboxType.Group) {
        for (const h of hitbox.hitboxes) {
            drawHitbox(h, color, graphics, alpha);
        }
    } else {
        traceHitbox(hitbox, graphics);
    }

    graphics.closePath();
    graphics.stroke();

    return graphics;
}
