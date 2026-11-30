/*
    Watchdog for the main server inside the container, started by
    deploy/entrypoint.sh. It polls the server's /api/health on the loopback
    and, after several failures in a row, ends the server: the entrypoint then
    exits non-zero and the platform restarts the container. This catches a
    main server that is still running but no longer answers, which nothing
    else notices.

    A failure is: no answer within the timeout, or any answer but 200, except
    503 with reason "full" (every game slot is busy with a match, which is not
    a fault; restarting would end every one of those matches).

    Settings (environment, milliseconds unless noted):
      SERVER_PID                process to end (required)
      WATCHDOG_URL              default http://127.0.0.1:8000/api/health
      WATCHDOG_GRACE_MS         wait before the first check, for start-up (default 60000)
      WATCHDOG_INTERVAL_MS      between checks (default 15000)
      WATCHDOG_TIMEOUT_MS       one check's answer time (default 10000)
      WATCHDOG_FAILURES         failures in a row that end the server (count, default 4)
      WATCHDOG_KILL_AFTER_MS    after SIGTERM, wait this long, then SIGKILL (default 10000)

    Every decision is logged to standard error with the prefix [Watchdog].
*/

function setting(name: string, fallback: number, min: number): number {
    const raw = process.env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min) {
        log(`${name}=${JSON.stringify(raw)} is not a whole number of at least ${min}; using ${fallback}`);
        return fallback;
    }
    return value;
}

function log(...message: unknown[]): void {
    console.error(`[${new Date().toISOString()}] [Watchdog]`, ...message);
}

const pid = Number(process.env.SERVER_PID);
if (!Number.isInteger(pid) || pid <= 1) {
    log("SERVER_PID is not set to the server's process id; the watchdog does nothing");
    process.exit(0);
}

const url = process.env.WATCHDOG_URL?.trim() || "http://127.0.0.1:8000/api/health";
const graceMs = setting("WATCHDOG_GRACE_MS", 60000, 0);
const intervalMs = setting("WATCHDOG_INTERVAL_MS", 15000, 100);
const timeoutMs = setting("WATCHDOG_TIMEOUT_MS", 10000, 100);
const failuresAllowed = setting("WATCHDOG_FAILURES", 4, 1);
const killAfterMs = setting("WATCHDOG_KILL_AFTER_MS", 10000, 0);

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function running(target: number): boolean {
    try {
        process.kill(target, 0);
        return true;
    } catch {
        return false;
    }
}

/** One check: undefined when healthy, else why not */
async function check(): Promise<string | undefined> {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (response.status === 200) {
            await response.body?.cancel().catch(() => { /* nothing to read */ });
            return undefined;
        }
        let reason: string | undefined;
        try {
            reason = (await response.json() as { reason?: string }).reason;
        } catch { /* not JSON */ }
        if (response.status === 503 && reason === "full") return undefined;
        return `HTTP ${response.status}${reason ? ` (${reason})` : ""}`;
    } catch (e) {
        return e instanceof Error && e.name === "TimeoutError" ? `no answer within ${timeoutMs} ms` : `no answer (${e instanceof Error ? e.message : String(e)})`;
    }
}

async function main(): Promise<void> {
    log(`watching process ${pid} at ${url}: first check in ${graceMs} ms, then every ${intervalMs} ms;`
        + ` ${failuresAllowed} failures in a row end it`);
    await sleep(graceMs);

    let failures = 0;
    while (running(pid)) {
        const problem = await check();
        if (problem === undefined) {
            if (failures > 0) log(`healthy again after ${failures} failed check${failures === 1 ? "" : "s"}`);
            failures = 0;
        } else {
            failures++;
            log(`check failed (${failures} of ${failuresAllowed}): ${problem}`);
            if (failures >= failuresAllowed) {
                log(`ending the server (process ${pid}) with SIGTERM so the container restarts`);
                try {
                    process.kill(pid, "SIGTERM");
                } catch { /* already gone */ }
                const end = Date.now() + killAfterMs;
                while (running(pid) && Date.now() < end) await sleep(200);
                if (running(pid)) {
                    log(`process ${pid} still runs after ${killAfterMs} ms; SIGKILL`);
                    try {
                        process.kill(pid, "SIGKILL");
                    } catch { /* already gone */ }
                }
                return;
            }
        }
        await sleep(intervalMs);
    }
    log(`process ${pid} has ended; the watchdog stops`);
}

main().catch((e: unknown) => {
    log("failed:", e);
    process.exit(1);
});
