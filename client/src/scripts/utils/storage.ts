import { Brand } from "@common/brand";

/**
 * The only module that touches persistent storage.
 *
 * Everything the client keeps between sessions (settings, the anonymous player
 * token) goes through here, for two reasons:
 *
 * - Keys are namespaced once, so they cannot collide with another app on the
 *   same origin or with data left by a different build.
 * - A shell can supply a different backend. `localStorage` is not dependable
 *   everywhere: it throws in some private-browsing modes, and embedded webviews
 *   can clear it. A native shell or the Telegram wrapper can call
 *   {@link GameStorage.useBackend} with its own store before the game boots.
 *
 * The interface is synchronous because the settings system reads at startup.
 * A backend that is asynchronous underneath has to load into memory first and
 * write through afterwards.
 */
export interface StorageBackend {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
    removeItem(key: string): void
}

function browserBackend(): StorageBackend | undefined {
    try {
        const storage = window.localStorage;
        // Reading the property can succeed while every write throws, so probe a write
        const probe = `${Brand.slug}:probe`;
        storage.setItem(probe, "1");
        storage.removeItem(probe);
        return storage;
    } catch {
        return undefined;
    }
}

export class GameStorage {
    private _backend: StorageBackend | undefined;

    /** Holds everything when there is no working backend, so the session still behaves normally. */
    private readonly _memory = new Map<string, string>();

    constructor(private readonly _prefix: string) {
        this._backend = browserBackend();
        if (!this._backend) {
            console.warn("Persistent storage is unavailable; settings will last for this session only");
        }
    }

    /** True when values survive a reload. */
    get persistent(): boolean { return this._backend !== undefined; }

    /** Replaces the backend. Call before the game reads its settings. */
    useBackend(backend: StorageBackend): void {
        this._backend = backend;
    }

    private _key(key: string): string {
        return `${this._prefix}:${key}`;
    }

    get(key: string): string | null {
        const fullKey = this._key(key);
        try {
            const value = this._backend?.getItem(fullKey);
            if (value !== null && value !== undefined) return value;
        } catch (e) {
            console.warn(`Could not read "${key}" from storage:`, e);
        }
        return this._memory.get(fullKey) ?? null;
    }

    set(key: string, value: string): void {
        const fullKey = this._key(key);
        this._memory.set(fullKey, value);
        try {
            this._backend?.setItem(fullKey, value);
        } catch (e) {
            // Quota exceeded or storage revoked mid-session: keep the in-memory copy
            console.warn(`Could not write "${key}" to storage:`, e);
        }
    }

    remove(key: string): void {
        const fullKey = this._key(key);
        this._memory.delete(fullKey);
        try {
            this._backend?.removeItem(fullKey);
        } catch (e) {
            console.warn(`Could not remove "${key}" from storage:`, e);
        }
    }
}

export const Store = new GameStorage(Brand.slug);

/** Storage keys in use. Add new ones here so they are visible in one place. */
export const StoreKeys = {
    /** Console variables, key binds and aliases (JSON) */
    settings: "config",
    /** Server-issued anonymous player token */
    playerToken: "player-token"
} as const;
