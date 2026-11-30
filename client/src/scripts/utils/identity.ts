import { PLAYER_TOKEN_MAX_LENGTH, isSafeAscii } from "@common/handshake";
import { Store, StoreKeys } from "./storage";

/**
 * The anonymous player identity.
 *
 * The server issues an opaque signed token the first time a client asks. The
 * client keeps it (through the storage wrapper) and sends it in every join
 * packet, and the server logs match results against the id inside it. There is
 * no account and nothing to sign in to. The token exists so that progression
 * and cross-device linking can be added later without changing the wire format.
 *
 * Getting a token never blocks play: if the request fails, the player joins
 * without one and the client asks again next time.
 */
let token: string | undefined = readStored();
let pending: Promise<void> | undefined;
/** The API address of the last request, so that `ready` can ask again if needed. */
let lastApiUrl: string | undefined;

function isUsable(value: string | null | undefined): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= PLAYER_TOKEN_MAX_LENGTH && isSafeAscii(value);
}

function readStored(): string | undefined {
    const stored = Store.get(StoreKeys.playerToken);
    return isUsable(stored) ? stored : undefined;
}

export const Identity = {
    /** The token to send when joining, if we have one. */
    get token(): string | undefined { return token; },

    /**
     * Asks the API for a token unless we already hold one.
     * Safe to call repeatedly; concurrent calls share one request.
     */
    ensure(apiUrl: string): Promise<void> {
        if (token !== undefined || !apiUrl) return Promise.resolve();
        lastApiUrl = apiUrl;

        return pending ??= (async() => {
            try {
                const response = await fetch(`${apiUrl}/api/identity`, {
                    method: "POST",
                    credentials: "omit",
                    signal: AbortSignal.timeout(10000)
                });
                const body = await response.json() as { readonly playerToken?: string };
                if (isUsable(body.playerToken)) {
                    token = body.playerToken;
                    Store.set(StoreKeys.playerToken, token);
                }
            } catch (e) {
                console.warn("Could not get a player identity; continuing without one. Details:", e);
            } finally {
                pending = undefined;
            }
        })();
    },

    /**
     * Waits for the token, but never longer than `timeoutMs`: resolves with the token,
     * or with undefined when there is none by then. Anything that sends the token
     * (the lobby, the first match, the session report) waits through this, so a first
     * visit does not go out without one only because the request was still on its way.
     * Starts a request with the last API address if none is running and none was held.
     */
    async ready(timeoutMs: number): Promise<string | undefined> {
        if (token !== undefined) return token;

        const request = pending ?? (lastApiUrl === undefined ? undefined : Identity.ensure(lastApiUrl));
        if (request === undefined) return undefined;

        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            request,
            new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, timeoutMs)); })
        ]);
        clearTimeout(timer);
        return token;
    }
};
