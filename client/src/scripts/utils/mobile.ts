import * as PixiSound from "@pixi/sound";
import { isMobile } from "pixi.js";
import { GameConsole } from "../console/gameConsole";
import { Game } from "../game";
import { InputManager } from "../managers/inputManager";
import { teamSocket } from "../ui";
import { endOfMatchHaptic, Haptics } from "./haptics";
import {
    type InviteRequest,
    inShell,
    inviteAddress,
    leavingLink,
    LowPowerCap,
    MatchStates,
    onLifecycle,
    onOpenInvite,
    onPower,
    onShellReady,
    planInvite,
    post
} from "./nativeShell";
import { partyCodeFromHash, rememberAddressParty } from "./partyLink";
import { TouchSticks } from "./touchSticks";
import { translate } from "./translations/translations";

/**
 * Page-level behaviour for phones and tablets.
 *
 * Everything here is gated on touch detection, so a desktop browser runs none of it.
 * The stylesheet's touch-only rules are keyed on the two classes set here
 * (see `scss/pages/client/touch.scss`):
 *
 * - `touch-device` on `<html>`: the browser is a phone or tablet (`isMobile.any`);
 *   used for the menu and the page as a whole.
 * - `touch-controls` on `<html>`: the touch controls are in use (`InputManager.isMobile`);
 *   used for the in-game HUD, which is laid out from a table (`utils/hudLayout.ts`).
 *
 * Call once, after `InputManager.init`.
 */
export function setUpMobile(): void {
    if (!isMobile.any) return;

    const root = document.documentElement;
    root.classList.add("touch-device");
    if (InputManager.isMobile) root.classList.add("touch-controls");

    // iOS Safari ignores `user-scalable=no` and zooms on a pinch; the menus are not meant
    // to be zoomed and a zoom left over from the menu would carry into the match.
    const preventZoom = (event: Event): void => event.preventDefault();
    document.addEventListener("gesturestart", preventZoom, { passive: false });
    document.addEventListener("gesturechange", preventZoom, { passive: false });

    setUpAudioResume();
    setUpHaptics();
    setUpPageLife();
    setUpLowPower();
    watchLobby();
    if (root.classList.contains("ios-app")) setUpAppPage();
    onShellReady(() => onOpenInvite(invite => void openInvite(invite)));
}

/**
 * The sound library unlocks Web Audio on the first tap by itself. Because the game turns
 * off its focus handling (`disableAutoPause`), nothing resumes the audio context after the
 * system suspended it: a phone call, switching apps, locking the screen. Resume it when the
 * page comes back and on the next touch (iOS only allows it from a gesture in some cases).
 */
function setUpAudioResume(): void {
    const resume = (): void => {
        if (document.visibilityState !== "visible" || away) return;

        const context = (PixiSound.sound.context as { audioContext?: AudioContext } | undefined)?.audioContext;
        if (context === undefined || context.state === "running" || context.state === "closed") return;

        context.resume().catch(() => { /* not allowed yet: the next touch tries again */ });
    };

    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("focus", resume);
    document.addEventListener("touchend", resume, { capture: true, passive: true });
    document.addEventListener("pointerup", resume, { capture: true, passive: true });
}

/**
 * Marks `<html>` with `in-play` while the player controls a character in a match: from
 * joining until the end screen (death or win) or leaving. The rotate prompt for a phone
 * held upright shows only then, so it never covers the end screen or spectating.
 */
export function setInPlay(inPlay: boolean): void {
    document.documentElement.classList.toggle("in-play", inPlay);
    // a new match starts out of the spectate view (touchHud.ts)
    if (inPlay) document.documentElement.classList.remove("touch-spectating");
    // the stick layer hides out of play: a finger still down must not keep walking or firing
    if (!inPlay) TouchSticks.cancelAll();
}

/**
 * Whether the browser hands out motion events without asking. iOS sends none until the page
 * calls `DeviceMotionEvent.requestPermission`, which shows a prompt the game does not show.
 * (Chrome has the same function now but sends the events anyway.)
 */
export function motionWithoutPermission(): boolean {
    if (typeof DeviceMotionEvent === "undefined") return false;
    const asks = typeof (DeviceMotionEvent as unknown as { requestPermission?: unknown }).requestPermission === "function";
    const iOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    return !(asks && iOS);
}

// --- What the player is doing (the app hears it as `match`) ---------------------------------

let matchSocket: WebSocket | undefined;
let matchSocketClosed = false;

/** A match began: the player is in control. `socket` is the match's connection. */
export function matchBegan(socket: WebSocket | undefined): void {
    matchSocket = socket;
    matchSocketClosed = false;
    socket?.addEventListener("close", () => {
        if (matchSocket === socket) matchSocketClosed = true;
    });
    MatchStates.playing();
}

/**
 * The end screen: the player died or won, or, while spectating, the player being watched
 * did (only the player's own end is felt).
 */
export function matchOver(won: boolean): void {
    const felt = endOfMatchHaptic(won, Game.spectating);
    MatchStates.over();
    if (felt !== undefined) Haptics.play(felt, true);
}

/** The player watches someone else (reported with every update while it lasts). */
export function matchSpectating(): void {
    MatchStates.spectating(Game.activePlayerID);
}

/** Out of the match, back on the menu or in the party lobby. */
export function matchLeft(): void {
    matchSocket = undefined;
    MatchStates.left();
}

function lobbyVisible(): boolean {
    const lobby = document.getElementById("create-team-menu");
    // hidden by an inline `display: none` (as written in the page and by jQuery's hide and fade out)
    return lobby !== null && lobby.style.display !== "none";
}

/**
 * The party lobby open on the menu is `lobby`; it shows and hides by its own style. A party
 * whose lobby is hidden for a moment (its match is being joined) still counts.
 */
function watchLobby(): void {
    const lobby = document.getElementById("create-team-menu");
    if (lobby === null) return;
    const update = (): void => MatchStates.lobby(lobbyVisible() || teamSocket !== undefined);
    new MutationObserver(update).observe(lobby, { attributes: true, attributeFilter: ["style", "class"] });
    update();
}

// --- Haptics ---------------------------------------------------------------------------------

function setUpHaptics(): void {
    const shell = inShell();
    Haptics.init({
        enabled: () => GameConsole.getBuiltInCVar("mb_haptics"),
        inPlay: () => document.documentElement.classList.contains("in-play"),
        toShell: shell ? kind => post({ type: "haptic", kind }) : undefined,
        vibrate: !shell && typeof navigator.vibrate === "function"
            ? pattern => {
                try {
                    navigator.vibrate(pattern);
                } catch { /* not allowed before the first tap */ }
            }
            : undefined
    }, ["ui-kills", "ui-zombie-kills"].map(id => document.getElementById(id)).filter(element => element !== null));
}

// --- The page away and back --------------------------------------------------------------------

/** True while the page is hidden or the app is in the background. */
let away = false;
let appBackground = false;
/** The menu music was playing when the page went away. */
let musicWasPlaying = false;
/** The party lobby that was open when the page went away. */
let lobbyAtAway: { socket: WebSocket, code: string, kicked: boolean } | undefined;

/** How long a match's connection may stay silent after the page is back before it counts as lost. */
const SILENT_MATCH_MS = 3000;

function setUpPageLife(): void {
    const update = (): void => {
        const nowAway = appBackground || document.visibilityState === "hidden";
        if (nowAway === away) return;
        away = nowAway;
        if (away) goAway();
        else comeBack();
    };
    document.addEventListener("visibilitychange", update);
    onLifecycle(state => {
        appBackground = state === "background";
        update();
    });
}

function goAway(): void {
    Haptics.setAway(true);
    // Sound stops: the sound library pauses everything at once (new sounds too) until resumed
    try {
        PixiSound.sound.pauseAll();
    } catch { /* not set up yet */ }
    musicWasPlaying = Game.music?.playing === true;
    if (musicWasPlaying) Game.music.stop();

    const socket = teamSocket;
    const code = partyCodeFromHash(window.location.hash);
    lobbyAtAway = undefined;
    if (socket !== undefined && code !== undefined && socket.readyState === WebSocket.OPEN) {
        const record: { socket: WebSocket, code: string, kicked: boolean } = { socket, code, kicked: false };
        lobbyAtAway = record;
        socket.addEventListener("close", event => {
            if (event.reason === "kicked") record.kicked = true;
        }, { once: true });
    }
}

function comeBack(): void {
    Haptics.setAway(false);
    try {
        PixiSound.sound.resumeAll();
    } catch { /* not set up yet */ }
    const context = (PixiSound.sound.context as { audioContext?: AudioContext } | undefined)?.audioContext;
    if (context?.state === "suspended") context.resume().catch(() => { /* the next touch tries again */ });
    if (musicWasPlaying && !Game.gameStarted && !Game.connecting) void Game.music?.play();
    musicWasPlaying = false;

    checkMatchConnection();
    checkLobbyConnection();
}

/**
 * Back in a match: a connection that closed meanwhile, or that stays silent (the server
 * sends many updates a second), goes the game's normal way for a lost connection at once,
 * instead of leaving a frozen match on the screen.
 */
function checkMatchConnection(): void {
    const socket = matchSocket;
    if (socket === undefined || !Game.gameStarted || Game.gameOver) return;

    const lose = (): void => {
        if (matchSocket !== socket || matchSocketClosed || !Game.gameStarted || Game.gameOver) return;
        dropConnection(socket);
    };

    if (socket.readyState !== WebSocket.OPEN) {
        // its close event may still be on the way: give it a moment to arrive by itself
        setTimeout(lose, 500);
        return;
    }

    let heard = false;
    const onMessage = (): void => { heard = true; };
    socket.addEventListener("message", onMessage);
    setTimeout(() => {
        socket.removeEventListener("message", onMessage);
        if (!heard && !away) lose();
    }, SILENT_MATCH_MS);
}

/**
 * Gives up on a connection that is dead without saying so: it is closed, counts as closed
 * from now on, and the game hears the close it would have heard ("Connection lost").
 */
function dropConnection(socket: WebSocket): void {
    const onClose = socket.onclose;
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    try {
        socket.close();
    } catch { /* already closing */ }
    Object.defineProperty(socket, "readyState", { configurable: true, get: () => WebSocket.CLOSED });
    matchSocketClosed = true;
    onClose?.call(socket, new CloseEvent("close", { code: 1006, wasClean: false }));
}

/**
 * Back on the menu with a party lobby whose connection closed meanwhile: the page goes
 * back into that lobby by itself, the way it does after a reload (a lobby that has
 * closed by then leaves the player on the menu without a message).
 */
function checkLobbyConnection(): void {
    const record = lobbyAtAway;
    lobbyAtAway = undefined;
    if (record === undefined) return;

    const rejoin = (): void => {
        if (record.kicked || teamSocket !== undefined || Game.gameStarted || Game.connecting) return;
        rememberAddressParty(tabStore(), record.code);
        enterPartyAddress(record.code);
    };

    if (teamSocket !== record.socket) {
        // closed while away: its close handler has already tidied up
        rejoin();
    } else if (record.socket.readyState !== WebSocket.OPEN) {
        // closed, and its close event is still to come: rejoin once it has been handled
        record.socket.addEventListener("close", () => setTimeout(rejoin, 0), { once: true });
    }
}

function tabStore(): Storage | undefined {
    try {
        return window.sessionStorage;
    } catch {
        return undefined;
    }
}

/**
 * Puts a party code into the address fragment and lets the page act on it as on a code
 * arriving there (`hashchange`), without adding a history entry.
 */
function enterPartyAddress(code: string): void {
    try {
        const url = new URL(window.location.href);
        url.hash = code;
        history.replaceState(history.state, "", url.href);
    } catch {
        window.location.hash = code;
        return;
    }
    window.dispatchEvent(new HashChangeEvent("hashchange"));
}

// --- Low Power Mode ----------------------------------------------------------------------------

function setUpLowPower(): void {
    let memory: Storage | undefined;
    try {
        memory = window.localStorage;
    } catch { /* storage blocked */ }
    const cap = new LowPowerCap({
        get: () => GameConsole.getBuiltInCVar("mb_max_fps"),
        set: (fps, save) => GameConsole.variables.set.builtIn("mb_max_fps", fps, save)
    }, memory);
    cap.restore();
    onPower(({ lowPower }) => cap.apply(lowPower));
}

// --- Invites the app opened ----------------------------------------------------------------

let pendingQuestion: ((join: boolean) => void) | undefined;

/** Whether `region` is the one the page uses now, as far as the page can tell. */
function isCurrentRegion(region: string): boolean {
    const chosen = GameConsole.getBuiltInCVar("cv_region");
    if (chosen !== "") return chosen === region;
    // automatic choice: certain only when there is nothing to choose from
    const listed = Array.from(document.querySelectorAll<HTMLElement>("#server-list .server-list-item[data-region]"), item => item.dataset.region);
    return listed.length === 1 && listed[0] === region;
}

/**
 * Opens an invite the app passed in (a link tapped elsewhere while the game runs) as a link
 * in the address would be: the code goes into the address fragment, which joins the lobby;
 * an invite for another region loads its address, which also applies the region. A match
 * or another party is only left once the player agrees.
 */
async function openInvite(invite: InviteRequest): Promise<void> {
    const lobbyOpen = teamSocket !== undefined || lobbyVisible();
    const plan = planInvite(invite, {
        sameRegion: invite.region === undefined || isCurrentRegion(invite.region),
        inMatch: Game.gameStarted || Game.connecting,
        lobbyCode: lobbyOpen ? partyCodeFromHash(window.location.hash) ?? "" : undefined
    });
    if (plan.kind === "none") return;

    let then: "address" | "load" = plan.kind === "ask" ? plan.then : plan.kind;
    if (plan.kind === "ask") {
        if (!await askToLeave(plan.leave)) return;
        if (Game.gameStarted || Game.connecting) await Game.endGame();
        await leaveLobby();
        then = invite.region === undefined || isCurrentRegion(invite.region) ? "address" : "load";
    }

    if (then === "load") {
        window.location.assign(inviteAddress(window.location.href, invite));
        return;
    }
    // an invite is not this tab's own lobby: the code must not read as a rejoin
    rememberAddressParty(tabStore(), undefined);
    enterPartyAddress(invite.code);
}

/** Leaves the open party lobby through its own close button; resolves once it has closed. */
async function leaveLobby(): Promise<void> {
    const socket = teamSocket;
    if (socket === undefined && !lobbyVisible()) return;
    const closed = socket !== undefined && socket.readyState !== WebSocket.CLOSED
        ? new Promise<void>(resolve => {
            socket.addEventListener("close", () => setTimeout(resolve, 0), { once: true });
            setTimeout(resolve, 2000);
        })
        : Promise.resolve();
    document.getElementById("close-create-team")?.click();
    await closed;
}

/** Asks whether to leave the match or the party for the invite; a newer invite replaces the question. */
function askToLeave(leave: "match" | "party"): Promise<boolean> {
    pendingQuestion?.(false);
    document.getElementById("app-invite-question")?.remove();

    let settle!: (join: boolean) => void;
    const answered = new Promise<boolean>(resolve => { settle = resolve; });

    const box = document.createElement("div");
    box.id = "app-invite-question";
    box.className = "dialog";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");

    const title = document.createElement("h3");
    title.textContent = translate("app_invite_title");
    const text = document.createElement("p");
    text.textContent = translate(leave === "match" ? "app_invite_leave_match" : "app_invite_leave_party");

    const buttons = document.createElement("div");
    buttons.className = "app-invite-buttons";
    const stay = document.createElement("button");
    stay.className = "btn btn-lg btn-darken btn-secondary";
    stay.id = "app-invite-stay";
    stay.textContent = translate("app_invite_stay");
    const join = document.createElement("button");
    join.className = "btn btn-lg btn-darken btn-primary";
    join.id = "app-invite-join";
    join.textContent = translate("app_invite_join");
    buttons.append(stay, join);
    box.append(title, text, buttons);

    const answer = (value: boolean): void => {
        if (pendingQuestion !== answer) return;
        pendingQuestion = undefined;
        box.remove();
        settle(value);
    };
    pendingQuestion = answer;
    stay.addEventListener("click", () => answer(false));
    join.addEventListener("click", () => answer(true));
    document.body.append(box);
    return answered;
}

// --- The page inside the app ---------------------------------------------------------------

/**
 * Inside the app (`html.ios-app`, set by the app before the page loads): links that leave
 * the game open in the system browser instead of replacing the game in the web view, and
 * the menu's footer row (build line, credits and legal links) moves to the settings, so
 * the first screen holds only the game.
 */
function setUpAppPage(): void {
    document.addEventListener("click", event => {
        if (event.defaultPrevented || !inShell()) return;
        const link = (event.target as Element | null)?.closest?.("a[href]");
        if (!(link instanceof HTMLAnchorElement)) return;
        const url = leavingLink(link.getAttribute("href"), window.location.href);
        // not https (a local copy of the game): the web view decides, as before
        if (url === undefined || !url.startsWith("https:")) return;
        event.preventDefault();
        post({ type: "openExternal", url });
    });

    const settings = document.getElementById("tab-mobile-content");
    const version = document.getElementById("splash-version");
    const partners = document.getElementById("splash-partners");
    if (settings === null || version === null || partners === null) return;
    const about = document.createElement("div");
    about.id = "app-about";
    about.className = "modal-item";
    const heading = document.createElement("h4");
    heading.textContent = translate("settings_about");
    about.append(heading, version, partners);
    settings.append(about);
}
