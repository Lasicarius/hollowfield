/**
 * First-party analytics: a few counts about sessions, matches and invites,
 * stored in SQLite (`bun:sqlite`) by the primary process only.
 *
 * Nothing here identifies a person. Events carry the anonymous player id (or
 * none), the platform tag, and numbers about matches; never an IP address, a
 * name or anything else a player typed. Other code only calls
 * `Analytics.record(event)`; it never touches the database.
 *
 * Tables:
 *   events       every event as recorded (time, kind, id, platform, the other
 *                fields as JSON); deleted after the retention period by `prune`
 *   players      one row per id: the UTC day and time it was first seen and the
 *                platform it was seen on then; ids first seen on a day older than
 *                the retention period are folded into `daily` by `prune` and
 *                deleted, so an id seen again after that counts as new again
 *   player_days  one row per id and UTC day it was seen on, with the platform it
 *                was first seen on that day; days older than the retention period
 *                are folded into `daily` by `prune` and deleted
 *   daily        counters per UTC day, platform and metric
 *   meta         schema version, and the first day not yet folded
 *
 * "Seen" means a session start or a match start with that id. Days are UTC
 * days, stored as whole days since 1970-01-01.
 *
 * `record` never waits for the database: it checks the event and queues it, and
 * the queue is written in one transaction about once a second (and before every
 * report, prune and close). When another process holds the database lock the
 * queue is kept and written on a later attempt.
 *
 * Every database call is guarded: an error is logged once per operation and the
 * server carries on. Analytics can never take the server down.
 */

import { Database, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { serverWarn } from "./utils/serverHelpers";

export type AnalyticsEvent =
    | { kind: "session_start", pid?: string, platform: string, build?: string, invited?: boolean }
    | { kind: "match_start", pid?: string, matchId: string, platform: string, party?: boolean }
    | { kind: "match_end", pid?: string, matchId: string, platform: string, rank: number, participants: number, duration: number, won: boolean, party?: boolean }
    | { kind: "invite_created", pid?: string }
    | { kind: "invite_joined", pid?: string };

/** Figures that can be split by platform */
export interface Figures {
    /** Distinct ids seen (by platform: counted under the first platform of the day) */
    players: number
    sessions: number
    /** Sessions that started from an invite link */
    invitedSessions: number
    matchesStarted: number
    /** Matches started from a party */
    partyMatches: number
    /** Matches started ÷ sessions; undefined without sessions */
    matchesPerSession?: number
    matchesFinished: number
    /** Seconds, over finished matches; undefined without any */
    averageDuration?: number
    /** Share of finished matches won, 0 to 1; undefined without any */
    wonShare?: number
    /** Ids first seen ever on this day (by platform: the platform they were first seen on) */
    newPlayers: number
    /** Of `newPlayers`, how many were seen again the next day; undefined until the next day has begun */
    returned?: number
    /** `returned ÷ newPlayers`, 0 to 1; undefined until the next day has begun or without new players */
    returnRate?: number
}

export interface DayFigures extends Figures {
    /** UTC date, `YYYY-MM-DD` */
    day: string
    /** True while the next day, which decides the return rate, is not over */
    returnProvisional: boolean
    invitesCreated: number
    invitesJoined: number
    /** Malformed events dropped */
    dropped: number
    /** The same figures for each platform seen that day */
    platforms: Record<string, Figures>
}

export interface StatsReport {
    /** ms since 1970, when the report was made */
    generatedAt: number
    /** Number of UTC days covered, today included */
    days: number
    firstDay: string
    lastDay: string
    /** True when events are only counted in memory (no database file) */
    inMemory: boolean
    /** Every platform that appears in the period, sorted */
    platforms: string[]
    /** Newest day first */
    perDay: DayFigures[]
    totals: Omit<Figures, "players" | "returned" | "returnRate"> & {
        /** Distinct ids over the whole period; undefined when part of the period is older than the retention period */
        players?: number
        invitesCreated: number
        invitesJoined: number
        dropped: number
        /** Day-1 return over the days whose next day is over */
        returnCohort: number
        returned: number
        returnRate?: number
    }
}

// ---------------------------------------------------------------------------- days

const dayMs = 86_400_000;
const dayOf = (at: number): number => Math.floor(at / dayMs);
const dateOf = (day: number): string => new Date(day * dayMs).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------- validation

const idPattern = /^[A-Za-z0-9_-]{22}$/;
const platformPattern = /^[a-z0-9][a-z0-9-]{0,31}$/;
const buildPattern = /^[\x21-\x7E]{1,64}$/;
const matchIdPattern = /^[A-Za-z0-9_-]{1,32}$/;
/** Longest match counted, in seconds */
const maxDuration = 86_400;
/** Most participants a match can report */
const maxParticipants = 1000;

interface CleanEvent {
    kind: AnalyticsEvent["kind"]
    pid?: string
    /** Empty for invites, which carry no platform */
    platform: string
    data: Record<string, string | number | boolean>
    invited: boolean
    party: boolean
    won: boolean
    duration: number
}

const optionalBoolean = (value: unknown): boolean | undefined | null =>
    value === undefined ? undefined : typeof value === "boolean" ? value : null;

/** The event in a known shape, or undefined when any field is wrong */
function validate(raw: unknown): CleanEvent | undefined {
    if (typeof raw !== "object" || raw === null) return undefined;
    const event = raw as Record<string, unknown>;
    const kind = event.kind;

    const pid = event.pid;
    if (pid !== undefined && (typeof pid !== "string" || !idPattern.test(pid))) return undefined;

    const clean: CleanEvent = {
        kind: kind as CleanEvent["kind"],
        pid: pid as string | undefined,
        platform: "",
        data: {},
        invited: false,
        party: false,
        won: false,
        duration: 0
    };

    const needPlatform = (): boolean => {
        const platform = event.platform;
        if (typeof platform !== "string" || !platformPattern.test(platform)) return false;
        clean.platform = platform;
        return true;
    };
    const needMatchId = (): boolean => {
        const matchId = event.matchId;
        if (typeof matchId !== "string" || !matchIdPattern.test(matchId)) return false;
        clean.data.matchId = matchId;
        return true;
    };
    const party = optionalBoolean(event.party);

    switch (kind) {
        case "session_start": {
            if (!needPlatform()) return undefined;
            const build = event.build;
            if (build !== undefined && build !== "") {
                if (typeof build !== "string" || !buildPattern.test(build)) return undefined;
                clean.data.build = build;
            }
            const invited = optionalBoolean(event.invited);
            if (invited === null) return undefined;
            clean.invited = invited === true;
            if (clean.invited) clean.data.invited = true;
            return clean;
        }
        case "match_start": {
            if (!needPlatform() || !needMatchId() || party === null) return undefined;
            clean.party = party === true;
            if (clean.party) clean.data.party = true;
            return clean;
        }
        case "match_end": {
            if (!needPlatform() || !needMatchId() || party === null) return undefined;
            const { rank, participants, duration, won } = event;
            if (
                typeof rank !== "number" || typeof participants !== "number" || typeof duration !== "number" || typeof won !== "boolean"
                || !Number.isInteger(participants) || participants < 1 || participants > maxParticipants
                || !Number.isInteger(rank) || rank < 1 || rank > participants
                || !Number.isFinite(duration) || duration < 0 || duration > maxDuration
            ) return undefined;
            clean.party = party === true;
            clean.won = won;
            clean.duration = duration;
            Object.assign(clean.data, { rank, participants, duration, won });
            if (clean.party) clean.data.party = true;
            return clean;
        }
        case "invite_created":
        case "invite_joined":
            return clean;
        default:
            return undefined;
    }
}

// ---------------------------------------------------------------------------- database

/** Longest wait for another connection's lock, in ms */
const busyTimeout = 10;
/** Delay between a first queued event and the write of the queue, in ms */
const flushDelay = 1000;
/** Most events kept in the queue while the database is locked; newer ones are lost */
const maxQueue = 50_000;

const schema = `
CREATE TABLE IF NOT EXISTS events (
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    pid TEXT,
    platform TEXT NOT NULL,
    data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_at ON events (at);
CREATE TABLE IF NOT EXISTS players (
    pid TEXT PRIMARY KEY,
    first_day INTEGER NOT NULL,
    first_at INTEGER NOT NULL,
    platform TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS players_first_day ON players (first_day);
CREATE TABLE IF NOT EXISTS player_days (
    day INTEGER NOT NULL,
    pid TEXT NOT NULL,
    first_at INTEGER NOT NULL,
    platform TEXT NOT NULL,
    PRIMARY KEY (day, pid)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS daily (
    day INTEGER NOT NULL,
    platform TEXT NOT NULL,
    metric TEXT NOT NULL,
    n REAL NOT NULL,
    PRIMARY KEY (day, platform, metric)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL
) WITHOUT ROWID;
INSERT OR IGNORE INTO meta (key, value) VALUES ('schema', 1), ('folded_before', 0);
`;

interface Statements {
    insertEvent: Statement
    count: Statement
    seePlayer: Statement
    seePlayerDay: Statement
    foldedBefore: Statement
    daily: Statement
    playersByDay: Statement
    newByDay: Statement
    returnedByDay: Statement
    distinctPlayers: Statement
}

class Store {
    readonly db: Database;
    readonly inMemory: boolean;
    readonly statements: Statements;
    foldedBefore: number;

    constructor(path: string) {
        this.inMemory = path === ":memory:";
        if (!this.inMemory) mkdirSync(dirname(path), { recursive: true });
        this.db = new Database(path, { create: true });
        try {
            this.db.exec("PRAGMA journal_mode = WAL");
            this.db.exec("PRAGMA synchronous = NORMAL");
            // Wait for another process's lock only briefly: the queue is kept and retried
            this.db.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
            this.db.exec(schema);

            const db = this.db;
            this.statements = {
                insertEvent: db.prepare("INSERT INTO events (at, kind, pid, platform, data) VALUES (?, ?, ?, ?, ?)"),
                count: db.prepare(
                    "INSERT INTO daily (day, platform, metric, n) VALUES (?, ?, ?, ?) "
                    + "ON CONFLICT (day, platform, metric) DO UPDATE SET n = n + excluded.n"
                ),
                seePlayer: db.prepare(
                    "INSERT INTO players (pid, first_day, first_at, platform) VALUES (?, ?, ?, ?) "
                    + "ON CONFLICT (pid) DO UPDATE SET first_day = excluded.first_day, first_at = excluded.first_at, platform = excluded.platform "
                    + "WHERE excluded.first_at < players.first_at"
                ),
                seePlayerDay: db.prepare(
                    "INSERT INTO player_days (day, pid, first_at, platform) VALUES (?, ?, ?, ?) "
                    + "ON CONFLICT (day, pid) DO UPDATE SET first_at = excluded.first_at, platform = excluded.platform "
                    + "WHERE excluded.first_at < player_days.first_at"
                ),
                foldedBefore: db.prepare("SELECT value FROM meta WHERE key = 'folded_before'"),
                daily: db.prepare("SELECT day, platform, metric, n FROM daily WHERE day BETWEEN ? AND ?"),
                playersByDay: db.prepare(
                    "SELECT day, platform, COUNT(*) AS n FROM player_days WHERE day BETWEEN ? AND ? GROUP BY day, platform"
                ),
                newByDay: db.prepare(
                    "SELECT first_day AS day, platform, COUNT(*) AS n FROM players WHERE first_day BETWEEN ? AND ? GROUP BY first_day, platform"
                ),
                returnedByDay: db.prepare(
                    "SELECT p.first_day AS day, p.platform AS platform, COUNT(*) AS n FROM players p "
                    + "JOIN player_days d ON d.day = p.first_day + 1 AND d.pid = p.pid "
                    + "WHERE p.first_day BETWEEN ? AND ? GROUP BY p.first_day, p.platform"
                ),
                distinctPlayers: db.prepare("SELECT COUNT(DISTINCT pid) AS n FROM player_days WHERE day BETWEEN ? AND ?")
            };
            this.foldedBefore = (this.statements.foldedBefore.get() as { value: number }).value;
        } catch (e) {
            this.db.close();
            throw e;
        }
    }

    close(): void {
        for (const statement of Object.values(this.statements)) statement.finalize();
        this.db.close();
    }
}

// ---------------------------------------------------------------------------- module state

let store: Store | undefined;
/** Checked events waiting to be written; an entry without an event counts one dropped */
let queue: Array<{ at: number, event?: CleanEvent }> = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;
/** Operations that have already logged an error */
const warned = new Set<string>();
/** Malformed events dropped since start that could not be counted in the database */
let droppedUncounted = 0;

function warnOnce(operation: string, error: unknown): void {
    if (warned.has(operation)) return;
    warned.add(operation);
    serverWarn(`Analytics: ${operation} failed (further failures are not logged):`, error instanceof Error ? error.message : error);
}

function openStore(path: string | undefined): void {
    if (path !== undefined && path !== ":memory:") {
        try {
            store = new Store(path);
            return;
        } catch (e) {
            serverWarn(`Analytics: the database ${path} could not be opened, counting in memory only:`, e instanceof Error ? e.message : e);
        }
    }
    try {
        store = new Store(":memory:");
    } catch (e) {
        store = undefined;
        warnOnce("opening an in-memory database", e);
    }
}

/** The open store, opening one in memory if `open` was never called */
function current(): Store | undefined {
    if (store === undefined) openStore(undefined);
    return store;
}

function enqueue(entry: { at: number, event?: CleanEvent }): void {
    if (queue.length >= maxQueue) {
        warnOnce("queueing an event while the database stays locked", new Error(`more than ${maxQueue} events waiting`));
        return;
    }
    queue.push(entry);
    if (flushTimer === undefined) {
        flushTimer = setTimeout(() => {
            flushTimer = undefined;
            flush();
        }, flushDelay);
        flushTimer.unref?.();
    }
}

const isBusy = (e: unknown): boolean => {
    const code = (e as { code?: unknown } | null)?.code;
    return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || (e instanceof Error && /database is (locked|busy)/i.test(e.message));
};

/** Writes the queue in one transaction; keeps it when the database is locked */
function flush(): void {
    try {
        if (queue.length === 0) return;
        const s = current();
        const batch = queue;
        queue = [];
        if (s === undefined) {
            droppedUncounted += batch.filter(entry => entry.event === undefined).length;
            return;
        }
        try {
            s.db.transaction(() => {
                for (const { at, event } of batch) {
                    if (event === undefined) s.statements.count.run(dayOf(at), "", "dropped", 1);
                    else writeEvent(s, event, at);
                }
            })();
        } catch (e) {
            if (isBusy(e)) {
                // Another process holds the lock: try again later, oldest first
                queue = batch.concat(queue).slice(0, maxQueue);
                warnOnce("writing events while the database is locked", e);
                if (flushTimer === undefined) {
                    flushTimer = setTimeout(() => {
                        flushTimer = undefined;
                        flush();
                    }, flushDelay);
                    flushTimer.unref?.();
                }
            } else {
                warnOnce("recording an event", e);
            }
        }
    } catch (e) {
        warnOnce("recording an event", e);
    }
}

function writeEvent(s: Store, event: CleanEvent, at: number): void {
    const day = dayOf(at);
    const { insertEvent, count, seePlayer, seePlayerDay } = s.statements;
    const add = (metric: string, n = 1, platform = event.platform): void => { count.run(day, platform, metric, n); };

    insertEvent.run(at, event.kind, event.pid ?? null, event.platform, JSON.stringify(event.data));
    switch (event.kind) {
        case "session_start":
            add("sessions");
            if (event.invited) add("invited_sessions");
            break;
        case "match_start":
            add("matches_started");
            if (event.party) add("party_matches");
            break;
        case "match_end":
            add("matches_finished");
            add("duration_sum", event.duration);
            if (event.won) add("matches_won");
            break;
        case "invite_created":
            add("invites_created");
            break;
        case "invite_joined":
            add("invites_joined");
            break;
    }

    if (event.pid !== undefined && (event.kind === "session_start" || event.kind === "match_start")) {
        seePlayer.run(event.pid, day, at, event.platform);
        seePlayerDay.run(day, event.pid, at, event.platform);
    }
}

// ---------------------------------------------------------------------------- report

const metricNames = {
    sessions: "sessions",
    invited_sessions: "invitedSessions",
    matches_started: "matchesStarted",
    party_matches: "partyMatches",
    matches_finished: "matchesFinished",
    players: "players",
    returned: "returned",
    new_players: "newPlayers"
} as const;

interface Tally {
    players: number
    sessions: number
    invitedSessions: number
    matchesStarted: number
    partyMatches: number
    matchesFinished: number
    durationSum: number
    won: number
    newPlayers: number
    returned: number
}

const emptyTally = (): Tally => ({
    players: 0,
    sessions: 0,
    invitedSessions: 0,
    matchesStarted: 0,
    partyMatches: 0,
    matchesFinished: 0,
    durationSum: 0,
    won: 0,
    newPlayers: 0,
    returned: 0
});

function figures(t: Tally, returnKnown: boolean): Figures {
    return {
        players: t.players,
        sessions: t.sessions,
        invitedSessions: t.invitedSessions,
        matchesStarted: t.matchesStarted,
        partyMatches: t.partyMatches,
        matchesPerSession: t.sessions > 0 ? t.matchesStarted / t.sessions : undefined,
        matchesFinished: t.matchesFinished,
        averageDuration: t.matchesFinished > 0 ? t.durationSum / t.matchesFinished : undefined,
        wonShare: t.matchesFinished > 0 ? t.won / t.matchesFinished : undefined,
        newPlayers: t.newPlayers,
        returned: returnKnown ? t.returned : undefined,
        returnRate: returnKnown && t.newPlayers > 0 ? t.returned / t.newPlayers : undefined
    };
}

function emptyReport(days: number, now: number, inMemory: boolean): StatsReport {
    const today = dayOf(now);
    return {
        generatedAt: now,
        days,
        firstDay: dateOf(today - days + 1),
        lastDay: dateOf(today),
        inMemory,
        platforms: [],
        perDay: [],
        totals: {
            players: 0,
            sessions: 0,
            invitedSessions: 0,
            matchesStarted: 0,
            partyMatches: 0,
            matchesFinished: 0,
            newPlayers: 0,
            invitesCreated: 0,
            invitesJoined: 0,
            dropped: droppedUncounted,
            returnCohort: 0,
            returned: 0
        }
    };
}

function buildReport(s: Store, days: number, now: number): StatsReport {
    const today = dayOf(now);
    const from = today - days + 1;
    const { statements } = s;

    // day -> platform ("" for figures without one) -> tally
    const tallies = new Map<number, Map<string, Tally>>();
    const extra = new Map<number, { invitesCreated: number, invitesJoined: number, dropped: number }>();
    const tallyOf = (day: number, platform: string): Tally => {
        let byPlatform = tallies.get(day);
        if (byPlatform === undefined) tallies.set(day, byPlatform = new Map());
        let tally = byPlatform.get(platform);
        if (tally === undefined) byPlatform.set(platform, tally = emptyTally());
        return tally;
    };
    const extraOf = (day: number): { invitesCreated: number, invitesJoined: number, dropped: number } => {
        let e = extra.get(day);
        if (e === undefined) extra.set(day, e = { invitesCreated: 0, invitesJoined: 0, dropped: 0 });
        return e;
    };

    for (const row of statements.daily.all(from, today) as Array<{ day: number, platform: string, metric: string, n: number }>) {
        switch (row.metric) {
            case "invites_created": extraOf(row.day).invitesCreated += row.n; break;
            case "invites_joined": extraOf(row.day).invitesJoined += row.n; break;
            case "dropped": extraOf(row.day).dropped += row.n; break;
            case "duration_sum": tallyOf(row.day, row.platform).durationSum += row.n; break;
            case "matches_won": tallyOf(row.day, row.platform).won += row.n; break;
            default: {
                const key = metricNames[row.metric as keyof typeof metricNames];
                if (key !== undefined) tallyOf(row.day, row.platform)[key] += row.n;
            }
        }
    }
    for (const row of statements.playersByDay.all(from, today) as Array<{ day: number, platform: string, n: number }>) {
        tallyOf(row.day, row.platform).players += row.n;
    }
    // Days already folded have their new players and return count in `daily`
    const liveFrom = Math.max(from, s.foldedBefore);
    for (const row of statements.newByDay.all(liveFrom, today) as Array<{ day: number, platform: string, n: number }>) {
        tallyOf(row.day, row.platform).newPlayers += row.n;
    }
    for (const row of statements.returnedByDay.all(liveFrom, today) as Array<{ day: number, platform: string, n: number }>) {
        tallyOf(row.day, row.platform).returned += row.n;
    }

    const report = emptyReport(days, now, s.inMemory);
    const platforms = new Set<string>();
    const total = emptyTally();
    let returnCohort = 0;
    let returned = 0;

    for (let day = today; day >= from; day--) {
        const byPlatform = tallies.get(day);
        const e = extra.get(day);
        if (byPlatform === undefined && e === undefined) continue;

        const all = emptyTally();
        const perPlatform: Record<string, Figures> = {};
        const returnKnown = day < today;
        for (const [platform, t] of [...(byPlatform ?? new Map<string, Tally>())].sort(([a], [b]) => a.localeCompare(b))) {
            for (const key of Object.keys(all) as Array<keyof Tally>) all[key] += t[key];
            if (platform === "") continue;
            platforms.add(platform);
            perPlatform[platform] = figures(t, returnKnown);
        }
        for (const key of Object.keys(total) as Array<keyof Tally>) total[key] += all[key];
        if (day < today - 1) {
            returnCohort += all.newPlayers;
            returned += all.returned;
        }

        report.perDay.push({
            day: dateOf(day),
            ...figures(all, returnKnown),
            returnProvisional: day === today - 1,
            invitesCreated: e?.invitesCreated ?? 0,
            invitesJoined: e?.invitesJoined ?? 0,
            dropped: e?.dropped ?? 0,
            platforms: perPlatform
        });
        report.totals.invitesCreated += e?.invitesCreated ?? 0;
        report.totals.invitesJoined += e?.invitesJoined ?? 0;
        report.totals.dropped += e?.dropped ?? 0;
    }

    const totalFigures = figures(total, false);
    report.platforms = [...platforms].sort();
    report.totals = {
        ...report.totals,
        sessions: totalFigures.sessions,
        invitedSessions: totalFigures.invitedSessions,
        matchesStarted: totalFigures.matchesStarted,
        partyMatches: totalFigures.partyMatches,
        matchesPerSession: totalFigures.matchesPerSession,
        matchesFinished: totalFigures.matchesFinished,
        averageDuration: totalFigures.averageDuration,
        wonShare: totalFigures.wonShare,
        newPlayers: totalFigures.newPlayers,
        players: from < s.foldedBefore
            ? undefined
            : (statements.distinctPlayers.get(from, today) as { n: number }).n,
        returnCohort,
        returned,
        returnRate: returnCohort > 0 ? returned / returnCohort : undefined
    };
    return report;
}

// ---------------------------------------------------------------------------- page

function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
}

const count = (n: number | undefined): string => n === undefined ? "–" : String(Math.round(n));
const percent = (n: number | undefined): string => n === undefined ? "–" : `${(n * 100).toFixed(1)}%`;
const ratio = (n: number | undefined): string => n === undefined ? "–" : n.toFixed(2);
const seconds = (n: number | undefined): string => n === undefined ? "–" : `${n.toFixed(1)} s`;
const utcTime = (at: number): string => `${new Date(at).toISOString().slice(0, 19).replace("T", " ")} UTC`;

function table(head: string[], rows: string[][]): string {
    const cells = (tag: string, row: string[]): string => `<tr>${row.map(cell => `<${tag}>${escapeHtml(cell)}</${tag}>`).join("")}</tr>`;
    return `<div class="scroll"><table><thead>${cells("th", head)}</thead><tbody>${
        rows.length > 0 ? rows.map(row => cells("td", row)).join("") : `<tr><td colspan="${head.length}">No data</td></tr>`
    }</tbody></table></div>`;
}

function renderPage(report: StatsReport): string {
    const { totals, platforms } = report;
    const byPlatform = (title: string, note: string, show: (f: Figures) => string): string =>
        `<h2>${escapeHtml(title)}</h2>${note ? `<p>${escapeHtml(note)}</p>` : ""}${table(
            ["Day (UTC)", "All", ...platforms],
            report.perDay.map(day => [day.day, show(day), ...platforms.map(p => day.platforms[p] === undefined ? "–" : show(day.platforms[p]))])
        )}`;

    const returnStatus = (day: DayFigures): string => day.returned === undefined
        ? "not yet"
        : day.returnProvisional ? "provisional" : "final";

    const sections = [
        `<h2>Totals for the period</h2>${table(["Figure", "Value"], [
            ["Players (distinct ids)", totals.players === undefined ? "– (part of the period is past the retention period)" : count(totals.players)],
            ["Sessions", count(totals.sessions)],
            ["Sessions from an invite", count(totals.invitedSessions)],
            ["Matches started", count(totals.matchesStarted)],
            ["Matches started from a party", count(totals.partyMatches)],
            ["Matches per session", ratio(totals.matchesPerSession)],
            ["Matches finished", count(totals.matchesFinished)],
            ["Average match length", seconds(totals.averageDuration)],
            ["Share of finished matches won", percent(totals.wonShare)],
            ["Invites created", count(totals.invitesCreated)],
            ["Invites joined", count(totals.invitesJoined)],
            ["New players", count(totals.newPlayers)],
            ["Day-1 return (days whose next day is over)", `${percent(totals.returnRate)} (${count(totals.returned)} of ${count(totals.returnCohort)})`],
            ["Malformed events dropped", count(totals.dropped)]
        ])}`,
        byPlatform("Daily players", "Distinct ids seen that day; by platform, under the first platform of the day.", f => count(f.players)),
        byPlatform("Sessions", "Page loads that reached the server.", f => count(f.sessions)),
        byPlatform("Sessions from an invite", "", f => count(f.invitedSessions)),
        byPlatform("Matches started", "", f => count(f.matchesStarted)),
        byPlatform("Matches started from a party", "", f => count(f.partyMatches)),
        byPlatform("Matches per session", "Matches started divided by sessions.", f => ratio(f.matchesPerSession)),
        byPlatform("Matches finished", "", f => count(f.matchesFinished)),
        byPlatform("Average match length", "Seconds from joining to the result, over finished matches.", f => seconds(f.averageDuration)),
        byPlatform("Share of finished matches won", "", f => percent(f.wonShare)),
        `<h2>Invites</h2>${table(
            ["Day (UTC)", "Created", "Joined"],
            report.perDay.map(day => [day.day, count(day.invitesCreated), count(day.invitesJoined)])
        )}`,
        byPlatform("New players", "Ids seen for the first time ever; by platform, the platform they were first seen on.", f => count(f.newPlayers)),
        `<h2>Day-1 return</h2><p>Of the players first seen on a day, the share seen again the next day. Provisional while the next day is not over.</p>${table(
            ["Day (UTC)", "New players", "Returned", "Rate", "Status", ...platforms],
            report.perDay.map(day => [
                day.day,
                count(day.newPlayers),
                count(day.returned),
                percent(day.returnRate),
                returnStatus(day),
                ...platforms.map(p => day.platforms[p] === undefined ? "–" : percent(day.platforms[p].returnRate))
            ])
        )}`,
        `<h2>Malformed events dropped</h2>${table(
            ["Day (UTC)", "Dropped"],
            report.perDay.map(day => [day.day, count(day.dropped)])
        )}`
    ];

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Game statistics</title>
<style>
body { font: 15px/1.4 system-ui, sans-serif; margin: 12px; color: #222; background: #fafafa; }
h1 { font-size: 1.4em; }
h2 { font-size: 1.1em; margin-top: 1.6em; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; background: #fff; }
th, td { border: 1px solid #ccc; padding: 4px 8px; text-align: right; white-space: nowrap; }
th:first-child, td:first-child { text-align: left; }
p { max-width: 40em; }
</style>
</head>
<body>
<h1>Game statistics</h1>
<p>The last ${report.days} days, ${escapeHtml(report.firstDay)} to ${escapeHtml(report.lastDay)}, newest first. All days and times are UTC.
Generated at ${escapeHtml(utcTime(report.generatedAt))}.${report.inMemory ? " Events are counted in memory only: these figures start at the last server start." : ""}</p>
${sections.join("\n")}
</body>
</html>
`;
}

// ---------------------------------------------------------------------------- API

export const Analytics = {
    /** Opens (and creates) the database; without a path events are counted in memory only. Never throws. */
    open(path?: string): void {
        Analytics.close();
        openStore(path);
    },

    /** Records one event at `at` (ms, default now). Never throws; a bad event is dropped and counted. */
    record(event: AnalyticsEvent, at: number = Date.now()): void {
        try {
            const time = typeof at === "number" && Number.isFinite(at) && at >= 0 && at < 1e13 ? Math.floor(at) : undefined;
            const clean = validate(event);
            const s = current();
            if (time === undefined || clean === undefined || (s !== undefined && dayOf(time) < s.foldedBefore)) {
                enqueue({ at: time ?? Date.now() });
                return;
            }
            enqueue({ at: time, event: clean });
        } catch (e) {
            warnOnce("recording an event", e);
        }
    },

    /** Writes the queued events now (otherwise done about once a second, and by `stats`, `prune` and `close`). Never throws. */
    flush(): void {
        flush();
    },

    /** The figures for the last `days` UTC days, today included. */
    stats(days = 30): StatsReport {
        const span = Number.isInteger(days) ? Math.min(Math.max(days, 1), 3660) : 30;
        const now = Date.now();
        const s = current();
        if (s === undefined) return emptyReport(span, now, true);
        flush();
        try {
            return buildReport(s, span, now);
        } catch (e) {
            warnOnce("reading the figures", e);
            return emptyReport(span, now, s.inMemory);
        }
    },

    /** A complete HTML page for the report: no script, no external asset. */
    renderStatsPage(report: StatsReport): string {
        return renderPage(report);
    },

    /** Deletes raw events, player-days and ids first seen before the last `days` days; keeps the daily figures. */
    prune(days: number): void {
        const s = current();
        if (s === undefined || !Number.isInteger(days) || days < 1) return;
        flush();
        try {
            const today = dayOf(Date.now());
            // Keep today and the `days - 1` days before it
            const cutoff = today - days + 1;
            // Fold only days whose next day is over, so a return rate is never frozen early
            const foldBefore = Math.min(cutoff, today - 1);
            s.db.transaction(() => {
                s.db.prepare("DELETE FROM events WHERE at < ?").run(cutoff * dayMs);
                if (foldBefore <= s.foldedBefore) return;
                s.db.prepare(
                    "INSERT INTO daily (day, platform, metric, n) "
                    + "SELECT day, platform, 'players', COUNT(*) FROM player_days WHERE day < ? GROUP BY day, platform "
                    + "ON CONFLICT (day, platform, metric) DO UPDATE SET n = n + excluded.n"
                ).run(foldBefore);
                s.db.prepare(
                    "INSERT INTO daily (day, platform, metric, n) "
                    + "SELECT p.first_day, p.platform, 'returned', COUNT(*) FROM players p "
                    + "JOIN player_days d ON d.day = p.first_day + 1 AND d.pid = p.pid "
                    + "WHERE p.first_day >= ? AND p.first_day < ? GROUP BY p.first_day, p.platform "
                    + "ON CONFLICT (day, platform, metric) DO UPDATE SET n = n + excluded.n"
                ).run(s.foldedBefore, foldBefore);
                s.db.prepare(
                    "INSERT INTO daily (day, platform, metric, n) "
                    + "SELECT first_day, platform, 'new_players', COUNT(*) FROM players WHERE first_day >= ? AND first_day < ? GROUP BY first_day, platform "
                    + "ON CONFLICT (day, platform, metric) DO UPDATE SET n = n + excluded.n"
                ).run(s.foldedBefore, foldBefore);
                s.db.prepare("DELETE FROM player_days WHERE day < ?").run(foldBefore);
                s.db.prepare("DELETE FROM players WHERE first_day < ?").run(foldBefore);
                s.db.prepare("UPDATE meta SET value = ? WHERE key = 'folded_before'").run(foldBefore);
            })();
            s.foldedBefore = Math.max(s.foldedBefore, foldBefore);
        } catch (e) {
            warnOnce("pruning", e);
        }
    },

    close(): void {
        flush();
        if (queue.length > 0) {
            warnOnce("writing events before closing", new Error(`${queue.length} events not written: the database is locked`));
            queue = [];
        }
        if (flushTimer !== undefined) {
            clearTimeout(flushTimer);
            flushTimer = undefined;
        }
        const s = store;
        store = undefined;
        if (s === undefined) return;
        try {
            s.close();
        } catch (e) {
            warnOnce("closing the database", e);
        }
    }
};
