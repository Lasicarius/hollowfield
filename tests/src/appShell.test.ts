// The page's side of the iOS app: the match state it reports, haptics, invites the app
// opens, the low-power frame cap and links that leave the game
// (client/src/scripts/utils/nativeShell.ts and haptics.ts).
// Run with `bun test src/appShell.test.ts` from tests/.
import { describe, expect, test } from "@jest/globals";
import { endOfMatchHaptic, HAPTICS_PER_SECOND, HapticLimiter, HapticsEngine, type HapticOutputs, isHapticKind, KillCounter, VIBRATION_PATTERNS } from "../../client/src/scripts/utils/haptics";
import {
    type HapticKind,
    inviteAddress,
    leavingLink,
    LOW_POWER_FPS,
    LOW_POWER_SAVED_KEY,
    LowPowerCap,
    type MatchState,
    MatchStateReporter,
    matchStateOf,
    planInvite,
    readInvite,
    shellShareAddress
} from "../../client/src/scripts/utils/nativeShell";

function reporter(): { sent: MatchState[], states: MatchStateReporter } {
    const sent: MatchState[] = [];
    return { sent, states: new MatchStateReporter(state => sent.push(state)) };
}

function noRepeats(list: readonly string[]): boolean {
    return list.every((value, i) => i === 0 || value !== list[i - 1]);
}

describe("match state", () => {
    test("a full visit: menu, lobby, playing, spectating, over, menu, with no repeats", () => {
        const { sent, states } = reporter();
        states.start(); // ready: the app hears where the page starts
        states.lobby(true); // Play with friends
        states.lobby(true); // the lobby's style changes again during its fade
        states.playing(); // the party's match begins
        states.lobby(false); // the lobby is hidden during the match: no change heard
        states.spectating(4); // the player died and watches teammate 4...
        states.spectating(4); // ...reported with every update
        states.spectating(4);
        states.over(); // the match ends while watching: the end screen
        states.spectating(4); // updates still say spectating the same player: the end screen stays
        states.left(); // back out, the party is gone
        expect(sent).toEqual(["menu", "lobby", "playing", "spectating", "over", "menu"]);
        expect(noRepeats(sent)).toBe(true);
    });

    test("death, end screen, spectate, Play again", () => {
        const { sent, states } = reporter();
        states.start();
        states.playing();
        states.over();
        states.spectating(3);
        states.left();
        states.playing();
        expect(sent).toEqual(["menu", "playing", "over", "spectating", "menu", "playing"]);
    });

    test("back from a party match into its lobby", () => {
        const { sent, states } = reporter();
        states.start();
        states.lobby(true);
        states.playing();
        states.over();
        states.left(); // the lobby is still open
        expect(sent).toEqual(["menu", "lobby", "playing", "over", "lobby"]);
    });

    test("nothing before ready, then the state of that moment once", () => {
        const { sent, states } = reporter();
        states.lobby(true);
        states.playing();
        expect(sent).toEqual([]);
        states.start();
        states.start();
        expect(sent).toEqual(["playing"]);
    });

    test("the watched player dies, the view moves on to another: spectating again, and no other way back", () => {
        const { sent, states } = reporter();
        states.start();
        states.playing();
        states.over(); // the player's own death
        states.spectating(7); // Spectate: watching player 7
        states.spectating(7);
        states.over(); // player 7 dies: the server sends the end screen to its watchers too
        states.spectating(7); // updates about player 7 keep coming: still the end screen
        expect(states.state).toBe("over");
        states.spectating(9); // the view moved on to player 9 (the spectate bar is back)
        states.spectating(9);
        states.over(); // player 9 dies as well
        states.spectating(9);
        expect(states.state).toBe("over");
        states.left();
        expect(sent).toEqual(["menu", "playing", "over", "spectating", "over", "spectating", "over", "menu"]);
        expect(noRepeats(sent)).toBe(true);
    });

    test("an end screen or spectating without a match is ignored", () => {
        const { sent, states } = reporter();
        states.start();
        states.over();
        states.spectating(3);
        expect(sent).toEqual(["menu"]);
        expect(states.state).toBe("menu");
    });

    test("in a match the state says where the player is; out of one, whether a lobby is open", () => {
        expect(matchStateOf(undefined, false)).toBe("menu");
        expect(matchStateOf(undefined, true)).toBe("lobby");
        expect(matchStateOf("playing", true)).toBe("playing");
        expect(matchStateOf("spectating", false)).toBe("spectating");
        expect(matchStateOf("over", true)).toBe("over");
    });
});

describe("haptics", () => {
    function engine(options: Partial<HapticOutputs> & { shell?: boolean } = {}): { engine: HapticsEngine, felt: Array<HapticKind | number | number[]>, clock: { now: number, auto: boolean }, setting: { on: boolean }, play: { on: boolean } } {
        const felt: Array<HapticKind | number | number[]> = [];
        // by default each call is 200 ms after the last: only the rate tests set the clock themselves
        const clock = { now: 0, auto: true };
        const setting = { on: true };
        const play = { on: true };
        const shell = options.shell ?? true;
        return {
            engine: new HapticsEngine({
                enabled: () => setting.on,
                inPlay: () => play.on,
                toShell: shell ? kind => felt.push(kind) : undefined,
                vibrate: shell ? undefined : pattern => felt.push(pattern),
                now: () => clock.auto ? (clock.now += 200) : clock.now,
                ...options
            }),
            felt,
            clock,
            setting,
            play
        };
    }

    test("at most about ten a second, and again after a second", () => {
        const { engine: haptics, felt, clock } = engine();
        clock.auto = false;
        const kinds = ["hit", "hurt", "tap", "select"] as const;
        for (let i = 0; i < 40; i++) {
            haptics.play(kinds[i % 4]);
            clock.now += 61; // 40 mixed in 2.4 s
        }
        // never more than 10 in any second
        expect(felt.length).toBeGreaterThan(HAPTICS_PER_SECOND);
        expect(felt.length).toBeLessThanOrEqual(3 * HAPTICS_PER_SECOND);
        const burst = engine();
        burst.clock.auto = false;
        for (let i = 0; i < 30; i++) {
            burst.engine.play(kinds[i % 4]);
            burst.clock.now += 61;
            if (burst.clock.now >= 1000) break;
        }
        expect(burst.felt.length).toBe(HAPTICS_PER_SECOND);
        clock.now += 1000;
        expect(haptics.play("hit")).toBe(true);
        // a steady hit every 125 ms (8 a second): every one is felt
        const steady = engine();
        steady.clock.auto = false;
        for (let i = 0; i < 50; i++) {
            steady.engine.play("hit");
            steady.clock.now += 125;
        }
        expect(steady.felt.length).toBe(50);
    });

    test("the limiter's window slides", () => {
        const limiter = new HapticLimiter(2, 1000, 0, 0);
        expect([limiter.allow(0), limiter.allow(100), limiter.allow(200), limiter.allow(1000), limiter.allow(1050), limiter.allow(1100)])
            .toEqual([true, true, false, true, false, true]);
    });

    test("a shower of hits at once is felt once; the same kind again after a pause", () => {
        const { engine: haptics, felt, clock } = engine();
        clock.auto = false;
        haptics.play("explosion");
        for (let i = 0; i < 9; i++) {
            clock.now += 3; // shrapnel, all within 30 ms
            haptics.play("hurt");
        }
        expect(felt).toEqual(["explosion"]);
        clock.now = 70;
        expect(haptics.play("hurt")).toBe(true);
        clock.now = 150;
        expect(haptics.play("hurt")).toBe(false); // the same kind within 120 ms
        expect(haptics.play("tap")).toBe(true);
        clock.now = 215;
        expect(haptics.play("hurt")).toBe(true);
    });

    test("the setting off: nothing; on again: felt", () => {
        const { engine: haptics, felt, setting } = engine();
        setting.on = false;
        expect(haptics.play("tap")).toBe(false);
        expect(haptics.play("win")).toBe(false);
        setting.on = true;
        expect(haptics.play("tap")).toBe(true);
        expect(felt).toEqual(["tap"]);
    });

    test("moments of play only in play; controls and a win at any time", () => {
        const { engine: haptics, felt, play } = engine();
        play.on = false;
        for (const kind of ["hit", "hurt", "kill", "explosion"] as const) expect(haptics.play(kind)).toBe(false);
        expect(haptics.play("tap")).toBe(true);
        expect(haptics.play("select")).toBe(true);
        expect(haptics.play("win")).toBe(true);
        // a death: felt as a hit taken, although play has just stopped
        expect(haptics.play("hurt", true)).toBe(true);
        play.on = true;
        expect(haptics.play("hurt")).toBe(true);
        expect(felt).toEqual(["tap", "select", "win", "hurt", "hurt"]);
    });

    test("nothing while the page is away", () => {
        const { engine: haptics, felt } = engine();
        haptics.setAway(true);
        expect(haptics.play("tap")).toBe(false);
        haptics.setAway(false);
        expect(haptics.play("tap")).toBe(true);
        expect(felt).toEqual(["tap"]);
    });

    test("a desktop (no app, no vibration) does nothing", () => {
        const haptics = new HapticsEngine({ enabled: () => true, inPlay: () => true });
        for (const kind of ["tap", "hit", "win"] as const) expect(haptics.play(kind)).toBe(false);
    });

    test("in a browser that vibrates: short patterns of its own", () => {
        const { engine: haptics, felt } = engine({ shell: false });
        haptics.play("tap");
        haptics.play("kill");
        expect(felt).toEqual([VIBRATION_PATTERNS.tap, [...VIBRATION_PATTERNS.kill as number[]]]);
        for (const pattern of Object.values(VIBRATION_PATTERNS)) {
            const total = typeof pattern === "number" ? pattern : pattern.reduce((a, b) => a + b, 0);
            expect(total).toBeLessThanOrEqual(300);
        }
    });

    test("only the contract's kinds", () => {
        for (const kind of ["tap", "select", "hit", "hurt", "kill", "explosion", "win"]) expect(isHapticKind(kind)).toBe(true);
        for (const kind of ["off", "buzz", "", 3, undefined, null, { kind: "tap" }]) expect(isHapticKind(kind)).toBe(false);
    });

    test("a kill counter that rises is a kill; a reset for a new match is not", () => {
        const counter = new KillCounter();
        expect(["0", "1", "1", "2", "0", "0", "1", "", "x"].map(text => counter.read(text)))
            .toEqual([false, true, false, true, false, false, true, false, false]);
    });
});

describe("invites the app opens", () => {
    test("good values", () => {
        expect(readInvite({ code: "ab12cd" })).toEqual({ code: "ab12cd" });
        expect(readInvite({ region: "eu", code: "AB12" })).toEqual({ region: "eu", code: "AB12" });
        expect(readInvite({ region: null, code: "abcdefgh" })).toEqual({ code: "abcdefgh" });
        expect(readInvite({ region: "us-east_2", code: "x1y2z3" })).toEqual({ region: "us-east_2", code: "x1y2z3" });
    });

    test("bad values: no code, no invite; a bad region is dropped as in the address", () => {
        for (const value of [undefined, null, 42, "ab12cd", [], {}, { code: "" }, { code: "abc" }, { code: "abcdefghi" }, { code: 123456 }, { code: "ab 12cd" }]) {
            expect(readInvite(value)).toBeUndefined();
        }
        expect(readInvite({ region: "", code: "ab12cd" })).toEqual({ code: "ab12cd" });
        expect(readInvite({ region: 5, code: "ab12cd" })).toEqual({ code: "ab12cd" });
        expect(readInvite({ region: "x".repeat(33), code: "ab12cd" })).toEqual({ code: "ab12cd" });
    });

    test("hostile values never pass and never throw", () => {
        const hostile: unknown[] = [
            { code: "<img src=x onerror=alert(1)>" },
            { code: "ab12cd#x" },
            { code: "ab12cd\n" },
            { code: "../../ab" },
            { code: "javascript:alert(1)" },
            { code: "ab12cd", region: "\"><script>" },
            { code: "ab12cd", region: "eu?x=1" },
            { code: "ab12cd", region: "eu#y" },
            { code: { toString: () => "ab12cd" } },
            Object.defineProperty({}, "code", { get() { throw new Error("no"); } }),
            new Proxy({}, { get() { throw new Error("no"); } }),
            JSON.parse("{\"__proto__\":{\"code\":\"ab12cd\"}}")
        ];
        const read = hostile.map(value => readInvite(value));
        expect(read.slice(0, 5)).toEqual([undefined, undefined, undefined, undefined, undefined]);
        expect(read.slice(5, 8)).toEqual([{ code: "ab12cd" }, { code: "ab12cd" }, { code: "ab12cd" }]);
        expect(read.slice(8)).toEqual([undefined, undefined, undefined, undefined]);
    });

    test("opened in place, by loading its address, or only after asking", () => {
        const invite = { region: "eu", code: "ab12cd" };
        const menu = { sameRegion: true, inMatch: false, lobbyCode: undefined };
        expect(planInvite(invite, menu)).toEqual({ kind: "address" });
        expect(planInvite(invite, { ...menu, sameRegion: false })).toEqual({ kind: "load" });
        expect(planInvite({ code: "ab12cd" }, { ...menu, sameRegion: false })).toEqual({ kind: "address" });
        expect(planInvite(invite, { ...menu, inMatch: true })).toEqual({ kind: "ask", leave: "match", then: "address" });
        expect(planInvite(invite, { ...menu, inMatch: true, sameRegion: false })).toEqual({ kind: "ask", leave: "match", then: "load" });
        expect(planInvite(invite, { ...menu, lobbyCode: "zz99zz" })).toEqual({ kind: "ask", leave: "party", then: "address" });
        expect(planInvite(invite, { ...menu, lobbyCode: "" })).toEqual({ kind: "ask", leave: "party", then: "address" });
        expect(planInvite(invite, { ...menu, lobbyCode: "AB12CD" })).toEqual({ kind: "none" });
        // in a party's match: the match is what the question names
        expect(planInvite(invite, { ...menu, inMatch: true, lobbyCode: "zz99zz" })).toEqual({ kind: "ask", leave: "match", then: "address" });
    });

    test("the address an invite loads is the page's own, like an invite link", () => {
        expect(inviteAddress("https://game.example/?region=us&x=1#old", { region: "eu", code: "ab12cd" })).toBe("https://game.example/?region=eu#ab12cd");
        expect(inviteAddress("http://127.0.0.1:19150/", { code: "ab12cd" })).toBe("http://127.0.0.1:19150/#ab12cd");
    });
});

describe("low power", () => {
    function setting(start: number): { cap: { get(): number, set(fps: number, save: boolean): void }, value: { fps: number, saved: number }, memory: Map<string, string> & { getItem(k: string): string | null, setItem(k: string, v: string): void, removeItem(k: string): void } } {
        const value = { fps: start, saved: start };
        const map = new Map<string, string>();
        const memory = Object.assign(map, {
            getItem: (k: string) => map.get(k) ?? null,
            setItem: (k: string, v: string) => { map.set(k, v); },
            removeItem: (k: string) => { map.delete(k); }
        });
        return {
            cap: {
                get: () => value.fps,
                set: (fps, save) => {
                    value.fps = fps;
                    if (save) value.saved = fps;
                }
            },
            value,
            memory
        };
    }

    test("the cap drops to 30 while it lasts, unsaved, and goes back afterwards", () => {
        const { cap, value, memory } = setting(60);
        const low = new LowPowerCap(cap, memory);
        low.apply(true);
        expect(value.fps).toBe(LOW_POWER_FPS);
        expect(value.saved).toBe(60);
        expect(memory.get(LOW_POWER_SAVED_KEY)).toBe("60");
        low.apply(true); // reported again on the next ready
        expect(value.fps).toBe(30);
        low.apply(false);
        expect(value.fps).toBe(60);
        expect(value.saved).toBe(60);
        expect(memory.has(LOW_POWER_SAVED_KEY)).toBe(false);
        low.apply(false);
        expect(value.fps).toBe(60);
    });

    test("no cap (0) and caps above 30 drop; caps at or under 30 stay", () => {
        for (const [start, during] of [[0, 30], [120, 30], [30, 30], [24, 24]] as const) {
            const { cap, value } = setting(start);
            const low = new LowPowerCap(cap);
            low.apply(true);
            expect(value.fps).toBe(during);
            low.apply(false);
            expect(value.fps).toBe(start);
        }
    });

    test("a cap changed by hand meanwhile is kept", () => {
        const { cap, value } = setting(60);
        const low = new LowPowerCap(cap);
        low.apply(true);
        cap.set(45, true);
        low.apply(false);
        expect(value.fps).toBe(45);
    });

    test("a page closed in Low Power Mode gets the player's cap back at the next start", () => {
        const { cap, value, memory } = setting(30);
        memory.setItem(LOW_POWER_SAVED_KEY, "60");
        new LowPowerCap(cap, memory).restore();
        expect(value.fps).toBe(60);
        expect(value.saved).toBe(60);
        expect(memory.has(LOW_POWER_SAVED_KEY)).toBe(false);
        // junk in storage is ignored
        const other = setting(30);
        other.memory.setItem(LOW_POWER_SAVED_KEY, "lots");
        new LowPowerCap(other.cap, other.memory).restore();
        expect(other.value.fps).toBe(30);
    });
});

describe("links that leave the game", () => {
    const page = "https://game.example/";
    test("other sites and the game's other pages leave; jumps within the page stay", () => {
        expect(leavingLink("https://discord.gg/abc", page)).toBe("https://discord.gg/abc");
        expect(leavingLink("./privacy/", page)).toBe("https://game.example/privacy/");
        expect(leavingLink("./news/", page)).toBe("https://game.example/news/");
        expect(leavingLink("/rules/", page)).toBe("https://game.example/rules/");
        expect(leavingLink("#ab12cd", page)).toBeUndefined();
        expect(leavingLink("https://game.example/#x", page)).toBeUndefined();
        expect(leavingLink("mailto:a@b.c", page)).toBeUndefined();
        expect(leavingLink("javascript:void(0)", page)).toBeUndefined();
        expect(leavingLink("", page)).toBeUndefined();
        expect(leavingLink(null, page)).toBeUndefined();
        expect(leavingLink("http://[bad", page)).toBeUndefined();
    });
});

describe("the end screen is felt only for the player's own end", () => {
    test("a death or a win of one's own", () => {
        expect(endOfMatchHaptic(false, false)).toBe("hurt");
        expect(endOfMatchHaptic(true, false)).toBe("win");
    });

    test("nothing when the player being watched dies or wins", () => {
        expect(endOfMatchHaptic(false, true)).toBeUndefined();
        expect(endOfMatchHaptic(true, true)).toBeUndefined();
    });
});

describe("the invite address shared inside the app", () => {
    const page = "https://hollowfield-production.up.railway.app";
    test("on the app's own game origin, with the region and the code kept", () => {
        expect(shellShareAddress("https://play.example.com/?region=eu#ox36gi", page)).toBe(`${page}/?region=eu#ox36gi`);
        expect(shellShareAddress("https://play.example.com/#ox36gi", `${page}/`)).toBe(`${page}/#ox36gi`);
        expect(shellShareAddress(`${page}/?region=eu#ox36gi`, page)).toBe(`${page}/?region=eu#ox36gi`);
        expect(shellShareAddress("http://127.0.0.1:19650/#AB12", "http://127.0.0.1:19650")).toBe("http://127.0.0.1:19650/#AB12");
    });

    test("anything that is not an address stays as it was", () => {
        expect(shellShareAddress("not a link", page)).toBe("not a link");
        expect(shellShareAddress("https://play.example.com/#ox36gi", "null")).toBe("https://play.example.com/#ox36gi");
    });
});
