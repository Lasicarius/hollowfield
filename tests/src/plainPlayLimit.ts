/*
    How deployCheck.ts asks a deployed server for plain Play games under the
    per-address limit (`maxGameRequests`, a fixed window): kept apart from the
    script so that `plainPlayLimit.test.ts` can run it against a stand-in server.
*/

/** What the checks read of a `/api/getGame` answer */
export interface PlainAnswer {
    readonly status: number
    readonly reason?: string
}

export const isRateLimited = (answer: PlainAnswer): boolean => answer.status === 429 && answer.reason === "rate_limited";

/**
 * Asks once and, if this address is over the plain Play limit (someone else
 * on the same network pressed Play a few times just before), waits for the
 * window to pass and asks once more. Only the second answer counts then.
 */
export async function askPastLimit<T extends PlainAnswer>(
    ask: () => Promise<T>,
    windowMs: number,
    wait: (ms: number) => Promise<void>
): Promise<{ answer: T, waited: boolean }> {
    const first = await ask();
    if (!isRateLimited(first)) return { answer: first, waited: false };
    await wait(windowMs + 1000);
    return { answer: await ask(), waited: true };
}

/**
 * Sends plain Play requests one after another until one is refused, at most
 * `2 * count + 1`. The window is a fixed one: it may begin again once while
 * they are sent, which gives the address a fresh `count`, so up to `2 * count`
 * can be served before the refusal. The limit holds if a 429 `rate_limited`
 * came and every answer before it was a 200. Requests sent earlier from this
 * address, by this script or by someone on the same network, only bring the
 * refusal sooner.
 */
export async function probePlainPlayLimit<T extends PlainAnswer>(
    ask: () => Promise<T>,
    count: number
): Promise<{ ok: boolean, answers: T[] }> {
    const answers: T[] = [];
    for (let i = 0; i < 2 * count + 1; i++) {
        const answer = await ask();
        answers.push(answer);
        if (answer.status !== 200) break;
    }
    const last = answers.at(-1);
    const ok = last !== undefined && isRateLimited(last) && answers.slice(0, -1).every(answer => answer.status === 200);
    return { ok, answers };
}
