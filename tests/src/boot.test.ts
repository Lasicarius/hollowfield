// Start-up progress (client/src/scripts/utils/boot.ts), the build's boot manifest helpers
// (client/vite/plugins/boot-plugin.ts) and the app shell bridge's plain parts
// (client/src/scripts/utils/nativeShell.ts). Run with `bun test src/boot.test.ts` from tests/.
import { describe, expect, test } from "@jest/globals";
import {
    Boot,
    type BootManifest,
    BootProgress,
    DownloadFailed,
    formatMegabytes,
    isPermanentStatus,
    NOMINAL_BYTES,
    parseManifest,
    PERMANENT_ATTEMPTS,
    retryDelay,
    sheetFiles,
    totals,
    withRetries
} from "../../client/src/scripts/utils/boot";
import { deferStylesheets, fillLoader, prepareMark, readTips } from "../../client/vite/plugins/boot-html";
import { installShellApi, onLifecycle, onOpenInvite, onPower, post, startShellBoot, throttle } from "../../client/src/scripts/utils/nativeShell";

const manifest: BootManifest = {
    v: 1,
    entry: [
        { f: "scripts/main-a.js", b: 300_000 },
        { f: "scripts/vendor-b.js", b: 350_000 },
        { f: "styles/main-c.css", b: 30_000 }
    ],
    text: [{ f: "scripts/virtual_translations-en-d.js", b: 10_000 }],
    sheets: {
        normal: {
            low: {
                data: { f: "scripts/low-normal.js", b: 20_000 },
                images: [
                    { f: "img/atlases/normal@0.5x-1.webp", b: 1_000_000 },
                    { f: "img/atlases/normal@0.5x-2.webp", b: 1_200_000 }
                ]
            },
            high: {
                data: { f: "scripts/high-normal.js", b: 21_000 },
                images: [
                    { f: "img/atlases/normal-1.webp", b: 2_000_000 },
                    { f: "img/atlases/normal-2.webp", b: 2_100_000 }
                ]
            }
        }
    },
    sounds: { normal: { f: "audio/atlases/normal-e.mp3", b: 6_400_000 } },
    music: { menu_music: "audio/atlases/menu_music-12345678.mp3" }
};

describe("manifest", () => {
    test("the development placeholder and garbage are not a manifest", () => {
        expect(parseManifest("__BOOT_MANIFEST__")).toBeUndefined();
        expect(parseManifest(undefined)).toBeUndefined();
        expect(parseManifest({ v: 2, entry: [], text: [], sheets: {}, sounds: {} })).toBeUndefined();
        expect(parseManifest({ v: 1, entry: [{ f: "x", b: -1 }], text: [], sheets: {}, sounds: {} })).toBeUndefined();
        expect(parseManifest(manifest)).toBe(manifest);
    });

    test("a phone (low resolution) and a desktop (high resolution) fetch different totals", () => {
        const menu = 680_000 + 10_000 + NOMINAL_BYTES.servers + NOMINAL_BYTES.graphics;
        const phone = totals(manifest, { mode: "normal", soundSet: "normal", highRes: false });
        expect(phone).toEqual({ menu, match: 20_000 + 2_200_000 + 6_400_000, map: 2_220_000, sounds: 6_400_000 });
        const desktop = totals(manifest, { mode: "normal", soundSet: "normal", highRes: true });
        expect(desktop).toEqual({ menu, match: 21_000 + 4_100_000 + 6_400_000, map: 4_121_000, sounds: 6_400_000 });
    });

    test("the web fonts the menu draws with count toward the menu", () => {
        const withFonts: BootManifest = { ...manifest, fonts: [{ f: "fonts/Inter-Regular.woff2", b: 111_000 }] };
        expect(parseManifest(withFonts)).toBe(withFonts);
        expect(parseManifest({ ...manifest, fonts: [{ f: "x" }] })).toBeUndefined();
        const phone = { mode: "normal", soundSet: "normal", highRes: false };
        expect(totals(withFonts, phone).menu - totals(manifest, phone).menu).toBe(111_000);
    });

    test("a mode the build did not pack has no sprite sheet bytes", () => {
        expect(sheetFiles(manifest, { mode: "winter", soundSet: "winter", highRes: false })).toBeUndefined();
        expect(totals(manifest, { mode: "winter", soundSet: "winter", highRes: false }).match).toBe(0);
    });
});

describe("progress", () => {
    test("bytes move the bar in proportion and it never goes down", () => {
        const p = new BootProgress(true);
        p.expect("a", "match", "map", 1000);
        p.expect("b", "match", "sounds", 3000);
        const seen: number[] = [];
        p.received("b", 1500);
        seen.push(p.fraction("match"));
        expect(seen[0]).toBeCloseTo(0.375, 6);
        // A failed attempt starts the file again: the bar holds
        p.received("b", 0);
        seen.push(p.fraction("match"));
        // A late file grows the total: the bar holds
        p.expect("c", "match", "map", 4000);
        seen.push(p.fraction("match"));
        p.finish("a");
        seen.push(p.fraction("match"));
        p.received("b", 3000);
        p.received("c", 4000);
        seen.push(p.fraction("match"));
        for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
        // Short of 1 until the group is declared complete, then exactly 1
        expect(p.fraction("match")).toBeLessThan(1);
        p.complete("match");
        expect(p.fraction("match")).toBe(1);
    });

    test("a cancelled download (a wrong guess) never pulls the bar back", () => {
        const p = new BootProgress(true);
        p.expect("guess", "match", "map", 1000);
        p.received("guess", 800);
        const before = p.fraction("match");
        p.drop("guess");
        p.expect("right", "match", "map", 1000);
        expect(p.fraction("match")).toBe(before);
        p.received("right", 900);
        expect(p.fraction("match")).toBeCloseTo(0.9, 6);
    });

    test("a step that was not in the manifest does not block completion", () => {
        const p = new BootProgress(true);
        p.expect("known", "menu", "page", 1000);
        // Not in the manifest: no expected size, weight 0
        p.expect("extra", "menu", "text");
        p.finish("known");
        expect(p.fraction("menu")).toBe(0.99);
        p.received("extra", 50_000, 50_000);
        expect(p.fraction("menu")).toBe(0.99);
        // Its bytes still show in the counts once it reported a size
        expect(p.bytes("menu", "text")).toEqual({ loaded: 50_000, total: 50_000 });
        p.complete("menu");
        expect(p.fraction("menu")).toBe(1);
    });

    test("without a manifest every file counts as one unit", () => {
        const p = new BootProgress(false);
        p.expect("one", "match", "map");
        p.expect("two", "match", "map");
        p.expect("sound", "match", "sounds", 6_400_000);
        p.finish("one");
        expect(p.fraction("match")).toBeCloseTo(1 / 3, 6);
        // A streamed file that reports its length moves within its unit
        p.received("sound", 3_200_000, 6_400_000);
        expect(p.fraction("match")).toBeCloseTo(1 / 3 + 0.5 / 3, 6);
        p.finish("two");
        p.finish("sound");
        expect(p.allDone("match")).toBe(true);
    });

    test("the current step follows the bar's order", () => {
        const p = new BootProgress(true);
        p.expect("servers", "menu", "servers", 10);
        p.expect("text", "menu", "text", 10);
        expect(p.current("menu")).toBe("text");
        p.finish("text");
        expect(p.current("menu")).toBe("servers");
        p.finish("servers");
        expect(p.current("menu")).toBeUndefined();
    });

    test("megabytes for the label", () => {
        expect(formatMegabytes({ loaded: 1_400_000, total: 2_200_000 })).toBe("1.4 of 2.2 MB");
        expect(formatMegabytes({ loaded: 3_000_000, total: 2_000_000 })).toBe("3.0 of 3.0 MB");
    });

    test("retries wait longer each time, up to 15 s", () => {
        expect([0, 1, 2, 3, 4, 5, 10].map(retryDelay)).toEqual([1000, 2000, 4000, 8000, 15000, 15000, 15000]);
    });
});

describe("build helpers", () => {
    test("the tips come from the menu's tip line", () => {
        const tips = readTips();
        expect(tips.length).toBeGreaterThanOrEqual(5);
        expect(tips.every(tip => tip.length > 0 && !tip.includes("\""))).toBe(true);
        expect(readTips("const marqueeTexts = [\n  \"One!\",\n  \"Say \\\"two\\\"\"\n];")).toEqual(["One!", "Say \"two\""]);
        expect(readTips("nothing here")).toEqual([]);
    });

    test("the studio mark is cleaned and its part ids become data attributes", () => {
        const svg = "<?xml version=\"1.0\"?><!-- c --><svg viewBox=\"0 0 712 509.6\" onload=\"x()\"><path id=\"ab-a\" d=\"M0 0\"/><script>x()</script></svg>";
        expect(prepareMark(svg, "class=\"m\"")).toBe("<svg class=\"m\" viewBox=\"0 0 712 509.6\"><path data-part=\"ab-a\" d=\"M0 0\"/></svg>");
        expect(prepareMark("<html></html>", "")).toBeUndefined();
    });

    test("without the overlay there is no studio mark and nothing else changes", () => {
        const page = "<script>var t = <!--boot:tips-->;</script><p><!--boot:tip--></p><div><!--boot:mark--></div><div><!--boot:mark-intro--></div>";
        expect(fillLoader(page, ["A </script> tip"], undefined))
            .toBe("<script>var t = [\"A \\u003c/script> tip\"];</script><p>A &lt;/script&gt; tip</p><div></div><div></div>");
        const withMark = fillLoader(page, [], "<svg role=\"img\" aria-label=\"Mark\"><path id=\"ab-b\"/></svg>");
        expect(withMark).toContain("<svg class=\"boot-mark\" focusable=\"false\" role=\"img\" aria-label=\"Mark\">");
        expect(withMark).toContain("<svg class=\"boot-intro-mark\" aria-hidden=\"true\" focusable=\"false\"><path data-part=\"ab-b\"/></svg>");
    });

    test("stylesheets load without blocking the first paint", () => {
        expect(deferStylesheets("<link rel=\"stylesheet\" crossorigin href=\"/styles/main-x.css\">"))
            .toBe("<link rel=\"preload\" as=\"style\" crossorigin href=\"/styles/main-x.css\" data-boot-style onload=\"this.onload=null;this.rel='stylesheet'\">");
        expect(deferStylesheets("<link rel=\"icon\" href=\"/a.svg\">")).toBe("<link rel=\"icon\" href=\"/a.svg\">");
    });
});

describe("app shell bridge", () => {
    test("post does nothing and never throws outside an app shell", () => {
        expect(() => post({ type: "ready" })).not.toThrow();
    });

    test("throttle sends at most once per interval and always the newest value last", async() => {
        const sent: number[] = [];
        let now = 0;
        const send = throttle<number>(value => sent.push(value), 100, () => now);
        send(1);
        send(2);
        send(3);
        expect(sent).toEqual([1]);
        now = 100;
        await new Promise(resolve => setTimeout(resolve, 120));
        expect(sent).toEqual([1, 3]);
    });

    test("calls made before anyone listens reach listeners that come later", () => {
        const page = globalThis as unknown as { window?: unknown };
        page.window ??= globalThis;
        const queued: [string, unknown][] = [["lifecycle", "background"], ["openInvite", { region: "eu", code: "ABCD" }], ["power", { lowPower: true }]];
        (globalThis as unknown as { __shell: unknown }).__shell = { q: queued };
        installShellApi();
        const shell = (globalThis as unknown as { __shell: { openInvite(i: unknown): void, lifecycle(s: string): void } }).__shell;
        shell.openInvite({ code: "EFGH" });
        shell.openInvite({ code: "" });
        shell.lifecycle("sideways");

        const states: string[] = [];
        onLifecycle(state => states.push(state));
        expect(states).toEqual(["background"]);
        const invites: unknown[] = [];
        onOpenInvite(invite => invites.push(invite));
        expect(invites).toEqual([{ region: "eu", code: "ABCD" }, { code: "EFGH" }]);
        const power: unknown[] = [];
        onPower(state => power.push(state));
        expect(power).toEqual([{ lowPower: true }]);

        shell.lifecycle("foreground");
        expect(states).toEqual(["background", "foreground"]);
    });
});

describe("downloads and failures", () => {
    // The page parts the boot module touches while downloading
    const page = globalThis as unknown as { window?: unknown, fetch: typeof fetch };
    page.window ??= globalThis;
    const realFetch = page.fetch;

    test("a missing file (404) is permanent; timeouts, rate limits and server errors are not", () => {
        expect([403, 404, 410].every(isPermanentStatus)).toBe(true);
        expect([200, 408, 429, 500, 503].some(isPermanentStatus)).toBe(false);
    });

    test("a module that fails is asked for again, and the last error stands", async() => {
        let calls = 0;
        const noWait = (): Promise<void> => Promise.resolve();
        await expect(withRetries(() => (++calls < 2 ? Promise.reject(new Error("once")) : Promise.resolve("ok")), 3, noWait)).resolves.toBe("ok");
        expect(calls).toBe(2);
        calls = 0;
        await expect(withRetries(() => { calls++; return Promise.reject(new Error("always")); }, 3, noWait)).rejects.toThrow("always");
        expect(calls).toBe(3);
    });

    test("a file that answers 404 ends the download instead of retrying for ever", async() => {
        let calls = 0;
        page.fetch = (() => { calls++; return Promise.resolve(new Response("x", { status: 404 })); }) as unknown as typeof fetch;
        try {
            // The pause between attempts ends early when the browser reports it is online
            const waiting = Boot.take("img/missing.webp", "map");
            setTimeout(() => (globalThis as unknown as EventTarget).dispatchEvent?.(new Event("online")), 10);
            const error = await waiting.then(() => undefined, (e: unknown) => e);
            expect(error).toBeInstanceOf(DownloadFailed);
            expect(calls).toBe(PERMANENT_ATTEMPTS);
        } finally {
            page.fetch = realFetch;
        }
    }, 5000);

    test("bytes handed to their consumer are not kept by the boot module", async() => {
        page.fetch = (() => Promise.resolve(new Response(new Uint8Array(4096)))) as unknown as typeof fetch;
        try {
            const held = Boot.heldDownloads();
            // Started early (no consumer yet): held until someone takes it
            void Boot.download("img/sheet.webp", "map");
            expect(Boot.heldDownloads()).toBe(held + 1);
            const bytes = await Boot.take("img/sheet.webp", "map");
            expect(bytes.byteLength).toBe(4096);
            expect(Boot.heldDownloads()).toBe(held);
        } finally {
            page.fetch = realFetch;
        }
    });

    test("whoever waits for a match hears once that it cannot start, also after the fact", () => {
        const heard: string[] = [];
        Boot.onMatchFailed(what => heard.push(`early ${what}`));
        expect(Boot.matchFailed).toBe(false);
        Boot.failMatch("the sounds");
        Boot.failMatch("a sprite sheet");
        Boot.onMatchFailed(what => heard.push(`late ${what}`));
        expect(Boot.matchFailed).toBe(true);
        expect(heard).toEqual(["early the sounds", "late the sounds"]);
    });
});

describe("app shell start-up messages", () => {
    test("when the loading screen reports progress itself, the module sends no second stream", async() => {
        const page = globalThis as unknown as { window?: unknown, requestAnimationFrame?: (callback: () => void) => number };
        page.window ??= globalThis;
        page.requestAnimationFrame ??= callback => setTimeout(callback, 1) as unknown as number;
        const sent: unknown[] = [];
        const shellPage = globalThis as unknown as { webkit?: unknown };
        shellPage.webkit = { messageHandlers: { shell: { postMessage: (message: unknown) => sent.push(message) } } };
        try {
            let listener: ((fraction: number, label: string) => void) | undefined;
            const shell = startShellBoot({
                painted: () => Promise.resolve(),
                paintedSent: true,
                screenPostsBoot: true,
                onProgress: callback => {
                    listener = callback;
                    callback(0.5, "Loading the text");
                    return () => { listener = undefined; };
                }
            });
            listener?.(0.6, "Reaching the servers");
            await shell.ready();
            // after ready the app hears where the page starts (the match state)
            expect(sent).toEqual([{ type: "ready" }, { type: "match", state: "menu" }]);
        } finally {
            shellPage.webkit = undefined;
        }
    });
});
