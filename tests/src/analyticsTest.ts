/*
    Checks the analytics store (server/src/analytics.ts) and the dated logs
    (server/src/utils/datedLog.ts), headless and without a server.

    Analytics: a hand-built stream of events over four UTC days whose figures are
    written below as literals; the same report after reopening the database and
    after pruning; malformed events dropped without a throw; an unusable database
    path; the HTML page; and 5,000 seeded random events compared with a separate,
    straightforward computation.

    Dated logs: two processes appending to the same day's file; deleting files
    past the retention period, the undated file of before dated logs included;
    the match log switched off and on.

    The clock is fixed (Date.now is replaced) so the days are known in advance.

    Run with: cd tests && bun src/analyticsTest.ts
    Prints one line per check and exits non-zero if any check fails.
*/

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Runs the checks, or one of the helper modes the checks start as child processes */
async function main(): Promise<void> {
    // ------------------------------------------------------------------ child modes

    const mode = process.argv[2];

    if (mode === "--append-worker") {
        // Appends 2,000 lines to the base path's file for a fixed time
        const [base, tag] = process.argv.slice(3);
        const { DatedLog } = await import("../../server/src/utils/datedLog");
        const log = new DatedLog(base);
        const at = Date.UTC(2026, 10, 29, 12);
        const pad = tag.repeat(900);
        for (let i = 0; i < 2000; i++) log.append({ worker: tag, i, pad }, at);
        process.exit(0);
    }

    if (mode === "--plugin-worker") {
        // Writes one result through the match log plugin, with the match log on or off
        const [dir] = process.argv.slice(4);
        const { default: MatchLogPlugin } = await import("../../server/src/plugins/matchLogPlugin");
        const game = {
            now: Date.UTC(2026, 10, 29, 12),
            id: 0,
            mapName: "village",
            teamMode: 0,
            realPlayersJoined: 1,
            botsJoined: 0,
            aliveCount: 0,
            log: (): void => { /* quiet */ },
            warn: (): void => { /* quiet */ }
        };
        const plugin = new MatchLogPlugin(game as never);
        plugin.record({
            socket: {},
            joined: true,
            resultLogged: false,
            name: "tester",
            playerId: "AAAAAAAAAAAAAAAAAAAAAA",
            platform: undefined,
            isMobile: false,
            buildId: "test",
            kills: 0,
            zombieKills: 0,
            damageDone: 0,
            damageTaken: 0,
            joinTime: game.now - 60_000
        } as never, "won", 1);
        console.log(JSON.stringify(readdirSync(dir)));
        process.exit(0);
    }

    // ------------------------------------------------------------------ config

    const dir = mkdtempSync(join(tmpdir(), "analytics-test-"));
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({
        hostname: "127.0.0.1",
        port: 18340,
        map: "village",
        teamMode: "solo",
        region: { id: "test", name: "Test" },
        identitySecret: "analytics-test-secret",
        matchLog: false
    }));
    process.env.SERVER_CONFIG = configPath;
    delete process.env.MATCH_LOG;
    delete process.env.LOG_RETENTION_DAYS;

    // ------------------------------------------------------------------ fixed clock

    const realNow = Date.now.bind(Date);
    let clock = Date.UTC(2026, 10, 29, 12); // 2026-11-29 12:00:00 UTC
    Date.now = () => clock;

    // Log lines are counted, not shown
    let analyticsLogLines = 0;
    const realLog = console.log.bind(console);
    // Warnings go to standard error
    const realError = console.error.bind(console);
    const quietLog = (...args: unknown[]): void => {
        if (args.some(arg => typeof arg === "string" && arg.includes("Analytics"))) analyticsLogLines++;
        else realLog(...args);
    };

    // ------------------------------------------------------------------ reporting

    let passed = 0;
    let failed = 0;

    function check(name: string, ok: boolean, detail = ""): void {
        if (ok) {
            passed++;
            realLog(`  ok    ${name}${detail ? `  (${detail})` : ""}`);
        } else {
            failed++;
            realLog(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
        }
    }

    const { Analytics } = await import("../../server/src/analytics");
    type AnalyticsEvent = Parameters<typeof Analytics.record>[0];
    type StatsReport = ReturnType<typeof Analytics.stats>;

    // ------------------------------------------------------------------ the hand-built stream

    const at = (date: string, time: string): number => Date.parse(`${date}T${time}Z`);
    const id = (letter: string): string => letter.repeat(22);
    const [A, B, C, D, E] = ["A", "B", "C", "D", "E"].map(id);
    const wd = "web-desktop";
    const wm = "web-mobile";

    const stream: [number, AnalyticsEvent][] = [
        // 2026-11-26: A wins, B loses, an anonymous session, C arrives in the last second
        [at("2026-11-26", "08:00:00"), { kind: "session_start", pid: A, platform: wd, build: "b1" }],
        [at("2026-11-26", "08:01:00"), { kind: "match_start", pid: A, matchId: "m1", platform: wd }],
        [at("2026-11-26", "08:05:00"), { kind: "match_end", pid: A, matchId: "m1", platform: wd, rank: 1, participants: 10, duration: 240, won: true }],
        [at("2026-11-26", "09:00:00"), { kind: "session_start", pid: B, platform: wm }],
        [at("2026-11-26", "09:01:00"), { kind: "match_start", pid: B, matchId: "m2", platform: wm }],
        [at("2026-11-26", "09:04:00"), { kind: "match_end", pid: B, matchId: "m2", platform: wm, rank: 5, participants: 10, duration: 180, won: false }],
        [at("2026-11-26", "10:00:00"), { kind: "session_start", platform: wd }],
        [at("2026-11-26", "10:01:00"), { kind: "match_start", matchId: "m3", platform: wd }],
        [at("2026-11-26", "23:59:59"), { kind: "session_start", pid: C, platform: wd }],
        [at("2026-11-26", "23:59:59"), { kind: "match_start", pid: C, matchId: "m4", platform: wd }],
        // 2026-11-27: C's match ends at midnight (a match end is not a visit), A returns,
        // D arrives from an invite and plays in A's party
        [at("2026-11-27", "00:00:00"), { kind: "match_end", pid: C, matchId: "m4", platform: wd, rank: 2, participants: 8, duration: 60, won: false }],
        [at("2026-11-27", "00:00:00"), { kind: "session_start", pid: A, platform: wd }],
        [at("2026-11-27", "00:00:30"), { kind: "match_start", pid: A, matchId: "m5", platform: wd }],
        [at("2026-11-27", "12:00:00"), { kind: "invite_created", pid: A }],
        [at("2026-11-27", "12:01:00"), { kind: "session_start", pid: D, platform: wm, invited: true }],
        [at("2026-11-27", "12:02:00"), { kind: "invite_joined", pid: D }],
        [at("2026-11-27", "12:03:00"), { kind: "match_start", pid: A, matchId: "m6", platform: wd, party: true }],
        [at("2026-11-27", "12:03:00"), { kind: "match_start", pid: D, matchId: "m6", platform: wm, party: true }],
        [at("2026-11-27", "12:10:00"), { kind: "match_end", pid: A, matchId: "m6", platform: wd, rank: 1, participants: 12, duration: 420, won: true, party: true }],
        [at("2026-11-27", "12:10:00"), { kind: "match_end", pid: D, matchId: "m6", platform: wm, rank: 1, participants: 12, duration: 420, won: true, party: true }],
        [at("2026-11-27", "13:00:00"), { kind: "invite_created" }],
        // 2026-11-28: D returns on another platform, E arrives, an anonymous phone session
        [at("2026-11-28", "10:00:00"), { kind: "session_start", pid: D, platform: wd }],
        [at("2026-11-28", "10:05:00"), { kind: "session_start", pid: E, platform: wd }],
        [at("2026-11-28", "10:06:00"), { kind: "match_start", pid: E, matchId: "m7", platform: wd }],
        [at("2026-11-28", "10:20:00"), { kind: "match_end", pid: E, matchId: "m7", platform: wd, rank: 3, participants: 9, duration: 840, won: false }],
        [at("2026-11-28", "11:00:00"), { kind: "session_start", platform: wm }],
        // 2026-11-29 (today): B comes back two days late, E comes back the next day
        [at("2026-11-29", "01:00:00"), { kind: "session_start", pid: B, platform: wm }],
        [at("2026-11-29", "01:01:00"), { kind: "match_start", pid: B, matchId: "m8", platform: wm }],
        [at("2026-11-29", "02:00:00"), { kind: "session_start", pid: E, platform: wd }]
    ];

    /** One of every kind of mistake; each must be dropped */
    const malformed: unknown[] = [
        null,
        42,
        "session_start",
        {},
        { kind: "page_view", platform: wd },
        { kind: "session_start" },
        { kind: "session_start", platform: "Web Desktop" },
        { kind: "session_start", platform: wd, pid: "short" },
        { kind: "session_start", platform: wd, build: "x".repeat(200) },
        { kind: "session_start", platform: wd, invited: "yes" },
        { kind: "match_start", platform: wd },
        { kind: "match_start", platform: wd, matchId: "has space" },
        { kind: "match_start", platform: wd, matchId: "m9", party: 1 },
        { kind: "match_end", platform: wd, matchId: "m9", rank: 0, participants: 5, duration: 10, won: false },
        { kind: "match_end", platform: wd, matchId: "m9", rank: 6, participants: 5, duration: 10, won: false },
        { kind: "match_end", platform: wd, matchId: "m9", rank: 1, participants: 1.5, duration: 10, won: true },
        { kind: "match_end", platform: wd, matchId: "m9", rank: 1, participants: 5, duration: -1, won: true },
        { kind: "match_end", platform: wd, matchId: "m9", rank: 1, participants: 5, duration: Number.NaN, won: true },
        { kind: "match_end", platform: wd, matchId: "m9", rank: 1, participants: 5, duration: 1e9, won: true },
        { kind: "match_end", platform: wd, matchId: "m9", rank: 1, participants: 5, duration: 10, won: "true" },
        { kind: "invite_created", pid: 123 },
        { kind: "invite_joined", pid: { toString: () => A } }
    ];

    function recordStream(): void {
        for (const [time, event] of stream) Analytics.record(event, time);
    }

    /** The report without the time it was made, for comparing two reports */
    const comparable = (report: StatsReport): string => JSON.stringify({ ...report, generatedAt: 0 });

    // ------------------------------------------------------------------ expected figures (literals)

    const dash = "–";
    const days = ["2026-11-29", "2026-11-28", "2026-11-27", "2026-11-26"];
    /** Table title -> one row per day, newest first: All, web-desktop, web-mobile */
    const expectedTables: Record<string, string[][]> = {
        "Daily players": [["2", "1", "1"], ["2", "2", "0"], ["2", "1", "1"], ["3", "2", "1"]],
        Sessions: [["2", "1", "1"], ["3", "2", "1"], ["2", "1", "1"], ["4", "3", "1"]],
        "Sessions from an invite": [["0", "0", "0"], ["0", "0", "0"], ["1", "0", "1"], ["0", "0", "0"]],
        "Matches started": [["1", "0", "1"], ["1", "1", "0"], ["3", "2", "1"], ["4", "3", "1"]],
        "Matches started from a party": [["0", "0", "0"], ["0", "0", "0"], ["2", "1", "1"], ["0", "0", "0"]],
        "Matches per session": [["0.50", "0.00", "1.00"], ["0.33", "0.50", "0.00"], ["1.50", "2.00", "1.00"], ["1.00", "1.00", "1.00"]],
        "Matches finished": [["0", "0", "0"], ["1", "1", "0"], ["3", "2", "1"], ["2", "1", "1"]],
        "Average match length": [[dash, dash, dash], ["840.0 s", "840.0 s", dash], ["300.0 s", "240.0 s", "420.0 s"], ["210.0 s", "240.0 s", "180.0 s"]],
        "Share of finished matches won": [[dash, dash, dash], ["0.0%", "0.0%", dash], ["66.7%", "50.0%", "100.0%"], ["50.0%", "100.0%", "0.0%"]],
        Invites: [["0", "0"], ["0", "0"], ["2", "1"], ["0", "0"]],
        "New players": [["0", "0", "0"], ["1", "1", "0"], ["1", "0", "1"], ["3", "2", "1"]],
        // New, returned, rate, status, web-desktop rate, web-mobile rate
        "Day-1 return": [
            ["0", dash, dash, "not yet", dash, dash],
            ["1", "1", "100.0%", "provisional", "100.0%", dash],
            ["1", "1", "100.0%", "final", dash, "100.0%"],
            ["3", "1", "33.3%", "final", "50.0%", "0.0%"]
        ],
        "Malformed events dropped": [["23"], ["0"], ["0"], ["0"]]
    };
    const expectedTotals: string[][] = [
        ["Players (distinct ids)", "5"],
        ["Sessions", "11"],
        ["Sessions from an invite", "1"],
        ["Matches started", "9"],
        ["Matches started from a party", "2"],
        ["Matches per session", "0.82"],
        ["Matches finished", "6"],
        ["Average match length", "360.0 s"],
        ["Share of finished matches won", "50.0%"],
        ["Invites created", "2"],
        ["Invites joined", "1"],
        ["New players", "5"],
        ["Day-1 return (days whose next day is over)", "50.0% (2 of 4)"],
        ["Malformed events dropped", "23"]
    ];

    const row = (cells: string[]): string => `<tr>${cells.map(cell => `<td>${cell}</td>`).join("")}</tr>`;

    function section(page: string, title: string): string {
        const start = page.indexOf(`<h2>${title}</h2>`);
        if (start < 0) return "";
        const end = page.indexOf("<h2>", start + 4);
        return page.slice(start, end < 0 ? undefined : end);
    }

    /** Expected rows missing from the page, as text */
    function missingRows(page: string): string[] {
        const missing: string[] = [];
        for (const [title, rows] of Object.entries(expectedTables)) {
            const text = section(page, title);
            rows.forEach((cells, i) => {
                const expected = row([days[i], ...cells]);
                if (!text.includes(expected)) missing.push(`${title}: ${expected}`);
            });
        }
        const totals = section(page, "Totals for the period");
        for (const cells of expectedTotals) {
            if (!totals.includes(row(cells))) missing.push(`Totals: ${row(cells)}`);
        }
        return missing;
    }

    // ------------------------------------------------------------------ analytics: the hand-built stream

    realLog("\nAnalytics: four UTC days built by hand");
    const dbPath = join(dir, "data", "analytics.db");
    console.log = console.error = quietLog;
    Analytics.open(dbPath);
    recordStream();
    let threw = "";
    for (const event of malformed) {
        try {
            Analytics.record(event as AnalyticsEvent, at("2026-11-29", "03:00:00"));
        } catch (e) {
            threw = String(e);
        }
    }
    try {
        // A valid event at an impossible time
        Analytics.record({ kind: "invite_created" }, Number.NaN);
    } catch (e) {
        threw = String(e);
    }
    console.log = realLog;
    console.error = realError;
    check(`${malformed.length + 1} malformed events (every kind, and a bad time) are dropped without a throw`, threw === "", threw);

    const first = Analytics.stats(4);
    const today = first.perDay[0];
    check("the report covers 2026-11-26 to 2026-11-29, newest first, and is stored in a file",
        first.firstDay === "2026-11-26" && first.lastDay === "2026-11-29" && first.perDay.map(d => d.day).join() === days.join() && !first.inMemory,
        `${first.firstDay}..${first.lastDay}, ${first.perDay.map(d => d.day).join(" ")}, inMemory ${first.inMemory}`);
    check("dropped events are counted on the day they were sent", today.dropped === 23 && first.totals.dropped === 23, `${today.dropped}`);

    const byDay = (day: string): StatsReport["perDay"][number] => {
        const found = first.perDay.find(d => d.day === day);
        if (found === undefined) throw new Error(`${day} is missing from the report`);
        return found;
    };
    const d0 = byDay("2026-11-26");
    const d1 = byDay("2026-11-27");
    const d2 = byDay("2026-11-28");
    check("2026-11-26: 3 players, 4 sessions (one anonymous), 4 matches, 2 finished, 210 s average, half won",
        d0.players === 3 && d0.sessions === 4 && d0.matchesStarted === 4 && d0.matchesFinished === 2
        && d0.averageDuration === 210 && d0.wonShare === 0.5 && d0.newPlayers === 3,
        JSON.stringify({ ...d0, platforms: undefined }));
    check("a session at 23:59:59 and a match end at 00:00:00 land on their own days",
        d0.platforms[wd].sessions === 3 && d1.platforms[wd].matchesFinished === 2 && d0.platforms[wd].matchesFinished === 1);
    check("day-1 return of 2026-11-26 is 1 of 3 (A came back, B came back too late, C only finished a match)",
        d0.returned === 1 && d0.returnRate === 1 / 3 && !d0.returnProvisional, `${d0.returned} / ${d0.newPlayers}`);
    check("an invited session, an invite created with and without an id, an invite joined, a party match",
        d1.invitedSessions === 1 && d1.invitesCreated === 2 && d1.invitesJoined === 1 && d1.partyMatches === 2,
        JSON.stringify({ invited: d1.invitedSessions, created: d1.invitesCreated, joined: d1.invitesJoined, party: d1.partyMatches }));
    check("a player seen on two platforms counts once a day, under the first platform of the day, and is new only once",
        d2.players === 2 && d2.platforms[wd].players === 2 && d1.platforms[wm].newPlayers === 1 && d2.newPlayers === 1);
    check("yesterday's return rate is provisional, today's is not known yet",
        d2.returnProvisional && d2.returnRate === 1 && today.returned === undefined && today.returnRate === undefined);
    check("totals: 5 players, 11 sessions, 9 matches, 6 finished, 360 s average, half won, return 2 of 4",
        first.totals.players === 5 && first.totals.sessions === 11 && first.totals.matchesStarted === 9 && first.totals.matchesFinished === 6
        && first.totals.averageDuration === 360 && first.totals.wonShare === 0.5 && first.totals.returned === 2 && first.totals.returnCohort === 4,
        JSON.stringify(first.totals));

    const page = Analytics.renderStatsPage(first);
    const missing = missingRows(page);
    check("the page shows every figure of every day and the totals", missing.length === 0, missing.slice(0, 5).join("\n        "));
    check("the page says UTC and when it was made", page.includes("All days and times are UTC") && page.includes("Generated at 2026-11-29 12:00:00 UTC"));
    check("the page has no script and no external address", !/http|\/\/|<script/i.test(page),
        page.match(/.{0,30}(http|\/\/|<script).{0,30}/i)?.[0] ?? "");
    check("the page is readable on a phone (viewport, tables that scroll)", page.includes("width=device-width") && page.includes("overflow-x: auto"));
    writeFileSync(join(dir, "stats.html"), page);

    // ------------------------------------------------------------------ reopen

    Analytics.close();
    Analytics.open(dbPath);
    const reopened = Analytics.stats(4);
    check("reopening the database gives the same report", comparable(reopened) === comparable(first));

    // ------------------------------------------------------------------ an older database

    {
        // A database written before players, new players and returns were kept
        // as daily counters has them only in its tables of ids
        Analytics.close();
        const db = new Database(dbPath);
        db.exec("UPDATE meta SET value = 1 WHERE key = 'schema'");
        db.exec("DELETE FROM daily WHERE metric IN ('players', 'new_players', 'returned')");
        db.close();
        Analytics.open(dbPath);
        check("a database of the earlier layout is brought up to date when opened: the same report",
            comparable(Analytics.stats(4)) === comparable(first), JSON.stringify(Analytics.stats(4).perDay[3]));
    }

    // ------------------------------------------------------------------ prune

    const rawCount = (): { events: number, playerDays: number, players: number } => {
        const db = new Database(dbPath, { readonly: true });
        const events = (db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
        const playerDays = (db.query("SELECT COUNT(*) AS n FROM player_days").get() as { n: number }).n;
        const players = (db.query("SELECT COUNT(*) AS n FROM players").get() as { n: number }).n;
        db.close();
        return { events, playerDays, players };
    };
    const before = rawCount();
    Analytics.prune(2);
    const after = rawCount();
    const pruned = Analytics.stats(4);
    // 29 events, less the two sessions without an id, which are only counted
    check("pruning to 2 days deletes the raw events of the older days (27 -> 7) and their player-days (9 -> 4)",
        before.events === 27 && after.events === 7 && before.playerDays === 9 && after.playerDays === 4,
        `events ${before.events} -> ${after.events}, player-days ${before.playerDays} -> ${after.playerDays}`);
    check("pruning to 2 days also deletes the ids first seen on the folded days (5 -> 1: only E, first seen 2026-11-28, is kept)",
        before.players === 5 && after.players === 1, `players ${before.players} -> ${after.players}`);
    check("every daily figure is the same after pruning",
        JSON.stringify(pruned.perDay) === JSON.stringify(first.perDay),
        JSON.stringify(pruned.perDay[3]));
    check("totals are the same after pruning, except distinct players over folded days (not known)",
        comparable({ ...pruned, totals: { ...pruned.totals, players: 5 } }) === comparable(first) && pruned.totals.players === undefined);
    Analytics.close();
    Analytics.open(dbPath);
    check("and after reopening the pruned database", JSON.stringify(Analytics.stats(4).perDay) === JSON.stringify(first.perDay));
    console.log = console.error = quietLog;
    Analytics.record({ kind: "session_start", pid: A, platform: wd }, at("2026-11-26", "12:00:00"));
    console.log = realLog;
    console.error = realError;
    check("an event older than the folded days is dropped, not added to a folded day",
        Analytics.stats(4).perDay.find(d => d.day === "2026-11-26")?.sessions === 4 && Analytics.stats(4).perDay.find(d => d.day === "2026-11-26")?.dropped === 1);
    Analytics.close();

    // ------------------------------------------------------------------ a flood of sessions

    realLog("\nAnalytics: a flood of sessions stays small");
    {
        const floodPath = join(dir, "flood.db");
        const tableRows = (): { events: number, playerDays: number, players: number } => {
            const db = new Database(floodPath, { readonly: true });
            const n = (table: string): number => (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
            const result = { events: n("events"), playerDays: n("player_days"), players: n("players") };
            db.close();
            return result;
        };
        const fresh = (i: number): string => `f${String(i).padStart(21, "0")}`;
        console.log = console.error = quietLog;
        Analytics.open(floodPath, { maxIdsPerDay: 50, maxNewIdsPerDay: 30 });
        const day1 = at("2026-11-28", "06:00:00");
        // 20,000 sessions without an id, the same id 1,000 times, and 200 new ids
        for (let i = 0; i < 20_000; i++) Analytics.record({ kind: "session_start", platform: wd }, day1 + i);
        for (let i = 0; i < 1000; i++) Analytics.record({ kind: "session_start", pid: A, platform: wd }, day1 + i);
        for (let i = 0; i < 200; i++) Analytics.record({ kind: "session_start", pid: fresh(i), platform: wm }, day1 + 1000 + i);
        Analytics.flush();
        const rows1 = tableRows();
        const report1 = Analytics.stats(2);
        const d1 = report1.perDay.find(d => d.day === "2026-11-28");
        check("21,200 sessions on one day: every one counted, but only each new id's first session is a row",
            d1?.sessions === 21_200 && rows1.events === 30 && rows1.players === 30 && rows1.playerDays === 30,
            `sessions ${d1?.sessions}, rows ${JSON.stringify(rows1)}`);
        check("ids past the day's limit of 30 new ids are counted as over the limit, not as players",
            d1?.players === 30 && d1.newPlayers === 30 && d1.idsOverLimit === 171 && report1.totals.idsOverLimit === 171,
            JSON.stringify({ players: d1?.players, newPlayers: d1?.newPlayers, over: d1?.idsOverLimit }));
        // The next day 29 known ids (A is the 30th) come back, and new ones fill the day up to 50
        const day2 = at("2026-11-29", "06:00:00");
        for (let i = 0; i < 100; i++) Analytics.record({ kind: "match_start", pid: fresh(i), matchId: `x${i}`, platform: wm }, day2 + i);
        Analytics.flush();
        const d2 = Analytics.stats(2).perDay.find(d => d.day === "2026-11-29");
        const d1after = Analytics.stats(2).perDay.find(d => d.day === "2026-11-28");
        check("the next day, known ids count against the limit of ids a day, not of new ones (50 players, 21 new, 29 returns)",
            d2?.players === 50 && d2.newPlayers === 21 && d2.idsOverLimit === 50 && d1after?.returned === 29 && tableRows().playerDays === 80,
            JSON.stringify({ players: d2?.players, newPlayers: d2?.newPlayers, over: d2?.idsOverLimit, returned: d1after?.returned }));
        console.log = realLog;
        console.error = realError;
        Analytics.close();
    }

    // ------------------------------------------------------------------ writes off the caller's path

    realLog("\nAnalytics: recording never waits for the database");
    {
        const queuedPath = join(dir, "queued.db");
        const flush = (): void => { Analytics.flush(); };
        const rows = (): number => {
            const db = new Database(queuedPath, { readonly: true });
            const n = (db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
            db.close();
            return n;
        };
        Analytics.open(queuedPath);
        Analytics.record({ kind: "session_start", pid: A, platform: wd }, at("2026-11-29", "04:00:00"));
        const beforeFlush = rows();
        flush();
        const afterFlush = rows();
        check("record only queues the event; the queue is written in one transaction later", beforeFlush === 0 && afterFlush === 1,
            `rows ${beforeFlush} before the write, ${afterFlush} after`);

        // Another process (here another connection) holds the write lock
        const locker = new Database(queuedPath);
        locker.exec("BEGIN IMMEDIATE");
        locker.exec("INSERT INTO meta (key, value) VALUES ('lock-test', 1)");
        console.log = console.error = quietLog;
        let slowest = 0;
        for (let i = 0; i < 3; i++) {
            const t = realNow();
            Analytics.record({ kind: "match_start", pid: A, matchId: `q${i}`, platform: wd }, at("2026-11-29", "04:01:00"));
            flush();
            slowest = Math.max(slowest, realNow() - t);
        }
        const t = realNow();
        const lockedStats = Analytics.stats(1);
        slowest = Math.max(slowest, realNow() - t);
        console.log = realLog;
        console.error = realError;
        locker.exec("ROLLBACK");
        locker.close();
        check("while another connection holds the write lock, record, write and stats each return within 100 ms",
            slowest < 100, `slowest ${slowest.toFixed(1)} ms`);
        flush();
        const unlocked = Analytics.stats(1);
        check("the events queued during the lock are written once it is released",
            lockedStats.totals.matchesStarted === 0 && unlocked.totals.matchesStarted === 3 && rows() === 4,
            `matches ${lockedStats.totals.matchesStarted} during the lock, ${unlocked.totals.matchesStarted} after; rows ${rows()}`);
        Analytics.close();
    }

    // ------------------------------------------------------------------ unusable path

    realLog("\nAnalytics: a database that cannot be opened");
    mkdirSync(join(dir, "blocked"));
    writeFileSync(join(dir, "blocked", "file"), "");
    analyticsLogLines = 0;
    console.log = console.error = quietLog;
    let openThrew = "";
    try {
        Analytics.open(join(dir, "blocked", "file", "analytics.db"));
        recordStream();
    } catch (e) {
        openThrew = String(e);
    }
    console.log = realLog;
    console.error = realError;
    const memory = Analytics.stats(4);
    check("an unusable path degrades to memory with one log line, and events are still counted",
        openThrew === "" && analyticsLogLines === 1 && memory.inMemory && memory.totals.sessions === 11,
        `threw ${openThrew || "nothing"}, ${analyticsLogLines} log lines, inMemory ${memory.inMemory}, sessions ${memory.totals.sessions}`);
    check("the in-memory report has the same daily figures", JSON.stringify(memory.perDay.map(d => ({ ...d, dropped: 0 })))
        === JSON.stringify(first.perDay.map(d => ({ ...d, dropped: 0 }))));
    Analytics.close();

    // ------------------------------------------------------------------ random events against a separate computation

    realLog("\nAnalytics: 5,000 random events against a separate computation");
    {
        let seed = 20261129;
        const random = (): number => {
            seed = (seed + 0x6D2B79F5) >>> 0;
            let t = seed;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
        const ids = Array.from({ length: 300 }, (_, i) => `p${String(i).padStart(21, "0")}`);
        const platforms = ["web-desktop", "web-mobile", "web-tablet"];
        const now = Date.UTC(2026, 10, 30, 15, 30);
        clock = now;
        const spanDays = 6;
        const start = Date.UTC(2026, 10, 30 - spanDays + 1);

        const events: [number, AnalyticsEvent][] = [];
        for (let i = 0; i < 5000; i++) {
            const time = start + Math.floor(random() * (now - start));
            const pid = random() < 0.2 ? undefined : pick(ids);
            const platform = pick(platforms);
            const kind = pick(["session_start", "session_start", "match_start", "match_start", "match_start", "match_end", "match_end", "invite_created", "invite_joined"] as const);
            const matchId = `m${i}`;
            const party = random() < 0.2;
            switch (kind) {
                case "session_start": events.push([time, { kind, pid, platform, invited: random() < 0.1 }]); break;
                case "match_start": events.push([time, { kind, pid, platform, matchId, party }]); break;
                case "match_end": {
                    const participants = 1 + Math.floor(random() * 30);
                    events.push([time, {
                        kind, pid, platform, matchId, party,
                        participants,
                        rank: 1 + Math.floor(random() * participants),
                        duration: Math.round(random() * 9000) / 10,
                        won: random() < 0.3
                    }]);
                    break;
                }
                default: events.push([time, { kind, pid }]);
            }
        }

        Analytics.open(join(dir, "random.db"));
        const started = realNow();
        for (const [time, event] of events) Analytics.record(event, time);
        Analytics.flush();
        const recordMs = realNow() - started;
        const report = Analytics.stats(spanDays);
        Analytics.close();

        // The separate computation: one pass in event order, plain maps
        interface Row { players: Set<string>, sessions: number, invited: number, started: number, party: number, finished: number, duration: number, won: number }
        const newRow = (): Row => ({ players: new Set(), sessions: 0, invited: 0, started: 0, party: 0, finished: 0, duration: 0, won: 0 });
        const dayKey = (time: number): string => new Date(time).toISOString().slice(0, 10);
        const rows = new Map<string, Map<string, Row>>(); // day -> platform -> row
        const invites = new Map<string, [number, number]>();
        const firstSeen = new Map<string, { time: number, platform: string }>();
        const dayFirst = new Map<string, { time: number, platform: string }>(); // `${day} ${pid}`
        const rowOf = (day: string, platform: string): Row => {
            let byPlatform = rows.get(day);
            if (byPlatform === undefined) rows.set(day, byPlatform = new Map());
            let r = byPlatform.get(platform);
            if (r === undefined) byPlatform.set(platform, r = newRow());
            return r;
        };
        for (const [time, event] of events) {
            const day = dayKey(time);
            if (event.kind === "invite_created" || event.kind === "invite_joined") {
                const pair = invites.get(day) ?? [0, 0];
                pair[event.kind === "invite_created" ? 0 : 1]++;
                invites.set(day, pair);
                continue;
            }
            const r = rowOf(day, event.platform);
            if (event.kind === "session_start") {
                r.sessions++;
                if (event.invited) r.invited++;
            } else if (event.kind === "match_start") {
                r.started++;
                if (event.party) r.party++;
            } else {
                r.finished++;
                r.duration += event.duration;
                if (event.won) r.won++;
            }
            if (event.pid !== undefined && event.kind !== "match_end") {
                const f = firstSeen.get(event.pid);
                if (f === undefined || time < f.time) firstSeen.set(event.pid, { time, platform: event.platform });
                const key = `${day} ${event.pid}`;
                const df = dayFirst.get(key);
                if (df === undefined || time < df.time) dayFirst.set(key, { time, platform: event.platform });
            }
        }
        for (const [key, { platform }] of dayFirst) {
            const [day, pid] = key.split(" ");
            rowOf(day, platform).players.add(pid);
        }
        const nextDay = (day: string): string => dayKey(Date.parse(`${day}T00:00:00Z`) + 86_400_000);
        const todayKey = dayKey(now);
        const fmt = (n: number | undefined): string => n === undefined ? "-" : n.toFixed(6);

        const mismatches: string[] = [];
        const compare = (what: string, got: number | undefined, want: number | undefined): void => {
            if (fmt(got) !== fmt(want)) mismatches.push(`${what}: got ${fmt(got)}, want ${fmt(want)}`);
        };
        let checkedDays = 0;
        for (let i = 0; i < spanDays; i++) {
            const day = dayKey(start + i * 86_400_000);
            const got = report.perDay.find(d => d.day === day);
            if (got === undefined) {
                mismatches.push(`${day} missing`);
                continue;
            }
            checkedDays++;
            const known = day < todayKey;
            const all = { players: 0, sessions: 0, invited: 0, started: 0, party: 0, finished: 0, duration: 0, won: 0, fresh: 0, back: 0 };
            for (const platform of platforms) {
                const r = rows.get(day)?.get(platform) ?? newRow();
                const fresh = [...firstSeen].filter(([, f]) => dayKey(f.time) === day && f.platform === platform).map(([pid]) => pid);
                const back = fresh.filter(pid => dayFirst.has(`${nextDay(day)} ${pid}`)).length;
                const g = got.platforms[platform];
                const label = `${day} ${platform}`;
                if (g === undefined) {
                    if (r.sessions + r.started + r.finished + fresh.length > 0) mismatches.push(`${label} missing`);
                    continue;
                }
                compare(`${label} players`, g.players, r.players.size);
                compare(`${label} sessions`, g.sessions, r.sessions);
                compare(`${label} invited`, g.invitedSessions, r.invited);
                compare(`${label} started`, g.matchesStarted, r.started);
                compare(`${label} party`, g.partyMatches, r.party);
                compare(`${label} per session`, g.matchesPerSession, r.sessions > 0 ? r.started / r.sessions : undefined);
                compare(`${label} finished`, g.matchesFinished, r.finished);
                compare(`${label} duration`, g.averageDuration, r.finished > 0 ? r.duration / r.finished : undefined);
                compare(`${label} won`, g.wonShare, r.finished > 0 ? r.won / r.finished : undefined);
                compare(`${label} new`, g.newPlayers, fresh.length);
                compare(`${label} returned`, g.returned, known ? back : undefined);
                all.players += r.players.size;
                all.sessions += r.sessions;
                all.invited += r.invited;
                all.started += r.started;
                all.party += r.party;
                all.finished += r.finished;
                all.duration += r.duration;
                all.won += r.won;
                all.fresh += fresh.length;
                all.back += back;
            }
            compare(`${day} players`, got.players, all.players);
            compare(`${day} sessions`, got.sessions, all.sessions);
            compare(`${day} started`, got.matchesStarted, all.started);
            compare(`${day} per session`, got.matchesPerSession, all.sessions > 0 ? all.started / all.sessions : undefined);
            compare(`${day} finished`, got.matchesFinished, all.finished);
            compare(`${day} duration`, got.averageDuration, all.finished > 0 ? all.duration / all.finished : undefined);
            compare(`${day} won`, got.wonShare, all.finished > 0 ? all.won / all.finished : undefined);
            compare(`${day} new`, got.newPlayers, all.fresh);
            compare(`${day} return rate`, got.returnRate, known && all.fresh > 0 ? all.back / all.fresh : undefined);
            compare(`${day} invites created`, got.invitesCreated, invites.get(day)?.[0] ?? 0);
            compare(`${day} invites joined`, got.invitesJoined, invites.get(day)?.[1] ?? 0);
        }
        const distinct = new Set([...dayFirst.keys()].map(key => key.split(" ")[1])).size;
        compare("total players", report.totals.players, distinct);
        check(`every figure of ${checkedDays} days by ${platforms.length} platforms matches the separate computation`,
            checkedDays === spanDays && mismatches.length === 0, mismatches.slice(0, 5).join("\n        "));
        realLog(`        (5,000 events recorded and written in ${recordMs.toFixed(0)} ms, ${(recordMs * 1000 / 5000).toFixed(1)} µs each)`);
        clock = Date.UTC(2026, 10, 29, 12);
    }

    // ------------------------------------------------------------------ dated logs

    realLog("\nDated logs");
    {
        const logDir = join(dir, "logs");
        mkdirSync(logDir);
        const base = join(logDir, "matches.jsonl");
        const spawnWorker = (tag: string): Promise<number> => {
            const child = Bun.spawn(["bun", process.argv[1], "--append-worker", base, tag], { stdout: "ignore", stderr: "inherit" });
            return child.exited;
        };
        const codes = await Promise.all([spawnWorker("a"), spawnWorker("b")]);
        const file = join(logDir, "matches-2026-11-29.jsonl");
        const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(line => line !== "") : [];
        const seen = { a: new Set<number>(), b: new Set<number>() };
        let broken = 0;
        for (const line of lines) {
            try {
                const parsed = JSON.parse(line) as { worker: "a" | "b", i: number, pad: string };
                if (parsed.pad !== parsed.worker.repeat(900)) broken++;
                else seen[parsed.worker].add(parsed.i);
            } catch {
                broken++;
            }
        }
        check("two processes appending 2,000 lines each to the same day's file leave 4,000 whole lines",
            codes.every(code => code === 0) && lines.length === 4000 && broken === 0 && seen.a.size === 2000 && seen.b.size === 2000,
            `exit ${codes.join(",")}, ${lines.length} lines, ${broken} broken, ${seen.a.size} + ${seen.b.size}`);
        check("the file is named after the UTC day: matches.jsonl becomes matches-2026-11-29.jsonl",
            readdirSync(logDir).join() === "matches-2026-11-29.jsonl", readdirSync(logDir).join());

        const { DatedLog, logRetentionDays } = await import("../../server/src/utils/datedLog");
        const oldDir = join(dir, "old");
        mkdirSync(oldDir);
        const files = [
            "matches-2026-08-31.jsonl", // 90 days before 2026-11-29 counts back to 2026-09-01: deleted
            "matches-2025-01-01.jsonl", // deleted
            "matches-2026-09-01.jsonl", // kept: the oldest of the 90 days
            "matches-2026-11-29.jsonl", // kept: today
            "matches-2026-11-30.jsonl", // kept: a clock ahead
            "other-2020-01-01.jsonl", // another log: kept
            "matches-2020-01-01.txt", // another extension: kept
            "matches-backup.jsonl", // not dated: kept
            "matches.jsonl" // the old undated file, last written just now: kept
        ];
        for (const name of files) writeFileSync(join(oldDir, name), "{}\n");
        // The undated file of a second log, last written 91 days before the prune
        // below (deleted), and of a third, 89 days before (kept)
        const pruneAt = Date.UTC(2026, 10, 29, 23, 59);
        writeFileSync(join(oldDir, "stale.jsonl"), "{}\n");
        utimesSync(join(oldDir, "stale.jsonl"), new Date(pruneAt - 91 * 86_400_000), new Date(pruneAt - 91 * 86_400_000));
        writeFileSync(join(oldDir, "recent.jsonl"), "{}\n");
        utimesSync(join(oldDir, "recent.jsonl"), new Date(pruneAt - 89 * 86_400_000), new Date(pruneAt - 89 * 86_400_000));
        const staleDeleted = new DatedLog(join(oldDir, "stale.jsonl"), 90).prune(pruneAt);
        const recentDeleted = new DatedLog(join(oldDir, "recent.jsonl"), 90).prune(pruneAt);
        check("the undated file of before dated logs is deleted once last written more than 90 days ago, and kept until then",
            staleDeleted.join() === "stale.jsonl" && recentDeleted.length === 0
            && !existsSync(join(oldDir, "stale.jsonl")) && existsSync(join(oldDir, "recent.jsonl")),
            `deleted ${staleDeleted.join(" ")} / ${recentDeleted.join(" ")}`);
        unlinkSync(join(oldDir, "recent.jsonl"));
        const deleted = new DatedLog(join(oldDir, "matches.jsonl"), 90).prune(pruneAt);
        const left = readdirSync(oldDir).sort();
        check("files older than the retention are deleted and the rest kept",
            deleted.sort().join() === "matches-2025-01-01.jsonl,matches-2026-08-31.jsonl"
            && left.join() === files.filter(name => !deleted.includes(name)).sort().join(),
            `deleted ${deleted.join(" ")}; left ${left.join(" ")}`);

        const retention: string[] = [];
        for (const value of [undefined, "30", "0", "abc", "1.5"]) {
            if (value === undefined) delete process.env.LOG_RETENTION_DAYS;
            else process.env.LOG_RETENTION_DAYS = value;
            retention.push(`${value ?? "unset"}=${logRetentionDays()}`);
        }
        delete process.env.LOG_RETENTION_DAYS;
        check("LOG_RETENTION_DAYS is read as whole days, default 90", retention.join() === "unset=90,30=30,0=90,abc=90,1.5=90", retention.join());

        // The match log plugin, in a fresh process each, switched off and on
        const runPlugin = async(matchLog: string | false): Promise<{ code: number, files: string[], cwdFiles: string[] }> => {
            const pluginDir = mkdtempSync(join(tmpdir(), "analytics-test-plugin-"));
            const cwd = mkdtempSync(join(tmpdir(), "analytics-test-cwd-"));
            const config = join(cwd, "..", `${cwd.split("/").pop()}-config.json`);
            writeFileSync(config, JSON.stringify({
                hostname: "127.0.0.1",
                port: 18341,
                map: "village",
                teamMode: "solo",
                region: { id: "test", name: "Test" },
                identitySecret: "analytics-test-secret",
                matchLog: matchLog === false ? false : join(pluginDir, matchLog)
            }));
            const child = Bun.spawn(["bun", process.argv[1], "--plugin-worker", "x", pluginDir], {
                cwd,
                env: { ...process.env, SERVER_CONFIG: config, MATCH_LOG: "", NODE_ENV: "production" },
                stdout: "pipe",
                stderr: "inherit"
            });
            const out = await new Response(child.stdout).text();
            const code = await child.exited;
            const listed = out.trim().split("\n").pop() ?? "[]";
            return { code, files: JSON.parse(listed.startsWith("[") ? listed : "[]") as string[], cwdFiles: readdirSync(cwd) };
        };
        const off = await runPlugin(false);
        check("the match log switched off writes nothing", off.code === 0 && off.files.length === 0 && off.cwdFiles.length === 0,
            `exit ${off.code}, files ${off.files.join(" ")}, working folder ${off.cwdFiles.join(" ")}`);
        const on = await runPlugin("matches.jsonl");
        check("switched on, the plugin writes to the dated file", on.code === 0 && on.files.join() === "matches-2026-11-29.jsonl",
            `exit ${on.code}, files ${on.files.join(" ")}`);
    }

    realLog(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e: unknown) => {
    console.error(e);
    process.exit(1);
});
