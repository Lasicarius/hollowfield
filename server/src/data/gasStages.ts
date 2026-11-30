import { GasState } from "@common/constants";
import { Numeric } from "@common/utils/math";

export interface GasStage {
    readonly state: GasState
    readonly duration: number
    readonly oldRadius: number
    readonly newRadius: number
    readonly dps: number
    readonly summonAirdrop?: boolean
    readonly scaleDamageFactor?: number
    readonly finalStage?: boolean // only affects client side text
}

/**
 * Number of seconds after which players are prevented from joining a game
 */
export const GAME_SPAWN_WINDOW = 84;

const gasStageRadii: number[] = [
    0.76, // 0
    0.55, // 1
    0.43, // 2
    0.32, // 3
    0.2,  // 4
    0.09, // 5
    0     // 6
];

export const GasStages: GasStage[] = [
    {
        state: GasState.Inactive,
        duration: 0,
        oldRadius: gasStageRadii[0],
        newRadius: gasStageRadii[0],
        dps: 0
    },
    {
        state: GasState.Waiting,
        duration: 75,
        oldRadius: gasStageRadii[0],
        newRadius: gasStageRadii[1],
        dps: 0
    },
    {
        state: GasState.Advancing,
        duration: 20,
        oldRadius: gasStageRadii[0],
        newRadius: gasStageRadii[1],
        dps: 1
    },
    // Zone 1 closed, 1 min 5 seconds
    {
        state: GasState.Waiting,
        duration: 45,
        oldRadius: gasStageRadii[1],
        newRadius: gasStageRadii[2],
        dps: 1,
        summonAirdrop: true
    },
    {
        state: GasState.Advancing,
        duration: 20,
        oldRadius: gasStageRadii[1],
        newRadius: gasStageRadii[2],
        dps: 1
    },
    // Zone 2 closed, 2 min 10 seconds
    {
        state: GasState.Waiting,
        duration: 40,
        oldRadius: gasStageRadii[2],
        newRadius: gasStageRadii[3],
        dps: 2
    },
    {
        state: GasState.Advancing,
        duration: 15,
        oldRadius: gasStageRadii[2],
        newRadius: gasStageRadii[3],
        dps: 2
    },
    // Zone 3 closed, 3 min 10 seconds
    {
        state: GasState.Waiting,
        duration: 35,
        oldRadius: gasStageRadii[3],
        newRadius: gasStageRadii[4],
        dps: 3,
        summonAirdrop: true
    },
    {
        state: GasState.Advancing,
        duration: 15,
        oldRadius: gasStageRadii[3],
        newRadius: gasStageRadii[4],
        dps: 3
    },
    // Zone 4 closed, 4 min 10 seconds
    {
        state: GasState.Waiting,
        duration: 30,
        oldRadius: gasStageRadii[4],
        newRadius: gasStageRadii[5],
        dps: 5
    },
    {
        state: GasState.Advancing,
        duration: 15,
        oldRadius: gasStageRadii[4],
        newRadius: gasStageRadii[5],
        dps: 5
    },
    // Zone 5 closed, 5 min 10 seconds
    {
        state: GasState.Waiting,
        duration: 20,
        oldRadius: gasStageRadii[5],
        newRadius: gasStageRadii[6],
        dps: 10,
        summonAirdrop: true,
        scaleDamageFactor: 1,
        finalStage: true
    },
    {
        state: GasState.Advancing,
        duration: 60,
        oldRadius: gasStageRadii[5],
        newRadius: gasStageRadii[6],
        dps: 10,
        scaleDamageFactor: 1,
        finalStage: true
    },
    // Final Zone Closed, 6 min 30 seconds
    {
        state: GasState.Waiting,
        duration: 0,
        oldRadius: gasStageRadii[6],
        newRadius: gasStageRadii[6],
        dps: 10,
        scaleDamageFactor: 1,
        finalStage: true
    }
];

// console.log(GasStages.length);
// console.log(GasStages.reduce((a, b) => a + b.duration, 0));

/**
 * One row of a compact gas table: wait `wait` seconds, then shrink to `radius` (a fraction of
 * the map's size) over `shrink` seconds, doing `dps` damage per second to anyone outside from the
 * start of that shrink until the next one begins.
 */
export interface GasTableRow {
    readonly wait: number
    readonly shrink: number
    readonly radius: number
    readonly dps: number
}

/** The longest a single stage can last: the update packet carries a stage's duration in one byte. */
export const MAX_GAS_STAGE_DURATION = 255;

/**
 * Turns a compact gas table into the engine's stage list (an inactive stage, then a waiting and
 * an advancing stage per row, then a closed final stage). Durations are rounded to whole seconds
 * and clamped to 1..255. The last row is the final zone.
 */
export function gasStagesFromTable(rows: readonly GasTableRow[], startRadius = gasStageRadii[0]): GasStage[] {
    const seconds = (n: number): number => Numeric.clamp(Math.round(n), 1, MAX_GAS_STAGE_DURATION);
    const stages: GasStage[] = [{
        state: GasState.Inactive,
        duration: 0,
        oldRadius: startRadius,
        newRadius: startRadius,
        dps: 0
    }];

    let oldRadius = startRadius;
    let dps = 0;
    rows.forEach((row, i) => {
        const final = i === rows.length - 1;
        const finalFields = final ? { scaleDamageFactor: 1, finalStage: true } : {};
        stages.push(
            { state: GasState.Waiting, duration: seconds(row.wait), oldRadius, newRadius: row.radius, dps, ...finalFields },
            { state: GasState.Advancing, duration: seconds(row.shrink), oldRadius, newRadius: row.radius, dps: row.dps, ...finalFields }
        );
        oldRadius = row.radius;
        dps = row.dps;
    });

    stages.push({
        state: GasState.Waiting,
        duration: 0,
        oldRadius,
        newRadius: oldRadius,
        dps,
        scaleDamageFactor: 1,
        finalStage: true
    });

    return stages;
}
