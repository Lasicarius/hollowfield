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
 *
 * A second reading goes by sound: Cyrillic and Greek letters are read as the
 * letters they sound like (not as the Latin letters they look like), `ph` as
 * `f`, `y` as `i` and `q` as `g`. In it the same roots are matched again, with
 * `v` for `w` (Cyrillic has no w), along with the usual phonetic spellings of the
 * roots (`phag`, `kyke`, `trannie`, `vetbak`) and those roots run together with
 * a word such as `boy` or `hunter`. Spellings that are also ordinary names or
 * words (`Nikka`, `Spick`) count only in the plural or run together.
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

/**
 * The whole-word roots and their usual phonetic spellings, as read by sound
 * (after `fold` by sound): matched as a whole word, with an optional plural
 * ending, and optionally run together with one of `compoundTails`. Spellings
 * that are ordinary words or names elsewhere are left out on purpose: a single g
 * (`Niger`, `Nigar`), `Nighar`, `nikkah`, `Trani`, `Kun`, `Guk`, `Koon`.
 */
const soundRoots: readonly string[] = [
    // The n-word by sound: a doubled g or a g with an h, or a doubled k ending in er
    "n+i+g{2,}(?:a+h*|u+h*|e+r+|a+r+|o+r+)",
    "n+i+g+h+(?:a+h*|u+h*|e+r+|o+r+)",
    "n+i+k{2,}e+r+",
    "f+a+g+",
    "k+i+k+e+",
    "s+p+i+c+",
    "c+h+i+n+k+",
    "k+h+i+n+k+",
    "c+o{2,}n+",
    "g+o{2,}k+",
    "j+a+p+",
    "p+a+k+i+",
    // Russian plural ending -ы read as i
    "[wv]+o+p+i*",
    "b+e+a+n+e+r+",
    "t+r+a+n{2,}i+e*",
    "r+e+t+a+r+d+"
];

/**
 * Phonetic spellings that are also ordinary names or words (`Nikka` is a name,
 * `Spick` a word and a family name): matched only with a plural ending or run
 * together with one of `compoundTails`, never alone.
 */
const soundCompoundRoots: readonly string[] = [
    "n+i+k{2,}a+",
    "s+p+i+(?:c+k+|k+)"
];

/**
 * Phonetic spellings of anywhere roots, matched anywhere in a word read by
 * sound: `v` for `w`, and the vowels a Cyrillic spelling uses (`ветбэк`,
 * `тауэлхэд`, `голливог`)
 */
const soundAnywhere: readonly string[] = [
    "[wv]+e+t+b+[ae]+[ck]+",
    "t+(?:o+|a+u+)[wv]*e+l+h+e+d+",
    "g+o+l+i+[wv]+o+g+"
];

/** Words a slur is run together with in a name: `spicboi`, `fagboy`, `coonhunter` */
const compoundTails: readonly string[] = ["boi", "boy", "hunter", "killer", "lover", "slayer"];

const plural = "(?:s+|z+)?";
const tails = `(?:${compoundTails.join("|")})`;
const soundRegex = new RegExp(`^(?:${soundRoots.join("|")})${plural}(?:${tails}${plural})?$`);
/** The compound-only roots: with a plural ending, a compound tail or both, never bare */
const soundCompoundRegex = new RegExp(`^(?:${soundCompoundRoots.join("|")})(?:(?:s+|z+)(?:${tails}${plural})?|${tails}${plural})$`);

/**
 * Cyrillic and Greek letters read by sound, for slurs typed in those alphabets
 * (the look-alike table reads them by shape instead). Lower case only: the text
 * is lower-cased first.
 */
const soundsLike: Readonly<Record<string, string>> = {
    // Russian, Ukrainian, Belarusian, Serbian and Bulgarian Cyrillic
    "а": "a", "б": "b", "в": "v", "г": "g", "ґ": "g", "д": "d", "ђ": "dj", "е": "e", "ё": "e", "є": "e",
    "ж": "zh", "з": "z", "ѕ": "dz", "и": "i", "і": "i", "ї": "i", "й": "i", "ј": "j", "к": "k", "л": "l",
    "љ": "lj", "м": "m", "н": "n", "њ": "nj", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "ћ": "c",
    "у": "u", "ў": "u", "ф": "f", "х": "h", "ц": "c", "ч": "ch", "џ": "dz", "ш": "sh", "щ": "sh", "ъ": "",
    "ы": "i", "ь": "", "э": "e", "ю": "u", "я": "a",
    // Greek (accents are gone by now)
    "α": "a", "β": "b", "γ": "g", "δ": "d", "ε": "e", "ζ": "z", "η": "i", "θ": "th", "ι": "i", "κ": "k",
    "λ": "l", "μ": "m", "ν": "n", "ξ": "x", "ο": "o", "π": "p", "ρ": "r", "σ": "s", "ς": "s", "τ": "t",
    "υ": "i", "φ": "f", "χ": "h", "ψ": "ps", "ω": "o"
};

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
/** Read by sound: the anywhere roots with `v` for `w`, and their phonetic spellings */
const soundAnywhereSource = `${anywhereSource.replace(/w/g, "[wv]")}|${soundAnywhere.join("|")}`;
const soundAnywhereRegex = new RegExp(soundAnywhereSource);
const soundStartRegex = new RegExp(`^(?:${soundAnywhereSource})`);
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

/**
 * Splits at letter-case changes inside a word, so `BigWord` also reads as
 * `Big Word`, and `IamAWord` as `Iam A Word`
 */
function caseSplit(word: string): string[] {
    return word
        .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
        .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
        .split(" ");
}

/** How a word is read: by the shape of its letters, or by their sound */
type Reading = "shape" | "sound";

/**
 * Lower case, marks removed, look-alikes mapped; `i` or `l` for the ambiguous
 * ones. Read by sound, Cyrillic and Greek letters first become the letters they
 * sound like (`дж` is `j`), and `ph`, `y` and `q` are read as `f`, `i` and `g`.
 */
function fold(text: string, ambiguousAs: "i" | "l", reading: Reading = "shape"): string {
    let folded = text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(iOrL, ambiguousAs);
    if (reading === "sound") {
        let sounded = "";
        for (const char of folded.replace(/дж/g, "j")) sounded += soundsLike[char] ?? char;
        folded = sounded;
    }
    let out = "";
    for (const char of folded) out += lookAlikes[char] ?? char;
    if (reading === "sound") out = out.replace(/ph/g, "f").replace(/y/g, "i").replace(/q/g, "g");
    return out;
}

/** Letters only: everything else in a word is a separator and is dropped */
function lettersOnly(word: string): string {
    return word.replace(/[^a-z]/g, "");
}

function wordsOf(text: string, ambiguousAs: "i" | "l", reading: Reading): { typed: string[], words: string[], parts: string[] } {
    const spaced = text.split(/\s+/).filter(word => word !== "");
    // The letters of each word as typed
    const typed = spaced.map(word => lettersOnly(fold(word, ambiguousAs, reading))).filter(letters => letters !== "");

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

    // Each word also split at letter-case changes and at punctuation of any kind
    // (full-width and other scripts' punctuation included), for whole-word roots,
    // and read once more without the digits at its ends
    const pieces = spaced.flatMap(caseSplit).flatMap(part => part.split(/[^\p{L}\p{N}@$+€¢£!|¡]+/u));
    const parts = [...pieces, ...pieces.map(piece => piece.replace(/^[0-9]+|[0-9]+$/g, ""))]
        .map(part => lettersOnly(fold(part, ambiguousAs, reading)))
        .filter(part => part !== "");
    return { typed, words, parts };
}

/** Whether a name contains a slur, looking through the usual dodges. */
export function containsSlur(name: string): boolean {
    for (const reading of ["shape", "sound"] as const) {
        for (const ambiguousAs of ["i", "l"] as const) {
            const { typed, words, parts } = wordsOf(name, ambiguousAs, reading);
            const anywhere = reading === "shape" ? anywhereRegex : soundAnywhereRegex;
            const start = reading === "shape" ? startRegex : soundStartRegex;
            // Anywhere inside a word as typed
            if (typed.some(word => anywhere.test(word))) return true;
            // Across spaces, when the match starts at the start of a word: "ab cd"
            for (let i = 0; i < typed.length - 1; i++) {
                if (start.test(typed.slice(i).join(""))) return true;
            }
            const matches = reading === "shape"
                ? (word: string) => wordRegex.test(word)
                : (word: string) => soundRegex.test(word) || soundCompoundRegex.test(word);
            if ([...words, ...parts].some(word => !ordinaryWords.has(word) && matches(word))) return true;
            // A compound-only spelling and its tail typed as two words: "Spick Boy"
            if (reading === "sound") {
                for (let i = 0; i < typed.length - 1; i++) {
                    if (soundCompoundRegex.test(typed[i] + typed[i + 1])) return true;
                }
            }
        }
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
