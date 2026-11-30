/**
 * Keeps the browser's back button or back gesture from leaving the page during a match.
 *
 * The page is a single document: going back leaves the game altogether, which on a
 * phone happens by accident with an edge swipe. While a match runs, one extra history
 * entry with the same address sits on top. Going back takes that entry off, the page
 * stays, and the entry is put back so the next swipe is caught as well. When the match
 * is over the entry is removed again, so the history holds no trace of it.
 *
 * Every other read or write of the address goes through `history.replaceState` (see
 * `ui.ts`), which adds no entries.
 */

const GUARD_KEY = "matchGuard";

let guarding = false;
/**
 * The address to keep while this module takes its own entry off; the `popstate`
 * that follows is ours. The address may have changed during the match (a lobby
 * closed, say), and stepping back must not bring the older one back.
 */
let removingAt: string | undefined;
/** Set when stepping back changed only the fragment: that `hashchange` is not the player's. */
let swallowHashChange = false;

function guardOnTop(): boolean {
    const state = history.state as Record<string, unknown> | null;
    return typeof state === "object" && state !== null && state[GUARD_KEY] === true;
}

function push(): void {
    try {
        history.pushState({ [GUARD_KEY]: true }, "");
    } catch {
        // some embedded browsers refuse history changes; the guard is then simply off
    }
}

// Registered when this module loads, before any other listener, so it can stop the event
window.addEventListener("hashchange", event => {
    if (!swallowHashChange) return;
    swallowHashChange = false;
    event.stopImmediatePropagation();
});

window.addEventListener("popstate", () => {
    if (removingAt !== undefined) {
        const keep = removingAt;
        removingAt = undefined;
        if (location.href !== keep) {
            swallowHashChange = new URL(keep).hash !== location.hash;
            history.replaceState(history.state, "", keep);
            // it follows at once if it comes at all; never swallow a later one
            setTimeout(() => { swallowHashChange = false; }, 1000);
        }
        return;
    }
    // The back gesture took the guard entry off: the player stays in the match
    if (guarding && !guardOnTop()) push();
});

/** Called when a match starts. Safe to call more than once. */
export function guardBackDuringMatch(): void {
    if (guarding) return;
    guarding = true;
    if (!guardOnTop()) push();
}

/** Called when the match is over or left. Safe to call more than once. */
export function releaseBackGuard(): void {
    if (!guarding) return;
    guarding = false;
    if (guardOnTop()) {
        removingAt = location.href;
        history.back();
    }
}
