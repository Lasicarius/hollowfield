import * as PixiSound from "@pixi/sound";
import { isMobile } from "pixi.js";
import { InputManager } from "../managers/inputManager";
import { TouchSticks } from "./touchSticks";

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
}

/**
 * The sound library unlocks Web Audio on the first tap by itself. Because the game turns
 * off its focus handling (`disableAutoPause`), nothing resumes the audio context after the
 * system suspended it: a phone call, switching apps, locking the screen. Resume it when the
 * page comes back and on the next touch (iOS only allows it from a gesture in some cases).
 */
function setUpAudioResume(): void {
    const resume = (): void => {
        if (document.visibilityState !== "visible") return;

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
