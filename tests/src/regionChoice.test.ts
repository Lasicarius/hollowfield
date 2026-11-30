// How the client chooses a region: measuring, ranking, the preference for a region with
// players, the 24-hour memory, a pick by hand against the automatic choice, an invite's
// region for one visit, and the order of the addresses asked for the server list.
// Run with `bun test src/regionChoice.test.ts` from tests/.
import { describe, expect, test } from "@jest/globals";
import {
    bootstrapAddresses,
    CHOICE_MEMORY_MS,
    chooseAutomatic,
    cleanRegionList,
    CROWD_LIMIT_MS,
    CROWD_MARGIN_MS,
    failoverRegions,
    FAILOVER_LIMIT_MS,
    isPingAnswer,
    isRegionId,
    MAX_REGIONS,
    measureRegion,
    PING_SAMPLES,
    PING_TIMEOUT_MS,
    PING_WARMUP_TIMEOUT_MS,
    plainOrigin,
    rankRegions,
    readRemembered,
    rememberedText,
    resolveRegion,
    SIGNAL_FAIR_MS,
    SIGNAL_GOOD_MS,
    signalLevel,
    summarizePings,
    versionUse
} from "../../client/src/scripts/utils/regionChoice";
import { inviteRegion, inviteRegionAtStart, INVITE_REGION_KEY, OWN_ADDRESS_PARTY_KEY, regionFromSearch, rememberAddressParty, rememberInviteRegion, type PartyCodeStore } from "../../client/src/scripts/utils/partyLink";

describe("the numbers the choice is built on", () => {
    // Written out on purpose: a change to any of them is a change of behaviour, not a refactor
    test("crowd margin 20 ms, crowd limit 80 ms, failover limit 100 ms", () => {
        expect(CROWD_MARGIN_MS).toBe(20);
        expect(CROWD_LIMIT_MS).toBe(80);
        expect(FAILOVER_LIMIT_MS).toBe(100);
    });

    test("four timed pings of at most 2 s each after a warm-up of at most 4 s", () => {
        expect(PING_SAMPLES).toBe(4);
        expect(PING_TIMEOUT_MS).toBe(2000);
        expect(PING_WARMUP_TIMEOUT_MS).toBe(4000);
    });

    test("the automatic choice is remembered for 24 hours", () => {
        expect(CHOICE_MEMORY_MS).toBe(24 * 60 * 60 * 1000);
    });

    test("good under 60 ms, fair under 120 ms; at most 13 regions", () => {
        expect(SIGNAL_GOOD_MS).toBe(60);
        expect(SIGNAL_FAIR_MS).toBe(120);
        expect(MAX_REGIONS).toBe(13);
    });

    test("the rules at literal edges", () => {
        // 20 ms slower and under 80 ms: the fuller region; 21 ms slower: the nearest
        expect(chooseAutomatic([{ id: "eu", best: 40, players: 0 }, { id: "us", best: 60, players: 2 }])).toBe("us");
        expect(chooseAutomatic([{ id: "eu", best: 40, players: 0 }, { id: "us", best: 61, players: 2 }])).toBe("eu");
        // 79 ms is under the crowd limit, 80 ms is not
        expect(chooseAutomatic([{ id: "eu", best: 65, players: 0 }, { id: "us", best: 79, players: 2 }])).toBe("us");
        expect(chooseAutomatic([{ id: "eu", best: 65, players: 0 }, { id: "us", best: 80, players: 2 }])).toBe("eu");
        // 99 ms is a place to move to, 100 ms is not
        expect(failoverRegions("eu", [{ id: "eu", best: 20 }, { id: "us", best: 99 }, { id: "sg", best: 100 }])).toEqual(["us"]);
        // remembered 23:59 ago: kept; 24:00 ago: forgotten
        const now = 1_800_000_000_000;
        expect(readRemembered(rememberedText({ region: "eu", ping: 30, measuredAt: now - (24 * 3600 - 60) * 1000 }), now)).toBeDefined();
        expect(readRemembered(rememberedText({ region: "eu", ping: 30, measuredAt: now - 24 * 3600 * 1000 }), now)).toBeUndefined();
    });
});

describe("summarizing the timed requests", () => {
    test("the smallest ranks, the median is shown", () => {
        expect(summarizePings([40, 31, 35, 90])).toEqual({ best: 31, median: 38, lost: 0 });
        expect(summarizePings([50, 20, 30])).toEqual({ best: 20, median: 30, lost: 0 });
    });

    test("lost and timed-out requests are left out and counted", () => {
        expect(summarizePings([undefined, 42, undefined, 40])).toEqual({ best: 40, median: 41, lost: 2 });
        expect(summarizePings([undefined, undefined, 77, undefined])).toEqual({ best: 77, median: 77, lost: 3 });
    });

    test("nothing back means no time at all", () => {
        expect(summarizePings([undefined, undefined, undefined, undefined])).toBeUndefined();
        expect(summarizePings([])).toBeUndefined();
    });

    test("nonsense values count as lost", () => {
        expect(summarizePings([Number.NaN, -5, Infinity, 12])).toEqual({ best: 12, median: 12, lost: 3 });
    });
});

describe("ranking", () => {
    test("nearest first; regions without a time last, in their order", () => {
        expect(rankRegions([
            { id: "us", best: 90 },
            { id: "gulf" },
            { id: "eu", best: 30 },
            { id: "sg" },
            { id: "asia", best: 60 }
        ])).toEqual(["eu", "asia", "us", "gulf", "sg"]);
    });

    test("equal times keep the server's order", () => {
        expect(rankRegions([{ id: "b", best: 40 }, { id: "a", best: 40 }])).toEqual(["b", "a"]);
    });
});

describe("the automatic choice", () => {
    test("the nearest when nobody is playing anywhere", () => {
        expect(chooseAutomatic([{ id: "eu", best: 30, players: 0 }, { id: "us", best: 45, players: 0 }])).toBe("eu");
    });

    test("nothing measured: no choice", () => {
        expect(chooseAutomatic([{ id: "eu" }, { id: "us" }])).toBeUndefined();
        expect(chooseAutomatic([])).toBeUndefined();
    });

    test("a region with players within the margin and under the limit is preferred", () => {
        expect(chooseAutomatic([{ id: "eu", best: 30, players: 0 }, { id: "us", best: 30 + CROWD_MARGIN_MS, players: 3 }])).toBe("us");
    });

    test("just over the margin: the nearest stays", () => {
        expect(chooseAutomatic([{ id: "eu", best: 30, players: 0 }, { id: "us", best: 30 + CROWD_MARGIN_MS + 1, players: 50 }])).toBe("eu");
    });

    test("at the limit or above: no crowd is worth it", () => {
        expect(chooseAutomatic([{ id: "eu", best: CROWD_LIMIT_MS - 10, players: 0 }, { id: "us", best: CROWD_LIMIT_MS, players: 9 }])).toBe("eu");
        expect(chooseAutomatic([{ id: "eu", best: CROWD_LIMIT_MS - 10, players: 0 }, { id: "us", best: CROWD_LIMIT_MS - 1, players: 9 }])).toBe("us");
    });

    test("the fuller of two candidates wins; equal crowds go to the nearer", () => {
        expect(chooseAutomatic([
            { id: "eu", best: 30, players: 2 },
            { id: "us", best: 40, players: 7 },
            { id: "uk", best: 35, players: 5 }
        ])).toBe("us");
        expect(chooseAutomatic([
            { id: "eu", best: 30, players: 0 },
            { id: "us", best: 45, players: 4 },
            { id: "uk", best: 40, players: 4 }
        ])).toBe("uk");
    });

    test("the nearest keeps its place when it is at least as full", () => {
        expect(chooseAutomatic([{ id: "eu", best: 30, players: 6 }, { id: "us", best: 35, players: 6 }])).toBe("eu");
    });

    test("regions without a time take no part", () => {
        expect(chooseAutomatic([{ id: "eu", best: 50, players: 0 }, { id: "us", players: 100 }])).toBe("eu");
    });
});

describe("moving on when a region is full or refuses", () => {
    const candidates = [
        { id: "eu", best: 30 },
        { id: "us", best: 85 },
        { id: "gulf", best: 60 },
        { id: "sg", best: FAILOVER_LIMIT_MS },
        { id: "far" }
    ];

    test("the others under the limit, nearest first", () => {
        expect(failoverRegions("eu", candidates)).toEqual(["gulf", "us"]);
    });

    test("regions already tried are left out", () => {
        expect(failoverRegions("eu", candidates, new Set(["eu", "gulf"]))).toEqual(["us"]);
        expect(failoverRegions("eu", candidates, new Set(["gulf", "us"]))).toEqual([]);
    });
});

describe("remembering the automatic choice for 24 hours", () => {
    const now = 1_800_000_000_000;

    test("a fresh choice comes back as it was stored", () => {
        const choice = { region: "eu", ping: 38, measuredAt: now - 1000 };
        expect(readRemembered(rememberedText(choice), now)).toEqual(choice);
    });

    test("24 hours old, it is forgotten", () => {
        expect(readRemembered(rememberedText({ region: "eu", ping: 38, measuredAt: now - CHOICE_MEMORY_MS }), now)).toBeUndefined();
        expect(readRemembered(rememberedText({ region: "eu", ping: 38, measuredAt: now - CHOICE_MEMORY_MS + 1 }), now)).toBeDefined();
    });

    test("a time in the future (a clock set back) is not trusted", () => {
        expect(readRemembered(rememberedText({ region: "eu", ping: 38, measuredAt: now + 60_000 }), now)).toBeUndefined();
    });

    test("damaged or foreign values are ignored", () => {
        for (const text of [null, "", "{", "[]", "42", '{"region":"eu"}', '{"region":"<b>","ping":1,"measuredAt":1}', '{"region":"eu","ping":-1,"measuredAt":1}']) {
            expect(readRemembered(text, now)).toBeUndefined();
        }
    });
});

describe("which region is used", () => {
    const available = ["sg", "eu", "us"];

    test("automatic: this visit's measurement, else the remembered one, else the server the list came from", () => {
        const remembered = { region: "us", ping: 80, measuredAt: 0 };
        expect(resolveRegion({ available, manual: "", measured: "eu", remembered, fallback: "sg" })).toEqual({ id: "eu", source: "auto" });
        expect(resolveRegion({ available, manual: "", remembered, fallback: "sg" })).toEqual({ id: "us", source: "auto" });
        expect(resolveRegion({ available, manual: "", fallback: "sg" })).toEqual({ id: "sg", source: "auto" });
    });

    test("a pick by hand wins over the measurement and the memory", () => {
        expect(resolveRegion({ available, manual: "us", measured: "eu", remembered: { region: "eu", ping: 30, measuredAt: 0 }, fallback: "sg" }))
            .toEqual({ id: "us", source: "manual" });
    });

    test("a pick by hand of a region that is not answering is passed over, not lost", () => {
        expect(resolveRegion({ available: ["sg", "eu"], manual: "us", measured: "eu", fallback: "sg" })).toEqual({ id: "eu", source: "auto" });
    });

    test("an invite's region wins over everything while it answers", () => {
        expect(resolveRegion({ available, invite: "sg", manual: "us", measured: "eu", fallback: "eu" })).toEqual({ id: "sg", source: "invite" });
        expect(resolveRegion({ available: ["eu", "us"], invite: "sg", manual: "us", fallback: "eu" })).toEqual({ id: "us", source: "manual" });
    });

    test("a remembered region that is gone gives way to the server the list came from", () => {
        expect(resolveRegion({ available: ["sg", "eu"], remembered: { region: "us", ping: 20, measuredAt: 0 }, fallback: "sg" })).toEqual({ id: "sg", source: "auto" });
    });

    test("the list's own server missing: the first that answered; none: nothing", () => {
        expect(resolveRegion({ available: ["eu", "us"], fallback: "sg" })).toEqual({ id: "eu", source: "auto" });
        expect(resolveRegion({ available: [], manual: "eu", fallback: "sg" })).toBeUndefined();
    });
});

describe("an invite's region holds for one visit", () => {
    class MemoryStore implements PartyCodeStore {
        readonly items = new Map<string, string>();
        getItem(key: string): string | null { return this.items.get(key) ?? null; }
        setItem(key: string, value: string): void { this.items.set(key, value); }
        removeItem(key: string): void { this.items.delete(key); }
    }

    test("read from the address's query string", () => {
        expect(regionFromSearch("?region=eu")).toBe("eu");
        expect(regionFromSearch("?language=en&region=us-east")).toBe("us-east");
        expect(regionFromSearch("")).toBeUndefined();
        expect(regionFromSearch("?region=")).toBeUndefined();
        expect(regionFromSearch("?region=<script>")).toBeUndefined();
        expect(regionFromSearch(`?region=${"a".repeat(33)}`)).toBeUndefined();
    });

    test("kept in the tab's own storage, never in the settings, and forgotten on leaving the party", () => {
        const tab = new MemoryStore();
        rememberInviteRegion(tab, "us");
        expect(inviteRegion(tab)).toBe("us");
        expect([...tab.items.keys()]).toEqual([INVITE_REGION_KEY]);
        rememberInviteRegion(tab, undefined);
        expect(inviteRegion(tab)).toBeUndefined();
        expect(tab.items.size).toBe(0);
    });

    test("a new tab (a new visit) has no invite region", () => {
        expect(inviteRegion(new MemoryStore())).toBeUndefined();
    });

    test("at start-up: the address's region, kept for a reload in that party's lobby", () => {
        const tab = new MemoryStore();
        expect(inviteRegionAtStart("?region=asia", "#abc123", tab)).toBe("asia");
        expect(inviteRegion(tab)).toBe("asia");
        // The page joined the lobby and wrote its code into the address, without ?region=
        rememberAddressParty(tab, "abc123");
        expect(inviteRegionAtStart("", "#abc123", tab)).toBe("asia");
        expect(inviteRegion(tab)).toBe("asia");
    });

    test("at start-up: the plain address, or another party's code, is a visit of the player's own", () => {
        for (const [search, hash] of [["", ""], ["?language=en", ""], ["", "#zzz999"], ["", "#tgWebAppData=x"]]) {
            const tab = new MemoryStore();
            tab.setItem(INVITE_REGION_KEY, "asia");
            tab.setItem(OWN_ADDRESS_PARTY_KEY, "abc123");
            expect(inviteRegionAtStart(search, hash, tab)).toBeUndefined();
            expect(tab.getItem(INVITE_REGION_KEY)).toBeNull();
        }
    });

    test("at start-up the player's own settings are never written", () => {
        const tab = new MemoryStore();
        inviteRegionAtStart("?region=asia", "#abc123", tab);
        expect([...tab.items.keys()]).toEqual([INVITE_REGION_KEY]);
    });

    test("an invalid value is neither kept nor read", () => {
        const tab = new MemoryStore();
        rememberInviteRegion(tab, "no spaces");
        expect(tab.items.size).toBe(0);
        tab.setItem(INVITE_REGION_KEY, "<b>");
        expect(inviteRegion(tab)).toBeUndefined();
    });

    test("blocked storage is not an error", () => {
        const blocked: PartyCodeStore = {
            getItem() { throw new Error("blocked"); },
            setItem() { throw new Error("blocked"); },
            removeItem() { throw new Error("blocked"); }
        };
        expect(() => rememberInviteRegion(blocked, "eu")).not.toThrow();
        expect(inviteRegion(blocked)).toBeUndefined();
        expect(inviteRegion(undefined)).toBeUndefined();
    });
});

describe("where the server list is asked for", () => {
    test("the configured address first, then the fallback regions, each once", () => {
        expect(bootstrapAddresses("https://eu.example/", [
            { apiUrl: "https://us.example" },
            { apiUrl: "https://eu.example" },
            { apiUrl: " https://gulf.example// " },
            { apiUrl: "https://us.example/" }
        ])).toEqual(["https://eu.example", "https://us.example", "https://gulf.example"]);
    });

    test("no configured address: the fallbacks alone; nothing at all: nothing", () => {
        expect(bootstrapAddresses("", [{ apiUrl: "https://us.example" }])).toEqual(["https://us.example"]);
        expect(bootstrapAddresses("", [])).toEqual([]);
    });
});

describe("the list a server gives", () => {
    const own = { id: "eu", apiUrl: "https://eu.example" };

    test("only plain http(s) origins: no path, query, user, data:, javascript: or ftp:", () => {
        expect(plainOrigin("https://us.example:8443/")).toBe("https://us.example:8443");
        for (const bad of ["https://us.example/deep/path?x=1", "http://user:pw@us.example", "data:application/json,{}#", "javascript:alert(1)//", "ftp://us.example", "https://us.example#x", 7, undefined]) {
            expect(plainOrigin(bad)).toBeUndefined();
        }
        const { regions, dropped } = cleanRegionList([
            { id: "eu", name: "Europe", apiUrl: "https://eu.example" },
            { id: "data", name: "Data", apiUrl: "data:application/json,{}#" },
            { id: "path", name: "Path", apiUrl: "https://p.example/deep" },
            { id: "us", name: "America", apiUrl: "https://us.example/" }
        ], own);
        expect(regions).toEqual([
            { id: "eu", name: "Europe", apiUrl: "https://eu.example" },
            { id: "us", name: "America", apiUrl: "https://us.example" }
        ]);
        expect(dropped).toBe(2);
    });

    test("each id once and each address once, the first wins", () => {
        const { regions } = cleanRegionList([
            { id: "eu", name: "Europe", apiUrl: "https://eu.example" },
            { id: "eu2", name: "Europe again", apiUrl: "https://eu.example/" },
            { id: "us", name: "America", apiUrl: "https://us.example" },
            { id: "us", name: "Duplicate", apiUrl: "https://us2.example" }
        ], own);
        expect(regions.map(region => region.id)).toEqual(["eu", "us"]);
    });

    test("the answering server comes first, listed or not", () => {
        expect(cleanRegionList([{ id: "us", name: "America", apiUrl: "https://us.example" }], own).regions.map(region => region.id)).toEqual(["eu", "us"]);
        expect(cleanRegionList([{ id: "us", name: "America", apiUrl: "https://us.example" }, { id: "eu", name: "Europe", apiUrl: "https://eu.example" }], own).regions[0])
            .toEqual({ id: "eu", name: "Europe", apiUrl: "https://eu.example" });
        expect(cleanRegionList(undefined, own).regions).toEqual([{ id: "eu", name: "eu", apiUrl: "https://eu.example" }]);
        // The address it answered on is kept even when it is not a plain origin
        expect(cleanRegionList(null, { id: "eu", apiUrl: "https://example.com/api/" }).regions[0].apiUrl).toBe("https://example.com/api");
    });

    test("nonsense entries, names and flags", () => {
        const { regions } = cleanRegionList([null, 7, "x", { id: "bad id", apiUrl: "https://x.example" }, { id: "num", name: 12345, flag: { a: 1 }, apiUrl: "https://n.example" }, { id: "long", name: "x".repeat(5000), apiUrl: "https://l.example" }], own);
        expect(regions).toEqual([
            { id: "eu", name: "eu", apiUrl: "https://eu.example" },
            { id: "num", name: "num", apiUrl: "https://n.example" },
            { id: "long", name: "long", apiUrl: "https://l.example" }
        ]);
    });

    test("at most MAX_REGIONS, the answering server among them", () => {
        const many = Array.from({ length: 500 }, (_, i) => ({ id: `r${i}`, name: `R${i}`, apiUrl: `https://r${i}.example` }));
        const { regions, dropped } = cleanRegionList(many, own);
        expect(regions.length).toBe(13);
        expect(regions[0].id).toBe("eu");
        expect(dropped).toBe(500 - 12);
    });
});

describe("a server's word on this client's version", () => {
    test("only the configured server may send the page to the update screen", () => {
        expect(versionUse(true, "ok")).toBe("offer");
        expect(versionUse(true, "build")).toBe("update");
        expect(versionUse(true, "protocol")).toBe("update");
    });

    test("another region that does not accept this client is simply not offered", () => {
        expect(versionUse(false, "ok")).toBe("offer");
        expect(versionUse(false, "build")).toBe("skip");
        expect(versionUse(false, "protocol")).toBe("skip");
    });
});

describe("the signal and the ids", () => {
    test("good under 60 ms, fair under 120, poor above", () => {
        expect(signalLevel(0)).toBe("good");
        expect(signalLevel(59)).toBe("good");
        expect(signalLevel(60)).toBe("fair");
        expect(signalLevel(119)).toBe("fair");
        expect(signalLevel(120)).toBe("poor");
        expect(signalLevel(undefined)).toBeUndefined();
    });

    test("region ids", () => {
        expect(isRegionId("eu-west")).toBe(true);
        expect(isRegionId("")).toBe(false);
        expect(isRegionId("a b")).toBe(false);
        expect(isRegionId(7)).toBe(false);
    });
});

describe("measuring one region", () => {
    /**
     * A stand-in for fetch and the clock: each call takes the next delay and answers 204;
     * "lose" rejects, "hang" never answers, `{ after, status }` answers with that status.
     */
    const fakeNetwork = (delays: Array<number | "lose" | "hang" | { after: number, status: number }>) => {
        let clock = 0;
        const urls: string[] = [];
        const inits: RequestInit[] = [];
        return {
            urls,
            inits,
            tools: {
                now: () => clock,
                fetch: (url: string, init: RequestInit): Promise<{ status: number }> => {
                    urls.push(url);
                    inits.push(init);
                    const delay = delays.shift();
                    if (delay === "lose" || delay === undefined) return Promise.reject(new Error("lost"));
                    if (delay === "hang") return new Promise(() => { /* never */ });
                    if (typeof delay === "object") {
                        clock += delay.after;
                        return Promise.resolve({ status: delay.status });
                    }
                    clock += delay;
                    return Promise.resolve({ status: 204 });
                },
                timeoutMs: 100,
                warmupTimeoutMs: 20
            }
        };
    };

    test("one uncounted warm-up, then the timed requests, each to its own address", async() => {
        const { urls, tools } = fakeNetwork([500, 40, 31, 35, 90]);
        expect(await measureRegion("https://eu.example/", tools)).toEqual({ best: 31, median: 38, lost: 0 });
        expect(urls).toEqual([
            "https://eu.example/api/ping?w=1",
            ...Array.from({ length: PING_SAMPLES }, (_, i) => `https://eu.example/api/ping?n=${i + 1}`)
        ]);
    });

    test("lost and hanging requests count as lost", async() => {
        const { tools } = fakeNetwork([100, "lose", 50, "hang", 45]);
        expect(await measureRegion("https://eu.example", tools)).toEqual({ best: 45, median: 48, lost: 2 });
    });

    test("no answer to the warm-up: the region is not measured further", async() => {
        const { urls, tools } = fakeNetwork(["lose", 10, 10, 10, 10]);
        expect(await measureRegion("https://down.example", tools)).toBeUndefined();
        expect(urls.length).toBe(1);
    });

    test("every timed request lost: no time", async() => {
        const { tools } = fakeNetwork([10, "lose", "hang", "lose", "lose"]);
        expect(await measureRegion("https://bad.example", tools)).toBeUndefined();
    });

    test("the browser's own network time is used when it has one", async() => {
        const { tools } = fakeNetwork([100, 90, 90, 90, 90]);
        expect(await measureRegion("https://eu.example", { ...tools, networkTime: () => 12 })).toEqual({ best: 12, median: 12, lost: 0 });
        // A network time longer than the wall time cannot be right: the wall time is used
        const second = fakeNetwork([100, 30, 30, 30, 30]);
        expect(await measureRegion("https://eu.example", { ...second.tools, networkTime: () => 500 })).toEqual({ best: 30, median: 30, lost: 0 });
    });

    test("the network time may arrive a moment after the answer: it is waited for", async() => {
        const { tools } = fakeNetwork([100, 90, 90, 90, 90]);
        const later = (): Promise<number> => new Promise(resolve => setTimeout(resolve, 5, 9));
        expect(await measureRegion("https://eu.example", { ...tools, networkTime: later })).toEqual({ best: 9, median: 9, lost: 0 });
    });

    test("an answer that took longer than the limit is lost, unless the network time shows the page was busy", async() => {
        const { tools } = fakeNetwork([5, 10, 130, 12, 11]); // the limit is 100 ms here
        expect(await measureRegion("https://eu.example", tools)).toEqual({ best: 10, median: 11, lost: 1 });
        const busy = fakeNetwork([5, 10, 130, 12, 11]);
        expect(await measureRegion("https://eu.example", { ...busy.tools, networkTime: () => 8 })).toEqual({ best: 8, median: 8, lost: 0 });
    });

    test("an error page or anything but 204 is no answer, and redirects are refused", async() => {
        const { tools, inits } = fakeNetwork([5, { after: 3, status: 500 }, 12, { after: 3, status: 200 }, { after: 3, status: 302 }]);
        expect(await measureRegion("https://eu.example", tools)).toEqual({ best: 12, median: 12, lost: 3 });
        expect(inits.every(init => init.redirect === "error")).toBe(true);
        const broken = fakeNetwork([{ after: 3, status: 500 }, 10, 10, 10, 10]);
        expect(await measureRegion("https://eu.example", broken.tools)).toBeUndefined();
        expect(isPingAnswer({ status: 204 })).toBe(true);
        expect(isPingAnswer({ status: 200 })).toBe(false);
        expect(isPingAnswer({ status: 0 })).toBe(false);
        expect(isPingAnswer(undefined)).toBe(false);
    });
});
