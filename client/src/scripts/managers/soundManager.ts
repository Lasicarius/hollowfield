import { Layer } from "@common/constants";
// import { equalLayer, isGroundLayer } from "@common/utils/layer";
import { Numeric } from "@common/utils/math";
import { Vec, type Vector } from "@common/utils/vector";
import { Game } from "../game";
// add a namespace to pixi sound imports because it has annoying generic names like "sound" and "filters" without a namespace
import * as PixiSound from "@pixi/sound";
import type { AudioSpritesheetImporter } from "../../../vite/plugins/audio-spritesheet-plugin";
import { GameConsole } from "../console/gameConsole";
import type { Tween } from "../utils/tween";
import { Modes, type ModeName } from "@common/definitions/modes";
import { Boot, withRetries } from "../utils/boot";
import { soundsOverLimit, soundsUnusedSince, type HeldSound } from "../utils/frameStats";

export interface SoundOptions {
    position?: Vector
    falloff: number
    layer: Layer | number
    maxRange: number
    loop: boolean
    speed?: number
    /**
     * If the sound volume and panning will be updated
     * when the camera position changes after it started playing
     */
    dynamic: boolean
    ambient: boolean
    onEnd?: () => void
}

PixiSound.sound.disableAutoPause = true;

/**
 * WebKit (Safari 16.4 and later, and an app's web view) puts the device's audio session in
 * playback mode as soon as an audio element plays: the player's own music stops and the
 * silent switch is ignored. Asking for the ambient type, before anything can play, keeps
 * the game mixed with other sound and silent on silent. Browsers without the setting are
 * left alone.
 */
{
    const session = (navigator as Navigator & { readonly audioSession?: { type: string } }).audioSession;
    if (session !== undefined) {
        try {
            session.type = "ambient";
        } catch {
            // Not allowed here: keep the browser's own choice
        }
    }
}

export class GameSound {
    id: string;
    name: string;
    position?: Vector;
    falloff: number;
    maxRange: number;
    layer: Layer | number;
    speed: number;
    onEnd?: () => void;

    readonly dynamic: boolean;
    readonly ambient: boolean;

    get managerVolume(): number { return this.ambient ? SoundManager.ambienceVolume : SoundManager.sfxVolume; }

    // acts as multiplier
    volume = 1;
    layerMult = 1;

    layerVolumeTween?: Tween<GameSound>;

    instance?: PixiSound.IMediaInstance;
    readonly stereoFilter: PixiSound.filters.StereoFilter;

    ended = false;

    constructor(id: string, name: string, options: SoundOptions) {
        this.id = id;
        this.name = name;
        this.position = options.position;
        this.falloff = options.falloff;
        this.maxRange = options.maxRange;
        this.layer = options.layer;
        this.speed = options.speed ?? 1;
        this.dynamic = options.dynamic;
        this.ambient = options.ambient;
        this.onEnd = options.onEnd;
        this.stereoFilter = new PixiSound.filters.StereoFilter(0);

        // While the page is hidden a one-off sound is not started: it would only be
        // heard late, together with every other one, when the page is shown again.
        // A sound that calls a player back to the page is the exception.
        if (SoundManager.quiet && !options.loop && !options.ambient && !SoundManager.heardWhileQuiet.has(id)) {
            this.ended = true;
            return;
        }

        if (!PixiSound.sound.exists(id)) {
            console.warn(`Unknown sound with name ${id}`);
            return;
        }

        SoundManager.noteUse(id);
        const instanceOrPromise = PixiSound.sound.play(id, {
            loaded: (_err, _sound, instance) => {
                // decoded just now: keep the decoded total under its limit
                SoundManager.keepUnderLimit();
                if (instance) this.init(instance);
            },
            filters: [this.stereoFilter],
            loop: options.loop,
            volume: this.managerVolume * this.volume,
            speed: this.speed
        });

        // PixiSound.sound.play returns a promise if the sound has not finished loading
        if (!(instanceOrPromise instanceof Promise)) {
            this.init(instanceOrPromise);
        }
    }

    init(instance: PixiSound.IMediaInstance): void {
        this.instance = instance;
        instance.on("end", () => {
            this.onEnd?.();
            this.ended = true;
        });
        instance.on("stop", () => {
            this.ended = true;
        });
        this.updateLayer(true);
        this.update();
    }

    update(): void {
        if (!this.instance) return;

        if (this.position) {
            const diff = Vec.sub(SoundManager.position, this.position);

            this.instance.volume = (
                1 - Numeric.clamp(Math.abs(Vec.len(diff) / this.maxRange), 0, 1)
            ) ** (1 + this.falloff * 2) * this.managerVolume * this.volume * this.layerMult;

            this.stereoFilter.pan = Numeric.clamp(-diff.x / this.maxRange, -1, 1);
        } else {
            this.instance.volume = this.managerVolume * this.volume * this.layerMult;
        }
    }

    updateLayer(initial = false): void {
        if (!this.instance) return;

        let layerMult = 1;
        const layerDelta = this.ambient // ambient sounds only decrease in volume underground
            ? this.layer - Game.layer
            : Math.abs(this.layer - Game.layer);
        if (layerDelta === 1) {
            layerMult = 0.5;
        } else if (layerDelta >= 2) {
            layerMult = 0.15;
        }

        if (initial) {
            this.layerMult = layerMult;
            return;
        }

        this.layerVolumeTween?.kill();
        this.layerVolumeTween = Game.addTween<GameSound>({
            target: this,
            to: { layerMult },
            duration: 500,
            onComplete: () => {
                this.layerVolumeTween = undefined;
            }
        });
    }

    setPaused(paused: boolean): void {
        if (this.instance) this.instance.paused = paused;
    }

    stop(): void {
        // trying to stop a sound that already ended or was stopped will stop a random sound
        // (maybe a bug? idk)
        if (this.ended) return;
        this.instance?.stop();
        this.ended = true;
    }
}

class SoundManagerClass {
    readonly updatableSounds = new Set<GameSound>();

    /** True while the page is hidden: one-off sounds are not started (see GameSound). */
    quiet = false;

    /**
     * One-off sounds started even while {@link quiet}: those meant for a player who is not
     * looking at the page ("the match has started").
     */
    readonly heardWhileQuiet: ReadonlySet<string> = new Set(["join_notification"]);

    sfxVolume = 0;
    ambienceVolume = 0;

    position = Vec(0, 0);

    /** The sound file download started before the mode was known (see `prefetch`). */
    private prefetched?: { readonly set: string, readonly filename: Promise<string> };

    private readonly readyGate = ((): { readonly promise: Promise<void>, readonly resolve: () => void } => {
        let resolve: () => void = () => { /* replaced below */ };
        const promise = new Promise<void>(done => { resolve = done; });
        return { promise, resolve };
    })();

    /** Resolves when every preloaded sound is in: a match waits for it. */
    ready(): Promise<void> { return this.readyGate.promise; }

    /** Which sound file a mode uses. */
    static soundSet(modeName: ModeName): string {
        return Modes[modeName].similarTo ?? modeName;
    }

    /**
     * Starts downloading the sound file for a mode before the server has said which mode
     * it runs, so it arrives in parallel with the menu's own files instead of after them.
     */
    prefetch(modeName: ModeName): void {
        if (this.prefetched !== undefined) return;
        const set = SoundManagerClass.soundSet(modeName);
        const known = Boot.manifest?.sounds[set];
        const filename = known !== undefined
            ? Promise.resolve(known.f)
            : this.importSheet(set).then(sheet => sheet.filename);
        void filename.then(file => Boot.download(file, "sounds", { priority: "low" })).catch(() => { /* init tries again */ });
        this.prefetched = { set, filename };
    }

    /** The sound file's name and the sounds in it; a failed module is asked for again a few times. */
    private importSheet(set: string): Promise<{ readonly filename: string, readonly spritesheet: Record<string, number> }> {
        return withRetries(async() => {
            const { importSpritesheet } = await import("virtual:audio-spritesheet-importer") as AudioSpritesheetImporter;
            return importSpritesheet(set);
        });
    }

    private _initialized = false;
    /**
     * Loads the sounds of the mode the server runs. A match waits for it (`ready`); the menu
     * does not. When it throws, a match cannot start in this page (`Boot.failMatch`).
     */
    async init(): Promise<void> {
        if (this._initialized) {
            throw new Error("SoundManager has already been initialized");
        }
        this._initialized = true;

        this.sfxVolume = GameConsole.getBuiltInCVar("cv_sfx_volume");
        this.ambienceVolume = GameConsole.getBuiltInCVar("cv_ambience_volume");

        const set = SoundManagerClass.soundSet(Game.modeName);
        // Downloaded for a guessed mode that turned out wrong: drop it from the bar
        if (this.prefetched !== undefined && this.prefetched.set !== set) {
            const wrong = this.prefetched.filename;
            void wrong.then(file => Boot.cancel(file)).catch(() => { /* never started */ });
        }

        const { filename, spritesheet } = await this.importSheet(set);
        // Taken, not kept: once cut into sounds the file is not held by the boot module
        const audio = await Boot.take(filename, "sounds", { priority: "low" });
        let offset = 0;
        for (const [id, length] of Object.entries(spritesheet)) {
            this.addSound(id, { source: audio.slice(offset, offset + length) });
            offset += length;
        }

        const { noPreloadSounds } = await withRetries(async() => await import("virtual:audio-spritesheet-no-preload") as { noPreloadSounds: string[] });
        for (const id of noPreloadSounds) {
            this.addSound(id, { url: `./audio/game/no-preload/${id}.mp3`, preload: false });
        }
        this.readyGate.resolve();
    }

    addSound(id: string, opts: Partial<PixiSound.Options>): void {
        /**
         * For some reason, PIXI will call the `loaded` callback twice
         * when an error occurs…
         */
        let called = false;

        PixiSound.sound.add(id, {
            ...opts,
            loaded(error: Error | null) {
                // despite what the pixi typings say, logging `error` shows that it can be null
                if (error !== null && !called) {
                    called = true;
                    console.warn(`Failed to load sound '${id}'\nError object provided below`);
                    console.error(error);
                }
            }
        });
    }

    update(): void {
        for (const sound of this.updatableSounds) {
            if (sound.ended) {
                this.updatableSounds.delete(sound);
                continue;
            }
            sound.update();
        }
    }

    /**
     * The decoded audio this page holds: seconds of sound and their size in bytes
     * (32-bit samples per channel). For the performance readout.
     */
    decodedAudio(): { seconds: number, bytes: number } {
        let seconds = 0;
        let bytes = 0;
        for (const { buffer } of this.held()) {
            seconds += buffer.duration;
            bytes += buffer.length * buffer.numberOfChannels * 4;
        }
        return { seconds, bytes };
    }

    /*
        Decoded sound. A sound is decoded the first time it plays and its samples are kept
        (32-bit floats per channel: a minute of stereo at 48 kHz is 22 MB). Without a limit
        a long session ends up holding every sound in the file, well over 100 MB. So:
        - between matches, the sounds the last match did not use are let go;
        - at any time, the total decoded is kept under DECODED_SOUND_LIMIT, letting go of the
          sounds used longest ago first, never one that is playing.
        A sound that was let go is decoded again the next time it plays (it starts a moment
        late, once). The compressed bytes needed for that are copied just before a sound's
        first decode, which consumes them.
    */

    /**
     * The most decoded sound held at once, in bytes. A busy match decodes 10 to 20 MB
     * (measured on the village); this leaves room for three such matches' worth of
     * different sounds while staying a small part of a phone page's memory.
     */
    static readonly DECODED_SOUND_LIMIT = 48 * 1024 * 1024;

    /** What is needed to add a sound again after its samples were let go. */
    private readonly _kept = new Map<string, { readonly source?: ArrayBuffer, readonly url?: string }>();
    /** When each sound was last started (performance.now()). */
    private readonly _lastUsed = new Map<string, number>();
    private _matchStart = 0;

    private _library(): Record<string, PixiSound.Sound> {
        return (PixiSound.sound as unknown as { _sounds: Record<string, PixiSound.Sound> })._sounds;
    }

    /** The sounds whose samples are decoded now. */
    private *held(): Generator<{ id: string, sound: PixiSound.Sound, buffer: AudioBuffer }> {
        const sounds = this._library();
        for (const id in sounds) {
            const sound = sounds[id];
            const buffer = (sound.media as { buffer?: AudioBuffer | null } | undefined)?.buffer;
            if (buffer) yield { id, sound, buffer };
        }
    }

    /** Called as a sound starts: records the use and, before its first decode, keeps its bytes. */
    noteUse(id: string): void {
        this._lastUsed.set(id, performance.now());
        if (this._kept.has(id)) return;
        const sound = this._library()[id] as PixiSound.Sound | undefined;
        if (sound === undefined || sound.isLoaded) return;
        const source = (sound.media as { source?: ArrayBuffer | null } | undefined)?.source;
        if (source instanceof ArrayBuffer && source.byteLength > 0) {
            this._kept.set(id, { source: source.slice(0) });
        } else if (sound.url) {
            this._kept.set(id, { url: sound.url });
        }
    }

    private _heldList(): HeldSound[] {
        const list: HeldSound[] = [];
        for (const { id, sound, buffer } of this.held()) {
            list.push({
                id,
                bytes: buffer.length * buffer.numberOfChannels * 4,
                lastUsed: this._lastUsed.get(id) ?? 0,
                playing: sound.isPlaying
            });
        }
        return list;
    }

    /** Lets go of a sound's samples; it is decoded again when it next plays. */
    private _release(id: string): boolean {
        const kept = this._kept.get(id);
        const sound = this._library()[id] as PixiSound.Sound | undefined;
        if (kept === undefined || sound === undefined || sound.isPlaying) return false;
        PixiSound.sound.remove(id);
        this._kept.delete(id);
        this.addSound(id, kept.source !== undefined ? { source: kept.source } : { url: kept.url, preload: false });
        return true;
    }

    /** Keeps the decoded total at or under the limit. */
    keepUnderLimit(): void {
        for (const id of soundsOverLimit(this._heldList(), SoundManagerClass.DECODED_SOUND_LIMIT)) this._release(id);
    }

    /** A match starts: from now on, a sound it plays counts as used by it. */
    startMatch(): void {
        this._matchStart = performance.now();
    }

    /** A match ended: lets go of the sounds it did not use. */
    endMatch(): void {
        for (const id of soundsUnusedSince(this._heldList(), this._matchStart)) this._release(id);
        this.keepUnderLimit();
    }

    has(name: string): boolean {
        return PixiSound.sound.exists(name);
    }

    play(name: string, options?: Partial<SoundOptions>): GameSound {
        const sound = new GameSound(name, name, {
            falloff: 1,
            maxRange: 256,
            dynamic: false,
            ambient: false,
            layer: Game.layer,
            loop: false,
            ...options
        });

        if (sound.dynamic || sound.ambient) {
            this.updatableSounds.add(sound);
        }

        return sound;
    }

    stopAll(): void {
        PixiSound.sound.stopAll();
        this.updatableSounds.clear();
    }
}

export const SoundManager = new SoundManagerClass();

/**
 * The menu music, streamed through an audio element instead of being decoded whole into
 * memory (a three-minute track is tens of megabytes as decoded samples). It is routed
 * through the sound library's audio context so that its volume works where a media
 * element's own volume is ignored (iOS). Its file has a content-hashed name, so a browser
 * keeps it for good. `stop` releases the file; `play` starts it again from the top.
 */
export class MenuMusic {
    private audio?: HTMLAudioElement;
    private gain?: GainNode;
    private wanted = false;
    private waitingForGesture = false;
    private _volume: number;

    constructor(readonly url: string, volume: number) {
        this._volume = volume;
        GameConsole.variables.addChangeListener("cv_master_volume", () => this.apply());
    }

    get volume(): number { return this._volume; }
    set volume(value: number) {
        this._volume = value;
        this.apply();
    }

    get playing(): boolean { return this.audio !== undefined && !this.audio.paused; }

    private create(): HTMLAudioElement {
        const audio = new Audio();
        audio.loop = true;
        audio.preload = "auto";
        // Inline playback on iPhones: never a full-screen player
        audio.setAttribute("playsinline", "");
        const context = (PixiSound.sound.context as { audioContext?: AudioContext } | undefined)?.audioContext;
        if (context !== undefined && !PixiSound.sound.useLegacy) {
            try {
                const source = context.createMediaElementSource(audio);
                this.gain = context.createGain();
                source.connect(this.gain).connect(context.destination);
            } catch (error) {
                console.warn("Menu music plays without the sound library's volume control.", error);
                this.gain = undefined;
            }
        }
        this.audio = audio;
        this.apply();
        return audio;
    }

    private apply(): void {
        const master = GameConsole.getBuiltInCVar("cv_master_volume");
        const muted = (PixiSound.sound.context as { muted?: boolean } | undefined)?.muted === true;
        const level = muted ? 0 : Numeric.clamp(this._volume * master, 0, 1);
        if (this.gain !== undefined) {
            this.gain.gain.value = level;
            if (this.audio !== undefined) this.audio.volume = 1;
        } else if (this.audio !== undefined) {
            this.audio.volume = level;
        }
    }

    /** Starts the music, or resumes it; if the browser does not allow sound yet, on the first tap or key. */
    async play(): Promise<void> {
        this.wanted = true;
        const audio = this.audio ?? this.create();
        if (audio.getAttribute("src") === null) audio.src = this.url;
        const context = (PixiSound.sound.context as { audioContext?: AudioContext } | undefined)?.audioContext;
        try {
            if (this.gain !== undefined && context?.state === "suspended") await context.resume().catch(() => { /* needs a gesture */ });
            await audio.play();
            if (this.gain !== undefined && context?.state !== "running") this.waitForGesture();
        } catch {
            this.waitForGesture();
        }
    }

    private waitForGesture(): void {
        if (this.waitingForGesture) return;
        this.waitingForGesture = true;
        const events = ["pointerdown", "keydown", "touchend"] as const;
        const go = (): void => {
            for (const event of events) document.removeEventListener(event, go, true);
            this.waitingForGesture = false;
            if (this.wanted) void this.play();
        };
        for (const event of events) document.addEventListener(event, go, { capture: true, passive: true });
    }

    /** Stops the music and lets go of the file. */
    stop(): void {
        this.wanted = false;
        const audio = this.audio;
        if (audio === undefined) return;
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
    }
}
