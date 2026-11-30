// How the client chooses a region: measuring, ranking, the preference for a region with
// players, the 24-hour memory, a pick by hand against the automatic choice, an invite's
// region for one visit, and the order of the addresses asked for the server list.
// Run with `bun test src/regionChoice.test.ts` from tests/.
import { describe, expect, test } from "@jest/globals";
import {
    bootstrapAddresses,
    CHOICE_MEMORY_MS,
    chooseAutomatic,
    CROWD_LIMIT_MS,
    CROWD_MARGIN_MS,
    failoverRegions,
    FAILOVER_LIMIT_MS,
    isRegionId,
    measureRegion,
    PING_SAMPLES,
    rankRegions,
    readRemembered,
    rememberedText,
    resolveRegion,
    signalLevel,
    summarizePings
} from "../../client/src/scripts/utils/regionChoice";
import { inviteRegion, INVITE_REGION_KEY, regionFromSearch, rememberInviteRegion, type PartyCodeStore } from "../../client/src/scripts/utils/partyLink";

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
    /** A stand-in for fetch and the clock: each call takes the next delay; "lose" rejects, "hang" never answers. */
    const fakeNetwork = (delays: Array<number | "lose" | "hang">) => {
        let clock = 0;
        const urls: string[] = [];
        return {
            urls,
            tools: {
                now: () => clock,
                fetch: (url: string): Promise<unknown> => {
                    urls.push(url);
                    const delay = delays.shift();
                    if (delay === "lose" || delay === undefined) return Promise.reject(new Error("lost"));
                    if (delay === "hang") return new Promise(() => { /* never */ });
                    clock += delay;
                    return Promise.resolve({});
                },
                timeoutMs: 20,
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
});
