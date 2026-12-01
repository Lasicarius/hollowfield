import { Brand, type BrandLinkName } from "@common/brand";
import { GameConstants, InputActions, ObjectCategory, SpectateActions, TeamMode } from "@common/constants";
import { Badges, type BadgeDefinition } from "@common/definitions/badges";
import { EmoteCategory, Emotes, getBadgeIdString, isEmoteBadge, type EmoteDefinition } from "@common/definitions/emotes";
import { Ammos, type AmmoDefinition } from "@common/definitions/items/ammos";
import { type ArmorDefinition } from "@common/definitions/items/armors";
import type { BackpackDefinition } from "@common/definitions/items/backpacks";
import { HealType, HealingItems, type HealingItemDefinition } from "@common/definitions/items/healingItems";
import { PerkIds, Perks } from "@common/definitions/items/perks";
import { Scopes, type ScopeDefinition } from "@common/definitions/items/scopes";
import { Skins, type SkinDefinition } from "@common/definitions/items/skins";
import { Modes, type ModeName } from "@common/definitions/modes";
import { SpectatePacket } from "@common/packets/spectatePacket";
import { CustomTeamMessages, LOBBY_LEAVE_CODE, type CustomTeamMessage, type CustomTeamPlayerInfo, type PunishmentMessage } from "@common/typings";
import { ExtendedMap } from "@common/utils/misc";
import { DefinitionType, type ReferenceTo, type ReifiableDef } from "@common/utils/objectDefinitions";
import { pickRandomInArray } from "@common/utils/random";
import { sound } from "@pixi/sound";
import $ from "jquery";
import { Color, ColorMatrixFilter, isWebGLSupported, isWebGPUSupported } from "pixi.js";
import { checkVersion, platformTag } from "@common/handshake";
import { ClientConfig, type GetGameResponse, type Region, type ServerInfo } from "./config";
import { GameConsole } from "./console/gameConsole";
import { defaultClientCVars, type CVarTypeMapping } from "./console/variables";
import { Game } from "./game";
import { EmoteWheelManager, MapPingWheelManager } from "./managers/emoteWheelManager";
import { InputManager } from "./managers/inputManager";
import { MapManager } from "./managers/mapManager";
import { SoundManager } from "./managers/soundManager";
import { UIManager } from "./managers/uiManager";
import { body, createDropdown } from "./uiHelpers";
import { EMOTE_SLOTS, UI_DEBUG_MODE } from "./utils/constants";
import { Crosshairs, getCrosshair } from "./utils/crosshairs";
import { copyText } from "./utils/clipboard";
import { Identity } from "./utils/identity";
import { canRequestFullscreen, html, requestFullscreen } from "./utils/misc";
import { motionWithoutPermission, setUpMobile } from "./utils/mobile";
import { inShell, openOutside, post, shellShareAddress } from "./utils/nativeShell";
import { bindPress, bindTap, dispatchHaptic, startHold, TouchHud } from "./utils/touchHud";
import { addressParty, addressWithParty, deferred, inviteLink, inviteRegionAtStart, isPartyCode, LobbyAttempts, lobbyRefusal, MATCHMAKING_RETRY_DELAYS, matchmakingRetryDelay, partyCodeFromText, plainPlayRefusal, refusalOutcome, rememberAddressParty, rememberInviteRegion, type Deferred, type PartyCodeStore } from "./utils/partyLink";
import { bootstrapAddresses, chooseAutomatic, cleanRegionList, failoverRegions, isRegionId, measureRegion, readRemembered, rememberedText, resolveRegion, signalLevel, versionUse, type Candidate, type ChoiceSource, type PingResult, type PingTools, type RememberedChoice } from "./utils/regionChoice";
import { spritesheetLoadPromise, spritesheetsLoaded } from "./utils/pixi";
import { Boot } from "./utils/boot";
import { Store, StoreKeys } from "./utils/storage";
import { mustUpdate, ownVersion } from "./utils/updateScreen";
import { TRANSLATIONS, translate } from "./utils/translations/translations";
import type { TranslationKeys } from "./utils/translations/typings";
import { CameraManager } from "./managers/cameraManager";
import { isMobile } from "pixi.js";

interface RegionInfo extends Region {
    readonly playerCount?: number

    readonly teamMode?: TeamMode
    readonly nextTeamMode?: TeamMode
    readonly teamModeSwitchTime?: number

    readonly mode?: ModeName
    readonly nextMode?: ModeName
    readonly modeSwitchTime?: number

    readonly ping?: number
    readonly retrievedTime?: number

    /** Present when the region's server runs party lobbies. */
    readonly parties?: ServerInfo["parties"]
}

enum hideUnlessPresent {
    zh_tw = "🇹🇼"
}

let selectedRegion: RegionInfo | undefined;

/** Regions as listed by the API, filled in by {@link fetchServerData}. */
const regionInfo: Record<string, RegionInfo> = {};

/** The region of the API server the client started from; the fallback choice. */
let defaultRegionID = "";

/** The party lobby socket, while the player is in a party (or one is being opened). */
export let teamSocket: WebSocket | undefined;
/** The party code, once the lobby has been joined. */
let teamID: string | undefined;
let joinedTeam = false;
let globalIsLeader = false;
/** The invite link of the party, once the server has given its code. */
let inviteUrl: string | undefined;
/**
 * Lobbies being opened (waiting for the token): while one waits a second one is not
 * started, and one closed during its wait never opens its socket.
 */
const lobbyAttempts = new LobbyAttempts();
/** The leader pressed Start and the answer has not come yet. */
let lobbyStarting = false;
/**
 * This player's key to the party's match, from the lobby's Started message: the
 * game lets a party member in only with it, once.
 */
let partyKey: string | undefined;
/** What this page last told the lobby about having the files a match needs */
let reportedLoaded: boolean | undefined;
/** The leader's Start is waiting for members still loading: until when, and the countdown's timer */
let lobbyWait: { readonly until: number, readonly timer: number } | undefined;

/** A wait for the files a match needs says "slow connection" after this long without progress (ms). */
const MATCH_FILES_STALL = 20_000;

/**
 * Set when the party started a match while this player was still alive in another.
 * They join the party's match when they press Play again (or Join in the lobby).
 */
let pendingPartyStart: number | undefined;
/** Joins the lobby named in the address fragment, if any (set up in `setUpUI`). */
let joinPartyFromAddress = (): void => { /* replaced in setUpUI */ };

/** This tab's own storage, or undefined where the browser blocks it. */
function tabStore(): PartyCodeStore | undefined {
    try {
        return window.sessionStorage;
    } catch {
        return undefined;
    }
}

/**
 * Writes the party code into the address fragment, or removes it, without a reload,
 * a `hashchange` event or a new history entry. The `region` parameter of an invite
 * link has been read by then and is dropped. The tab remembers the code it wrote, so
 * a reload rejoins its own lobby instead of counting as an invite.
 */
function setAddressParty(code: string | undefined): void {
    rememberAddressParty(tabStore(), code);
    // Out of the party: the invite's region has done its job, the player's own choice is back
    if (code === undefined && visitInviteRegion !== undefined) {
        setVisitInviteRegion(undefined);
        setTimeout(() => applyRegionChoice(), 0);
    }
    try {
        history.replaceState(history.state, "", addressWithParty(window.location.href, code, ["region"]));
    } catch (e) {
        console.warn("Could not update the address. Details:", e);
    }
}

export let autoPickup = true;

let buttonsLocked = true;
export function lockPlayButtons(): void { buttonsLocked = true; }
export function unlockPlayButtons(): void { buttonsLocked = false; }

let lastDisconnectTime: number | undefined;
export function updateDisconnectTime(): void { lastDisconnectTime = Date.now(); }

let btnMap: ReadonlyArray<readonly [TeamMode, JQuery<HTMLDivElement>]>;
export function resetPlayButtons(): void { // TODO Refactor this method to use uiManager for jQuery calls
    if (buttonsLocked) return;

    const ui = UIManager.ui;
    const { teamMode, nextTeamMode, nextMode } = selectedRegion ?? regionInfo[defaultRegionID] ?? {};

    ui.splashOptions.removeClass("loading");
    ui.loaderText.text("");

    const isSolo = teamMode === TeamMode.Solo;

    for (
        const [size, btn] of (
            btnMap ??= [
                [TeamMode.Solo, ui.playSoloBtn],
                [TeamMode.Duo, ui.playDuoBtn],
                [TeamMode.Squad, ui.playSquadBtn]
            ]
        )
    ) btn.toggleClass("locked", teamMode !== undefined && teamMode !== size);

    ui.teamOptionBtns.toggleClass("locked", isSolo);

    ui.switchMessages.css("top", isSolo ? "225px" : "150px").toggle(nextTeamMode !== undefined || nextMode !== undefined);

    ui.nextTeamModeMsg.toggle(nextTeamMode !== undefined);
    const teamModeIcons = [
        "url(./img/misc/player_icon.svg)",
        "url(./img/misc/duos.svg)",
        undefined,
        "url(./img/misc/squads.svg)"
    ];
    // biome-ignore lint/style/noNonNullAssertion: nextTeamMode - 1 must be 0, 1, 2, or 3
    ui.nextTeamModeIcon.css("background-image", nextTeamMode ? teamModeIcons[nextTeamMode - 1]! : "none");

    ui.nextModeMsg.toggle(nextMode !== undefined);
    // biome-ignore lint/style/noNonNullAssertion: nextMode must be set here
    ui.nextModeIcon.css("background-image", `url(${Modes[nextMode!]?.playButtonImage ?? "./img/brand/emblem.svg"})`);
}

let forceReload = false;
export function reloadPage(): void {
    forceReload = true;
    location.reload();
}

let sessionReported = false;
/** Whether this page load came from an invite link, for the session report. */
let sessionInvited = false;

/**
 * Tells the server a page load happened (anonymous: the player token, the platform,
 * the build and whether the page came from an invite link). Once per page load, in
 * the background, after waiting briefly for the token; a failure is ignored. It goes
 * to the region of the player's first match or lobby, so each region's statistics hold
 * its own sessions; a player who has had neither after a while is reported to the
 * region in use then (see `fetchServerData`).
 */
async function reportSession(invited: boolean, apiUrl: string): Promise<void> {
    if (sessionReported || !apiUrl) return;
    sessionReported = true;

    const token = await Identity.ready(3000);
    try {
        await fetch(`${apiUrl}/api/session`, {
            method: "POST",
            credentials: "omit",
            keepalive: true,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                token,
                platform: platformTag(ClientConfig.platform),
                build: ClientConfig.buildId,
                invited
            }),
            signal: AbortSignal.timeout(10000)
        });
    } catch {
        // analytics only: never in the player's way
    }
}

/*
 * Regions. The server that answers first lists every region; each one is asked for its
 * details and measured (`utils/regionChoice.ts`). The region in use comes from, in this
 * order: the invite link of this visit, the player's own pick (`cv_region`), this
 * visit's measurement, the measurement remembered from an earlier visit, the server the
 * list came from. With one region nothing is measured and nothing is shown.
 */

/** Where the automatic choice and its time are kept between visits. */
const REGION_MEMORY_KEY = "region-choice";

/**
 * How long the menu waits for the details of the region it would start in, in ms: long
 * enough for a region that answers at all, short enough that one that does not costs
 * little. The menu then starts on a region that has answered and moves to the chosen
 * one as soon as it does.
 */
const REGION_DETAILS_WAIT = 300;

/**
 * Longest wait for a region's answer to "give me a game", in ms. A new game is built in
 * well under a second; a region that holds the request longer is treated as not
 * answering, so the player is moved on instead of waiting for good.
 */
const GAME_REQUEST_TIMEOUT_MS = 10_000;

/** The session is reported to the region in use at the latest this long after the list arrived, in ms. */
const SESSION_REPORT_DEADLINE = 10_000;

/** Every region the server listed, answered or not, in its order. */
let listedRegions: readonly Region[] = [];
/** The configured API address: the only server whose word sends this page to the update screen. */
let configuredApiUrl = "";
/** Settles with true once a listed region has answered with our protocol, with false when it did not. */
const regionAnswered: Record<string, Promise<boolean>> = {};
/** This visit's measurement of each region; undefined when nothing came back. */
const regionPings: Record<string, PingResult | undefined> = {};
/** This visit's automatic choice, once measured. */
let measuredRegion: string | undefined;
/** The automatic choice of an earlier visit, while it is fresh. */
let rememberedRegion: RememberedChoice | undefined;
/** Why the selected region is the one in use. */
let regionSource: ChoiceSource = "auto";
/** The region of the invite link this tab was opened with: it holds for this visit only. */
let visitInviteRegion: string | undefined;

/** Redraws the region line and its list (set up in `fetchServerData`). */
let renderRegionLine = (): void => { /* replaced in fetchServerData */ };
/** Shows the selected region's modes and lobbies on the menu (set up in `fetchServerData`). */
let showSelectedRegion = (): void => { /* replaced in fetchServerData */ };

function setVisitInviteRegion(region: string | undefined): void {
    visitInviteRegion = region;
    rememberInviteRegion(tabStore(), region);
}

/** The id of the region in use, once a server has answered. */
export function regionInUse(): string | undefined {
    return selectedRegion?.id;
}

/**
 * An invite handed to the page while it runs (the app opens invite links this way) names
 * the region its party lives in. It holds for this visit, like the region of an invite
 * link the page was opened with; joining the party then moves the page to that region.
 */
export function useInviteRegion(region: string | undefined): void {
    setVisitInviteRegion(region !== undefined && isRegionId(region) ? region : undefined);
}

/** The regions that answered with our protocol, in the server's order. */
function answeredRegionIds(): string[] {
    return listedRegions.map(region => region.id).filter(id => regionInfo[id] !== undefined);
}

function regionCandidates(): Candidate[] {
    return answeredRegionIds().map(id => ({ id, best: regionPings[id]?.best, players: regionInfo[id]?.playerCount }));
}

/** The time shown for a region: this visit's median, else the remembered one, else none. */
function regionTime(id: string): number | undefined {
    if (id in regionPings) return regionPings[id]?.median;
    return rememberedRegion?.region === id ? rememberedRegion.ping : undefined;
}

/** In a party, joining or playing: the region in use does not change under the player. */
function regionLocked(): boolean {
    return teamSocket !== undefined || lobbyAttempts.opening || Game.connecting || Game.gameStarted;
}

/**
 * Picks the region to use and shows it. While the player is in a party, joining or in
 * a match nothing changes unless `force` is set; the next Play picks the change up.
 */
function applyRegionChoice(force = false): void {
    if (force || !regionLocked()) {
        const choice = resolveRegion({
            available: answeredRegionIds(),
            invite: visitInviteRegion,
            manual: GameConsole.getBuiltInCVar("cv_region"),
            measured: measuredRegion,
            remembered: rememberedRegion,
            fallback: defaultRegionID
        });
        if (choice !== undefined) {
            selectedRegion = regionInfo[choice.id];
            regionSource = choice.source;
            showSelectedRegion();
        }
    }
    renderRegionLine();
}

/**
 * Reports the session once (see `reportSession`): to `region` when the player has just
 * got a match or a lobby there, else to the region in use.
 */
function reportSessionNow(region: Region | undefined = selectedRegion ?? regionInfo[defaultRegionID]): void {
    if (sessionReported) return;
    void reportSession(sessionInvited, region?.apiUrl ?? ClientConfig.apiUrl);
}

/** How long to wait for the browser to record a finished ping's timing, in ms. */
const PING_ENTRY_WAIT = 100;

/**
 * Reads the network part of each ping's time from Resource Timing, which leaves out the
 * moments the page was too busy to notice the answer. The browser records a request a
 * moment after it has finished, and a page that has loaded many files may have stopped
 * keeping them in its list, so the entries are watched for rather than looked up.
 * Without `Timing-Allow-Origin` from the region the times are zero and nothing is used.
 * `stop` ends the watch.
 */
function watchPingTimes(): { readonly networkTime: (url: string) => Promise<number | undefined>, readonly stop: () => void } {
    const seen = new Map<string, PerformanceResourceTiming>();
    const waiting = new Map<string, () => void>();
    let observer: PerformanceObserver | undefined;
    try {
        observer = new PerformanceObserver(list => {
            for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
                if (!entry.name.includes("/api/ping")) continue;
                seen.set(entry.name, entry);
                waiting.get(entry.name)?.();
            }
        });
        observer.observe({ type: "resource" });
    } catch {
        observer = undefined; // no Resource Timing here: the wall time is used
    }
    const timeOf = (entry: PerformanceResourceTiming | undefined): number | undefined =>
        entry === undefined || entry.requestStart <= 0 || entry.responseStart <= 0 ? undefined : entry.responseStart - entry.requestStart;
    return {
        networkTime: url => {
            const known = new URL(url, window.location.href).href;
            if (observer === undefined || seen.has(known)) return Promise.resolve(timeOf(seen.get(known)));
            return new Promise(resolve => {
                const done = (): void => {
                    clearTimeout(timer);
                    waiting.delete(known);
                    resolve(timeOf(seen.get(known)));
                };
                const timer = setTimeout(done, PING_ENTRY_WAIT);
                waiting.set(known, done);
            });
        },
        stop: () => observer?.disconnect()
    };
}

let measuring = false;

/**
 * Measures every listed region at the same time, in the background, then makes the
 * automatic choice and remembers it for 24 hours.
 */
async function measureRegions(): Promise<void> {
    if (measuring || listedRegions.length < 2) return;
    measuring = true;
    const started = performance.now();
    const pingTimes = watchPingTimes();
    const tools: PingTools = {
        fetch: (url, init) => fetch(url, init),
        now: () => performance.now(),
        networkTime: pingTimes.networkTime
    };
    await Promise.all(listedRegions.map(async region => {
        regionPings[region.id] = await measureRegion(region.apiUrl, tools);
        renderRegionLine();
    }));
    pingTimes.stop();
    measuring = false;
    console.log(
        `Regions measured in ${Math.round(performance.now() - started)} ms:`,
        listedRegions.map(({ id }) => `${id} ${regionPings[id] ? `${regionPings[id].best}/${regionPings[id].median} ms` : "no answer"}`).join(", ")
    );

    measuredRegion = chooseAutomatic(regionCandidates());
    const ping = measuredRegion === undefined ? undefined : regionPings[measuredRegion];
    if (measuredRegion !== undefined && ping !== undefined) {
        rememberedRegion = { region: measuredRegion, ping: ping.median, measuredAt: Date.now() };
        Store.set(REGION_MEMORY_KEY, rememberedText(rememberedRegion));
    }
    applyRegionChoice();
}

/**
 * Waits until the region of this visit's invite link has answered. `"ok"` also when
 * there is no invite region or the servers do not list it (the region in use is then
 * the usual one); `"down"` when it is listed but did not answer.
 */
export async function inviteRegionReady(): Promise<"ok" | "down"> {
    const region = visitInviteRegion;
    if (region === undefined) return "ok";
    const answered = regionAnswered[region];
    if (answered === undefined) {
        console.warn(`The invite's region "${region}" is not listed; using the usual region`);
        setVisitInviteRegion(undefined);
        return "ok";
    }
    if (!await answered) return "down";
    applyRegionChoice(true);
    return "ok";
}

/** What `GET /api/serverInfo` answers, with the punishment notice when asked for. */
type ServerInfoResponse = ServerInfo & { readonly punishment?: PunishmentMessage };

/** One request for a server's details; undefined when it fails or is not a server of this game. */
async function askServerInfo(apiUrl: string, timeout: number, checkPunishments = false): Promise<ServerInfoResponse | undefined> {
    try {
        const response = await fetch(
            `${apiUrl}/api/serverInfo${checkPunishments ? "?checkPunishments=true" : ""}`,
            { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(timeout) }
        );
        const info = await response.json() as ServerInfoResponse;
        if (info?.protocolVersion !== undefined) return info;
    } catch (e) {
        console.error(`Error loading server info from ${apiUrl}. Details:`, e);
    }
    return undefined;
}

/**
 * Asks the configured API, and at the same time the fallback regions of the run-time
 * configuration, for the regions and the version they accept, and goes on with the
 * first good answer, so the menu appears even when the configured region is down. Then
 * asks every listed region for its details and measures them in the background.
 * `"failed"` when no address answered (the loading screen then says so and offers
 * Retry, see `Game.init`); `"update"` when this client is out of date (the update
 * screen is showing).
 */
export async function fetchServerData(): Promise<"ok" | "failed" | "update"> {
    const ui = UIManager.ui;

    ui.loaderText.text(translate("loading_fetching_data"));

    const addresses = bootstrapAddresses(ClientConfig.apiUrl, ClientConfig.regions);
    if (addresses.length === 0) {
        console.error("No API address configured. Set apiUrl in config.js or build with VITE_API_URL.");
        ui.loaderText.text(translate("loading_fetching_data_failed"));
        return "failed";
    }
    const own = configuredApiUrl = addresses[0];
    const manualRegion = GameConsole.getBuiltInCVar("cv_region");

    // A first answer usually comes well within a second: a short first wait, longer ones after
    const attemptTimeouts = [4000, 8000, 10000];
    let answers = new Map<string, Promise<ServerInfoResponse | undefined>>();
    let bootstrap: { readonly apiUrl: string, readonly info: ServerInfoResponse } | undefined;
    for (let attempt = 0; attempt < attemptTimeouts.length && bootstrap === undefined; attempt++) {
        Boot.serverTry(attempt + 1, attemptTimeouts.length);
        // Offline: no point in waiting for the timeouts
        if (navigator.onLine === false) break;
        console.log(`Loading server info from ${addresses.join(", ")} (attempt ${attempt + 1} of ${attemptTimeouts.length})`);
        const timeout = attemptTimeouts[attempt];
        answers = new Map(addresses.map(apiUrl => [apiUrl, askServerInfo(apiUrl, timeout, apiUrl === own)]));
        bootstrap = await new Promise(resolve => {
            const settle = (value: { readonly apiUrl: string, readonly info: ServerInfoResponse } | undefined): void => resolve(value);
            let left = answers.size;
            let ownAnswered = false;
            let refusal: { readonly apiUrl: string, readonly info: ServerInfoResponse } | undefined;
            for (const [apiUrl, answer] of answers) {
                void answer.then(info => {
                    left--;
                    if (info !== undefined && apiUrl === own) ownAnswered = true;
                    // The configured server may say "update"; another region counts only
                    // when it accepts this client as it is
                    const use = info === undefined ? "skip" : versionUse(apiUrl === own, checkVersion(ownVersion, info));
                    if (info !== undefined && use !== "skip") {
                        settle({ apiUrl, info });
                        return;
                    }
                    if (info !== undefined) refusal ??= { apiUrl, info };
                    // Nothing usable: when the configured server is silent and every other
                    // answer refuses this client, they agree it is out of date
                    if (left === 0) settle(ownAnswered ? undefined : refusal);
                });
            }
        });
    }
    if (bootstrap === undefined) {
        console.error(`Unable to load server info after ${attemptTimeouts.length} attempts`);
        ui.loaderText.text(translate("loading_fetching_data_failed"));
        return "failed";
    }
    if (bootstrap.apiUrl !== own) console.warn(`The configured API did not answer first; the region list came from ${bootstrap.apiUrl}`);
    const listAnswer = bootstrap.info;

    // First version check: a stale cached client finds out here, before it can try to join
    if (mustUpdate(bootstrap.info)) return "update";

    // Ask for an anonymous identity in the background. Joining a match or a lobby
    // waits for it briefly (Identity.ready); the session report waits for it too.
    void Identity.ensure(bootstrap.apiUrl);
    // A reload while in a lobby keeps the lobby's code in the address: not an invite
    const party = addressParty(window.location.hash, tabStore());
    sessionInvited = party !== undefined && !party.rejoin;

    defaultRegionID = bootstrap.info.region;
    // Only plain addresses, each region once and a bounded number of them; a server that
    // does not list itself still counts as one region
    const { regions: listed, dropped } = cleanRegionList(bootstrap.info.regions, { id: defaultRegionID, apiUrl: bootstrap.apiUrl });
    if (dropped > 0) console.warn(`${dropped} entries of the region list were ignored (invalid, repeated or past the limit)`);
    listedRegions = listed;
    rememberedRegion = readRemembered(Store.get(REGION_MEMORY_KEY), Date.now());

    // Punishment notices as before: from the configured server unless the player picked a
    // region, and from the region the player picked
    let punishmentShown = false;
    const showPunishment = (punishment: PunishmentMessage): void => {
        if (punishmentShown) return;
        punishmentShown = true;
        const reportID = punishment.reportID ?? "No report ID provided.";
        if (punishment.message === "noname") {
            ui.usernameInput.prop("disabled", true);
            ui.usernameInput.attr("placeholder", translate("msg_punishment_noname_reason", { reportID }));
        } else {
            const message = translate(`msg_punishment_${punishment.message}_reason`, { reason: punishment.reason ?? translate("msg_no_reason") });
            ui.warningTitle.text(translate(`msg_punishment_${punishment.message}`));
            ui.warningText.html(`${punishment.message !== "vpn" ? `<span class="case-id">Case ID: ${reportID}</span><br><br><br>` : ""}${message}`);
            ui.warningAgreeOpts.toggle(punishment.message === "warn");
            ui.warningAgreeCheckbox.prop("checked", false);
            ui.warningModal.show();
            ui.splashOptions.addClass("loading");
        }
    };

    if (!manualRegion) {
        void answers.get(own)?.then(info => {
            if (info?.punishment) showPunishment(info.punishment);
        });
    }

    // A region that does not answer, or does not accept this client (another protocol, or
    // a newer build it insists on), is not offered
    const acceptRegion = (region: Region, info: ServerInfoResponse | undefined): boolean => {
        if (info === undefined) {
            console.warn(`Region ${region.id} did not answer; it is not offered`);
            return false;
        }
        const verdict = checkVersion(ownVersion, info);
        const use = versionUse(region.apiUrl === own, verdict);
        if (use !== "offer") {
            console.warn(`Region ${region.id} does not accept this client (${verdict}: protocol ${info.protocolVersion}, build ${info.clientBuildId ?? "any"}); it is not offered`);
            // This page's own server: the page itself is out of date and a reload fixes it
            if (use === "update" && !regionLocked()) mustUpdate(info);
            return false;
        }
        if (info.punishment && region.id === manualRegion) showPunishment(info.punishment);

        // The list says who the region is and where; its own answer adds the details
        const { regions: _regions, region: _region, punishment: _punishment, ...details } = info;
        regionInfo[region.id] = { ...details, id: region.id, name: region.name, flag: region.flag, apiUrl: region.apiUrl, retrievedTime: Date.now() };
        console.log(`Loaded server info for region ${region.id}`);
        applyRegionChoice();
        return true;
    };

    for (const region of listed) {
        const apiUrl = region.apiUrl.trim().replace(/\/+$/, "");
        const checkPunishments = region.id === manualRegion;
        // The region whose server gave the list is in at once: the menu can show it
        if (region.id === defaultRegionID) {
            regionAnswered[region.id] = Promise.resolve(acceptRegion(region, listAnswer));
            continue;
        }
        // Asked already as a fallback address: that answer is used, and a failed one is asked once more
        const asked = checkPunishments ? undefined : answers.get(apiUrl);
        regionAnswered[region.id] = (asked ?? askServerInfo(apiUrl, attemptTimeouts[0], checkPunishments))
            .then(info => info ?? askServerInfo(apiUrl, attemptTimeouts[1], checkPunishments))
            .then(info => acceptRegion(region, info));
    }

    // The menu waits a moment for a region it would start in (an invite's, the player's
    // pick, the one remembered), never for the others: a region that is down costs nothing
    const startIn = [visitInviteRegion, manualRegion, rememberedRegion?.region]
        .filter((id): id is string => id !== undefined && id !== "" && id !== defaultRegionID && regionAnswered[id] !== undefined);
    if (startIn.length > 0) {
        await Promise.race([
            Promise.all(startIn.map(id => regionAnswered[id])),
            new Promise(resolve => setTimeout(resolve, REGION_DETAILS_WAIT))
        ]);
    }

    const pad = (n: number): string | number => n < 10 ? `0${n}` : n;
    const setTimeString = (elem: JQuery, millis: number): void => {
        if (millis === Infinity) return;

        const days = Math.floor(millis / (1000 * 60 * 60 * 24));
        const hours = Math.floor(millis / (1000 * 60 * 60)) % 24;
        const minutes = Math.floor(millis / (1000 * 60)) % 60;
        const seconds = Math.floor(millis / 1000) % 60;
        elem.text(`${days > 0 ? `${pad(days)}:` : ""}${pad(hours)}:${pad(minutes)}:${pad(seconds)}`);
    };
    const updateSwitchTime = (): void => {
        if (!selectedRegion) return;
        const { teamModeSwitchTime, modeSwitchTime, retrievedTime } = selectedRegion;

        // biome-ignore lint/style/noNonNullAssertion: retrievedTime must exist at this point in the code
        const offset = Date.now() - retrievedTime!;
        const timeBeforeTeamModeSwitch = (teamModeSwitchTime ?? Infinity) - offset;
        const timeBeforeModeSwitch = (modeSwitchTime ?? Infinity) - offset;

        if (
            (timeBeforeTeamModeSwitch < 0 && !Game.gameStarted)
            || timeBeforeModeSwitch < 0
        ) {
            reloadPage();
            return;
        }

        setTimeString(ui.teamModeSwitchTime, timeBeforeTeamModeSwitch);
        setTimeString(ui.modeSwitchTime, timeBeforeModeSwitch);
    };
    setInterval(updateSwitchTime, 1000);

    showSelectedRegion = (): void => {
        if (!selectedRegion) return;
        Game.modeName = selectedRegion.mode ?? GameConstants.defaultMode;
        // Play with friends: only where the server runs party lobbies
        ui.playFriendsBtns.toggle(Boolean(selectedRegion.parties));
        updateSwitchTime();
        resetPlayButtons();
    };

    setUpRegionLine();
    applyRegionChoice(true);
    if (!selectedRegion) return "failed"; // cannot happen: the answering server is a region

    // With one region there is nothing to wait for; otherwise the first match or lobby
    // reports the session, or this deadline does
    if (listedRegions.length < 2) reportSessionNow();
    setTimeout(() => reportSessionNow(), SESSION_REPORT_DEADLINE);
    void measureRegions();

    // An invite link (`/?region=<id>#<code>`) drops the visitor into that party's lobby.
    // Anything else in the fragment (an anchor, a host app's launch data) is ignored.
    joinPartyFromAddress();
    window.addEventListener("hashchange", () => joinPartyFromAddress());
    return "ok";
}

/** The line in the play panel that shows the region in use, and the list it opens. */
let regionLineReady = false;
function setUpRegionLine(): void {
    if (regionLineReady) return;
    regionLineReady = true;
    const line = $<HTMLDivElement>("#region-line");
    const button = $<HTMLButtonElement>("#region-line-btn");
    const text = $<HTMLSpanElement>("#region-line-text");
    const lineSignal = line.find<HTMLSpanElement>(".region-signal");
    if (line.length === 0) return;

    // The list lives under <body>: the play panel's blur would otherwise hold it inside the panel
    const backdrop = $<HTMLDivElement>('<div id="region-list-backdrop"></div>').hide().appendTo(document.body);
    const list = $<HTMLDivElement>('<div id="region-list" role="listbox"></div>').hide().appendTo(document.body);
    list.attr("aria-label", translate("region_list_title"));

    const setSignal = (element: JQuery, ms: number | undefined): void => {
        element.attr("data-level", signalLevel(ms) ?? "none");
    };
    const signal = (ms: number | undefined): JQuery => {
        const element = $('<span class="region-signal" aria-hidden="true"><i></i><i></i><i></i></span>');
        setSignal(element, ms);
        return element;
    };
    const timeText = (ms: number | undefined): string => ms === undefined ? "" : translate("region_ms", { ms: String(ms) });
    const regionName = (id: string): string => {
        const region = regionInfo[id];
        return region === undefined ? id : `${region.flag ? `${region.flag} ` : ""}${region.name}`;
    };
    const sourceText = (): string => translate(
        regionSource === "invite" ? "region_party" : regionSource === "manual" ? "region_manual" : "region_auto"
    );

    const isOpen = (): boolean => list.is(":visible");
    const close = (): void => {
        if (!isOpen()) return;
        list.hide();
        backdrop.hide();
        button.attr("aria-expanded", "false");
    };

    const row = (value: string, selected: boolean, ms: number | undefined, main: string, side?: string, players?: number): JQuery<HTMLButtonElement> => {
        const item = $<HTMLButtonElement>('<button type="button" class="region-row" role="option"></button>')
            .attr("data-region", value)
            .attr("aria-selected", String(selected))
            .toggleClass("selected", selected);
        item.append(signal(ms));
        // Names come from the servers: always set as text, never as HTML
        item.append($('<span class="region-row-name"></span>').text(main));
        const right = $('<span class="region-row-side"></span>');
        if (side) right.append($('<span class="region-row-time"></span>').text(side));
        if (players !== undefined) {
            right.append(
                $('<span class="region-row-players"></span>')
                    .append('<img src="./img/misc/player_icon.svg" width="14" height="14" alt="">')
                    .append($("<span></span>").text(String(players)))
                    .attr("title", translate("region_players", { count: String(players) }))
            );
        }
        item.append(right);
        item.append(`<i class="fa-solid fa-check region-row-check" aria-hidden="true"></i>`);
        return item;
    };

    const renderList = (): void => {
        list.empty();
        list.append($('<div class="region-list-title"></div>').text(translate("region_list_title")));
        const auto = regionSource === "auto";
        const autoPick = measuredRegion ?? (regionSource === "auto" ? selectedRegion?.id : undefined) ?? rememberedRegion?.region ?? defaultRegionID;
        const autoTime = regionInfo[autoPick] === undefined ? undefined : regionTime(autoPick);
        list.append(row(
            "",
            auto,
            autoTime,
            translate("region_automatic"),
            regionInfo[autoPick] === undefined ? undefined : [regionName(autoPick), timeText(autoTime)].filter(Boolean).join(" · ")
        ));
        for (const id of answeredRegionIds()) {
            const ms = regionTime(id);
            list.append(row(id, !auto && selectedRegion?.id === id, ms, regionName(id), ms === undefined ? (id in regionPings ? "–" : "…") : timeText(ms), regionInfo[id]?.playerCount));
        }
    };

    const place = (): void => {
        const touch = document.documentElement.classList.contains("touch-device");
        list.toggleClass("sheet", touch);
        if (touch) {
            list.css({ top: "", left: "", width: "", maxHeight: "" });
            return;
        }
        const rect = button[0].getBoundingClientRect();
        const width = Math.min(Math.max(rect.width, 320), window.innerWidth - 16);
        const left = Math.min(Math.max(8, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 8);
        const height = list.outerHeight() ?? 0;
        const below = window.innerHeight - rect.bottom - 8;
        const above = rect.top - 8;
        const top = height <= below || below >= above
            ? rect.bottom + 4
            : Math.max(8, rect.top - 4 - Math.min(height, above));
        list.css({ top, left, width, maxHeight: Math.max(below, above) - 4 });
    };

    renderRegionLine = (): void => {
        const answered = answeredRegionIds();
        // A choice of one is no choice: nothing is shown with a single region
        line.toggle(answered.length > 1);
        if (selectedRegion === undefined) return;
        const ms = regionTime(selectedRegion.id);
        text.text([sourceText(), regionName(selectedRegion.id), timeText(ms)].filter(Boolean).join(" · "));
        setSignal(lineSignal, ms);
        button.attr("aria-label", translate("region_line_label", { line: text.text() }));
        if (isOpen()) {
            renderList();
            place();
        }
    };

    const open = (): void => {
        if (regionLocked() || answeredRegionIds().length < 2) return;
        renderList();
        backdrop.show();
        list.show();
        place();
        button.attr("aria-expanded", "true");
        list.find<HTMLButtonElement>(".region-row.selected")[0]?.focus({ preventScroll: true });
    };

    button.on("click", () => (isOpen() ? close() : open()));
    backdrop.on("click", close);
    $(window).on("resize", () => { if (isOpen()) place(); });
    $(document).on("keydown", (event: JQuery.KeyDownEvent) => {
        if (!isOpen()) return;
        if (event.key === "Escape") {
            event.preventDefault();
            close();
            button.trigger("focus");
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const rows = list.find<HTMLButtonElement>(".region-row").toArray();
            const at = rows.indexOf(document.activeElement as HTMLButtonElement);
            const next = rows[(at + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length];
            next?.focus();
        }
    });

    list.on("click", ".region-row", function(this: HTMLButtonElement) {
        const value = this.getAttribute("data-region") ?? "";
        close();
        if (regionLocked()) return;
        if (value !== "" && regionInfo[value] === undefined) return;
        // A pick by hand ends the invite's region, and lasts until Automatic is picked again
        setVisitInviteRegion(undefined);
        GameConsole.setBuiltInCVar("cv_region", value);
        UIManager.ui.splashMsg.hide();
        applyRegionChoice(true);
        button.trigger("focus");
    });
}

/**
 * Dims the menu behind the party lobby. On phones and tablets a layer does it (menu-touch.scss):
 * a filter over the slowly moving picture would cost every frame.
 */
function dimMenu(on: boolean): void {
    const splash = UIManager.ui.splashUi;
    if (document.documentElement.classList.contains("touch-device")) {
        splash.toggleClass("lobby-open", on).css({ filter: "", pointerEvents: on ? "none" : "" });
    } else {
        splash.css({ filter: on ? "brightness(0.6)" : "", pointerEvents: on ? "none" : "" });
    }
    lobbyFocus(on);
}

/** What had the focus when the party lobby opened, to be given it back when the player closes the lobby */
let lobbyOpener: HTMLElement | undefined;
/** Set by the lobby's close control: the lobby's next close gives the focus back */
let lobbyClosedByPlayer = false;

/**
 * The party lobby is a modal dialog (index.html): the focus moves into it when it opens, so
 * that a screen reader reads it and the keys work in it, and back to what opened it when the
 * player closes it. A close for any other reason (the match starting) leaves the focus alone.
 */
function lobbyFocus(open: boolean): void {
    const lobby = document.getElementById("create-team-menu");
    if (lobby === null) return;
    const focus = document.activeElement;
    if (open) {
        if (lobby.contains(focus)) return;
        if (focus instanceof HTMLElement && focus !== document.body) lobbyOpener = focus;
        lobby.focus({ preventScroll: true });
        return;
    }
    if (lobbyClosedByPlayer && (focus === null || focus === document.body || lobby.contains(focus))) {
        const target = lobbyOpener?.isConnected && lobbyOpener.getClientRects().length > 0
            ? lobbyOpener
            : document.getElementById("btn-play-friends");
        target?.focus({ preventScroll: true });
    }
    lobbyClosedByPlayer = false;
    lobbyOpener = undefined;
}

/** The lobby's close control: a name, and Enter and Space as on a button. Before its own handler. */
function setUpLobbyDialog(): void {
    const close = document.getElementById("close-create-team");
    if (close === null) return;
    close.setAttribute("aria-label", translate("menu_close"));
    close.addEventListener("click", () => { lobbyClosedByPlayer = true; });
    close.addEventListener("keydown", event => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        close.click();
    });
}

/** How often the menu's tip line changes on phones and tablets */
const MENU_TIP_MS = 8000;

/**
 * The menu on phones and tablets (laid out by menu-touch.scss): the picture behind it, the
 * round buttons of the top row, the tip line, the character as a way into the loadout, the
 * news panel and the list of links under About, press feedback on every button, and the
 * parts coming in once when the loading screen fades. Does nothing on a desktop.
 */
function setUpTouchMenu(tips: readonly string[]): void {
    const root = document.documentElement;
    if (!root.classList.contains("touch-device")) return;

    const splash = document.getElementById("splash-ui");
    const backdrop = document.getElementById("menu-backdrop");
    if (splash === null || backdrop === null) return;

    // The picture (index.html, fetched while the loading screen shows): faded in over the
    // veil's colour once decoded
    const picture = document.getElementById("menu-backdrop-picture");
    if (picture instanceof HTMLImageElement) {
        const show = (): void => {
            if (picture.naturalWidth === 0) return; // no picture: the veil's colour stays
            void picture.decode()
                .catch(() => { /* drawn as it is */ })
                .then(() => backdrop.classList.add("ready"));
        };
        if (picture.complete) show();
        else picture.addEventListener("load", show, { once: true });
    }

    // A message from the server: on a short screen it takes the character's place (menu-touch.scss)
    const message = document.getElementById("splash-server-message");
    if (message !== null) {
        const mark = (): void => { splash.classList.toggle("has-message", message.style.display !== "none"); };
        new MutationObserver(mark).observe(message, { attributes: true, attributeFilter: ["style"] });
        mark();
    }

    // The drift stops while nobody can see it
    const still = (): void => { root.classList.toggle("menu-still", document.visibilityState !== "visible"); };
    document.addEventListener("visibilitychange", still);
    still();

    // Arrival: once, when the loading screen starts to fade (it takes "booting" off the page)
    if (root.classList.contains("booting")) {
        const watch = new MutationObserver(() => {
            if (root.classList.contains("booting")) return;
            watch.disconnect();
            splash.classList.add("menu-arrive");
            window.setTimeout(() => splash.classList.remove("menu-arrive"), 700);
        });
        watch.observe(root, { attributes: true, attributeFilter: ["class"] });
    }

    // The round buttons of the top row: each with an accessible name
    const label = (id: string, text: string): HTMLElement | null => {
        const element = document.getElementById(id);
        element?.setAttribute("aria-label", text);
        element?.setAttribute("title", text);
        return element;
    };
    const newsButton = label("btn-menu-news", translate("news"));
    const aboutButton = label("btn-menu-about", translate("settings_about"));
    label("btn-menu-rules", translate("rules_and_tutorial"));
    label("btn-menu-settings", translate("settings"));
    label("btn-news-close", translate("menu_close"));

    // Over the menu the news is a dialog: named, modal, and it holds the focus while open
    const newsPanel = document.getElementById("splash-news");
    const newsClose = document.getElementById("btn-news-close");
    newsPanel?.setAttribute("role", "dialog");
    newsPanel?.setAttribute("aria-modal", "true");
    newsPanel?.setAttribute("aria-label", translate("news"));

    // The language list (uiHelpers.ts) is the third thing that opens under the top row
    const languageButton = document.getElementById("btn-language");
    const languageList = document.getElementById("languages-selector");
    /** Closes the language list through its own button, so that the list knows it is closed */
    const closeLanguages = (): void => {
        if (languageList?.classList.contains("active")) languageButton?.click();
    };

    /** One thing open under the top row at a time: the news, the links under About or the languages */
    const openPanel = (name: "news" | "about" | undefined): void => {
        const wasNews = splash.classList.contains("news-open");
        if (name !== undefined) closeLanguages();
        const news = name === "news";
        const about = name === "about";
        splash.classList.toggle("news-open", news);
        splash.classList.toggle("about-open", about);
        newsButton?.setAttribute("aria-expanded", String(news));
        aboutButton?.setAttribute("aria-expanded", String(about));
        if (news && !wasNews) {
            newsClose?.focus();
        } else if (wasNews && !news) {
            // back to the News button, unless the tap that closed the panel put the focus elsewhere
            const focus = document.activeElement;
            if (focus === null || focus === document.body || newsPanel?.contains(focus)) newsButton?.focus();
        }
    };
    // These clicks go on to the page, which closes the language list (uiHelpers.ts)
    newsButton?.addEventListener("click", () => openPanel(splash.classList.contains("news-open") ? undefined : "news"));
    aboutButton?.addEventListener("click", () => openPanel(splash.classList.contains("about-open") ? undefined : "about"));
    // The language button stops its click (uiHelpers.ts), so it closes the panels itself. Its own
    // handler, added earlier, has already opened or closed the list by now.
    languageButton?.addEventListener("click", () => {
        if (languageList?.classList.contains("active")) openPanel(undefined);
    });
    newsClose?.addEventListener("click", () => openPanel(undefined));
    // A tap anywhere else closes them
    document.addEventListener("click", event => {
        const target = event.target as Element | null;
        if (target?.closest("#btn-menu-news, #btn-menu-about")) return;
        if (target?.closest("#splash-news, #splash-partners") && !target.closest("#splash-partners a")) return;
        if (splash.classList.contains("news-open") || splash.classList.contains("about-open")) openPanel(undefined);
    });
    document.addEventListener("keydown", event => {
        if (event.key === "Escape") openPanel(undefined);
    });
    // Tab and Shift+Tab stay inside the open news
    newsPanel?.addEventListener("keydown", event => {
        if (event.key !== "Tab" || !splash.classList.contains("news-open")) return;
        const stops = Array.from(newsPanel.querySelectorAll<HTMLElement>("a[href], button"))
            .filter(element => element.getClientRects().length > 0);
        const first = stops[0];
        const last = stops[stops.length - 1];
        if (first === undefined || last === undefined) return;
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    });

    document.getElementById("btn-menu-rules")?.addEventListener("click", () => $("#btn-rules").trigger("click"));
    document.getElementById("btn-menu-settings")?.addEventListener("click", event => {
        // the dialog would take this tap as one outside it
        event.stopPropagation();
        openPanel(undefined);
        closeLanguages();
        $("#btn-settings").trigger("click");
    });

    // The community links: the social buttons, as round buttons in the top row
    const community = document.getElementById("menu-bar-community");
    for (const link of Array.from(document.querySelectorAll<HTMLAnchorElement>("#splash-socials a"))) {
        const copy = link.cloneNode(true) as HTMLAnchorElement;
        copy.className = "menu-icon";
        copy.removeAttribute("id");
        community?.append(copy);
    }

    // The character opens the loadout, like the button under it
    const character = document.getElementById("skin-container");
    if (character !== null) {
        character.setAttribute("role", "button");
        character.setAttribute("tabindex", "0");
        character.setAttribute("aria-label", translate("loadout"));
        character.addEventListener("click", () => $("#btn-customize").trigger("click"));
        character.addEventListener("keydown", event => {
            if (event.key === "Enter" || event.key === " ") $("#btn-customize").trigger("click");
        });
    }

    // Every button shows its press and announces it, as the HUD's do
    for (const element of Array.from(document.querySelectorAll<HTMLElement>([
        "#splash-ui .menu-icon", "#splash-ui #btn-language", "#skin-container", "#btn-customize",
        "#btn-play-solo", "#btn-play-friends", "#region-line-btn",
        "#close-create-team", "#btn-copy-team-url", "#btn-share-team-url", "#btn-start-game",
        "#btn-play-again", "#btn-play-friends-end", "#btn-spectate", "#btn-menu"
    ].join(", ")))) bindPress(element);

    // The tip line: one tip at a time, each shown for a while, in a shuffled order
    const tipLine = document.getElementById("menu-tip");
    if (tipLine !== null && tips.length > 0) {
        const order = [...tips];
        for (let i = order.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [order[i], order[j]] = [order[j], order[i]];
        }
        let index = 0;
        tipLine.textContent = order[0];
        window.setInterval(() => {
            // only while the menu is in view
            if (document.visibilityState !== "visible" || getComputedStyle(splash).display === "none") return;
            tipLine.classList.add("changing");
            window.setTimeout(() => {
                index = (index + 1) % order.length;
                tipLine.textContent = order[index];
                tipLine.classList.remove("changing");
            }, 300);
        }, MENU_TIP_MS);
    }
}

// Take the stuff that needs fetchServerData out of setUpUI and put it here
// biome-ignore lint/suspicious/useAwait: there's a lot going on in this function
export async function finalizeUI(): Promise<void> {
    const { mode: { playButtonImage, canvasFilters }, modeName } = Game;

    const _modeName = Modes[modeName].similarTo ?? modeName;

    // Menu backdrop: a flat brand colour. The logo is a text wordmark (index.html), so it needs no per-mode swap.
    // Phones and tablets draw their own picture behind the menu (setUpTouchMenu).
    if (!document.documentElement.classList.contains("touch-device")) {
        const splashUi = $("#splash-ui").css("background-color", Brand.backgroundColor);
        // Hook: a screenshot at public/img/backgrounds/menu.jpg, if present, is drawn over the colour.
        const menuBackground = new Image(); menuBackground.onload = () => splashUi.css("background-image", `url(${menuBackground.src})`); menuBackground.src = "./img/backgrounds/menu.jpg";
    }

    if (playButtonImage) {
        const playButtons = [$("#btn-play-solo"), $("#btn-play-duo"), $("#btn-play-squad")];
        for (let buttonIndex = 0, len = playButtons.length; buttonIndex < len; buttonIndex++) {
            playButtons[buttonIndex]
                .addClass(`event-${_modeName}`)
                .html(`<img class="btn-icon" src=${playButtonImage}><span>${translate((["play_button", "play_duo", "play_squad"] as const)[buttonIndex])}</span>`);
        }
    }

    // Apply filters to canvas
    let filter: ColorMatrixFilter | undefined;
    if (canvasFilters !== undefined) {
        filter = new ColorMatrixFilter();
        filter.saturate(-(1 - canvasFilters.saturation));
        filter.brightness(canvasFilters.brightness, true);
    }
    CameraManager.container.filters = filter ? [filter] : [];
    MapManager.container.filters = filter ? [filter] : [];
}

// --- Settings and loadout as sheets on phones and tablets -------------------------------------
//
// On a touch device that uses the touch controls (the test that puts `touch-controls` on
// <html>) the settings and the loadout dialogs open over the whole screen as sheets
// (scss/pages/client/sheets-touch.scss): a list of sections and the chosen section. The
// inputs stay where they are in the page, with their ids and listeners; a settings section
// shows the rows marked for it with `data-sheet`. On a desktop, and on a touch device whose
// player turned the touch controls off to play with a keyboard and mouse, none of this runs
// and both dialogs open and close as before (key bindings and crosshairs included).

/** Set once by setUpTouchSheets, before any dialog can be opened. */
let touchSheets = false;

/** How long a sheet takes to slide in or out; the stylesheet's animations take as long. */
const SHEET_MS = 250;

const sheetClosing = new WeakMap<HTMLElement, number>();

/** What had the focus when a sheet opened, to give it back when the sheet closes. */
const sheetOpener = new WeakMap<HTMLElement, HTMLElement>();

function showSheet(menu: JQuery): void {
    const element = menu[0];
    const pending = sheetClosing.get(element);
    if (pending !== undefined) {
        window.clearTimeout(pending);
        sheetClosing.delete(element);
    }
    // the slide comes from the stylesheet each time the sheet goes from hidden to shown
    menu.stop(true, true).removeClass("sheet-closing").css("opacity", "").show();
    if (document.activeElement instanceof HTMLElement && !element.contains(document.activeElement)) {
        sheetOpener.set(element, document.activeElement);
    }
    // The sheet itself takes the focus, not its close control: a control focused by the page
    // draws a focus ring in WebKit although nobody pressed a key
    element.focus({ preventScroll: true });
}

function hideSheet(menu: JQuery): void {
    const element = menu[0];
    if (!menu.is(":visible") || sheetClosing.has(element)) return;
    menu.addClass("sheet-closing");
    sheetClosing.set(element, window.setTimeout(() => {
        sheetClosing.delete(element);
        menu.hide().removeClass("sheet-closing");
    }, SHEET_MS));
    const opener = sheetOpener.get(element);
    sheetOpener.delete(element);
    if (opener?.isConnected && opener.offsetParent !== null) opener.focus({ preventScroll: true });
}

/** Opens a dialog: a sheet on a touch device, the old fade elsewhere. */
function openDialog(menu: JQuery): void {
    if (touchSheets) showSheet(menu);
    else menu.fadeToggle(SHEET_MS);
}

/** Closes a dialog: a sheet slides away on a touch device, elsewhere it fades as before. */
function closeDialog(menu: JQuery): void {
    if (touchSheets) hideSheet(menu);
    else menu.fadeOut(SHEET_MS);
}

/**
 * Sections of the two sheets. Settings: a list of sections (Sound, Controls, Graphics,
 * Game, About); sideways the list and the chosen section show side by side, upright the
 * list comes first and a section opens over it with a back control. Loadout: the tab bar
 * is the row of section buttons, and the character beside it wears the chosen skin.
 */
function setUpTouchSheets(settingsMenu: JQuery, customizeMenu: JQuery): void {
    touchSheets = isMobile.any && InputManager.isMobile;
    if (!touchSheets) return;

    // WebKit shows :active (the pressed look) only on a page that listens for touches
    document.addEventListener("touchstart", () => { /* lets :active apply */ }, { passive: true });

    // Settings
    const nav = document.getElementById("settings-sheet-nav");
    const title = document.getElementById("settings-sheet-title");
    const content = document.getElementById("settings-tabs");
    const buttons = Array.from(nav?.querySelectorAll<HTMLButtonElement>(".sheet-tab") ?? []);
    let section = "sound";

    const chooseSection = (next: string, reading: boolean): void => {
        section = next;
        settingsMenu.attr("data-section", next).toggleClass("sheet-reading", reading);
        for (const button of buttons) {
            const chosen = button.dataset.section === next;
            button.classList.toggle("active", chosen);
            if (chosen) {
                button.setAttribute("aria-current", "true");
                if (title !== null) title.textContent = button.textContent;
            } else {
                button.removeAttribute("aria-current");
            }
        }
        if (content !== null) content.scrollTop = 0;
    };

    for (const button of buttons) {
        button.addEventListener("click", () => chooseSection(button.dataset.section ?? "sound", true));
    }
    $("#settings-sheet-back").on("click", () => chooseSection(section, false));

    // Opening shows the list first when the screen is upright; sideways it shows both anyway
    const onOpen = (): void => {
        chooseSection(section, false);
        $("#settings-sheet-build").text($("#splash-version-text").text());
        if (nav !== null) nav.scrollTop = 0;
    };
    $("#btn-settings, #btn-settings-game").on("click", onOpen);
    chooseSection(section, false);

    // The language, as the menu's globe sets it (the page reloads in the new language). Not
    // offered during a match: the reload would end it (the stylesheet hides the row there)
    const languageSelect = document.getElementById("sheet-language-select");
    if (languageSelect instanceof HTMLSelectElement) {
        for (const [language, { name }] of Object.entries(TRANSLATIONS.translations)) {
            const option = document.createElement("option");
            option.value = language;
            option.textContent = name;
            languageSelect.append(option);
        }
        languageSelect.value = GameConsole.getBuiltInCVar("cv_language");
        languageSelect.addEventListener("change", () => {
            if (settingsMenu.hasClass("in-game")) {
                languageSelect.value = GameConsole.getBuiltInCVar("cv_language");
                return;
            }
            GameConsole.setBuiltInCVar("cv_language", languageSelect.value);
        });
    }

    // Sliders read out what their row shows (80%, not 0.8)
    const sliderText = (slider: HTMLInputElement): void => {
        const shown = slider.parentElement?.querySelector(".range-input-value")?.textContent?.trim();
        if (shown) slider.setAttribute("aria-valuetext", shown);
    };
    const sliders = Array.from(document.querySelectorAll<HTMLInputElement>("#settings-tabs input[type=\"range\"]"));
    for (const slider of sliders) {
        // after the slider's own listener has written the value into the row
        slider.addEventListener("input", () => window.setTimeout(() => sliderText(slider), 0));
    }
    $("#btn-settings, #btn-settings-game").on("click", () => sliders.forEach(sliderText));

    // Both sheets: dialogs for assistive technology, with a close control that is a button
    for (const [menu, closeId] of [[settingsMenu, "close-settings"], [customizeMenu, "close-customize"]] as const) {
        menu.attr({ "role": "dialog", "aria-modal": "true", "aria-labelledby": `${menu.attr("id")}-title`, "tabindex": "-1" });
        const close = document.getElementById(closeId);
        if (close === null) continue;
        close.setAttribute("role", "button");
        close.setAttribute("tabindex", "0");
        close.setAttribute("aria-label", translate("sheet_close"));
        close.addEventListener("keydown", event => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            close.click();
        });
    }

    // Escape closes a sheet on the menu (during a match the game's own Escape handling runs)
    document.addEventListener("keydown", event => {
        if (event.key !== "Escape" || UIManager.ui.canvas.hasClass("active")) return;
        for (const menu of [settingsMenu, customizeMenu]) {
            if (menu.is(":visible")) closeDialog(menu);
        }
    });

    // The character beside the tiles wears the chosen skin; in the badges section the chosen
    // badge shows there too, with its whole name (a tile has no room for a long one)
    const preview = document.getElementById("loadout-sheet-skin");
    const badgePreview = document.getElementById("loadout-sheet-badge");
    const previewName = document.getElementById("loadout-sheet-skin-name");
    const showChosen = (): void => {
        const tile = document.getElementById(`skin-${GameConsole.getBuiltInCVar("cv_loadout_skin")}`);
        const skin = tile?.querySelector(".skin");
        preview?.replaceChildren(...(skin ? [skin.cloneNode(true)] : []));
        const badge = document.getElementById(`badge-${GameConsole.getBuiltInCVar("cv_loadout_badge")}`);
        const badgeImage = badge?.querySelector(".badges-list-item");
        badgePreview?.replaceChildren(...(badgeImage ? [badgeImage.cloneNode(true)] : []));
        const name = customizeMenu.attr("data-section") === "badges"
            ? badge?.querySelector(".badge-name")?.textContent
            : tile?.querySelector(".skin-name")?.textContent;
        if (previewName !== null) previewName.textContent = name ?? "";
    };

    // Loadout: the chosen section names itself on the sheet, for the stylesheet
    // (a tab's own click handler, which moves `active`, runs after this one: the tapped tab is named)
    const markLoadoutSection = (tapped?: string): void => {
        const active = tapped ?? customizeMenu.find("#customize-tab-bar .tab.active").attr("id") ?? "tab-skins";
        customizeMenu.attr("data-section", active.replace(/^tab-/, ""));
        // a player who never chose a badge has "None": that tile is the chosen one
        if (active === "tab-badges" && customizeMenu.find("#badges-list .selected").length === 0) {
            document.getElementById(`badge-${GameConsole.getBuiltInCVar("cv_loadout_badge")}`)?.classList.add("selected");
        }
        // the chosen skin or badge in view (the emote list starts at its top, under the slots)
        const list = document.getElementById("customize-tabs");
        const chosen = active === "tab-emotes" ? undefined : customizeMenu.find(`#${active}-content .selected`)[0];
        if (list !== null && chosen !== undefined) {
            const box = list.getBoundingClientRect();
            const tile = chosen.getBoundingClientRect();
            if (tile.top < box.top || tile.bottom > box.bottom) list.scrollTop += tile.top - box.top - 12;
        } else if (list !== null && active === "tab-emotes") {
            list.scrollTop = 0;
        }
        // the emote slots work as tap a slot, then an emote: start with the first slot chosen
        if (active === "tab-emotes" && customizeMenu.find("#emote-wheel-container .emote-display.selected").length === 0) {
            customizeMenu.find("#emote-wheel-container .emote-top").trigger("click");
        }
        showChosen();
    };
    customizeMenu.find("#customize-tab-bar .tab").on("click", event => {
        const tapped = event.currentTarget.id;
        // after the tab's own handler has shown its content
        window.setTimeout(() => markLoadoutSection(tapped), 0);
    });
    $("#btn-customize").on("click", () => markLoadoutSection());
    // after the list's own listener has moved its mark
    GameConsole.variables.addChangeListener("cv_loadout_skin", () => window.setTimeout(showChosen, 0));
    GameConsole.variables.addChangeListener("cv_loadout_badge", () => window.setTimeout(showChosen, 0));
    markLoadoutSection();
}

// biome-ignore lint/suspicious/useAwait: there's a lot going on in this function
export async function setUpUI(): Promise<void> {
    const ui = UIManager.ui;
    setUpMobile();

    if (UI_DEBUG_MODE) {
        ui.c4Button.show();

        ui.inventoryMsg.show();
        ui.inventoryMsg.text("Inventory message");

        // Interaction and action stuff
        ui.interactMsg.show();
        ui.interactText.text("Interact");
        ui.actionContainer.show();
        ui.actionName.text("Action");
        ui.actionTime.text("5.0");

        // Team container
        ui.teamContainer.show();
        ui.teamContainer.html("<div class=\"teammate-container\"><svg class=\"teammate-health-indicator\" width=\"48\" height=\"48\" xmlns=\"http://www.w3.org/2000/svg\"><circle r=\"21\" cy=\"24\" cx=\"24\" stroke-width=\"6\" stroke-dasharray=\"132\" fill=\"none\" style=\"transition: stroke-dashoffset 50ms ease-in-out; stroke: rgb(189, 199, 208); stroke-dashoffset: 0px;\"></circle></svg><div class=\"teammate-indicator-container\" style=\"background-color: rgb(0, 255, 255);\"><img class=\"teammate-indicator\" src=\"./img/game/player/player_indicator.svg\"></div><span class=\"teammate-name\" style=\"color: rgb(0, 125, 128);\">pap_local_test23</span><img class=\"teammate-badge\" src=\"./img/game/badges/bdg_developr.svg\"></div><div class=\"teammate-container\"><svg class=\"teammate-health-indicator\" width=\"48\" height=\"48\" xmlns=\"http://www.w3.org/2000/svg\"><circle r=\"21\" cy=\"24\" cx=\"24\" stroke-width=\"6\" stroke-dasharray=\"132\" fill=\"none\" style=\"transition: stroke-dashoffset 50ms ease-in-out; stroke: rgb(189, 199, 208); stroke-dashoffset: 0px;\"></circle></svg><div class=\"teammate-indicator-container\" style=\"background-color: rgb(255, 0, 255);\"><img class=\"teammate-indicator\" src=\"./img/game/player/player_indicator.svg\"></div><span class=\"teammate-name\" style=\"color: rgb(0, 125, 128);\">pap_local_test23</span><img class=\"teammate-badge\" src=\"./img/game/badges/bdg_developr.svg\"></div><div class=\"teammate-container\"><svg class=\"teammate-health-indicator\" width=\"48\" height=\"48\" xmlns=\"http://www.w3.org/2000/svg\"><circle r=\"21\" cy=\"24\" cx=\"24\" stroke-width=\"6\" stroke-dasharray=\"132\" fill=\"none\" style=\"transition: stroke-dashoffset 50ms ease-in-out; stroke: rgb(189, 199, 208); stroke-dashoffset: 0px;\"></circle></svg><div class=\"teammate-indicator-container\" style=\"background-color: rgb(255, 255, 0);\"><img class=\"teammate-indicator\" src=\"./img/game/player/player_indicator.svg\"></div><span class=\"teammate-name\" style=\"color: rgb(0, 125, 128);\">pap_local_test23</span><img class=\"teammate-badge\" src=\"./img/game/badges/bdg_developr.svg\"></div><div class=\"teammate-container\"><svg class=\"teammate-health-indicator\" width=\"48\" height=\"48\" xmlns=\"http://www.w3.org/2000/svg\"><circle r=\"21\" cy=\"24\" cx=\"24\" stroke-width=\"6\" stroke-dasharray=\"132\" fill=\"none\" style=\"transition: stroke-dashoffset 50ms ease-in-out; stroke: rgb(189, 199, 208); stroke-dashoffset: 0px;\"></circle></svg><div class=\"teammate-indicator-container\" style=\"background-color: rgb(255, 128, 0);\"><img class=\"teammate-indicator\" src=\"./img/game/player/player_indicator.svg\"></div><span class=\"teammate-name\" style=\"color: rgb(0, 125, 128);\">pap_local_test23</span><img class=\"teammate-badge\" src=\"./img/game/badges/bdg_developr.svg\" style=\"\"></div>");

        // Kill message
        ui.killMsgHeader.text("Kills: 7");
        ui.killMsgContainer.text("Player  with Mosin-Nagant (streak: 255)");
        ui.killMsgModal.show();

        // Spectating message
        ui.spectatingMsgPlayer.html("Player");
        ui.spectatingContainer.show();

        // Gas message
        ui.gasMsgInfo
            .text("Toxic gas is advancing! Move to the safe zone")
            .css("color", "cyan");
        ui.gasMsg.show();

        ui.ammoCounterContainer.show();

        // Perk message
        // ui.perkMsg.html(`
        //     <div id="perk" style="background-image: url(./img/game/loot/loot_background_perk.svg);">
        //         <img class="perk-img" src="./img/game/perks/loot_baron.svg" draggable="false" width="50" height="50"/>
        //     </div>
        //     <strong class="perk-name">Loot Baron</strong>
        // `);

        // Kill feed messages
        const killFeed = ui.killFeed;
        for (let i = 0; i < 5; i++) {
            killFeed.prepend(
                $<HTMLDivElement>("<div>")
                    .addClass("kill-feed-item")
                    .html(
                        '<img class="kill-icon" src="./img/misc/skull_icon.svg" alt="Skull"> Player killed Player with Mosin-Nagant'
                    )
            );
        }
    }

    const languageFieldset = $("#languages-selector");
    for (const [language, languageInfo] of Object.entries(TRANSLATIONS.translations)) {
        const isSelected = GameConsole.getBuiltInCVar("cv_language") === language;
        languageFieldset.append(html`
           <a id="language-${language}" ${isSelected ? 'class="selected"' : ""}>
              ${Object.values(hideUnlessPresent).includes(languageInfo.flag as hideUnlessPresent) && !isSelected ? "" : languageInfo.flag} <strong>${languageInfo.name}</strong> [${!isSelected ? TRANSLATIONS.translations[language].percentage : languageInfo.percentage}]
           </a>
        `);

        $(`#language-${language}`).on("click", () => {
            GameConsole.setBuiltInCVar("cv_language", language);
        });
    }

    GameConsole.variables.addChangeListener("cv_language", () => location.reload());

    const marqueeContent = $(".marquee-content");
    const marqueeTexts = [
        "Stay out of the gas!",
        "Loot first, ask questions later!",
        "Check every cellar!",
        "Board up the windows!",
        "Nobody is coming to rescue you!",
        "Keep your bandages close!",
        "The field remembers!",
        "Last one standing leaves!",
        "Listen for footsteps!",
        "Free and open source!",
        "No ads, no trackers!"
    ];
    const updateMarquee = () => marqueeContent.html(pickRandomInArray(marqueeTexts));
    updateMarquee();
    marqueeContent.on("click", updateMarquee);

    // Shown in the corner of the splash screen. When someone reports a problem,
    // this is what tells us which build and protocol their copy is.
    $("#splash-version-text").text(`build ${ClientConfig.buildId} · protocol ${GameConstants.protocolVersion}`);

    const params = new URLSearchParams(window.location.search);

    // An invite link's ?region= holds for this visit only: the player's own choice
    // (cv_region) is not touched. A reload in the party's lobby keeps it; any other
    // address starts a visit on the player's own choice. The region list arrives later
    // from the API; an id it does not list is ignored there.
    visitInviteRegion = inviteRegionAtStart(window.location.search, window.location.hash, tabStore());

    // Switch languages with the ?language="name" Search Parameter
    if (params.has("language")) {
        (() => {
            const language = params.get("language");
            params.delete("language");
            if (
                language === GameConsole.getBuiltInCVar("cv_language")
                || language === null
                || !TRANSLATIONS.translations[language]
            ) return;
            GameConsole.setBuiltInCVar("cv_language", language);
        })();
    }

    createDropdown("#language-dropdown");

    // Social buttons: one per non-empty entry of Brand.links; the row stays hidden when all are empty.
    const socialIcons: Record<BrandLinkName, string> = {
        discord: "fa-brands fa-discord",
        telegram: "fa-brands fa-telegram",
        youtube: "fa-brands fa-youtube",
        wiki: "fa-solid fa-book",
        donate: "fa-solid fa-heart"
    };
    // The community link can also be set at deploy time (config.js `discordUrl`), which wins.
    // The labels are names, not translations: the build keeps such names out of the strings.
    const socialLabels: Record<BrandLinkName, string> = {
        discord: "Discord",
        telegram: "Telegram",
        youtube: "YouTube",
        wiki: "Wiki",
        donate: "Donate"
    };
    const socials = $("#splash-socials");
    const links: Record<BrandLinkName, string> = { ...Brand.links, discord: ClientConfig.discordUrl };
    for (const [name, url] of Object.entries(links) as [BrandLinkName, string][]) {
        if (url === "") continue;
        socials.append(
            $<HTMLAnchorElement>("<a class=\"btn btn-darken brand-social\" target=\"_blank\" rel=\"noopener noreferrer\"></a>")
                .attr({ href: url, title: socialLabels[name], "aria-label": socialLabels[name] })
                .append($("<i aria-hidden=\"true\"></i>").addClass(socialIcons[name]))
        );
    }
    socials.toggle(socials.children().length > 0);
    setUpTouchMenu(marqueeTexts);
    setUpLobbyDialog();

    ui.lockedInfo.on("click", () => ui.lockedTooltip.fadeToggle(250));

    const createTeamMenu = ui.createTeamMenu;
    const lobbyStatus = $<HTMLDivElement>("#create-team-status");
    const lobbyWaiting = $<HTMLDivElement>("#create-team-waiting");
    const copyUrl = $<HTMLButtonElement>("#btn-copy-team-url");
    const shareUrl = $<HTMLButtonElement>("#btn-share-team-url");

    /** The lobby's status line: what just happened, where the player is looking. */
    const setLobbyStatus = (key?: TranslationKeys, isError = false): void => {
        lobbyStatus
            .text(key === undefined ? "" : translate(key))
            .toggleClass("error", isError)
            .toggle(key !== undefined);
    };

    /** The button showing "Getting ready N%" while the files a match needs arrive, if any. */
    let waitingButton: JQuery<HTMLElement> | undefined;
    /** Ends that wait without a join (the player opened a party, or left one). */
    let cancelMatchWait: (() => void) | undefined;

    /** Shows or hides the controls that depend on the player's place in the lobby. */
    const updateLobbyControls = (): void => {
        const canJoinStarted = !globalIsLeader && pendingPartyStart !== undefined;
        // The lobby's button may be showing how far this player's own files are
        const startWaiting = waitingButton === ui.btnStartGame;
        ui.btnStartGame
            .toggle(joinedTeam && (globalIsLeader || canJoinStarted || startWaiting))
            .toggleClass("btn-disabled", lobbyStarting || startWaiting);
        // While the Start waits for friends still loading, pressing it again starts at once
        if (!startWaiting) {
            ui.btnStartGame.text(translate(!globalIsLeader ? "party_join_match" : lobbyWait !== undefined ? "party_start_now" : "party_start"));
        }
        lobbyWaiting.toggle(joinedTeam && !globalIsLeader && !canJoinStarted && !startWaiting && lobbyWait === undefined);
        copyUrl.toggleClass("btn-disabled", inviteUrl === undefined);
        // Inside the app the app's own share sheet takes the link
        shareUrl.toggle(inviteUrl !== undefined && (inShell() || typeof navigator.share === "function"));
    };

    const showLobby = (): void => {
        createTeamMenu.fadeIn(250);
        // Dimmed menu behind the lobby
        dimMenu(true);
    };

    /**
     * Back to a usable menu, with a message when there is one. While the first load is
     * still running the Play buttons stay locked; the end of the load unlocks them.
     */
    const backToMenu = (message?: TranslationKeys): void => {
        Game.connecting = false;
        resetPlayButtons();
        if (buttonsLocked) ui.loaderText.text(translate("msg_loading"));

        // Still in a party: its lobby is the menu, and the message goes there
        if (teamSocket !== undefined && joinedTeam) {
            showLobby();
            if (message !== undefined) setLobbyStatus(message, true);
            updateLobbyControls();
            return;
        }

        if (message !== undefined) {
            ui.splashMsgText.html(translate(message));
            ui.splashMsg.show();
        }
        createTeamMenu.fadeOut(250);
        dimMenu(false);
    };

    /**
     * The party's match could not be joined (it filled, closed or is gone). `message`
     * says why when the game said so (too many players from this network).
     */
    const partyJoinFailed = (message?: TranslationKeys): void => {
        pendingPartyStart = undefined;
        ui.splashMsg.hide();
        backToMenu(message ?? (globalIsLeader ? "party_join_failed_leader" : "party_join_failed"));
    };

    /** Tells the lobby whether this page has everything a match needs, when that changed. */
    const reportLoaded = (): void => {
        if (teamSocket?.readyState !== WebSocket.OPEN || !joinedTeam) return;
        const loaded = matchFilesReady();
        if (loaded === reportedLoaded) return;
        reportedLoaded = loaded;
        teamSocket.send(JSON.stringify({ type: CustomTeamMessages.Loaded, loaded } satisfies CustomTeamMessage));
    };

    /**
     * Shows that the leader's Start waits for friends still loading, with the seconds
     * left; `waitMs` undefined ends it.
     */
    const showLobbyWait = (waitMs: number | undefined, notLoaded: number): void => {
        const wasWaiting = lobbyWait !== undefined;
        if (lobbyWait !== undefined) window.clearInterval(lobbyWait.timer);
        lobbyWait = undefined;
        if (waitMs === undefined) {
            if (wasWaiting) setLobbyStatus(undefined);
            return;
        }
        const until = Date.now() + waitMs;
        const paint = (): void => {
            const seconds = String(Math.max(0, Math.ceil((until - Date.now()) / 1000)));
            lobbyStatus
                .text(translate(globalIsLeader ? "party_waiting_leader" : "party_waiting_member", { count: String(notLoaded), seconds }))
                .removeClass("error")
                .show();
        };
        lobbyWait = { until, timer: window.setInterval(paint, 1000) };
        paint();
    };

    const matchFilesReady = (): boolean => spritesheetsLoaded && Boot.progress.isComplete("match");

    /**
     * Shows "Getting ready 62%" on `button` until everything a match needs is in. Says so
     * on the button when the connection is gone or nothing has moved for a while. Ends
     * with "failed" when the files cannot be had in this page (the menu then offers a
     * reload, see `showMatchFailed`) and with "cancelled" when `cancelMatchWait` is called.
     */
    const waitForMatchFiles = (button: JQuery<HTMLElement> = ui.playSoloBtn): Promise<"ready" | "failed" | "cancelled"> => {
        if (Boot.matchFailed) return Promise.resolve("failed");
        return new Promise(resolve => {
            const original = button.html();
            let lastFraction = -1;
            let movedAt = Date.now();
            const show = (): void => {
                const fraction = Boot.matchFraction();
                if (fraction > lastFraction) {
                    lastFraction = fraction;
                    movedAt = Date.now();
                }
                const percent = String(Math.floor(fraction * 100));
                const key: TranslationKeys = navigator.onLine === false
                    ? "boot_getting_ready_offline"
                    : Date.now() - movedAt > MATCH_FILES_STALL ? "boot_getting_ready_slow" : "boot_getting_ready";
                button.text(translate(key, { percent }));
            };
            waitingButton = button;
            button.addClass("getting-ready");
            show();
            const stopProgress = Boot.onMatchProgress(show);
            const timer = window.setInterval(show, 1000);
            window.addEventListener("online", show);
            window.addEventListener("offline", show);
            let ended = false;
            const end = (outcome: "ready" | "failed" | "cancelled"): void => {
                if (ended) return;
                ended = true;
                stopProgress();
                stopFailure();
                window.clearInterval(timer);
                window.removeEventListener("online", show);
                window.removeEventListener("offline", show);
                if (cancelMatchWait === cancel) cancelMatchWait = undefined;
                if (waitingButton === button) waitingButton = undefined;
                button.removeClass("getting-ready").html(original);
                resolve(outcome);
            };
            const cancel = (): void => end("cancelled");
            cancelMatchWait = cancel;
            const stopFailure = Boot.onMatchFailed(() => end("failed"));
            void Promise.all([spritesheetLoadPromise(), SoundManager.ready()]).then(() => end("ready"));
        });
    };

    /** Stops a join that is still waiting for its files (the player chose a party instead). */
    const cancelPendingJoin = (): void => {
        if (cancelMatchWait === undefined) return;
        cancelMatchWait();
        Game.connecting = false;
        resetPlayButtons();
    };

    /** The files a match needs cannot be had in this page: say so, and Play becomes a reload. */
    const showMatchFailed = (): void => {
        Game.connecting = false;
        resetPlayButtons();
        if (teamSocket !== undefined && joinedTeam) {
            setLobbyStatus("boot_match_failed", true);
            updateLobbyControls();
        }
        ui.splashMsgText.html(translate("boot_match_failed"));
        ui.splashMsg.show();
        for (const button of [ui.playSoloBtn, ui.playDuoBtn, ui.playSquadBtn]) {
            button.addClass("needs-reload").text(translate("boot_reload"));
        }
    };
    // After the waits have given their buttons back (they listen too)
    Boot.onMatchFailed(() => window.setTimeout(showMatchFailed, 0));

    // The lobby hears as soon as this page has what a match needs
    Boot.onMatchProgress(reportLoaded);
    void Promise.all([spritesheetLoadPromise(), SoundManager.ready()]).then(reportLoaded);

    const joinGame = async(): Promise<void> => {
        if (Game.gameStarted || Game.connecting) return;

        // Inside a party the party's own match is joined, never one from matchmaking
        const partyCode = joinedTeam && teamID ? teamID : undefined;
        // A measurement that finished while the player was busy counts from this Play on
        if (partyCode === undefined) applyRegionChoice();
        if (selectedRegion === undefined) return; // shouldn't happen
        let region = selectedRegion;

        Game.connecting = true;

        // Tapped while the sprite sheets or the sounds are still arriving: the tap counts,
        // the button shows how far they are, and the join goes on by itself when they are in
        if (!matchFilesReady()) {
            const outcome = await waitForMatchFiles();
            // Cancelled: the player opened a party meanwhile, which now owns the state
            if (outcome === "cancelled") return;
            if (outcome === "failed") {
                Game.connecting = false;
                return;
            }
            // In a party now, or no longer: this join was for something else
            if (partyCode !== (joinedTeam && teamID ? teamID : undefined)) {
                Game.connecting = false;
                resetPlayButtons();
                return;
            }
        }

        ui.splashOptions.addClass("loading");
        ui.loaderText.text(translate("loading_finding_game"));
        // ui.cancelFindingGame.css("display", "");

        // Second version check, before every match: the client states its
        // versions and the server answers with the ones it accepts, so a client
        // that went stale while the page was open is told to update here
        // instead of failing inside the join.
        const query = new URLSearchParams({
            protocol: ownVersion.protocolVersion.toString(),
            build: ownVersion.buildId,
            platform: platformTag(ClientConfig.platform)
        });
        if (partyCode) query.set("teamID", partyCode);

        /** Whether the region last asked by `askForGame` said at least once, in those tries, that it has no free match */
        let fullSeen = false;

        /** Asks `target` for a game, waiting and asking again while every match there is full. */
        const askForGame = async(target: RegionInfo): Promise<GetGameResponse | undefined> => {
            fullSeen = false;
            let answer: GetGameResponse | undefined;
            for (let attempt = 0; ; attempt++) {
                answer = undefined;
                try {
                    const [res] = await Promise.all([
                        // A region that takes the request and never answers counts as not answering
                        fetch(`${target.apiUrl}/api/getGame?${query.toString()}`, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(GAME_REQUEST_TIMEOUT_MS) }),
                        spritesheetLoadPromise(),
                        // The join packet carries the anonymous token: give a first visit's request a moment
                        Identity.ready(1500)
                    ]);
                    answer = await res.json() as GetGameResponse;
                } catch (e) {
                    console.error(`Error finding game in region ${target.id}. Details:`, e);
                }

                // Every match is full or every game slot is busy, or this address has asked
                // too often for a moment: wait a little and ask again. A party's match is not
                // retried: it either takes the party or it is gone.
                const noGame = answer?.success === false && answer.reason === "no_game_available";
                if (noGame) fullSeen = true;
                const limited = answer?.success === false && answer.reason === "rate_limited";
                const delay = (noGame || limited) && partyCode === undefined ? matchmakingRetryDelay(attempt) : undefined;
                if (delay === undefined) return answer;
                ui.loaderText.text(translate(limited ? "network_busy_retry" : "servers_busy_retry", {
                    attempt: String(attempt + 1),
                    total: String(MATCHMAKING_RETRY_DELAYS.length)
                }));
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        };

        let response = await askForGame(region);
        // Read before any other region is asked
        const homeFull = fullSeen;

        // Only this page's own server, or a party's region (a party cannot move), sends the
        // player to the update screen. Another region that refuses this build is passed
        // over below like one that does not answer.
        if ((partyCode !== undefined || region.apiUrl === configuredApiUrl) && mustUpdate(response)) {
            Game.connecting = false;
            return;
        }

        // No free match, or the region refused: the next nearest region under the limit
        // is tried, and the player is told in one line. A party stays in its own region,
        // and so does a player whose region only refused this address for asking too
        // often: that is about the address, not the region (`plainPlayRefusal`). A region
        // that said it is full is left even if its last answer was such a refusal.
        const refusal = plainPlayRefusal(response?.success === false ? response.reason : undefined, homeFull);
        let movedNotice: string | undefined;
        if (!response?.success && partyCode === undefined && refusal.moveOn) {
            const tried = new Set([region.id]);
            const from = region;
            const full = homeFull;
            for (;;) {
                const nextId = failoverRegions(
                    region.id,
                    regionCandidates().filter(({ id }) => (regionInfo[id]?.mode ?? GameConstants.defaultMode) === Game.modeName),
                    tried
                )[0];
                const next = nextId === undefined ? undefined : regionInfo[nextId];
                if (nextId === undefined || next === undefined) break;
                tried.add(nextId);
                const ms = regionTime(nextId);
                ui.loaderText.text(translate(
                    full ? "region_moving_full" : "region_moving_down",
                    { from: from.name, to: next.name, ms: ms === undefined ? "?" : String(ms) }
                ));
                console.log(`Region ${region.id} gave no game; trying region ${nextId}`);
                const answer = await askForGame(next);
                if (answer?.success) {
                    region = next;
                    response = answer;
                    movedNotice = translate(full ? "region_moved_full" : "region_moved_down", { from: from.name, to: next.name });
                    break;
                }
                // A region on another build is passed over here, never a reason to update
            }
        }

        if (!response?.success) {
            if (partyCode !== undefined) {
                // Too many tries from this address: the party and its match are
                // fine, so a started match can still be joined after a wait
                if (response?.reason === "rate_limited") {
                    ui.splashMsg.hide();
                    backToMenu("party_err_wait");
                    return;
                }
                // The party's region did not answer at all: say so, the party stays there
                if (response === undefined) {
                    pendingPartyStart = undefined;
                    ui.splashMsg.hide();
                    backToMenu("region_party_unreachable");
                    return;
                }
                partyJoinFailed();
                return;
            }
            backToMenu(refusal.message);
            return;
        }

        // The region is final now: the session is counted where the player plays
        reportSessionNow(region);

        if (response.mode !== Game.modeName) {
            alert(`Mode mismatch: expected ${Game.modeName}, but server is on ${response.mode}`);
            location.reload();
            return;
        }

        const params = new URLSearchParams();

        if (partyCode) params.set("teamID", partyCode);
        // The key the lobby gave this player for the party's match
        if (partyCode && partyKey !== undefined) params.set("key", partyKey);

        const devPass = GameConsole.getBuiltInCVar("dv_password");
        if (devPass) params.set("password", devPass);

        const role = GameConsole.getBuiltInCVar("dv_role");
        if (role) params.set("role", role);

        const lobbyClearing = GameConsole.getBuiltInCVar("dv_lobby_clearing");
        if (lobbyClearing) params.set("lobbyClearing", "true");

        const weaponPreset = GameConsole.getBuiltInCVar("dv_weapon_preset");
        if (weaponPreset) params.set("weaponPreset", weaponPreset);

        const nameColor = GameConsole.getBuiltInCVar("dv_name_color");
        if (nameColor) {
            try {
                params.set("nameColor", new Color(nameColor).toNumber().toString());
            } catch (e) {
                GameConsole.setBuiltInCVar("dv_name_color", "");
                console.error(e);
            }
        }

        // The game's address comes from the API. The client never builds it.
        // A game that refuses a party member (its places are taken, or the party is
        // unknown to it) is treated like a party match that is no longer there.
        Game.connect(
            `${response.address.replace(/\/+$/, "")}/play?${params.toString()}`,
            partyCode === undefined ? undefined : partyJoinFailed
        );
        ui.splashMsg.hide();
        // Moved to another region: the match itself says where the player is, once it is up
        // (joining clears the line the notice uses)
        if (movedNotice !== undefined) {
            const notice = movedNotice;
            const shownBy = Date.now() + 15000;
            const showWhenIn = (): void => {
                if (ui.canvas.hasClass("active")) UIManager.showNotice(notice, 6000);
                else if (Date.now() < shownBy && Game.gameStarted) window.setTimeout(showWhenIn, 250);
            };
            window.setTimeout(showWhenIn, 250);
        }

        // Check again because there is a small chance that the create-team-menu element won't hide.
        if (createTeamMenu.css("display") !== "none") createTeamMenu.stop(true, true).hide();
    };

    let lastPlayButtonClickTime = 0;

    // Join server when play buttons are clicked
    $("#btn-play-solo, #btn-play-duo, #btn-play-squad").on("click", () => {
        // The files a match needs could not be loaded: Play reloads the page
        if (Boot.matchFailed) {
            location.reload();
            return;
        }
        const now = Date.now();
        if (now - lastPlayButtonClickTime < 1500) return; // Play button rate limit
        lastPlayButtonClickTime = now;
        void joinGame();
    });

    /** Sends a message on the lobby socket, if it is open. */
    const sendLobby = (message: CustomTeamMessage): void => {
        if (teamSocket?.readyState === WebSocket.OPEN) teamSocket.send(JSON.stringify(message));
    };

    /** The party started a match. */
    const onPartyStarted = async(): Promise<void> => {
        lobbyStarting = false;

        // Still alive in the previous match: not pulled out of a fight. They are told,
        // and join when they press Play again (or Join in the lobby).
        if (Game.gameStarted && !Game.gameOver && !Game.leaving) {
            pendingPartyStart = Date.now();
            UIManager.showNotice(translate("party_started_notice"));
            updateLobbyControls();
            return;
        }

        // Dead, watching, on the end screen or on the menu: leave the old match and join
        pendingPartyStart = undefined;
        if (Game.gameStarted || Game.leaving) await Game.endGame();
        if (teamSocket === undefined || !joinedTeam) return; // left the party meanwhile

        // This player's own files are still arriving: the lobby stays open, its button shows
        // how far they are and Leave still works; the join follows when they are in
        if (!matchFilesReady()) {
            if (Game.connecting) return; // already waiting for them
            Game.connecting = true;
            showLobby();
            const outcome = waitForMatchFiles(ui.btnStartGame);
            updateLobbyControls();
            const result = await outcome;
            updateLobbyControls();
            if (result === "cancelled") return;
            Game.connecting = false;
            if (result === "failed" || teamSocket === undefined || !joinedTeam) return;
        }
        // stop(): the lobby may still be fading in (Started right after a rejoin's Join)
        createTeamMenu.stop(true, true).hide();
        await joinGame();
    };

    /** Shows how copying the invite link went. `automatic` is the copy made by Play with friends itself. */
    const showCopyResult = (copied: boolean, automatic: boolean): void => {
        if (inviteUrl === undefined) return; // the lobby did not open; its own message says why
        if (copied) {
            setLobbyStatus("party_link_copied");
            copyUrl
                .addClass("btn-success")
                .html(`<i class="fa-solid fa-check" id="copy-team-btn-icon"></i> ${translate("copied")}`);
            window.setTimeout(() => {
                copyUrl
                    .removeClass("btn-success")
                    .html(`<i class="fa-solid fa-clipboard" id="copy-team-btn-icon"></i> ${translate("copy")}`);
            }, 2000);
            return;
        }
        setLobbyStatus(automatic ? "party_copy_tap" : "party_copy_by_hand");
        if (!automatic) ui.createTeamUrl.trigger("select");
    };

    /** Why the lobby refused, asked again over plain HTTP: a WebSocket never sees the status. */
    const lobbyRefusalMessage = async(apiUrl: string, code: string | undefined, closeReason: string): Promise<TranslationKeys> => {
        let status: number | undefined;
        let body: string | undefined;
        try {
            const probe = await fetch(
                `${apiUrl}/team${code === undefined ? "" : `?teamID=${encodeURIComponent(code)}`}`,
                { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(5000) }
            );
            status = probe.status;
            // A 429 says in its text which limit was reached
            if (status === 429) body = await probe.text();
        } catch {
            // unreachable, or another origin without CORS on this route: the reason text is all there is
        }

        // Opening a new lobby: 404 means the server has no party lobbies
        if (code === undefined) {
            if (status === 404) return "party_err_off";
            if (status === 429) return lobbyRefusal(status, closeReason, body) === "wait" ? "party_err_wait" : "party_err_busy";
            return lobbyRefusal(undefined, closeReason) === "off" ? "party_err_off" : "party_err_open";
        }

        switch (lobbyRefusal(status, closeReason, body)) {
            case "full": return "party_err_full";
            case "gone": return "party_err_gone";
            case "locked": return "party_err_locked";
            case "off": return "party_err_off";
            case "busy": return "party_err_busy";
            case "wait": return "party_err_wait";
            default: return "party_err_join";
        }
    };

    const renderLobbyPlayers = (players: readonly CustomTeamPlayerInfo[], viewerIsLeader: boolean): void => {
        const list = ui.createTeamPlayers.empty();
        for (const { id, isLeader, name, skin, badge, nameColor, loaded, away } of players) {
            const card = $<HTMLDivElement>("<div class=\"create-team-player-container\"></div>").attr("data-id", id);

            if (isLeader) {
                card.append($("<i class=\"fa-solid fa-crown\" aria-hidden=\"true\"></i>"));
            } else if (viewerIsLeader) {
                card.append(
                    $<HTMLButtonElement>("<button type=\"button\" class=\"create-team-kick fa-solid fa-xmark\"></button>")
                        .attr("aria-label", translate("party_remove_player"))
                        .on("click", () => sendLobby({ type: CustomTeamMessages.KickPlayer, playerId: id }))
                );
            }

            // The skin markup is built from the client's own definitions, never from the server's text
            card.append(renderSkin(Skins.fromStringSafe(skin) ?? Skins.fromString(GameConstants.player.defaultSkin)));

            // Names come from other players: always text, never markup
            const nameLine = $("<div class=\"create-team-player-name-container\"></div>");
            const nameText = $("<span class=\"create-team-player-name\"></span>").text(name);
            if (typeof nameColor === "number") nameText.css("color", new Color(nameColor).toHex());
            nameLine.append(nameText);
            // A friend whose page is still loading, or gone for a moment (a reload)
            const state = away === true || loaded === false
                ? $("<div class=\"create-team-player-state\"></div>")
                    .text(translate(away === true ? "party_member_away" : "party_member_loading"))
                    // A small tag over the middle of the card, clear of the crown and the remove button
                    .css({
                        position: "absolute",
                        top: "45%",
                        left: "50%",
                        transform: "translate(-50%, -50%)",
                        padding: "1px 6px",
                        borderRadius: "4px",
                        background: "rgba(0, 0, 0, 0.65)",
                        fontSize: "12px",
                        whiteSpace: "nowrap",
                        pointerEvents: "none"
                    })
                : undefined;
            if (away === true) card.addClass("away").css("opacity", 0.75);
            else if (loaded === false) card.addClass("loading");

            const badgeDef = badge ? Badges.fromStringSafe(badge) : undefined;
            if (badgeDef) {
                nameLine.append(
                    $("<img class=\"create-team-player-badge\" draggable=\"false\" alt=\"\">")
                        .attr("src", `./img/game/${isEmoteBadge(badgeDef) ? "emotes" : "badges"}/${getBadgeIdString(badgeDef)}.svg`)
                );
            }
            card.append(nameLine);
            if (state !== undefined) card.append(state);
            list.append(card);
        }
    };

    /**
     * Opens the party lobby: a new one, or the one with `code`. The lobby appears at
     * once; the socket opens when the anonymous token is there (waiting at most 2 s).
     * `link` receives the invite link when the server has given the code, and is
     * rejected when the lobby does not open, so a copy never gets a wrong link.
     * `rejoin` marks a return to this tab's own lobby after a reload: the server does
     * not count it as an invite joined, and a lobby that is gone by then is left
     * quietly for the menu.
     */
    const openLobby = async(code: string | undefined, link?: Deferred<string>, rejoin = false): Promise<void> => {
        // The party opens in the region in use now (an invite's region when joining by its link)
        applyRegionChoice();
        const region = selectedRegion;
        reportSessionNow();
        if (teamSocket !== undefined || lobbyAttempts.opening || region === undefined) {
            link?.reject();
            return;
        }
        // A Play tap still waiting for its files: the party wins, that solo join is dropped
        cancelPendingJoin();
        if (!region.parties) {
            link?.reject();
            setAddressParty(undefined);
            backToMenu("party_err_off");
            return;
        }

        const attempt = lobbyAttempts.begin();
        joinedTeam = false;
        globalIsLeader = false;
        lobbyStarting = false;
        inviteUrl = undefined;
        pendingPartyStart = undefined;
        ui.createTeamUrl.val("");
        ui.createTeamPlayers.empty();
        ui.splashMsg.hide();
        setLobbyStatus("party_connecting");
        updateLobbyControls();
        showLobby();

        const token = await Identity.ready(2000);
        // Closed during the wait (and perhaps opened again since): this attempt is over
        if (!lobbyAttempts.finish(attempt) || teamSocket !== undefined) {
            link?.reject();
            return;
        }

        const params = new URLSearchParams();
        if (code !== undefined) params.set("teamID", code);
        if (code !== undefined && rejoin) params.set("rejoin", "1");
        params.set("name", GameConsole.getBuiltInCVar("cv_player_name"));
        params.set("skin", GameConsole.getBuiltInCVar("cv_loadout_skin"));
        if (token !== undefined) params.set("token", token);

        const badge = GameConsole.getBuiltInCVar("cv_loadout_badge");
        if (badge) params.set("badge", badge);

        const devPass = GameConsole.getBuiltInCVar("dv_password");
        if (devPass) params.set("password", devPass);

        const role = GameConsole.getBuiltInCVar("dv_role");
        if (role) params.set("role", role);

        const nameColor = GameConsole.getBuiltInCVar("dv_name_color");
        if (nameColor) {
            try {
                params.set("nameColor", new Color(nameColor).toNumber().toString());
            } catch (e) {
                GameConsole.setBuiltInCVar("dv_name_color", "");
                console.error(e);
            }
        }

        const socket = teamSocket = new WebSocket(`${region.apiUrl.replace(/^http/, "ws")}/team?${params.toString()}`);

        socket.onmessage = (message: MessageEvent<string>): void => {
            if (teamSocket !== socket) return;

            let data: CustomTeamMessage;
            try {
                data = JSON.parse(message.data) as CustomTeamMessage;
            } catch {
                return;
            }

            switch (data.type) {
                case CustomTeamMessages.Join: {
                    joinedTeam = true;
                    teamID = data.teamID;
                    globalIsLeader = data.isLeader;

                    // Invite links must open the web game. Inside a native shell the page's own
                    // origin is not a public address, so the configured web address wins.
                    inviteUrl = inviteLink(ClientConfig.webUrl || window.location.origin, region.id, data.teamID);
                    ui.createTeamUrl.val(inviteUrl);
                    setAddressParty(data.teamID);
                    // The lobby's region is where this player plays: the session is counted there
                    reportSessionNow(region);
                    setLobbyStatus(undefined);
                    updateLobbyControls();
                    link?.resolve(inviteUrl);
                    // Whether this page can play yet: a leader's Start waits for it if not
                    reportedLoaded = undefined;
                    reportLoaded();
                    break;
                }
                case CustomTeamMessages.Update: {
                    const { players, isLeader, waitMs } = data;
                    globalIsLeader = isLeader;
                    lobbyStarting = false;
                    renderLobbyPlayers(players, isLeader);
                    showLobbyWait(
                        typeof waitMs === "number" ? waitMs : undefined,
                        // A friend whose page is reloading is waited for too
                        players.filter(p => p.loaded === false || p.away === true).length
                    );
                    updateLobbyControls();
                    break;
                }
                case CustomTeamMessages.Started: {
                    partyKey = typeof data.key === "string" ? data.key : undefined;
                    showLobbyWait(undefined, 0);
                    void onPartyStarted();
                    break;
                }
                case CustomTeamMessages.NoGame: {
                    // Every game slot is busy. The lobby stays; the leader may start again.
                    lobbyStarting = false;
                    // A match being joined (a member's Join the match) is left to finish
                    if (!Game.gameStarted && !Game.connecting) {
                        Game.connecting = false;
                        resetPlayButtons();
                        showLobby();
                    }
                    setLobbyStatus(globalIsLeader ? "party_no_game" : "party_no_game_wait", true);
                    updateLobbyControls();
                    break;
                }
                // Settings: auto fill, lock and force start are not offered (force start is
                // the server's default, so the leader's Start starts). KeepAlive: nothing to do.
            }
        };

        socket.onclose = (e: CloseEvent): void => {
            // A newer lobby has replaced this one: leave its state alone
            if (teamSocket !== socket && teamSocket !== undefined) return;

            const closedByPlayer = teamSocket === undefined;
            const hadJoined = joinedTeam;

            teamSocket = undefined;
            teamID = undefined;
            joinedTeam = false;
            globalIsLeader = false;
            lobbyStarting = false;
            inviteUrl = undefined;
            pendingPartyStart = undefined;
            partyKey = undefined;
            reportedLoaded = undefined;
            showLobbyWait(undefined, 0);
            link?.reject();
            // A party join still waiting for its files is not wanted any more
            cancelPendingJoin();

            setAddressParty(undefined);
            createTeamMenu.fadeOut(250);
            // The menu is never left dimmed, even when this happens during a match
            dimMenu(false);
            resetPlayButtons();

            if (closedByPlayer) return;

            if (hadJoined) {
                ui.splashMsgText.html(translate(e.reason === "kicked" ? "msg_error_kicked_team" : "msg_lost_team_connection"));
                ui.splashMsg.show();
                return;
            }

            // Refused before it opened
            // The menu is usable meanwhile: by the answer the player may be joining a match
            void lobbyRefusalMessage(region.apiUrl, code, e.reason).then(message => {
                const outcome = refusalOutcome({
                    lobbyOpen: teamSocket !== undefined || lobbyAttempts.opening,
                    joining: Game.connecting,
                    inMatch: Game.gameStarted
                });
                // Back from a reload to a lobby that closed meanwhile: just the menu
                const quiet = rejoin && message === "party_err_gone";
                if (outcome === "menu") {
                    backToMenu(quiet ? undefined : message);
                } else if (outcome === "message" && !quiet) {
                    ui.splashMsgText.html(translate(message));
                    ui.splashMsg.show();
                }
            });
        };
    };

    /** Leaves the lobby (its close button). */
    const leaveLobby = (): void => {
        lobbyAttempts.cancel();
        const socket = teamSocket;
        teamSocket = undefined;
        if (socket !== undefined) {
            // Left on purpose: the lobby keeps no place for this page
            socket.close(LOBBY_LEAVE_CODE); // its close handler tidies up
            return;
        }
        // Still waiting for the token: nothing is open yet
        backToMenu();
    };

    /**
     * Play with friends, from the menu or the end screen. The copy is started here,
     * inside the tap, with the link still to come: that is what Safari requires.
     */
    const playWithFriends = (fromEndScreen: boolean): void => {
        // Already in a party: the link is known, copy it now
        if (teamSocket !== undefined && joinedTeam && inviteUrl !== undefined) {
            const url = inviteUrl;
            void copyText(url).then(copied => {
                if (fromEndScreen) UIManager.showGameOverNotice(translate(copied ? "party_link_copied" : "party_copy_from_lobby"));
                else showCopyResult(copied, false);
            });
            if (!fromEndScreen) showLobby();
            return;
        }

        if (teamSocket !== undefined || lobbyAttempts.opening || !selectedRegion?.parties) return;
        const now = Date.now();
        if (now - lastPlayButtonClickTime < 1500) return;
        lastPlayButtonClickTime = now;

        const link = deferred<string>();
        void copyText(link.promise).then(copied => showCopyResult(copied, true));

        void (async() => {
            if (fromEndScreen) await Game.endGame();
            await openLobby(undefined, link);
        })();
    };

    $<HTMLButtonElement>("#btn-play-friends").on("click", () => playWithFriends(false));
    $<HTMLButtonElement>("#btn-play-friends-end").on("click", () => playWithFriends(true));

    // Join Team (hidden, kept for anything that still clicks it): asks for a code or a link
    $<HTMLButtonElement>("#btn-join-team").on("click", () => {
        const now = Date.now();
        if (now - lastPlayButtonClickTime < 1500 || teamSocket || lobbyAttempts.opening || selectedRegion === undefined) return;
        lastPlayButtonClickTime = now;

        let code: string | undefined;
        while (code === undefined) {
            const typed = prompt(translate("msg_enter_team_code"));
            if (!typed) return;
            code = partyCodeFromText(typed);
            if (code === undefined) alert(translate("party_code_invalid"));
        }
        void openLobby(code);
    });

    // Create Team (hidden, kept for anything that still clicks it): a lobby without the copy
    $<HTMLButtonElement>("#btn-create-team").on("click", () => {
        const now = Date.now();
        if (now - lastPlayButtonClickTime < 1500) return;
        lastPlayButtonClickTime = now;
        void openLobby(undefined);
    });

    // Opening an invite link joins its lobby as soon as the region list is known (fetchServerData)
    let waitingForInviteRegion = false;
    joinPartyFromAddress = (): void => {
        const party = addressParty(window.location.hash, tabStore());
        if (party === undefined || party.code === teamID || waitingForInviteRegion) return;
        // A Play tap still waiting for its files gives way to the invite
        if (teamSocket === undefined && !lobbyAttempts.opening && !Game.gameStarted) cancelPendingJoin();
        // Once: not while a lobby is open or opening, and never out of a running match
        if (teamSocket !== undefined || lobbyAttempts.opening || Game.gameStarted || Game.connecting) return;
        // The party lives in the invite's region: wait for it to answer, and never look
        // for the code in another region
        waitingForInviteRegion = true;
        void inviteRegionReady().then(state => {
            waitingForInviteRegion = false;
            // The link and the tab's note of its region stay, so a reload tries the party's
            // region again; this page goes on with the player's own choice
            if (state === "down") {
                visitInviteRegion = undefined;
                applyRegionChoice();
                backToMenu("region_invite_unreachable");
                return;
            }
            if (teamSocket !== undefined || lobbyAttempts.opening || Game.gameStarted || Game.connecting) return;
            void openLobby(party.code, undefined, party.rejoin);
        });
    };

    ui.closeCreateTeam.on("click", leaveLobby);

    // TODO
    /* ui.cancelFindingGame.on("click", () => {
         game.disconnect();
     }); */

    copyUrl.on("click", () => {
        if (inviteUrl === undefined) return;
        void copyText(inviteUrl).then(copied => showCopyResult(copied, false));
    });

    shareUrl.on("click", () => {
        if (inviteUrl === undefined) return;
        if (inShell()) {
            // the app shares only addresses of the game origin it loaded
            post({ type: "share", url: shellShareAddress(inviteUrl, window.location.origin), text: Brand.name });
            return;
        }
        if (typeof navigator.share !== "function") return;
        navigator.share({ title: Brand.name, url: inviteUrl }).catch(() => { /* closed by the player, or not allowed */ });
    });

    ui.btnStartGame.on("click", () => {
        if (teamSocket === undefined || !joinedTeam) return;

        // A member whose party started while they were still playing joins that match
        if (!globalIsLeader) {
            if (pendingPartyStart === undefined) return;
            pendingPartyStart = undefined;
            createTeamMenu.hide();
            void joinGame();
            return;
        }

        if (lobbyStarting) return;
        lobbyStarting = true;
        setLobbyStatus(undefined);
        updateLobbyControls();
        // The leader's own files still arriving: the party's match accepts players only for
        // a short while after it starts, so the start waits until the leader can join it
        if (!matchFilesReady()) {
            void waitForMatchFiles(ui.btnStartGame).then(outcome => {
                if (outcome !== "ready" || teamSocket === undefined || !joinedTeam || !globalIsLeader) {
                    lobbyStarting = false;
                    updateLobbyControls();
                    return;
                }
                updateLobbyControls();
                sendLobby({ type: CustomTeamMessages.Start });
            });
            updateLobbyControls();
            return;
        }
        sendLobby({ type: CustomTeamMessages.Start });
    });

    const nameColor = params.get("nameColor");
    if (nameColor) {
        GameConsole.setBuiltInCVar("dv_name_color", nameColor);
    }

    const lobbyClearing = params.get("lobbyClearing");
    if (lobbyClearing) {
        GameConsole.setBuiltInCVar("dv_lobby_clearing", lobbyClearing === "true");
    }

    // Developer parameters are stored, then taken out of the address (without a reload,
    // so an invite fragment in the same address still works)
    const devPassword = params.get("password");
    if (devPassword) {
        GameConsole.setBuiltInCVar("dv_password", devPassword);
    }

    const roleParam = params.get("role");
    if (roleParam) {
        GameConsole.setBuiltInCVar("dv_role", roleParam);
    }

    if (devPassword || roleParam) {
        try {
            const url = new URL(window.location.href);
            url.searchParams.delete("password");
            url.searchParams.delete("role");
            history.replaceState(history.state, "", url.href);
        } catch (e) {
            console.warn("Could not update the address. Details:", e);
        }
    }

    const usernameField = $<HTMLInputElement>("#username-input");

    const toggleRotateMessage = (): JQuery =>
        $("#splash-rotate-message").toggle(
            window.innerWidth < window.innerHeight
        );
    toggleRotateMessage();
    $(window).on("resize", toggleRotateMessage);

    const gameMenu = ui.gameMenu;
    const settingsMenu = $("#settings-menu");

    usernameField.val(GameConsole.getBuiltInCVar("cv_player_name"));

    usernameField.on("input", function() {
        // Replace fancy quotes & dashes, so they don't get stripped out

        GameConsole.setBuiltInCVar(
            "cv_player_name",
            this.value = this.value
                .replace(/[\u201c\u201d\u201f]/g, '"')
                //         |  “  |  ”  |  ‟  |

                .replace(/[\u2018\u2019\u201b]/g, "'")
                //         |  ‘  |  ’  |  ‛  |

                .replace(/[\u2013\u2014]/g, "-")
                //         |  –  |  —  |

                // Strip out non-ASCII chars and
                // the C0/C1 control characters
                .replace(/[^\x20-\x7E]/g, "")
        );
    });

    const rulesBtn = $<HTMLButtonElement>("#btn-rules");

    // The rules button is not highlighted for new players: Play is the one bright button

    // Event listener for rules button
    rulesBtn.on("click", () => {
        GameConsole.setBuiltInCVar("cv_rules_acknowledged", true);
        // inside the app in the system browser, so the game stays where it is
        openOutside("/rules/");
    });

    $("#btn-quit-game, #btn-spectate-menu, #btn-menu").on("click", () => {
        void Game.endGame();
    });

    $("#btn-play-again, #btn-spectate-replay").on("click", async() => {
        await Game.endGame();

        if (teamSocket === undefined || !joinedTeam) {
            await joinGame();
            return;
        }

        // In a party: the leader starts the next match for everyone; a member whose
        // party already started one joins it; any other member waits in the lobby
        if (pendingPartyStart !== undefined && !globalIsLeader) {
            pendingPartyStart = undefined;
            createTeamMenu.hide();
            await joinGame();
        } else if (globalIsLeader && !lobbyStarting) {
            lobbyStarting = true;
            updateLobbyControls();
            sendLobby({ type: CustomTeamMessages.Start });
        }
    });

    const sendSpectatePacket = (action: Exclude<SpectateActions, SpectateActions.SpectateSpecific>): void => {
        Game.sendPacket(
            SpectatePacket.create({
                spectateAction: action
            })
        );
    };

    ui.btnSpectate.on("click", () => {
        sendSpectatePacket(SpectateActions.BeginSpectating);
        Game.spectating = true;
        MapManager.indicator.setFrame("player_indicator");
    });

    ui.spectatePrevious.on("click", () => {
        sendSpectatePacket(SpectateActions.SpectatePrevious);
    });

    ui.spectateKillLeader.on("click", () => {
        sendSpectatePacket(SpectateActions.SpectateKillLeader);
    });

    ui.btnReport.on("click", () => {
        sendSpectatePacket(SpectateActions.Report);
    });
    ui.spectateNext.on("click", () => {
        sendSpectatePacket(SpectateActions.SpectateNext);
    });

    $<HTMLButtonElement>("#btn-resume-game").on("click", () => gameMenu.fadeOut(250));
    const fullscreenButton = $<HTMLButtonElement>("#btn-fullscreen");
    if (canRequestFullscreen()) {
        fullscreenButton.on("click", () => {
            requestFullscreen();
            ui.gameMenu.hide();
        });
    } else {
        // No way to go fullscreen here (any iPhone, an app's web view): no dead button, no gap
        fullscreenButton.closest(".modal-item").remove();
    }

    body.on("keydown", (e: JQuery.KeyDownEvent) => {
        if (e.key === "Escape") {
            if (ui.canvas.hasClass("active") && !GameConsole.isOpen) {
                gameMenu.fadeToggle(250);
                settingsMenu.fadeOut(250);
            }
            GameConsole.isOpen = false;
        }
    });

    $<HTMLButtonElement>("#btn-settings").on("click", () => {
        $(".dialog").not(touchSheets ? settingsMenu : []).fadeOut(250);
        openDialog(settingsMenu);
        settingsMenu.removeClass("in-game");
    });

    $<HTMLButtonElement>("#btn-settings-game").on("click", () => {
        gameMenu.fadeOut(250);
        openDialog(settingsMenu);
        settingsMenu.addClass("in-game");
    });

    $<HTMLButtonElement>("#close-settings").on("click", () => closeDialog(settingsMenu));

    const customizeMenu = $<HTMLButtonElement>("#customize-menu");
    $<HTMLButtonElement>("#btn-customize").on("click", () => {
        $(".dialog").not(touchSheets ? customizeMenu : []).hide();
        openDialog(customizeMenu);
    });
    $<HTMLButtonElement>("#close-customize").on("click", () => closeDialog(customizeMenu));

    $<HTMLButtonElement>("#close-report").on("click", () => ui.reportingModal.fadeOut(250));

    const creditsModal = $("#credits-modal");

    $("#credits-link").on("click", e => {
        e.preventDefault();
        if (creditsModal.is(":visible")) return;
        $(".dialog").fadeOut(250);
        creditsModal.fadeToggle(250);
    });

    $("#close-credits").on("click", () => creditsModal.fadeOut(250));

    const role = GameConsole.getBuiltInCVar("dv_role");

    // Load skins
    if (!Skins.definitions.some(s => s.idString === GameConsole.getBuiltInCVar("cv_loadout_skin"))) {
        GameConsole.setBuiltInCVar("cv_loadout_skin", defaultClientCVars.cv_loadout_skin as string);
    }

    const base = $<HTMLDivElement>("#skin-base");
    const fists = $<HTMLDivElement>("#skin-left-fist, #skin-right-fist");

    const updateSplashCustomize = (skinID: string): void => {
        const skinDef = Skins.fromString(skinID);
        const baseImage = `url('./img/game/skins/${skinDef.baseImage ?? `${skinDef.idString}_base`}.svg')`;
        const fistImage = `url('./img/game/skins/${skinDef.fistImage ?? `${skinDef.idString}_fist`}.svg')`;

        const hasBaseTint = skinDef.baseTint !== undefined;
        base.css({
            "background-image": baseImage,
            "mask-image": hasBaseTint ? baseImage : "unset",
            "background-color": hasBaseTint ? new Color(skinDef.baseTint).toHex() : "unset"
        });

        const hasFistTint = skinDef.fistTint !== undefined;
        fists.css({
            "background-image": fistImage,
            "background-color": hasFistTint ? new Color(skinDef.fistTint).toHex() : "unset",
            "mask-image": hasFistTint ? fistImage : "unset"
        });
    };

    const currentSkin = GameConsole.getBuiltInCVar("cv_loadout_skin");
    updateSplashCustomize(currentSkin);
    const skinList = $<HTMLDivElement>("#skins-list");

    const skinUiCache: Record<ReferenceTo<SkinDefinition>, JQuery<HTMLDivElement>> = {};

    function selectSkin(idString: ReferenceTo<SkinDefinition>): void {
        skinUiCache[idString].addClass("selected")
            .siblings()
            .removeClass("selected");

        updateSplashCustomize(idString);
    }

    function renderSkin(skin: ReifiableDef<SkinDefinition>): string {
        const skinDef = Skins.reify(skin);
        const baseImage = `url('./img/game/skins/${skinDef.baseImage ?? `${skinDef.idString}_base`}.svg')`;
        const fistImage = `url('./img/game/skins/${skinDef.fistImage ?? `${skinDef.idString}_fist`}.svg')`;

        const getTint = (mask: string, tint?: number): string =>
            tint !== undefined
                ? `;mask-image:${mask};background-color:${new Color(tint).toHex()};background-blend-mode:multiply`
                : "";

        const baseColor = getTint(baseImage, skinDef.baseTint);
        const fistColor = getTint(fistImage, skinDef.fistTint);

        return `
        <div class="skin">
            <div class="skin-base" style="background-image:${baseImage};${baseColor}"></div>
            <div class="skin-left-fist" style="background-image:${fistImage};${fistColor}"></div>
            <div class="skin-right-fist" style="background-image:${fistImage};${fistColor}"></div>
        </div>
        `;
    }

    for (const skin of Skins) {
        const { idString, hideFromLoadout, rolesRequired } = skin;
        if (hideFromLoadout || !(rolesRequired ?? [role]).includes(role)) continue;

        const skinItem = skinUiCache[idString] = $<HTMLDivElement>(
            `<div id="skin-${idString}" class="skins-list-item-container${idString === currentSkin ? " selected" : ""}">
                ${renderSkin(skin)}
                <span class="skin-name">${translate(idString as TranslationKeys)}</span>
            </div>`
        );

        skinItem.on("click", () => {
            GameConsole.setBuiltInCVar("cv_loadout_skin", idString);
            selectSkin(idString);
        });

        skinList.append(skinItem);
    }

    GameConsole.variables.addChangeListener("cv_loadout_skin", val => selectSkin(val));

    // Load emotes
    function handleEmote(slot: "win" | "death"): void { // eipi can you improve this so that it uses `emoteSlots` items with index >3
        const emote = $(`#emote-wheel-bottom .emote-${slot} .fa-xmark`);
        const cvar = `cv_loadout_${slot}_emote` as const;
        const emoteSlot = $(`#emote-wheel-container .emote-${slot}`);

        emote.on("click", () => {
            GameConsole.setBuiltInCVar(cvar, "");
            emoteSlot.css("background-image", "none");
            emote.hide();
        });

        if (GameConsole.getBuiltInCVar(`cv_loadout_${slot}_emote`) === "") emote.hide();
    }

    handleEmote("win");
    handleEmote("death");

    let selectedEmoteSlot: typeof EMOTE_SLOTS[number] | undefined;
    const emoteList = $<HTMLDivElement>("#emotes-list");

    const emoteWheelUiCache: Partial<Record<typeof EMOTE_SLOTS[number], JQuery<HTMLDivElement>>> = {};

    function updateEmotesList(): void {
        emoteList.empty();

        const emotes = Array.from(Emotes)
            .filter(({ hideInLoadout }) => !hideInLoadout)
            .sort((a, b) => a.category - b.category);

        let lastCategory: EmoteCategory | undefined;

        for (const emote of emotes) {
            if (emote.category !== lastCategory) {
                emoteList.append($<HTMLDivElement>(
                    `<div class="emote-list-header">${translate(`emotes_category_${EmoteCategory[emote.category]}` as TranslationKeys)}</div>`
                ));
                lastCategory = emote.category;
            }

            const idString = emote.idString;
            const emoteItem = $<HTMLDivElement>(
                `<div id="emote-${idString}" class="emotes-list-item-container">
                    <div class="emotes-list-item" style="background-image: url(./img/game/emotes/${idString}.svg)"></div>
                    <span class="emote-name">${translate(`emote_${idString}` as TranslationKeys)}</span>
                </div>`
            );

            emoteItem.on("click", () => {
                if (selectedEmoteSlot === undefined) return;

                const cvarName = selectedEmoteSlot;
                (
                    emoteWheelUiCache[cvarName] ??= $((`#emote-wheel-bottom .emote-${cvarName} .fa-xmark` as const))
                ).show();

                GameConsole.setBuiltInCVar(`cv_loadout_${cvarName}_emote`, emote.idString);

                emoteItem.addClass("selected")
                    .siblings()
                    .removeClass("selected");

                (
                    emoteWheelUiCache[cvarName] ??= $(`#emote-wheel-container .emote-${cvarName}`)
                ).css(
                    "background-image",
                    `url("./img/game/emotes/${emote.idString}.svg")`
                );
            });

            emoteList.append(emoteItem);
        }
    }

    updateEmotesList();

    const emoteListItemContainer = $<HTMLDivElement>(".emotes-list-item-container");

    function changeEmoteSlotImage(slot: typeof EMOTE_SLOTS[number], emote: ReferenceTo<EmoteDefinition>): JQuery<HTMLDivElement> {
        return (
            emoteWheelUiCache[slot] ??= $(`#emote-wheel-container .emote-${slot}`)
        ).css("background-image", emote ? `url("./img/game/emotes/${emote}.svg")` : "none");
    }

    for (const slot of EMOTE_SLOTS) {
        const cvar = `cv_loadout_${slot}_emote` as const;
        const emote = GameConsole.getBuiltInCVar(cvar);

        GameConsole.variables.addChangeListener(
            cvar,
            val => changeEmoteSlotImage(slot, val)
        );

        changeEmoteSlotImage(slot, emote)
            .on("click", () => {
                if (selectedEmoteSlot === slot) return;

                if (selectedEmoteSlot !== undefined) {
                    (
                        emoteWheelUiCache[selectedEmoteSlot] ??= $(`#emote-wheel-container .emote-${selectedEmoteSlot}`)
                    ).removeClass("selected");
                }

                selectedEmoteSlot = slot;

                updateEmotesList();

                (
                    emoteWheelUiCache[slot] ??= $(`#emote-wheel-container .emote-${slot}`)
                ).addClass("selected");

                emoteListItemContainer
                    .removeClass("selected")
                    .css("cursor", "pointer");

                $(`#emote-${GameConsole.getBuiltInCVar(cvar) || "none"}`).addClass("selected");
            });

        (
            emoteWheelUiCache[slot] ??= $(`#emote-wheel-container .emote-${slot}`)
        ).children(".fa-trash")
            .on("click", () => {
                GameConsole.setBuiltInCVar(cvar, "");
                (
                    emoteWheelUiCache[slot] ??= $(`#emote-wheel-container .emote-${slot}`)
                ).css("background-image", "none");
            });
    }

    const crosshairImage = $<HTMLDivElement>("#crosshair-image");
    const crosshairControls = $<HTMLDivElement>("#crosshair-controls");
    const crosshairTargets = $<HTMLDivElement>("#crosshair-preview, #game");

    // Load crosshairs
    function loadCrosshair(): void {
        const size = 20 * GameConsole.getBuiltInCVar("cv_crosshair_size");
        const crosshair = getCrosshair(
            GameConsole.getBuiltInCVar("cv_loadout_crosshair"),
            GameConsole.getBuiltInCVar("cv_crosshair_color"),
            size,
            GameConsole.getBuiltInCVar("cv_crosshair_stroke_color"),
            GameConsole.getBuiltInCVar("cv_crosshair_stroke_size")
        );
        const cursor = crosshair === "crosshair" ? crosshair : `url("${crosshair}") ${size / 2} ${size / 2}, crosshair`;

        crosshairImage.css({
            backgroundImage: `url("${crosshair}")`,
            width: size,
            height: size
        });

        crosshairControls.toggleClass("disabled", !Crosshairs[GameConsole.getBuiltInCVar("cv_loadout_crosshair")]);
        crosshairTargets.css({ cursor });
    }

    loadCrosshair();

    const crosshairCache: JQuery<HTMLDivElement>[] = [];

    GameConsole.variables.addChangeListener(
        "cv_loadout_crosshair",
        value => {
            (crosshairCache[value] ??= $(`#crosshair-${value}`))
                .addClass("selected")
                .siblings()
                .removeClass("selected");

            loadCrosshair();
        }
    );

    const crosshairSize = GameConsole.getBuiltInCVar("cv_crosshair_size");
    const currentCrosshair = GameConsole.getBuiltInCVar("cv_loadout_crosshair");

    $<HTMLDivElement>("#crosshairs-list").append(
        Crosshairs.map((_, crosshairIndex) => {
            const listItem = $<HTMLDivElement>("<div class=\"crosshairs-list-item\"></div>");
            const crosshairItem = $<HTMLDivElement>(
                `<div id="crosshair-${crosshairIndex}" class="crosshairs-list-item-container${currentCrosshair === crosshairIndex ? " selected" : ""}"></div>`
            );

            crosshairItem.append(listItem);

            listItem.css({
                "backgroundImage": `url("${getCrosshair(
                    crosshairIndex,
                    "#fff",
                    crosshairSize,
                    "#0",
                    0
                )}")`,
                "background-size": "contain",
                "background-repeat": "no-repeat"
            });

            crosshairItem.on("click", () => {
                GameConsole.setBuiltInCVar("cv_loadout_crosshair", crosshairIndex);
                loadCrosshair();
                crosshairItem.addClass("selected")
                    .siblings()
                    .removeClass("selected");
            });

            return crosshairItem;
        })
    );

    // Load special tab
    if (GameConsole.getBuiltInCVar("dv_role") !== "") {
        $("#tab-special").show();

        $<HTMLInputElement>("#role-name")
            .val(GameConsole.getBuiltInCVar("dv_role"))
            .on("input", e => {
                GameConsole.setBuiltInCVar("dv_role", e.target.value);
            });

        $<HTMLInputElement>("#role-password").on("input", e => {
            GameConsole.setBuiltInCVar("dv_password", e.target.value);
        });

        addCheckboxListener("#toggle-lobbyclearing", "dv_lobby_clearing");

        if (GameConsole.getBuiltInCVar("dv_name_color") === "") GameConsole.setBuiltInCVar("dv_name_color", "#FFFFFF");

        $<HTMLInputElement>("#namecolor-color-picker")
            .val(GameConsole.getBuiltInCVar("dv_name_color"))
            .on("input", e => {
                GameConsole.setBuiltInCVar("dv_name_color", e.target.value);
            });

        $<HTMLInputElement>("#weapon-preset")
            .val(GameConsole.getBuiltInCVar("dv_weapon_preset"))
            .on("input", e => {
                GameConsole.setBuiltInCVar("dv_weapon_preset", e.target.value);
            });
    }

    // Load badges
    const allowedBadges = Badges.definitions.filter(({ roles }) => !roles?.length || roles.includes(role));

    if (allowedBadges.length > 0) {
        $("#tab-badges").show();

        const noBadgeItem = $<HTMLDivElement>(
            html`<div id="badge-" class="badges-list-item-container">\
                <div class="badges-list-item"> </div>\
                <span class="badge-name">${translate("none")}</span>\
            </div>`
        );

        noBadgeItem.on("click", () => {
            GameConsole.setBuiltInCVar("cv_loadout_badge", "");
            noBadgeItem.addClass("selected").siblings().removeClass("selected");
        });

        const activeBadge = GameConsole.getBuiltInCVar("cv_loadout_badge");

        const badgeUiCache: Record<ReferenceTo<BadgeDefinition>, JQuery<HTMLDivElement>> = { "": noBadgeItem };

        function selectBadge(idString: ReferenceTo<BadgeDefinition>): void {
            badgeUiCache[idString].addClass("selected")
                .siblings()
                .removeClass("selected");
        }

        $("#badges-list").append(
            noBadgeItem,
            ...allowedBadges.map(({ idString }) => {
                const badgeItem = badgeUiCache[idString] = $<HTMLDivElement>(
                    `<div id="badge-${idString}" class="badges-list-item-container${idString === activeBadge ? " selected" : ""}">\
                        <div class="badges-list-item">\
                            <div style="background-image: url('./img/game/${isEmoteBadge(idString) ? "emotes" : "badges"}/${getBadgeIdString(idString)}.svg')"></div>\
                        </div>\
                        <span class="badge-name">${translate(idString as TranslationKeys)}</span>\
                    </div>`
                );

                badgeItem.on("click", () => {
                    GameConsole.setBuiltInCVar("cv_loadout_badge", idString);
                    selectBadge(idString);
                });

                return badgeItem;
            })
        );

        GameConsole.variables.addChangeListener(
            "cv_loadout_badge",
            selectBadge
        );
    }

    function addSliderListener(
        elementId: string,
        settingName: keyof CVarTypeMapping,
        callback?: (value: number) => void
    ): void {
        const element = $<HTMLInputElement>(elementId)[0] as HTMLInputElement | undefined;
        if (!element) {
            console.error("Invalid element id");
            return;
        }

        let ignore = false;

        element.addEventListener("input", () => {
            if (ignore) return;

            const value = +element.value;
            ignore = true;
            GameConsole.setBuiltInCVar(settingName, value);
            ignore = false;
            callback?.(value);
        });

        GameConsole.variables.addChangeListener(settingName, newValue => {
            if (ignore) return;

            const casted = +newValue;

            callback?.(casted);

            ignore = true;
            element.value = `${casted}`;
            element.dispatchEvent(new InputEvent("input"));
            ignore = false;
        });

        const value = GameConsole.getBuiltInCVar(settingName) as number;
        callback?.(value);
        element.value = value.toString();
    }

    function addCheckboxListener(
        elementId: string,
        settingName: keyof CVarTypeMapping,
        callback?: (value: boolean) => void
    ): void {
        const element = $<HTMLInputElement>(elementId)[0] as HTMLInputElement | undefined;
        if (!element) {
            console.error("Invalid element id");
            return;
        }

        element.addEventListener("input", () => {
            const value = element.checked;
            GameConsole.setBuiltInCVar(settingName, value);
            callback?.(value);
        });

        GameConsole.variables.addChangeListener(settingName, newValue => {
            const casted = !!newValue;

            callback?.(casted);
            element.checked = casted;
        });

        element.checked = GameConsole.getBuiltInCVar(settingName) as boolean;
    }

    addSliderListener(
        "#slider-crosshair-size",
        "cv_crosshair_size",
        loadCrosshair
    );
    addSliderListener(
        "#slider-crosshair-stroke-size",
        "cv_crosshair_stroke_size",
        loadCrosshair
    );

    const toggleClass = (elem: JQuery, className: string, bool: boolean): void => {
        if (bool) {
            elem.addClass(className);
        } else elem.removeClass(className);
    };

    const crosshairColor = $<HTMLInputElement>("#crosshair-color-picker");

    crosshairColor.on("input", function() {
        GameConsole.setBuiltInCVar("cv_crosshair_color", this.value);
        loadCrosshair();
    });

    GameConsole.variables.addChangeListener(
        "cv_crosshair_color",
        value => {
            crosshairColor.val(value);
        }
    );

    const crosshairStrokeColor = $<HTMLInputElement>("#crosshair-stroke-picker");

    crosshairStrokeColor.on("input", function() {
        GameConsole.setBuiltInCVar("cv_crosshair_stroke_color", this.value);
        loadCrosshair();
    });

    GameConsole.variables.addChangeListener(
        "cv_crosshair_stroke_color",
        value => {
            crosshairStrokeColor.val(value);
        }
    );

    // Disable context menu
    ui.game.on("contextmenu", e => { e.preventDefault(); });

    // Scope looping toggle
    addCheckboxListener(
        "#toggle-scope-looping",
        "cv_loop_scope_selection"
    );

    // Toggle auto pickup
    addCheckboxListener(
        "#toggle-autopickup",
        "cv_autopickup"
    );
    $("#toggle-autopickup").parent().parent().toggle(InputManager.isMobile);

    // Autopickup a dual gun
    addCheckboxListener(
        "#toggle-autopickup-dual-guns",
        "cv_autopickup_dual_guns"
    );
    $("#toggle-autopickup-dual-guns").parent().parent().toggle(InputManager.isMobile);

    // Anonymous player names toggle
    addCheckboxListener(
        "#toggle-anonymous-player",
        "cv_anonymize_player_names"
    );

    addCheckboxListener("#toggle-hide-emote", "cv_hide_emotes");

    // Music volume
    addSliderListener(
        "#slider-music-volume",
        "cv_music_volume",
        value => {
            if (!Game.music) return;
            Game.music.volume = value;
        }
    );

    // SFX volume
    addSliderListener(
        "#slider-sfx-volume",
        "cv_sfx_volume",
        value => {
            SoundManager.sfxVolume = value;
        }
    );

    // Ambience volume
    addSliderListener(
        "#slider-ambience-volume",
        "cv_ambience_volume",
        value => {
            SoundManager.ambienceVolume = value;
        }
    );

    // Master volume
    addSliderListener(
        "#slider-master-volume",
        "cv_master_volume",
        value => {
            sound.volumeAll = value;
        }
    );

    // Old menu music
    addCheckboxListener("#toggle-old-music", "cv_use_old_menu_music");

    // Camera shake
    addCheckboxListener("#toggle-camera-shake", "cv_camera_shake_fx");

    // Coordinate toggles
    const debugReadout = ui.debugPos;

    // toggleClass is sadly deprecated.
    toggleClass(debugReadout, "hidden-prop", !GameConsole.getBuiltInCVar("pf_show_pos"));

    addCheckboxListener(
        "#toggle-pos",
        "pf_show_pos",
        value => toggleClass(debugReadout, "hidden-prop", !value)
    );

    addCheckboxListener(
        "#toggle-ping",
        "pf_show_ping"
    );

    addCheckboxListener(
        "#toggle-fps",
        "pf_show_fps"
    );

    addCheckboxListener(
        "#toggle-inout",
        "pf_show_inout"
    );

    // lmao one day, we'll have dropdown menus

    // Text killfeed toggle
    {
        const element = $<HTMLInputElement>("#toggle-text-kill-feed")[0];

        element.addEventListener("input", () => {
            GameConsole.setBuiltInCVar("cv_killfeed_style", element.checked ? "text" : "icon");
        });

        GameConsole.variables.addChangeListener("cv_killfeed_style", value => {
            element.checked = value === "text";
            UIManager.updateWeaponSlots();
        });

        element.checked = GameConsole.getBuiltInCVar("cv_killfeed_style") === "text";
    }

    // Weapon slot style toggle
    {
        const element = $<HTMLInputElement>("#toggle-colored-slots")[0];

        element.addEventListener("input", () => {
            GameConsole.setBuiltInCVar("cv_weapon_slot_style", element.checked ? "colored" : "simple");
            UIManager.updateWeaponSlots();
        });

        GameConsole.variables.addChangeListener("cv_weapon_slot_style", value => {
            element.checked = value === "colored";
            UIManager.updateWeaponSlots();
        });

        element.checked = GameConsole.getBuiltInCVar("cv_weapon_slot_style") === "colored";
    }

    addCheckboxListener(
        "#toggle-weapon-comparison",
        "cv_weapon_compare"
    );
    addCheckboxListener(
        "#toggle-weapon-comparison-condensed",
        "cv_weapon_compare_condensed"
    );

    // Show a warning if hardware acceleration is not available/supported
    if (!isWebGLSupported(true)) {
        $("#splash-hw-acceleration-warning").show();
    }

    // render mode select menu
    const renderSelect = $<HTMLSelectElement>("#render-mode-select")[0];
    renderSelect.addEventListener("input", () => {
        GameConsole.setBuiltInCVar("cv_renderer", renderSelect.value as "webgl1" | "webgl2" | "webgpu");
    });
    renderSelect.value = GameConsole.getBuiltInCVar("cv_renderer");

    void (async() => {
        $("#webgpu-option").toggle(await isWebGPUSupported());
    })();

    // render resolution select menu
    const renderResSelect = $<HTMLSelectElement>("#render-res-select")[0];
    renderResSelect.addEventListener("input", () => {
        GameConsole.setBuiltInCVar("cv_renderer_res", renderResSelect.value as "auto" | "0.5" | "1" | "2" | "3");
    });
    renderResSelect.value = GameConsole.getBuiltInCVar("cv_renderer_res");

    const recordSelect = $<HTMLSelectElement>("#record-res-select")[0];
    recordSelect.addEventListener("input", () => {
        GameConsole.setBuiltInCVar("cv_record_res", recordSelect.value as "480p" | "720p" | "1080p" | "maximum");
    });
    recordSelect.value = GameConsole.getBuiltInCVar("cv_record_res");

    // High resolution toggle
    $("#toggle-high-res").parent().parent().toggle(!InputManager.isMobile);
    addCheckboxListener("#toggle-high-res", "cv_high_res_textures");
    addCheckboxListener("#toggle-alt-texture-loading", "cv_alt_texture_loading");
    const coolerGraphicsSubToggles = [
        { selector: "#toggle-cooler-explosions", cvar: "cv_explosion_shockwaves" },
        { selector: "#toggle-cooler-bullet-trails", cvar: "cv_bullet_trail_bloom" },
        { selector: "#toggle-cooler-blood", cvar: "cv_blood_splatter" },
        { selector: "#toggle-cooler-weapon-gas", cvar: "cv_cooler_weapon_gas" }
    ] as const;

    const coolerGraphicsCache = new Map<(typeof coolerGraphicsSubToggles)[number]["cvar"], boolean>();

    const syncCoolerGraphicsCheckboxes = (): void => {
        const masterEnabled = GameConsole.getBuiltInCVar("cv_cooler_graphics") as boolean;

        for (const { selector, cvar } of coolerGraphicsSubToggles) {
            const checkbox = $<HTMLInputElement>(selector)[0];
            if (!checkbox) continue;

            checkbox.disabled = !masterEnabled;
            checkbox.closest(".modal-item")?.classList.toggle("disabled", !masterEnabled);
            checkbox.checked = masterEnabled ? GameConsole.getBuiltInCVar(cvar) as boolean : false;
        }
    };

    const cacheCoolerSubSettings = (): void => {
        coolerGraphicsCache.clear();

        for (const { cvar } of coolerGraphicsSubToggles) {
            const current = GameConsole.getBuiltInCVar(cvar) as boolean;

            coolerGraphicsCache.set(cvar, current);
            if (current) {
                GameConsole.setBuiltInCVar(cvar, false);
            }
        }
    };

    const restoreCoolerSubSettings = (): void => {
        for (const { cvar } of coolerGraphicsSubToggles) {
            const cached = coolerGraphicsCache.get(cvar);
            if (cached !== undefined) {
                GameConsole.setBuiltInCVar(cvar, cached);
            }
        }

        coolerGraphicsCache.clear();
    };

    const clearBloodEffects = (): void => {
        for (const player of Game.objects.getCategory(ObjectCategory.Player)) {
            const { images: { blood: { children } }, bloodDecals } = player;

            for (const child of children) {
                child.destroy();
            }

            children.length = 0;

            for (const decal of bloodDecals) {
                decal.kill();
            }
        }
    };

    addCheckboxListener("#toggle-cooler-graphics", "cv_cooler_graphics", syncCoolerGraphicsCheckboxes);

    for (const toggle of coolerGraphicsSubToggles) {
        addCheckboxListener(toggle.selector, toggle.cvar, syncCoolerGraphicsCheckboxes);
    }

    if (!GameConsole.getBuiltInCVar("cv_cooler_graphics")) {
        cacheCoolerSubSettings();
    }

    syncCoolerGraphicsCheckboxes();

    GameConsole.variables.addChangeListener(
        "cv_cooler_graphics",
        (newVal, oldVal) => {
            if (newVal === oldVal) return;

            if (!newVal) {
                cacheCoolerSubSettings();
                clearBloodEffects();
            } else {
                restoreCoolerSubSettings();
            }

            syncCoolerGraphicsCheckboxes();
        }
    );

    GameConsole.variables.addChangeListener(
        "cv_blood_splatter",
        (newVal, oldVal) => {
            if (newVal !== oldVal && !newVal) {
                clearBloodEffects();
            }
        }
    );
    addCheckboxListener("#toggle-ambient-particles", "cv_ambient_particles");

    const { gameUi } = UIManager.ui;

    GameConsole.variables.addChangeListener(
        "cv_draw_hud",
        newVal => {
            gameUi.toggle(newVal);
            MapManager.visible = !GameConsole.getBuiltInCVar("cv_minimap_minimized") && newVal;
        }
    );
    addCheckboxListener("#toggle-draw-hud", "cv_draw_hud");

    // Anti-aliasing toggle
    addCheckboxListener("#toggle-antialias", "cv_antialias");

    // Movement smoothing toggle
    addCheckboxListener("#toggle-movement-smoothing", "cv_movement_smoothing");

    // Responsive rotation toggle
    addCheckboxListener("#toggle-responsive-rotation", "cv_responsive_rotation");

    // Mobile controls stuff
    addCheckboxListener("#toggle-mobile-controls", "mb_controls_enabled");
    addSliderListener("#slider-joystick-size", "mb_joystick_size");
    addSliderListener("#slider-joystick-transparency", "mb_joystick_transparency");
    addSliderListener("#slider-fire-distance", "mb_fire_distance");
    // each of these applies at once: the sticks and the phone HUD listen to their settings
    addSliderListener("#slider-hud-size", "mb_hud_size", value => TouchHud.setOptions({ hudSize: value }));

    // Picture quality with touch controls: applies at once (see Game's touch resolution)
    const renderQualitySelect = $<HTMLSelectElement>("#render-quality-select")[0];
    renderQualitySelect.addEventListener("input", () => {
        GameConsole.setBuiltInCVar("mb_render_quality", renderQualitySelect.value as "auto" | "sharp" | "balanced" | "fast");
    });
    renderQualitySelect.value = GameConsole.getBuiltInCVar("mb_render_quality");
    const joystickInfo = $("#mb-joystick-info");
    const updateJoystickInfo = (swap: boolean): void => {
        joystickInfo.text(translate(swap ? "settings_swapped_sides_info" : "settings_normal_sides_info"));
        TouchHud.setOptions({ swap });
    };
    addCheckboxListener("#toggle-mobile-joysticks", "mb_switch_joysticks", updateJoystickInfo);
    joystickInfo.text(translate(GameConsole.getBuiltInCVar("mb_switch_joysticks") ? "settings_swapped_sides_info" : "settings_normal_sides_info"));
    (document.getElementById("left-joystick-color-picker") as HTMLInputElement).value = GameConsole.getBuiltInCVar("mb_left_joystick_color");
    (document.getElementById("right-joystick-color-picker") as HTMLInputElement).value = GameConsole.getBuiltInCVar("mb_right_joystick_color");
    $<HTMLInputElement>("#left-joystick-color-picker").on("input", function() {
        GameConsole.setBuiltInCVar("mb_left_joystick_color", this.value);
    });
    $<HTMLInputElement>("#right-joystick-color-picker").on("input", function() {
        GameConsole.setBuiltInCVar("mb_right_joystick_color", this.value);
    });
    addCheckboxListener("#toggle-mobile-joystick-lock", "mb_joystick_lock");

    addSliderListener("#slider-gyro-angle", "mb_gyro_angle");
    addCheckboxListener("#toggle-haptics", "mb_haptics");

    // motion needs a permission prompt on iOS, which the game does not show: no gyro, no shake there
    $("#mobile-motion-settings").toggle(motionWithoutPermission());
    addCheckboxListener("#toggle-shake-to-reload", "mb_shake_to_reload");
    addSliderListener("#slider-shake-count", "mb_shake_count");
    addSliderListener("#slider-shake-force", "mb_shake_force");
    addSliderListener("#slider-shake-delay", "mb_shake_delay");

    addCheckboxListener("#toggle-high-res-mobile", "mb_high_res_textures");
    addCheckboxListener("#toggle-antialias-mobile", "mb_antialias");

    // With touch controls the phone HUD sets its own scale and size (utils/touchHud.ts)
    function updateUiScale(): void {
        if (InputManager.isMobile) return;
        const scale = GameConsole.getBuiltInCVar("cv_ui_scale");

        gameUi.width(window.innerWidth / scale);
        gameUi.height(window.innerHeight / scale);
        gameUi.css("transform", `scale(${scale})`);
    }
    updateUiScale();
    window.addEventListener("resize", () => updateUiScale());

    addSliderListener(
        "#slider-ui-scale",
        "cv_ui_scale",
        () => {
            updateUiScale();
            MapManager.resize();
        }
    );

    // the phone HUD follows the screen height and its own size setting (Mobile tab) instead
    if (InputManager.isMobile) {
        $("#ui-scale-container").hide();
    }

    // Minimap stuff
    addSliderListener(
        "#slider-minimap-transparency",
        "cv_minimap_transparency",
        () => MapManager.updateTransparency()
    );
    addSliderListener(
        "#slider-big-map-transparency",
        "cv_map_transparency",
        () => MapManager.updateTransparency()
    );
    addCheckboxListener(
        "#toggle-hide-minimap",
        "cv_minimap_minimized",
        val => MapManager.visible = !val
    );

    GameConsole.variables.addChangeListener(
        "cv_map_expanded",
        val => MapManager.expanded = val
    );

    // Leave warning
    addCheckboxListener("#toggle-leave-warning", "cv_leave_warning");

    const splashUi = $<HTMLInputElement>("#splash-ui");
    // Blur splash screen
    addCheckboxListener(
        "#toggle-blur-splash",
        "cv_blur_splash",
        value => {
            splashUi.toggleClass("blur", value);
        }
    );
    splashUi.toggleClass("blur", GameConsole.getBuiltInCVar("cv_blur_splash"));

    const button = $<HTMLButtonElement>("#btn-rules, #rules-close-btn");
    // Hide rules button
    addCheckboxListener(
        "#toggle-hide-rules",
        "cv_hide_rules_button",
        value => {
            button.toggle(!value);
        }
    );
    button.toggle(!GameConsole.getBuiltInCVar("cv_hide_rules_button"));

    // Hide option to hide rules if rules haven't been acknowledged
    $(".checkbox-setting").has("#toggle-hide-rules").toggle(GameConsole.getBuiltInCVar("cv_rules_acknowledged"));

    const rules = $<HTMLButtonElement>("#btn-rules, #rules-close-btn");
    const toggleHideRules = $<HTMLInputElement>("#toggle-hide-rules");

    $("#rules-close-btn").on("click", () => {
        rules.hide();
        GameConsole.setBuiltInCVar("cv_hide_rules_button", true);
        toggleHideRules.prop("checked", true);
    }).toggle(GameConsole.getBuiltInCVar("cv_rules_acknowledged") && !GameConsole.getBuiltInCVar("cv_hide_rules_button"));

    // Import settings
    $("#import-settings-btn").on("click", () => {
        if (!confirm("This option will overwrite all settings and reload the page. Continue?")) return;
        const error = (): void => { alert("Invalid config."); };

        try {
            const input = prompt("Enter a config:");
            if (!input) {
                error();
                return;
            }

            const config: unknown = JSON.parse(input);
            if (typeof config !== "object" || config === null || !("variables" in config)) {
                error();
                return;
            }

            Store.set(StoreKeys.settings, input);
            alert("Settings loaded successfully.");
            window.location.reload();
        } catch (_) {
            error();
        }
    });

    // Copy settings to clipboard
    $("#export-settings-btn").on("click", () => {
        const exportedSettings = Store.get(StoreKeys.settings);
        const error = (): void => {
            alert(
                "Unable to copy settings. To export settings manually, open the dev tools with Ctrl+Shift+I (Cmd+Opt+I on Mac) "
                + `and, after typing in the following, copy the result manually: localStorage.getItem("${Brand.slug}:${StoreKeys.settings}")`
            );
        };
        if (exportedSettings === null) {
            error();
            return;
        }
        navigator.clipboard
            .writeText(exportedSettings)
            .then(() => {
                alert("Settings copied to clipboard.");
            })
            .catch(error);
    });

    // Reset settings
    $("#reset-settings-btn").on("click", () => {
        if (!confirm("This option will reset all settings and reload the page. Continue?")) return;
        if (!confirm("Are you sure? This action cannot be undone.")) return;
        Store.remove(StoreKeys.settings);
        window.location.reload();
    });

    // Switch weapon slots by clicking
    const step = 1; // Define the step for cycling
    const inventorySlotTypings = GameConstants.player.inventorySlotTypings;

    const slotListener = (element: JQuery<HTMLDivElement>, listener: (button: number, event: PointerEvent) => void): void => {
        element[0].addEventListener("pointerdown", (e: PointerEvent): void => {
            listener(e.button, e);
            e.stopPropagation();
        });
    };

    /**
     * Touch controls: holding a slot drops what is in it. A ring fills around the slot for
     * 0.7 s first; lifting the finger, sliding off the slot or a cancelled touch stops it
     * (`onTap` runs for a lift). With `condition` false there is no drop: `onTap` runs when
     * the finger lifts on the slot, and sliding off cancels it just the same.
     */
    function mobileDropItem(
        event: PointerEvent,
        condition: boolean,
        item?: AmmoDefinition | ArmorDefinition | ScopeDefinition | HealingItemDefinition | BackpackDefinition,
        slot?: number,
        onTap?: () => void
    ): void {
        if (!InputManager.isMobile || event.button !== 0) return;
        if (!condition) {
            if (onTap !== undefined) startHold(event.currentTarget as HTMLElement, event, { onTap });
            return;
        }
        startHold(event.currentTarget as HTMLElement, event, {
            onTap,
            onComplete: () => {
                if (slot !== undefined) {
                    InputManager.addAction({
                        type: InputActions.DropWeapon,
                        slot
                    });
                } else if (item !== undefined) {
                    InputManager.addAction({
                        type: InputActions.DropItem,
                        item
                    });
                } else {
                    return;
                }
                dispatchHaptic("select");
                autoPickup = false;
                window.setTimeout(() => {
                    autoPickup = true;
                }, 600);
            }
        });
    }

    // Generate the UI for scopes, healing items, weapons, and ammos
    $<HTMLDivElement>("#weapons-container").append(
        ...Array.from(
            { length: GameConstants.player.maxWeapons },
            (_, slot) => {
                const ele = $<HTMLDivElement>(
                    `<div class="inventory-slot" id="weapon-slot-${slot + 1}">\
                        <div class="main-container">\
                            <span class="slot-number">${slot + 1}</span>\
                            <span class="item-ammo"></span>\
                            <div class="item-image"></div>\
                            <span class="item-name"></span>\
                        </div>\
                        <img class="lock-icon" src="./img/misc/lock.svg"></span>\
                    </div>`
                );

                const isGrenadeSlot = inventorySlotTypings[slot] === DefinitionType.Throwable;

                const element = ele[0];

                element.addEventListener("pointerdown", e => {
                    if (!ele.hasClass("has-item")) return;

                    e.stopImmediatePropagation();

                    InputManager.addAction({
                        type: e.button === 2 ? InputActions.DropWeapon : InputActions.EquipItem,
                        slot
                    });

                    // We cycle the throwables after the drop item call, otherwise the wrong grenade will be dropped.
                    if (
                        isGrenadeSlot
                        && Game.activePlayer?.activeItem.defType === DefinitionType.Throwable
                        && e.button !== 2 // it can be anything but the right click, because right click drops stuff
                    ) {
                        InputManager.cycleThrowable(step);
                    }

                    mobileDropItem(e, true, undefined, slot);
                });
                return ele;
            }
        )
    );

    $<HTMLDivElement>("#scopes-container").append(
        Scopes.definitions.map(scope => {
            const ele = $<HTMLDivElement>(
                `<div class="inventory-slot item-slot" id="${scope.idString}-slot" style="display: none;">
                    <img class="item-image" src="./img/game/loot/${scope.idString}.svg" draggable="false">
                    <div class="item-tooltip">${scope.name.split(" ")[0]}</div>
                </div>`
            );

            slotListener(ele, (button, event) => {
                const isPrimary = button === 0;
                const isSecondary = button === 2;
                const isTeamMode = Game.isTeamMode;

                if (isPrimary) {
                    InputManager.addAction({
                        type: InputActions.UseItem,
                        item: scope
                    });

                    mobileDropItem(event, isTeamMode, scope);
                }

                if (isSecondary && isTeamMode) {
                    InputManager.addAction({
                        type: InputActions.DropItem,
                        item: scope
                    });
                }
            });

            if (UI_DEBUG_MODE) ele.show();

            return ele;
        })
    );
    $<HTMLDivElement>("#healing-items-container").append(
        HealingItems.definitions.map(item => {
            const ele = $<HTMLDivElement>(
                html`<div class="inventory-slot item-slot active" id="${item.idString}-slot">
                    <img class="item-image" src="./img/game/loot/${item.idString}.svg" draggable="false">
                    <span class="item-count" id="${item.idString}-count">0</span>
                    <div class="item-tooltip">
                        ${translate(
                            item.healType === HealType.Special
                            ? "tt_desc"
                            : "tt_restores", {
                    item: `<b>${translate(item.idString as TranslationKeys)}</b><br>`,
                    amount: item.restoreAmount.toString(),
                    type: item.healType === HealType.Adrenaline
                        ? translate("adrenaline")
                        : translate("health"),
                    desc: translate(`${item.idString}_desc` as TranslationKeys)
                })}
                    </div>
                </div>`
            );

            slotListener(ele, (button, event) => {
                const isPrimary = button === 0;
                const isSecondary = button === 2;
                const isTeamMode = Game.isTeamMode;

                if (isPrimary) {
                    if (MapPingWheelManager.enabled && Game.isTeamMode) {
                        InputManager.addAction({
                            type: InputActions.Emote,
                            emote: Emotes.fromString(item.idString)
                        });
                        MapPingWheelManager.enabled = false;
                        UIManager.updateRequestableItems();
                    } else {
                        const use = (): void => InputManager.addAction({
                            type: InputActions.UseItem,
                            item
                        });
                        if (InputManager.isMobile) {
                            // a tap uses it; in team matches holding it drops one for a team-mate
                            // instead (so the item is used on release, not when the finger lands)
                            mobileDropItem(event, isTeamMode, item, undefined, use);
                        } else {
                            use();
                        }
                    }
                }

                if (isSecondary && isTeamMode) {
                    InputManager.addAction({
                        type: InputActions.DropItem,
                        item
                    });
                }
            });

            return ele;
        })
    );

    const ammoContainers = {
        true: $<HTMLDivElement>("#special-ammo-container"),
        false: $<HTMLDivElement>("#ammo-container")
    } as const;

    for (const ammo of Ammos) {
        if (ammo.ephemeral) continue;

        const ele = $<HTMLDivElement>(
            `<div class="inventory-slot item-slot ammo-slot active" id="${ammo.idString}-slot">
                <img class="item-image" src="./img/game/loot/${ammo.idString}.svg" draggable="false">
                <span class="item-count" id="${ammo.idString}-count">0</span>
            </div>`
        );

        ammoContainers[`${ammo.hideUnlessPresent ?? false}`].append(ele);

        slotListener(ele, (button, event) => {
            const isPrimary = button === 0;
            const isSecondary = button === 2;
            const isTeamMode = Game.isTeamMode;

            if (isPrimary) {
                if (MapPingWheelManager.enabled && Game.isTeamMode) {
                    InputManager.addAction({
                        type: InputActions.Emote,
                        emote: Emotes.fromString(ammo.idString)
                    });
                    MapPingWheelManager.enabled = false;
                    UIManager.updateRequestableItems();
                }

                mobileDropItem(event, isTeamMode, ammo);
            }

            if (isSecondary && isTeamMode) {
                InputManager.addAction({
                    type: InputActions.DropItem,
                    item: ammo
                });
            }
        });
    }

    slotListener($<HTMLDivElement>("#c4-detonate-btn"), button => {
        const isPrimary = button === 0;

        if (isPrimary) {
            InputManager.addAction({
                type: InputActions.ExplodeC4
            });
        }
    });

    for (
        const [ele, type] of [
            [$<HTMLDivElement>("#helmet-slot"), "helmet"],
            [$<HTMLDivElement>("#vest-slot"), "vest"],
            [$<HTMLDivElement>("#backpack-slot"), "backpack"]
        ] as const
    ) {
        slotListener(ele, (button, event) => {
            const isSecondary = button === 2;
            const shouldDrop = Game.activePlayer && Game.isTeamMode;

            if (isSecondary && shouldDrop) {
                const item = Game.activePlayer?.equipment[type];
                if (item) {
                    InputManager.addAction({
                        type: InputActions.DropItem,
                        item
                    });
                }
            }

            if (shouldDrop !== undefined) {
                mobileDropItem(event, shouldDrop, Game.activePlayer?.equipment[type]);
            }
        });
    }

    for (const perkSlot of ["#perk-slot-0", "#perk-slot-1", "#perk-slot-2", "#perk-slot-3"]) {
        $(perkSlot)[0].addEventListener("pointerdown", function(e: PointerEvent): void {
            e.stopImmediatePropagation();
            if (e.button !== 2) return;

            const perkIDString = $(this).attr("data-idString");
            if (!perkIDString) return;

            InputManager.addAction({
                type: InputActions.DropItem,
                item: Perks.fromString(perkIDString as PerkIds)
            });
        });
    }

    // Alright so in mobile we have a completely different spectating container.
    if (InputManager.isMobile) {
        ui.spectatingContainer.addClass("mobile-mode");
        ui.spectatingContainer.css({
            width: "150px",
            position: "fixed",
            top: "15%",
            left: "5rem"
        });

        ui.btnReport.html("<i class=\"fa-solid fa-flag\"></i>");
        ui.btnPlayAgainSpectating.html("<i class=\"fa-solid fa-rotate-right\"></i>");

        // Spectate Kill Leader button
        ui.spectateKillLeader.html("<i class=\"fa-solid fa-crown\"></i>");
        ui.spectateKillLeader.addClass("btn-spectate-kill-leader");

        ui.btnSpectateMenu.html("<i class=\"fa-solid fa-bars\"></i>");
        ui.btnSpectateMenu.addClass("btn-success");

        // To fix overlapping gas timer with mobile options
        ui.gasAndDebug.addClass("gas-and-debug-mobile-patch");
        // silly
        ui.ammosContainer.addClass("mobile-patch-ammos");
    }

    const optionsIcon = $("#btn-spectate-options-icon");
    $<HTMLButtonElement>("#btn-spectate-options").on("click", () => {
        ui.spectatingContainer.toggle();

        if (InputManager.isMobile) ui.spectatingContainer.toggleClass("mobile-visible");

        const visible = ui.spectatingContainer.is(":visible");
        optionsIcon
            .toggleClass("fa-eye", !visible)
            .toggleClass("fa-eye-slash", visible);
    });

    if (isMobile.any) { // bruh
        $("#tab-mobile").show();
        $("#mobile-options").show();
    }

    // Settings and loadout as sheets on touch devices
    setUpTouchSheets(settingsMenu, customizeMenu);
    // Mobile event listeners
    if (InputManager.isMobile) {

        // Interact pill: does what a tap on the old message did (pick up, swap, door, revive, cancel)
        ui.interactMsg.on("click", () => {
            InputManager.addAction(UIManager.action.active ? InputActions.Cancel : InputActions.Interact);
        });
        ui.interactKey.html('<img src="./img/misc/tap-icon.svg" alt="">');

        // Reload button beside the aim stick (the ammo box in the middle is hidden on phones)
        $("#touch-reload")
            .attr("aria-label", translate("touch_reload"))
            .on("click", () => GameConsole.handleQuery("reload", "never"));

        // each acts when the finger lifts on it; a finger that slides off first does nothing
        bindTap(ui.menuButton[0], () => ui.gameMenu.fadeToggle(250));

        bindTap(ui.emoteButton[0], () => {
            EmoteWheelManager.enabled = !EmoteWheelManager.enabled;
        });

        bindTap(ui.pingToggle[0], () => {
            MapPingWheelManager.enabled = !MapPingWheelManager.enabled;
            EmoteWheelManager.syncButtons();
            UIManager.updateRequestableItems();
        });

        // The phone HUD: gas timer and counters as one row of chips at the top
        const status = document.getElementById("touch-status");
        const gasTimer = document.getElementById("gas-timer");
        const counters = document.getElementById("counter-holder");
        if (status !== null && gasTimer !== null && counters !== null) status.append(gasTimer, counters);

        // Every control shows its press and announces it
        for (const selector of [
            "#btn-game-menu", "#btn-emotes", "#btn-toggle-ping", "#minimap-border", "#touch-reload",
            "#interact-message", "#c4-detonate-btn", "#healing-items-container .item-slot", "#scopes-container .item-slot"
        ]) {
            for (const element of Array.from(document.querySelectorAll<HTMLElement>(selector))) bindPress(element);
        }
        for (const element of Array.from(document.querySelectorAll<HTMLElement>("#weapons-container .inventory-slot"))) {
            bindPress(element, "select");
        }

        TouchHud.init(ui.gameUi[0]);
        TouchHud.onLayout = () => MapManager.resize();
        TouchHud.setOptions({
            hudSize: GameConsole.getBuiltInCVar("mb_hud_size"),
            swap: GameConsole.getBuiltInCVar("mb_switch_joysticks")
        });
    }

    // Prompt when trying to close the tab while playing
    window.addEventListener("beforeunload", (e: Event) => {
        if (
            ui.canvas.hasClass("active")
            && GameConsole.getBuiltInCVar("cv_leave_warning")
            && !forceReload
            && !Game.gameOver
        ) {
            e.preventDefault();
        }
    });

    const wrapperCache = new ExtendedMap<HTMLElement, JQuery>();

    // Hack to style range inputs background and add a label with the value :)
    function updateRangeInput(element: HTMLInputElement): void {
        const value = +element.value;
        const min = +element.min;
        const max = +element.max;
        const x = ((value - min) / (max - min)) * 100;

        wrapperCache.getAndGetDefaultIfAbsent(element, () => $(element))
            .css(
                "--background",
                `linear-gradient(to right, var(--thumb-bg) 0%, var(--thumb-bg) ${x}%, var(--track-bg) ${x}%, var(--track-bg) 100%)`
            )
            .siblings(".range-input-value")
            .text(
                (() => {
                    switch (element.id) {
                        case "slider-joystick-size":
                        case "slider-shake-count":
                            return value;
                        case "slider-gyro-angle":
                            return `${value}°`;
                        case "slider-shake-force":
                            return `${value} m/s²`;
                        case "slider-shake-delay":
                            return `${value} ms`;
                        default:
                            return `${Math.round(value * 100)}%`;
                    }
                })()
            );
    }

    $<HTMLInputElement>("input[type=range]")
        .on("input", ({ target }) => {
            updateRangeInput(target);
        })
        .each((_, element) => {
            updateRangeInput(element);
        });

    $(".tab").on("click", ({ target }) => {
        const tab = wrapperCache.getAndGetDefaultIfAbsent(target, () => $(target));

        tab.addClass("active");
        tab.siblings().removeClass("active");

        const tabContent = $(`#${target.id}-content`);

        tabContent.siblings().removeClass("active");
        tabContent.siblings().hide();

        tabContent.addClass("active");
        tabContent.show();
    });

    const continueBtn = $<HTMLButtonElement>("#warning-continue-btn");
    $<HTMLInputElement>("#warning-modal-agree-checkbox").on("click", function() {
        continueBtn.toggleClass("btn-disabled", !this.checked);
    });

    continueBtn.on("click", async() => {
        // Only a server with a moderation API records the acknowledgement; otherwise just close the dialog.
        const moderationApi = import.meta.env.VITE_MODERATION_API_URL as string | undefined;
        if (moderationApi) {
            await fetch(`${moderationApi.replace(/\/+$/, "")}/acknowledgeWarning`, { method: "DELETE" }).catch(console.error);
        }
        ui.warningModal.hide();
    });

    // Makes social buttons unclickable for 1.5 seconds after disconnecting, to prevent accidental clicks
    $(".brand-social").on("click", e => {
        if (lastDisconnectTime && Date.now() - lastDisconnectTime < 1500) {
            e.preventDefault();
        }
    });

    $("#username-input").attr("placeholder", translate("nickname_optional"));
}
