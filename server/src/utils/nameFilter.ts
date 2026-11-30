/**
 * Cleans a name one player chose before other players see it.
 *
 * `cleanName` removes markup characters and invisible characters, trims, limits
 * the length, and replaces a name that contains a slur with the default name.
 *
 * The slur check looks through the usual dodges: letter case, accents and other
 * marks, look-alike digits, symbols and letters from other scripts, repeated
 * letters, and separators between letters (`a.b.c`, `a_b_c`, `a b c`). Roots that
 * also occur inside ordinary words are only matched as a whole word (an optional
 * plural ending allowed); the others are matched anywhere in a word.
 */

import { GameConstants } from "@common/constants";

/** Matched anywhere inside a word, after separators inside the word are removed */
const anywhereRoots: readonly string[] = [
    "nigg",
    "nignog",
    "fagg",
    "jigaboo",
    "porchmonkey",
    "wetback",
    "raghead",
    "towelhead",
    "zipperhead",
    "golliwog"
];

/** Matched only as a whole word, optionally followed by a plural ending */
const wordRoots: readonly string[] = [
    "fag",
    "kike",
    "spic",
    "chink",
    "coon",
    "gook",
    "jap",
    "paki",
    "wop",
    "beaner",
    "tranny",
    "retard"
];

/**
 * Ordinary words around an anywhere root that must not count as a match,
 * written as a look-behind and a look-ahead around the root.
 */
const anywhereExceptions: Readonly<Record<string, readonly [before: string, after: string]>> = {
    // snigger, sniggle, niggle, niggling, niggard, niggardly
    nigg: ["(?<!s)", "(?!l|a+r+d)"]
};

/** Each letter of a root may repeat; a doubled letter must appear at least twice */
function rootPattern(root: string): string {
    let pattern = "";
    for (let i = 0; i < root.length;) {
        let run = 1;
        while (root[i + run] === root[i]) run++;
        pattern += run === 1 ? `${root[i]}+` : `${root[i]}{${run},}`;
        i += run;
    }
    return pattern;
}

const anywhereRegex = new RegExp(
    anywhereRoots.map(root => {
        const [before, after] = anywhereExceptions[root] ?? ["", ""];
        return `${before}${rootPattern(root)}${after}`;
    }).join("|")
);
const wordRegex = new RegExp(`^(?:${wordRoots.map(rootPattern).join("|")})(?:s+|z+)?$`);

/** Look-alikes mapped to the letter they stand for (after lower-casing and removing marks) */
const lookAlikes: Readonly<Record<string, string>> = {
    "0": "o",
    "2": "z",
    "3": "e",
    "4": "a",
    "5": "s",
    "6": "g",
    "7": "t",
    "8": "b",
    "9": "g",
    "@": "a",
    "$": "s",
    "+": "t",
    "€": "e",
    "¢": "c",
    "£": "l",
    "ß": "ss",
    "ø": "o",
    "æ": "ae",
    "œ": "oe",
    "ı": "i",
    "ł": "l",
    "đ": "d",
    // Cyrillic
    "а": "a",
    "в": "b",
    "е": "e",
    "ё": "e",
    "з": "z",
    "и": "u",
    "і": "i",
    "ї": "i",
    "ј": "j",
    "к": "k",
    "м": "m",
    "н": "h",
    "о": "o",
    "п": "n",
    "р": "p",
    "с": "c",
    "т": "t",
    "у": "y",
    "х": "x",
    "ѕ": "s",
    "ԁ": "d",
    "ɡ": "g",
    // Greek
    "α": "a",
    "β": "b",
    "ε": "e",
    "η": "n",
    "ι": "i",
    "κ": "k",
    "ν": "v",
    "ο": "o",
    "ρ": "p",
    "τ": "t",
    "υ": "u",
    "χ": "x"
};

/** Characters that may stand for either i or l: both readings are tried */
const iOrL = /[1!|¡]/g;

/** Splits at letter-case changes inside a word, so `BigWord` also reads as `Big Word` */
function caseSplit(word: string): string[] {
    return word.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").split(" ");
}

/** Lower case, marks removed, look-alikes mapped; `i` or `l` for the ambiguous ones */
function fold(text: string, ambiguousAs: "i" | "l"): string {
    const folded = text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(iOrL, ambiguousAs);
    let out = "";
    for (const char of folded) out += lookAlikes[char] ?? char;
    return out;
}

/** Letters only: everything else in a word is a separator and is dropped */
function lettersOnly(word: string): string {
    return word.replace(/[^a-z]/g, "");
}

function wordsOf(text: string, ambiguousAs: "i" | "l"): { words: string[], parts: string[] } {
    const spaced = text.split(/\s+/).filter(word => word !== "");
    // A single letter separated by spaces is read as part of the words next to
    // it: "a b c" is "abc", and "a bc" is "abc"
    const words: string[] = [];
    let previous = "";
    for (const word of spaced) {
        const letters = lettersOnly(fold(word, ambiguousAs));
        if (letters === "") continue;
        if (words.length > 0 && (letters.length === 1 || previous.length === 1)) {
            words[words.length - 1] += letters;
        } else {
            words.push(letters);
        }
        previous = letters;
    }

    // Each word also split at letter-case changes and punctuation, for whole-word roots
    const parts = spaced.flatMap(caseSplit).flatMap(part => part.split(/[_\-.,:;~*#/\\=]+/)).map(part => lettersOnly(fold(part, ambiguousAs))).filter(part => part !== "");
    return { words, parts };
}

/** Whether a name contains a slur, looking through the usual dodges. */
export function containsSlur(name: string): boolean {
    for (const ambiguousAs of ["i", "l"] as const) {
        const { words, parts } = wordsOf(name, ambiguousAs);
        const all = words.join("");
        if (words.some(word => anywhereRegex.test(word))) return true;
        if ([...words, ...parts, all].some(word => wordRegex.test(word))) return true;
    }
    return false;
}

/**
 * The name to show for what a player typed: without `<`, `>`, `&`, `"`, `'` and
 * control or invisible formatting characters, trimmed, at most the game's name
 * length, and the default name when nothing is left or it contains a slur.
 */
export function cleanName(name: string): string {
    const stripped = String(name ?? "")
        .replace(/[<>&"'\p{Cc}\p{Cf}\u2028\u2029]/gu, "")
        .replace(/\s+/g, " ")
        .trim();

    // Cut at the limit without splitting a character made of two code units
    let cut = "";
    for (const char of stripped) {
        if (cut.length + char.length > GameConstants.player.nameMaxLength) break;
        cut += char;
    }
    cut = cut.trim();

    if (cut === "" || containsSlur(cut)) return GameConstants.player.defaultName;
    return cut;
}
