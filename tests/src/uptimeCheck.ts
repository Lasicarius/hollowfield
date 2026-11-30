/*
    Checks from the outside that a deployment is up: `/api/health` answers 200
    (the main server runs and matchmaking can hand out a game) and `/build.json`
    answers 200 with a build id (the static client is served). Prints one line
    per check and exits non-zero with a clear line when either is wrong.

    Usage (from tests/):
      bun src/uptimeCheck.ts https://staging.example.com

    A failed check is tried once more after RETRY_DELAY seconds (default 20,
    0 for none) before it counts, so a restart in progress is not reported.
    Run on a schedule by .github/workflows/uptime.yml; see docs/DEPLOY.md.
*/

const timeoutMs = 15000;

interface Result {
    ok: boolean
    line: string
    build?: string
}

async function get(url: string): Promise<{ status: number, body: unknown, ms: number } | { error: string, ms: number }> {
    const start = Date.now();
    try {
        const response = await fetch(url, {
            signal: AbortSignal.timeout(timeoutMs),
            headers: { "Cache-Control": "no-cache", "User-Agent": "uptime-check" },
            redirect: "follow"
        });
        const text = await response.text();
        let body: unknown = text;
        try {
            body = JSON.parse(text);
        } catch { /* not JSON; reported below */ }
        return { status: response.status, body, ms: Date.now() - start };
    } catch (e) {
        const reason = e instanceof Error && e.name === "TimeoutError" ? `no answer within ${timeoutMs / 1000} s` : String(e instanceof Error ? e.message : e);
        return { error: reason, ms: Date.now() - start };
    }
}

async function checkHealth(base: string): Promise<Result> {
    const answer = await get(`${base}/api/health`);
    if ("error" in answer) return { ok: false, line: `FAIL /api/health: ${answer.error}` };
    const body = (typeof answer.body === "object" && answer.body !== null ? answer.body : {}) as {
        ok?: boolean
        reason?: string
        build?: string | null
        uptime?: number
        games?: { max?: number, running?: number, joinable?: number }
    };
    const games = body.games ? ` games running ${body.games.running}/${body.games.max}, joinable ${body.games.joinable}` : "";
    if (answer.status !== 200 || body.ok !== true) {
        const why = answer.status === 503 && body.reason === "full"
            ? "every game slot is taken (players are being told no game is available)"
            : answer.status === 503 ? `matchmaking cannot hand out a game (${body.reason ?? "no reason given"})`
                : `HTTP ${answer.status}${typeof answer.body === "string" ? `: ${answer.body.slice(0, 80)}` : ""}`;
        return { ok: false, line: `FAIL /api/health: ${why};${games}` };
    }
    return {
        ok: true,
        line: `ok   /api/health: 200 in ${answer.ms} ms, up ${body.uptime ?? "?"} s,${games}`,
        build: body.build ?? undefined
    };
}

async function checkBuild(base: string): Promise<Result> {
    const answer = await get(`${base}/build.json`);
    if ("error" in answer) return { ok: false, line: `FAIL /build.json: ${answer.error}` };
    const buildId = typeof answer.body === "object" && answer.body !== null ? (answer.body as { buildId?: unknown }).buildId : undefined;
    if (answer.status !== 200) return { ok: false, line: `FAIL /build.json: HTTP ${answer.status}` };
    if (typeof buildId !== "string" || buildId === "") return { ok: false, line: "FAIL /build.json: no build id in the answer" };
    return { ok: true, line: `ok   /build.json: build ${buildId} in ${answer.ms} ms`, build: buildId };
}

async function main(): Promise<void> {
    const raw = process.argv[2]?.trim();
    if (!raw || !/^https?:\/\/[^\s/]+/.test(raw)) {
        console.error("Usage: bun src/uptimeCheck.ts <https://address of the deployment>");
        process.exit(2);
    }
    const base = raw.replace(/\/+$/, "");
    const retryDelay = Number(process.env.RETRY_DELAY ?? 20);

    const run = async(): Promise<Result[]> => await Promise.all([checkHealth(base), checkBuild(base)]);
    let results = await run();
    if (results.some(r => !r.ok) && retryDelay > 0) {
        for (const r of results) console.log(`(first try) ${r.line}`);
        console.log(`Trying again in ${retryDelay} s`);
        await new Promise(resolve => setTimeout(resolve, retryDelay * 1000));
        results = await run();
    }

    for (const r of results) console.log(r.line);
    const [health, build] = results;
    if (health.ok && build.ok && health.build !== undefined && build.build !== undefined && health.build !== build.build) {
        // Not a failure: the server re-reads build.json within seconds of a client change
        console.log(`note: the server expects build ${health.build}, the site serves ${build.build}`);
    }

    const failures = results.filter(r => !r.ok);
    if (failures.length) {
        console.log(`DOWN: ${base}: ${failures.map(r => r.line.replace(/^FAIL /, "")).join("; ")}`);
        process.exit(1);
    }
    console.log(`UP: ${base}`);
}

main().catch((e: unknown) => {
    console.error("DOWN: the check itself failed:", e);
    process.exit(1);
});
