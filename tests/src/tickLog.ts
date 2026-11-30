/*
    Reads a server log and sums up the tick lines each game writes every 200
    ticks (see `Game.tick` in server/src/game.ts):

      [Game <n>] ms/tick: <avg> ± <dev> | max <worst> | ai <avg> max <worst> | over <budget> ms budget: <n>/<ticks> | Load: <p>% | players: <n>

    and the RAM line each game process writes once a minute. It prints, per
    game and in total: the windows read, the average and worst tick, the
    average and worst plugin (`ai`) time, the ticks over budget, the peak load,
    the peak players and the peak memory.

    Usage (from tests/):
      bun src/tickLog.ts <log file>              a saved log
      railway logs --lines 5000 | bun src/tickLog.ts  standard input
      bun src/tickLog.ts --min-players 40 <log>  only windows with at least 40 players

    Standard input is read to its end before anything is printed, so give
    `railway logs` a line count: without `--lines`, `--since` or `--until` it
    follows the log and never ends, and with `--since` alone it returns only
    the last 500 lines.

    `players` counts connections: real players, bots and zombies. The average
    tick is the mean of the windows' averages (every window has 200 ticks).
    Colour codes and any prefix a host adds to the line are ignored.
*/

import { readFileSync } from "node:fs";

interface Window {
    game: number
    tick: number
    tickWorst: number
    ai: number
    aiWorst: number
    over: number
    ticks: number
    budget: number
    load: number
    players: number
}

const tickLine = new RegExp(
    String.raw`\[Game (\d+)\] ms/tick: ([\d.]+) ± [\d.]+ \| max ([\d.]+)`
    + String.raw`(?: \| ai ([\d.]+) max ([\d.]+))?`
    + String.raw` \| over ([\d.]+) ms budget: (\d+)/(\d+) \| Load: ([\d.]+)% \| players: (\d+)`
);
const ramLine = /\[Game (\d+)\] RAM usage: ([\d.]+) MB/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: colour codes are what it removes
const ansi = /\u001B\[[0-9;]*m/g;

interface Summary {
    windows: number
    tickAverage: number
    tickWorst: number
    aiAverage: number
    aiWorst: number
    overBudget: number
    ticks: number
    budget: number
    peakLoad: number
    peakPlayers: number
    peakRamMb?: number
}

/** Reads the tick windows and RAM figures out of a log's text. */
function readLog(text: string, minPlayers = 0): { windows: Window[], ram: Map<number, number> } {
    const windows: Window[] = [];
    const ram = new Map<number, number>();
    for (const raw of text.split("\n")) {
        const line = raw.replace(ansi, "");
        const tick = tickLine.exec(line);
        if (tick) {
            const players = Number(tick[10]);
            if (players < minPlayers) continue;
            windows.push({
                game: Number(tick[1]),
                tick: Number(tick[2]),
                tickWorst: Number(tick[3]),
                ai: Number(tick[4] ?? 0),
                aiWorst: Number(tick[5] ?? 0),
                budget: Number(tick[6]),
                over: Number(tick[7]),
                ticks: Number(tick[8]),
                load: Number(tick[9]),
                players
            });
            continue;
        }
        const memory = ramLine.exec(line);
        if (memory) {
            const game = Number(memory[1]);
            ram.set(game, Math.max(ram.get(game) ?? 0, Number(memory[2])));
        }
    }
    return { windows, ram };
}

function summarize(windows: readonly Window[], ramMb?: number): Summary {
    const n = windows.length;
    const sum = (pick: (w: Window) => number): number => windows.reduce((a, w) => a + pick(w), 0);
    const max = (pick: (w: Window) => number): number => windows.reduce((a, w) => Math.max(a, pick(w)), 0);
    return {
        windows: n,
        tickAverage: n ? sum(w => w.tick) / n : 0,
        tickWorst: max(w => w.tickWorst),
        aiAverage: n ? sum(w => w.ai) / n : 0,
        aiWorst: max(w => w.aiWorst),
        overBudget: sum(w => w.over),
        ticks: sum(w => w.ticks),
        budget: max(w => w.budget),
        peakLoad: max(w => w.load),
        peakPlayers: max(w => w.players),
        peakRamMb: ramMb
    };
}

function format(name: string, s: Summary): string {
    return `${name.padEnd(8)} windows ${String(s.windows).padStart(4)}`
        + ` | tick avg ${s.tickAverage.toFixed(2)} ms, worst ${s.tickWorst.toFixed(2)} ms`
        + ` | ai avg ${s.aiAverage.toFixed(2)} ms, worst ${s.aiWorst.toFixed(2)} ms`
        + ` | over ${s.budget || 25} ms budget: ${s.overBudget}/${s.ticks}`
        + ` | peak load ${s.peakLoad.toFixed(1)}% | peak players ${s.peakPlayers}`
        + (s.peakRamMb === undefined ? "" : ` | peak RAM ${s.peakRamMb.toFixed(0)} MB`);
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    let minPlayers = 0;
    const files: string[] = [];
    while (args.length) {
        const arg = args.shift() ?? "";
        if (arg === "--min-players") {
            minPlayers = Number(args.shift());
            if (!Number.isFinite(minPlayers)) {
                console.error("--min-players needs a number");
                process.exit(2);
            }
        } else if (arg === "--help" || arg === "-h") {
            console.log("Usage: bun src/tickLog.ts [--min-players N] [log file]   (reads standard input without a file)");
            process.exit(0);
        } else {
            files.push(arg);
        }
    }

    const text = files.length
        ? files.map(file => readFileSync(file, "utf8")).join("\n")
        : await new Response(Bun.stdin.stream()).text();

    const { windows, ram } = readLog(text, minPlayers);
    if (!windows.length) {
        console.log(`No tick lines found${minPlayers ? ` with at least ${minPlayers} players` : ""}.`);
        process.exit(1);
    }

    const games = [...new Set(windows.map(w => w.game))].sort((a, b) => a - b);
    if (minPlayers) console.log(`Windows with at least ${minPlayers} players:`);
    for (const game of games) {
        console.log(format(`game ${game}`, summarize(windows.filter(w => w.game === game), ram.get(game))));
    }
    const ramTotal = ram.size ? [...ram.values()].reduce((a, b) => a + b, 0) : undefined;
    console.log(format("total", summarize(windows, ramTotal)));
    if (ramTotal !== undefined) console.log("(total peak RAM adds each game process's own peak; they need not have happened at once)");
}

main().catch((e: unknown) => {
    console.error(e);
    process.exit(1);
});
