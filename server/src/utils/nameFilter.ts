/**
 * Cleans a name one player chose before other players see it.
 *
 * `cleanName` removes markup characters and invisible characters, trims, limits
 * the length, and replaces a name that contains a slur with the default name.
 *
 * The slur check looks through the usual dodges: letter case, accents and other
 * marks, look-alike digits, symbols and letters from other scripts, repeated
 * letters, separators between letters (`a.b.c`, `a_b_c`, `a b c`, `ab c`) and
 * digits added after a word. Roots that also occur inside ordinary words are only
 * matched as a whole word (an optional plural ending allowed); the others are
 * matched anywhere in a word, or across spaces when the match starts a word.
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
    nigg: ["(?<!s)", "(?!l|a+r+d)"],
    // Faggin, Faggio, Faggiano
    fagg: ["", "(?!i[aon])"]
};

/** Ordinary words that a whole-word root would otherwise match */
const ordinaryWords: ReadonlySet<string> = new Set(["jaap"]);

/** Letters of a root that may also be written as another letter: l for i, q for g */
const letterClasses: Readonly<Record<string, string>> = {
    i: "[il]",
    g: "[gq]"
};

/** Each letter of a root may repeat; a doubled letter must appear at least twice */
function rootPattern(root: string): string {
    let pattern = "";
    for (let i = 0; i < root.length;) {
        let run = 1;
        while (root[i + run] === root[i]) run++;
        const letter = letterClasses[root[i]] ?? root[i];
        pattern += run === 1 ? `${letter}+` : `${letter}{${run},}`;
        i += run;
    }
    return pattern;
}

const anywhereSource = anywhereRoots.map(root => {
    const [before, after] = anywhereExceptions[root] ?? ["", ""];
    return `${before}${rootPattern(root)}${after}`;
}).join("|");
const anywhereRegex = new RegExp(anywhereSource);
/** The same roots, only at the start of the text */
const startRegex = new RegExp(`^(?:${anywhereSource})`);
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

function wordsOf(text: string, ambiguousAs: "i" | "l"): { typed: string[], words: string[], parts: string[] } {
    const spaced = text.split(/\s+/).filter(word => word !== "");
    // The letters of each word as typed
    const typed = spaced.map(word => lettersOnly(fold(word, ambiguousAs))).filter(letters => letters !== "");

    // A single letter separated by spaces is read as part of the words next to
    // it: "a b c" is "abc", and "a bc" is "abc"
    const words: string[] = [];
    let previous = "";
    for (const letters of typed) {
        if (words.length > 0 && (letters.length === 1 || previous.length === 1)) {
            words[words.length - 1] += letters;
        } else {
            words.push(letters);
        }
        previous = letters;
    }

    // Each word also split at letter-case changes and punctuation, for whole-word
    // roots, and read once more without the digits at its ends
    const pieces = spaced.flatMap(caseSplit).flatMap(part => part.split(/[_\-.,:;~*#/\\=]+/));
    const parts = [...pieces, ...pieces.map(piece => piece.replace(/^[0-9]+|[0-9]+$/g, ""))]
        .map(part => lettersOnly(fold(part, ambiguousAs)))
        .filter(part => part !== "");
    return { typed, words, parts };
}

/** Whether a name contains a slur, looking through the usual dodges. */
export function containsSlur(name: string): boolean {
    for (const ambiguousAs of ["i", "l"] as const) {
        const { typed, words, parts } = wordsOf(name, ambiguousAs);
        // Anywhere inside a word as typed
        if (typed.some(word => anywhereRegex.test(word))) return true;
        // Across spaces, when the match starts at the start of a word: "ab cd"
        for (let i = 0; i < typed.length - 1; i++) {
            if (startRegex.test(typed.slice(i).join(""))) return true;
        }
        if ([...words, ...parts].some(word => !ordinaryWords.has(word) && wordRegex.test(word))) return true;
    }
    return false;
}

/**
 * The name to show for what a player typed: without `<`, `>`, `&`, `"`, `'`,
 * control, formatting and blank-looking characters, with at most two combining
 * marks per character, trimmed, at most the game's name length, and the default
 * name when nothing visible is left or it contains a slur.
 */
export function cleanName(name: string): string {
    const stripped = String(name ?? "")
        // Markup, control and format characters, and characters that look blank
        // without being spaces: fillers, the blank braille cell, variation selectors
        .replace(/[<>&"'\p{Cc}\p{Cf}\u2028\u2029\u115F\u1160\u3164\uFFA0\u2800]|\p{Variation_Selector}|\u034F/gu, "")
        // At most two combining marks on one character
        .replace(/(\p{M}{2})\p{M}+/gu, "$1")
        .replace(/\s+/g, " ")
        .trim();

    // Cut at the limit without splitting a character made of two code units
    let cut = "";
    for (const char of stripped) {
        if (cut.length + char.length > GameConstants.player.nameMaxLength) break;
        cut += char;
    }
    cut = cut.trim();

    // Nothing visible left: no letter, digit, symbol or punctuation
    if (!/[\p{L}\p{N}\p{S}\p{P}]/u.test(cut) || containsSlur(cut)) return GameConstants.player.defaultName;
    return cut;
}
