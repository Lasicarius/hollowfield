// Party codes, invite links, the matchmaking retry schedule and the reading of a
// refused lobby: the client's helpers behind "Play with friends".
// Run with `bun test src/partyLink.test.ts` from tests/.
import { describe, expect, test } from "@jest/globals";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
    addressParty,
    addressWithParty,
    deferred,
    hasTeammates,
    inviteLink,
    LobbyAttempts,
    isPartyCode,
    lobbyRefusal,
    MATCHMAKING_RETRY_DELAYS,
    matchmakingRetryDelay,
    partyCodeFromHash,
    partyCodeFromText,
    plainPlayRefusal,
    refusalOutcome,
    rememberAddressParty
} from "../../client/src/scripts/utils/partyLink";

describe("party codes", () => {
    test("4 to 8 letters and digits are accepted", () => {
        for (const code of ["abcd", "a1b2c3", "ABCD1234", "k7x2qp", "0000"]) {
            expect(isPartyCode(code)).toBe(true);
        }
    });

    test("anything else is refused", () => {
        for (const code of ["", "abc", "abcdefghi", "ab-cd", "ab cd", "abcé", "<b>x</b>", "a1b2c3\n", undefined, null, 123456]) {
            expect(isPartyCode(code)).toBe(false);
        }
    });

    test("the fragment of an invite link", () => {
        expect(partyCodeFromHash("#k7x2qp")).toBe("k7x2qp");
        expect(partyCodeFromHash("k7x2qp")).toBe("k7x2qp");
        expect(partyCodeFromHash("#AbC1")).toBe("AbC1");
    });

    test("a fragment that is not a code joins nothing", () => {
        expect(partyCodeFromHash("")).toBeUndefined();
        expect(partyCodeFromHash("#")).toBeUndefined();
        expect(partyCodeFromHash(undefined)).toBeUndefined();
        expect(partyCodeFromHash("#tgWebAppData=query_id%3DAAH")).toBeUndefined();
        expect(partyCodeFromHash("#settings")).toBe("settings"); // 8 letters: a code by shape
        expect(partyCodeFromHash("#top-of-page")).toBeUndefined();
    });

    test("typed or pasted: a code, #code or a whole link", () => {
        expect(partyCodeFromText("k7x2qp")).toBe("k7x2qp");
        expect(partyCodeFromText("  #k7x2qp ")).toBe("k7x2qp");
        expect(partyCodeFromText("https://play.example.com/?region=sin#k7x2qp")).toBe("k7x2qp");
        expect(partyCodeFromText("https://play.example.com/?region=sin#k7x2qp!")).toBeUndefined();
        expect(partyCodeFromText("hello there")).toBeUndefined();
        expect(partyCodeFromText(null)).toBeUndefined();
    });
});

describe("invite links", () => {
    test("web address, region and code", () => {
        expect(inviteLink("https://play.example.com", "sin", "k7x2qp")).toBe("https://play.example.com/?region=sin#k7x2qp");
        expect(inviteLink("https://play.example.com/", "sin", "k7x2qp")).toBe("https://play.example.com/?region=sin#k7x2qp");
        expect(inviteLink("http://localhost:3000///", "dev", "abcd")).toBe("http://localhost:3000/?region=dev#abcd");
    });

    test("an empty or odd region is left out", () => {
        expect(inviteLink("https://play.example.com", "", "k7x2qp")).toBe("https://play.example.com/#k7x2qp");
        expect(inviteLink("https://play.example.com", undefined, "k7x2qp")).toBe("https://play.example.com/#k7x2qp");
        expect(inviteLink("https://play.example.com", "a&b=c", "k7x2qp")).toBe("https://play.example.com/#k7x2qp");
    });

    test("a link reads back to its code", () => {
        const link = inviteLink("https://play.example.com", "sin", "k7x2qp");
        expect(partyCodeFromText(link)).toBe("k7x2qp");
        expect(partyCodeFromHash(new URL(link).hash)).toBe("k7x2qp");
        expect(new URL(link).searchParams.get("region")).toBe("sin");
    });
});

describe("the page address", () => {
    test("the fragment is set, replaced or removed; the rest stays", () => {
        expect(addressWithParty("https://play.example.com/", "k7x2qp")).toBe("https://play.example.com/#k7x2qp");
        expect(addressWithParty("https://play.example.com/#abcd", "k7x2qp")).toBe("https://play.example.com/#k7x2qp");
        expect(addressWithParty("https://play.example.com/#k7x2qp", undefined)).toBe("https://play.example.com/");
        expect(addressWithParty("https://play.example.com/?perf=1#k7x2qp", undefined)).toBe("https://play.example.com/?perf=1");
    });

    test("parameters already read are dropped", () => {
        expect(addressWithParty("https://play.example.com/?region=sin#k7x2qp", "k7x2qp", ["region"])).toBe("https://play.example.com/#k7x2qp");
        expect(addressWithParty("https://play.example.com/?region=sin&perf=1", undefined, ["region"])).toBe("https://play.example.com/?perf=1");
    });
});

describe("a reload while in a lobby", () => {
    /** A tab's storage, as `sessionStorage` behaves: kept across reloads of the same tab. */
    const tabStorage = () => {
        const items = new Map<string, string>();
        return {
            getItem: (key: string) => items.get(key) ?? null,
            setItem: (key: string, value: string) => { items.set(key, value); },
            removeItem: (key: string) => { items.delete(key); }
        };
    };

    test("an invite link opened in a fresh tab is an invite", () => {
        expect(addressParty("#k7x2qp", tabStorage())).toEqual({ code: "k7x2qp", rejoin: false });
        expect(addressParty("#k7x2qp", undefined)).toEqual({ code: "k7x2qp", rejoin: false });
    });

    test("the code the tab wrote itself is a rejoin, not an invite", () => {
        const tab = tabStorage();
        rememberAddressParty(tab, "k7x2qp"); // the lobby answered with its code
        expect(addressParty("#k7x2qp", tab)).toEqual({ code: "k7x2qp", rejoin: true });
    });

    test("another code pasted into the same tab is an invite", () => {
        const tab = tabStorage();
        rememberAddressParty(tab, "k7x2qp");
        expect(addressParty("#zz99aa", tab)).toEqual({ code: "zz99aa", rejoin: false });
    });

    test("after leaving, the same code is an invite again", () => {
        const tab = tabStorage();
        rememberAddressParty(tab, "k7x2qp");
        rememberAddressParty(tab, undefined); // left or kicked: the address is cleared
        expect(addressParty("#k7x2qp", tab)).toEqual({ code: "k7x2qp", rejoin: false });
    });

    test("no code in the address, or storage the browser blocks", () => {
        const tab = tabStorage();
        rememberAddressParty(tab, "k7x2qp");
        expect(addressParty("", tab)).toBeUndefined();
        expect(addressParty("#tgWebAppData=x", tab)).toBeUndefined();

        const blocked = {
            getItem: (): string | null => { throw new Error("blocked"); },
            setItem: (): void => { throw new Error("blocked"); },
            removeItem: (): void => { throw new Error("blocked"); }
        };
        expect(() => rememberAddressParty(blocked, "k7x2qp")).not.toThrow();
        expect(addressParty("#k7x2qp", blocked)).toEqual({ code: "k7x2qp", rejoin: false });
    });
});

describe("matchmaking retries when every match is full", () => {
    test("a few pauses, growing, then give up", () => {
        expect(MATCHMAKING_RETRY_DELAYS.length).toBeGreaterThanOrEqual(2);
        expect(MATCHMAKING_RETRY_DELAYS.length).toBeLessThanOrEqual(5);
        for (let i = 1; i < MATCHMAKING_RETRY_DELAYS.length; i++) {
            expect(MATCHMAKING_RETRY_DELAYS[i]).toBeGreaterThanOrEqual(MATCHMAKING_RETRY_DELAYS[i - 1]);
        }
        // the whole wait stays short enough to sit through
        expect(MATCHMAKING_RETRY_DELAYS.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(20000);

        expect(matchmakingRetryDelay(0)).toBe(MATCHMAKING_RETRY_DELAYS[0]);
        expect(matchmakingRetryDelay(MATCHMAKING_RETRY_DELAYS.length - 1)).toBe(MATCHMAKING_RETRY_DELAYS.at(-1));
        expect(matchmakingRetryDelay(MATCHMAKING_RETRY_DELAYS.length)).toBeUndefined();
        expect(matchmakingRetryDelay(-1)).toBeUndefined();
        expect(matchmakingRetryDelay(0.5)).toBeUndefined();
    });

    test("the waiting line for too many tries is no longer than the one for full matches", () => {
        // The line sits under the spinner above Play with friends; the full-matches
        // line fits on one line on a phone held sideways (844 px wide), so this one must too
        const english = readFileSync(join(__dirname, "../../client/src/translations/en.hjson"), "utf8");
        const line = (key: string): string => (new RegExp(`^"${key}": "([^"]+)"$`, "m").exec(english)?.[1] ?? "")
            .replace("<attempt>", "3").replace("<total>", "3");
        expect(line("servers_busy_retry").length).toBeGreaterThan(0);
        expect(line("network_busy_retry").length).toBeGreaterThan(0);
        expect(line("network_busy_retry").length).toBeLessThanOrEqual(line("servers_busy_retry").length);
    });
});

describe("a refused lobby", () => {
    test("the HTTP status of the same request says why", () => {
        expect(lobbyRefusal(404)).toBe("gone");
        expect(lobbyRefusal(403)).toBe("locked");
        expect(lobbyRefusal(409)).toBe("full");
        expect(lobbyRefusal(429)).toBe("busy");
    });

    test("without a status, the close reason", () => {
        expect(lobbyRefusal(undefined, "Lobby is full or closed")).toBe("full");
        expect(lobbyRefusal(426, "Party lobbies are off")).toBe("off");
        expect(lobbyRefusal(undefined, "")).toBe("unknown");
        expect(lobbyRefusal(undefined)).toBe("unknown");
    });

    test("a 429 for too many lobby requests means waiting, not closing a lobby", () => {
        expect(lobbyRefusal(429, "", "Too many lobby requests; try again later")).toBe("wait");
        expect(lobbyRefusal(429, "", "Too many lobbies open")).toBe("busy");
    });

    test("a 429 for too many unknown codes means waiting too", () => {
        expect(lobbyRefusal(429, "", "Too many unknown lobby codes; try again later")).toBe("wait");
    });
});

describe("deferred", () => {
    test("resolves once; a rejection nobody waits for is harmless", async() => {
        const a = deferred<string>();
        a.resolve("one");
        a.reject(new Error("too late"));
        expect(await a.promise).toBe("one");

        const b = deferred<string>();
        b.reject(new Error("no lobby"));
        await expect(b.promise).rejects.toThrow("no lobby");
    });
});

describe("the team panel", () => {
    test("a team of one has no panel: the server's list holds the player", () => {
        expect(hasTeammates([{ id: 7 }], 7)).toBe(false);
        expect(hasTeammates([], 7)).toBe(false);
    });

    test("anyone else in the list shows it", () => {
        expect(hasTeammates([{ id: 7 }, { id: 9 }], 7)).toBe(true);
        // watching a bot: the list is the bot's team, and the bot is the one watched
        expect(hasTeammates([{ id: 12 }], 12)).toBe(false);
        expect(hasTeammates([{ id: 12 }], undefined)).toBe(true);
    });
});

describe("opening a lobby", () => {
    test("an attempt closed while it waits does not open a socket when it resumes", () => {
        const attempts = new LobbyAttempts();
        const first = attempts.begin();
        expect(attempts.opening).toBe(true);

        attempts.cancel(); // the lobby is closed with X during the wait
        expect(attempts.opening).toBe(false);

        const second = attempts.begin(); // and Play with friends is tapped again
        expect(attempts.finish(first)).toBe(false); // the first wait ends: stale
        expect(attempts.opening).toBe(true); // the second is still waiting
        expect(attempts.finish(second)).toBe(true);
        expect(attempts.opening).toBe(false);
    });

    test("a closed attempt stays closed even with no new one", () => {
        const attempts = new LobbyAttempts();
        const only = attempts.begin();
        attempts.cancel();
        expect(attempts.finish(only)).toBe(false);
        expect(attempts.opening).toBe(false);
    });
});

describe("a late answer about a refused lobby", () => {
    test("on an idle menu it brings the menu back with the message", () => {
        expect(refusalOutcome({ lobbyOpen: false, joining: false, inMatch: false })).toBe("menu");
    });

    test("while a match is being joined it only shows the message", () => {
        expect(refusalOutcome({ lobbyOpen: false, joining: true, inMatch: false })).toBe("message");
    });

    test("in a match, or with another lobby open, it does nothing", () => {
        expect(refusalOutcome({ lobbyOpen: false, joining: false, inMatch: true })).toBe("none");
        expect(refusalOutcome({ lobbyOpen: false, joining: true, inMatch: true })).toBe("none");
        expect(refusalOutcome({ lobbyOpen: true, joining: false, inMatch: false })).toBe("none");
    });
});

describe("plain Play when its region gave no game", () => {
    test("a full region is left for the next one, and the player is told the matches are full", () => {
        expect(plainPlayRefusal("no_game_available", true)).toEqual({ moveOn: true, message: "servers_busy" });
    });

    test("a region that only refused this address for asking too often is not left", () => {
        expect(plainPlayRefusal("rate_limited", false)).toEqual({ moveOn: false, message: "network_busy" });
    });

    test("a region that said it is full is left even when its last answer was that refusal", () => {
        expect(plainPlayRefusal("rate_limited", true)).toEqual({ moveOn: true, message: "servers_busy" });
    });

    test("a region that did not answer, or refused for another reason, is left with the plain error", () => {
        expect(plainPlayRefusal(undefined, false)).toEqual({ moveOn: true, message: "msg_err_finding" });
        expect(plainPlayRefusal("origin_not_allowed", false)).toEqual({ moveOn: true, message: "msg_err_finding" });
    });

    test("a region that said it is full and then did not answer, or refused for another reason, is left as full", () => {
        expect(plainPlayRefusal(undefined, true)).toEqual({ moveOn: true, message: "servers_busy" });
        expect(plainPlayRefusal("update_required", true)).toEqual({ moveOn: true, message: "servers_busy" });
    });

    test("a last answer of no free match counts as full by itself", () => {
        expect(plainPlayRefusal("no_game_available", false)).toEqual({ moveOn: true, message: "servers_busy" });
    });
});
