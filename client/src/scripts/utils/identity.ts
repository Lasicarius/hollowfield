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
    }
};
