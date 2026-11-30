import { Brand } from "@common/brand";
import { GameConstants } from "@common/constants";
import { checkVersion, type VersionInfo, type VersionVerdict } from "@common/handshake";
import { ClientConfig } from "../config";

/**
 * What a client does when the server will not accept its version.
 *
 * A cached copy of the client (browser cache, a webview that kept an old page
 * alive, an installed app) can outlive the protocol it speaks. The check runs
 * when the page loads, before every match, and again if a game server closes
 * the socket with an "update required" code, so a stale client always ends up
 * here instead of in a broken match.
 *
 * On the web the fix is a reload: index.html is never cached and every other
 * file has a content hash in its name, so a reload fetches the current build.
 * The reload adds `?v=<target>` to bypass any cache that ignores that, and the
 * same parameter is the loop guard: if the page already carries the target it
 * is asking for and is still out of date, the update is not reachable yet and
 * reloading again would only spin.
 *
 * A native app shell that loads the page from the server updates the same way:
 * a reload. Only a shell whose client is part of the app (run-time configuration
 * `shellUpdate: "store"`) asks the player to update the app.
 */

const RELOAD_PARAM = "v";

let shown = false;

/** This client's versions, in the shape the shared check expects. */
export const ownVersion = {
    protocolVersion: GameConstants.protocolVersion,
    buildId: ClientConfig.buildId
} as const;

/** The last version information any server gave us; used when a socket close gives none. */
let lastKnownServer: VersionInfo | undefined;

/**
 * Compares this client with what a server accepts.
 * Shows the update screen and returns true if the client has to update.
 */
export function mustUpdate(server: Partial<VersionInfo> | undefined): boolean {
    if (server?.protocolVersion === undefined) return false;

    const info = server as VersionInfo;
    lastKnownServer = info;
    const verdict = checkVersion(ownVersion, info);
    if (verdict === "ok") return false;

    showUpdateScreen(verdict, info);
    return true;
}

/** For a socket closed with an update-required code, where no version details are at hand. */
export function showUpdateScreenForClose(verdict: Exclude<VersionVerdict, "ok">): void {
    showUpdateScreen(verdict, lastKnownServer);
}

function reloadTarget(server: VersionInfo | undefined): string {
    return server?.clientBuildId ?? `p${server?.protocolVersion ?? "x"}`;
}

async function dropCaches(): Promise<void> {
    // Nothing in this client registers a service worker or fills CacheStorage.
    // A wrapper or a future version might, and a stale worker is exactly how
    // an old bundle survives a reload, so clear both.
    try {
        const registrations = await navigator.serviceWorker?.getRegistrations();
        await Promise.all((registrations ?? []).map(registration => registration.unregister()));
    } catch { /* not available in this context */ }

    try {
        if ("caches" in window) {
            await Promise.all((await caches.keys()).map(key => caches.delete(key)));
        }
    } catch { /* not available in this context */ }
}

async function hardReload(target: string, force: boolean): Promise<void> {
    await Promise.race([dropCaches(), new Promise(resolve => setTimeout(resolve, 1500))]);

    const params = new URLSearchParams(window.location.search);
    params.set(RELOAD_PARAM, target);
    if (force) params.set("r", Date.now().toString(36));
    window.location.replace(`${window.location.pathname}?${params.toString()}${window.location.hash}`);
}

function showUpdateScreen(verdict: Exclude<VersionVerdict, "ok">, server: VersionInfo | undefined): void {
    if (shown) return;
    shown = true;

    const target = reloadTarget(server);
    const alreadyTried = new URLSearchParams(window.location.search).get(RELOAD_PARAM) === target;
    const native = ClientConfig.isNativeShell && ClientConfig.shellUpdate === "store";

    console.warn(
        `Update required (${verdict} mismatch). This client: protocol ${ownVersion.protocolVersion}, build ${ownVersion.buildId}.`,
        `Server: protocol ${server?.protocolVersion ?? "?"}, build ${server?.clientBuildId ?? "?"}.`
    );

    const overlay = document.createElement("div");
    overlay.id = "update-screen";
    overlay.setAttribute("role", "alertdialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.style.cssText = [
        "position:fixed", "inset:0", "z-index:2147483647",
        "display:flex", "flex-direction:column", "align-items:center", "justify-content:center",
        "gap:16px", "padding:24px", "text-align:center",
        `background:${Brand.themeColor}`, "color:#e4dcc7",
        "font-family:Inter,system-ui,sans-serif"
    ].join(";");

    const title = document.createElement("h1");
    title.style.cssText = "margin:0;font-size:28px;font-weight:800";

    const message = document.createElement("p");
    message.style.cssText = "margin:0;max-width:460px;font-size:16px;line-height:1.45";

    const details = document.createElement("p");
    details.style.cssText = "margin:0;font-size:12px;opacity:.6;font-family:ui-monospace,monospace";
    details.textContent = `protocol ${ownVersion.protocolVersion} → ${server?.protocolVersion ?? "?"} · build ${ownVersion.buildId} → ${server?.clientBuildId ?? "?"}`;

    const button = document.createElement("button");
    button.type = "button";
    button.style.cssText = [
        "margin-top:8px", "padding:12px 28px", "font:inherit", "font-size:18px", "font-weight:700",
        "color:#e4dcc7", "background:#a5512b", "border:3px solid #1c1a17", "border-radius:6px", "cursor:pointer"
    ].join(";");

    overlay.append(title, message, details, button);

    if (native) {
        title.textContent = "Update the app";
        message.textContent = `This version of ${Brand.name} can no longer join matches. Install the latest version to keep playing.`;
        button.textContent = "Get the update";
        if (ClientConfig.updateUrl) {
            button.addEventListener("click", () => window.open(ClientConfig.updateUrl, "_blank"));
        } else {
            button.remove();
        }
    } else if (alreadyTried) {
        // We reloaded for this exact version and still have an old client:
        // the new build has not reached this network yet. Do not loop.
        title.textContent = "Update on its way";
        message.textContent = `A new version of ${Brand.name} is being rolled out and has not reached you yet. Wait a minute, then try again.`;
        button.textContent = "Try again";
        button.addEventListener("click", () => {
            button.disabled = true;
            void hardReload(target, true);
        });
    } else {
        title.textContent = "Updating…";
        message.textContent = `A new version of ${Brand.name} is out. This copy cannot join matches until it updates. Reloading now.`;
        button.textContent = "Update now";
        const go = (): void => {
            button.disabled = true;
            void hardReload(target, false);
        };
        button.addEventListener("click", go);
        window.setTimeout(go, 1500);
    }

    document.body.append(overlay);
}
