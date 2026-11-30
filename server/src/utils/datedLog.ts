/**
 * Append-only JSON-lines logs split into one file per UTC day, with old days
 * deleted after a retention period.
 *
 * A base path such as `/data/matches.jsonl` becomes `/data/matches-2026-11-30.jsonl`
 * for lines written on 30 November 2026 (UTC). A base path without an extension
 * gets `.jsonl`.
 *
 * Several processes may append to the same day's file (every game process writes
 * its match results), so each line is written with one append call on a file
 * opened in append mode: lines from different processes never interleave.
 *
 * Files of the same name older than the retention period are deleted when a log
 * is created and then once a day. The retention comes from `LOG_RETENTION_DAYS`
 * (whole days, default 90): a log keeps today's file and the files of the
 * previous `days - 1` days. The undated file at the base path itself, written
 * before logs were dated, is deleted once it was last written to longer ago
 * than the retention period.
 */

import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { serverWarn } from "./serverHelpers";

const dayMs = 86_400_000;

/** Days of logs and raw analytics events to keep when nothing else is configured. */
export const defaultRetentionDays = 90;

/**
 * The retention period in whole days, from `LOG_RETENTION_DAYS`. A missing or
 * invalid value (not a whole number from 1 to 36500) means the default.
 */
export function logRetentionDays(): number {
    const raw = process.env.LOG_RETENTION_DAYS?.trim();
    if (!raw) return defaultRetentionDays;
    const days = Number(raw);
    return Number.isInteger(days) && days >= 1 && days <= 36_500 ? days : defaultRetentionDays;
}

/** The UTC date of a time in milliseconds, as `YYYY-MM-DD`. */
export function utcDate(at: number): string {
    return new Date(at).toISOString().slice(0, 10);
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class DatedLog {
    readonly directory: string;
    /** File name before the date, without the directory */
    readonly name: string;
    /** File extension including the dot */
    readonly extension: string;
    /** The undated file name, as logs were written before they were dated */
    readonly undatedName: string;
    readonly retentionDays: number;

    private readonly _pattern: RegExp;
    private _pruneTimer?: ReturnType<typeof setInterval>;
    private _warnedAppend = false;

    /**
     * @param basePath The undated path, for example `/data/matches.jsonl`
     * @param retentionDays Days to keep; defaults to `LOG_RETENTION_DAYS`
     */
    constructor(basePath: string, retentionDays = logRetentionDays()) {
        this.directory = dirname(basePath);
        const ext = extname(basePath);
        this.extension = ext === "" ? ".jsonl" : ext;
        this.name = basename(basePath, ext);
        this.undatedName = basename(basePath);
        this.retentionDays = Math.max(1, Math.floor(retentionDays));
        this._pattern = new RegExp(`^${escapeRegExp(this.name)}-(\\d{4}-\\d{2}-\\d{2})${escapeRegExp(this.extension)}$`);

        try {
            mkdirSync(this.directory, { recursive: true });
        } catch (e) {
            serverWarn(`Log directory ${this.directory} could not be created:`, e instanceof Error ? e.message : e);
        }
    }

    /** The file that lines written at `at` (ms, default now) go to. */
    pathFor(at = Date.now()): string {
        return join(this.directory, `${this.name}-${utcDate(at)}${this.extension}`);
    }

    /**
     * Appends one line (a string without its newline, or a value written as JSON)
     * to the file of the UTC day of `at`. Never throws; a failed write is reported
     * once per log.
     */
    append(line: string | object, at = Date.now()): void {
        let path: string | undefined;
        try {
            path = this.pathFor(at);
            const text = typeof line === "string" ? line : JSON.stringify(line);
            // One buffer, one append: a whole line or nothing
            appendFileSync(path, Buffer.from(`${text.replace(/\n/g, " ")}\n`, "utf8"));
        } catch (e) {
            if (this._warnedAppend) return;
            this._warnedAppend = true;
            serverWarn(`Could not write to log ${path ?? this.name}:`, e instanceof Error ? e.message : e);
        }
    }

    /**
     * Deletes this log's dated files older than the retention period, and the
     * undated file once it was last written to before the retention period, and
     * returns their names. Files of other names are never touched. Never throws.
     */
    prune(now = Date.now()): string[] {
        const deleted: string[] = [];
        let entries: string[];
        try {
            entries = readdirSync(this.directory);
        } catch {
            return deleted;
        }

        const oldestKept = utcDate(now - (this.retentionDays - 1) * dayMs);
        for (const entry of entries) {
            if (entry === this.undatedName) {
                // Its lines may be up to as old as its last write
                let modified: number;
                try {
                    modified = statSync(join(this.directory, entry)).mtimeMs;
                } catch {
                    continue;
                }
                if (now - modified <= this.retentionDays * dayMs) continue;
            } else {
                const date = this._pattern.exec(entry)?.[1];
                // ISO dates compare correctly as strings
                if (date === undefined || date >= oldestKept) continue;
            }
            try {
                unlinkSync(join(this.directory, entry));
                deleted.push(entry);
            } catch (e) {
                // Another process may have deleted it first
                if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
                    serverWarn(`Could not delete old log ${entry}:`, e instanceof Error ? e.message : e);
                }
            }
        }
        return deleted;
    }

    /**
     * Prunes now and then once a day. The timer does not keep the process alive.
     * Calling it again does nothing.
     */
    startPruning(): void {
        if (this._pruneTimer !== undefined) return;
        this.prune();
        this._pruneTimer = setInterval(() => this.prune(), dayMs);
        this._pruneTimer.unref?.();
    }

    stopPruning(): void {
        if (this._pruneTimer === undefined) return;
        clearInterval(this._pruneTimer);
        this._pruneTimer = undefined;
    }
}

const shared = new Map<string, DatedLog>();

/**
 * The log for a base path in this process, created (and its daily pruning
 * started) on first use. Every game in a process shares it.
 */
export function datedLogFor(basePath: string): DatedLog {
    let log = shared.get(basePath);
    if (log === undefined) {
        log = new DatedLog(basePath);
        log.startPruning();
        shared.set(basePath, log);
    }
    return log;
}
