import { GameConstants } from "@common/constants";
import { ModeName, Modes } from "@common/definitions/modes";
import { halfπ, τ } from "@common/utils/math";
import { ReferenceOrNull, ReferenceOrRandom, type ObjectDefinition } from "@common/utils/objectDefinitions";
import { weightedRandom } from "@common/utils/random";
import { Vec, type Vector } from "@common/utils/vector";
import { Config } from "../utils/config";
import { MapName, Maps } from "../data/maps";
import { Game } from "../game";
import { cleanName, containsSlur } from "./nameFilter";

export function modeFromMap(map: string): ModeName {
    const args = map.split(":");

    const lastArg = args[args.length - 1];
    if (lastArg in Modes) {
        return lastArg as ModeName;
    }

    const mapName = args[0];
    const mapMode = Maps[mapName as MapName]?.mode;
    if (mapMode) {
        return mapMode;
    } else if (mapName in Modes) {
        return mapName as ModeName;
    } else {
        return GameConstants.defaultMode;
    }
}

const usernameFilters = Config.usernameFilters?.map(filter => new RegExp(filter, "i"));

/** Symbols typed in place of a letter inside a word, as in `n*me` */
const letterStandIns = /(?<=[a-z])[*%^~?()`#]+(?=[a-z])/gi;

/**
 * Other readings of a name that the name filter does not try by itself: a
 * symbol inside a word read as each vowel, `ph` read as `f`, `y` as `i`, and a
 * word of one or two letters joined to the word after it (`ab cdef`).
 */
function otherReadings(name: string): string[] {
    const readings = new Set<string>();
    const spellings = [name, name.replace(/ph/gi, "f")];
    spellings.push(...spellings.map(text => text.replace(/y/gi, "i")));
    for (const text of spellings) {
        const joined = text.replace(/(?<=^|\s)([a-z0-9*%^~?()`#]{1,2})\s+(?=\S{3})/gi, "$1");
        for (const variant of [text, joined]) {
            readings.add(variant);
            if (letterStandIns.test(variant)) {
                for (const vowel of "aeiou") readings.add(variant.replace(letterStandIns, vowel));
            }
            letterStandIns.lastIndex = 0;
        }
    }
    readings.delete(name);
    return [...readings];
}

/**
 * The name other players see for what a player typed. Too long, non-ASCII, or
 * caught by the operator's `usernameFilters`: the default name. Then the name
 * filter, last, so that markup and slurs never reach another player, whatever
 * path the name came by (join packet, lobby, bot list); the filter also sees
 * the name's other readings (`otherReadings`).
 */
export function cleanUsername(name?: string | null): string {
    if (
        !name?.trim().length
        || name.length > GameConstants.player.nameMaxLength
        || usernameFilters?.some(regex => regex.test(name))
        || /[^\x20-\x7E]/g.test(name) // extended ASCII chars
    ) {
        return GameConstants.player.defaultName;
    }
    if (otherReadings(name).some(containsSlur)) return GameConstants.player.defaultName;
    return cleanName(name);
}

export function getRandomIDString<T extends ObjectDefinition>(ref: ReferenceOrRandom<T>): ReferenceOrNull<T> {
    if (typeof ref === "string") return ref;

    const items: ReferenceOrNull<T>[] = [];
    const weights: number[] = [];
    for (const [item, weight] of Object.entries(ref) as ReadonlyArray<readonly [ReferenceOrNull<T>, number]>) {
        items.push(item);
        weights.push(weight);
    }
    return weightedRandom(items, weights);
}

export const CARDINAL_DIRECTIONS = Array.from({ length: 4 }, (_, i) => i / τ);

export function getPatterningShape(
    spawnCount: number,
    radius: number
): Vector[] {
    const makeSimpleShape = (points: number) => {
        const tauFrac = τ / points;
        return (radius: number, offset = 0): Vector[] => Array.from(
            { length: points },
            (_, i) => Vec.fromPolar(i * tauFrac + offset, radius)
        );
    };

    const [
        makeTriangle,
        makeSquare,
        makePentagon,
        makeHexagon
    ] = [3, 4, 5, 6].map(makeSimpleShape);

    switch (spawnCount) {
        case 1: return [Vec(0, 0)];
        case 2: return [
            Vec(0, radius),
            Vec(0, -radius)
        ];
        case 3: return makeTriangle(radius);
        case 4: return [Vec(0, 0), ...makeTriangle(radius)];
        case 5: return [Vec(0, 0), ...makeSquare(radius)];
        case 6: return [Vec(0, 0), ...makePentagon(radius)];
        case 7: return [Vec(0, 0), ...makeHexagon(radius, halfπ)];
        case 8: return [
            Vec(0, 0),
            ...makeTriangle(radius / 2),
            ...makeSquare(radius, halfπ)
        ];
        case 9: return [
            Vec(0, 0),
            ...makeTriangle(radius / 2),
            ...makePentagon(radius)
        ];
    }

    return [
        ...getPatterningShape(spawnCount - 6, radius * 3 / 4),
        ...makeHexagon(radius, halfπ)
    ];
}

export const runOrWait = (game: Game, cb: () => void, delay: number): void => {
    if (delay === 0) cb();
    else game.addTimeout(cb, delay);
};
