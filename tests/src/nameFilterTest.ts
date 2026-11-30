/*
    Checks the player name filter (server/src/utils/nameFilter.ts): slurs are
    caught through the usual dodges, ordinary names that contain the same runs of
    letters pass unchanged, markup and invisible characters are removed, and the
    result never exceeds the game's name length.

    Run with: cd tests && bun src/nameFilterTest.ts
    Prints one line per check and exits non-zero if any check fails.
*/

import { GameConstants } from "../../common/src/constants";
import { cleanName, containsSlur } from "../../server/src/utils/nameFilter";
import { languages, ordinaryNameSet } from "./ordinaryNames";

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
    if (ok) {
        passed++;
        console.log(`  ok    ${name}${detail ? `  (${detail})` : ""}`);
    } else {
        failed++;
        console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
    }
}

const defaultName = GameConstants.player.defaultName;
const maxLength = GameConstants.player.nameMaxLength;

console.log("\nDodges are caught");
const dodges = [
    "nigger",
    "NIGGER",
    "Nigga",
    "n1gg3r",
    "N!GGA",
    "n|gg@",
    "N166A",
    "níggér",
    "ñïğğå",
    "ｎｉｇｇｅｒ",
    "nіggеr", // Cyrillic letters that look Latin
    "n.i.g.g.e.r",
    "n_i_g_g_a",
    "n-i-g-g-a-s",
    "n i g g e r",
    "n igger",
    "niiiiggggaaa",
    "xXniggaXx",
    "Big nigga 99",
    "faggot",
    "FAGGOTS",
    "f4gg0t",
    "fag",
    "Fags",
    "F.A.G",
    "f a g",
    "BigFag",
    "Fag_Hunter",
    "k1ke",
    "kikes",
    "sp1c",
    "spics",
    "chinks",
    "c00n",
    "g00k",
    "Paki",
    "w3tb4ck",
    "r@ghead",
    "towel_head",
    "porch-monkey",
    "tr4nny",
    "ret4rd",
    "beaners",
    "Japs",
    "w0p",
    // Spaces that split a word into pieces of two or more letters
    "NI GGER",
    "nig ger",
    "N1G GER",
    "ni gg er",
    "fa ggot",
    "s nigger",
    // Lower-case l for i, q for g
    "nlgger",
    "NlGGER",
    "nlgga",
    "niqqer",
    "niqger",
    // Digits after a word, the usual way to make a name unique
    "fag123",
    "spic99",
    "coon77",
    "tranny1",
    "retard7",
    "beaner42",
    "kike123",
    "99spic"
];
console.log("\nSpellings by sound, other alphabets and run-together words are caught");
const bySound = [
    // Phonetic spellings
    "Nikkas",
    "nikkaboi",
    "nygger",
    "nigher",
    "phag",
    "phaggot",
    "kyke",
    "kykes",
    "Spick Boy",
    "spicks",
    "trannie",
    "TRANNIES",
    // Run together with another word
    "spicboi",
    "fagboy",
    "coonhunter",
    "IamAFag",
    "JapLover",
    // Written in another alphabet
    "ниггер",
    "НИГГЕРЫ",
    "нигга",
    "фаггот",
    "Фаг",
    "спикбой",
    "чинк",
    "кхинк",
    // Roots with a w, typed in Cyrillic (which has no w) or with a v
    "воп",
    "вопы",
    "vop",
    "ветбак",
    "ветбэк",
    "vetback",
    "голливог",
    "gollivog",
    "тауэлхэд",
    "тауэлхед",
    "джап",
    "паки",
    "транни",
    "ретард",
    "νιγγερ",
    "nigгер", // mixed alphabets
    // Full-width and other scripts' punctuation between the pieces
    "ｆａｇ。",
    "spic・boi",
    "ｃｏｏｎ、"
];
const soundMissed = bySound.filter(name => cleanName(name) !== defaultName);
check(`${bySound.length} spellings by sound, in Cyrillic or Greek, or run together become "${defaultName}"`, soundMissed.length === 0,
    `missed: ${JSON.stringify(soundMissed)}`);

const missed = dodges.filter(name => cleanName(name) !== defaultName);
check(`${dodges.length} dodged spellings become "${defaultName}"`, missed.length === 0, `missed: ${JSON.stringify(missed)}`);
check("containsSlur agrees on every dodge", dodges.every(containsSlur));

console.log("\nOrdinary names pass unchanged");
const ordinary = [
    "Scunthorpe",
    "Niger",
    "Nigeria",
    "Nigel",
    "Snigger",
    "sniggering",
    "niggle",
    "niggling",
    "niggardly",
    "Tigger",
    "trigger_happy",
    "Bigger Boom",
    "Digger",
    "jigger",
    "Ben Iggy",
    "Spicy",
    "Spices",
    "Spicer",
    "conspicuous",
    "auspicious",
    "Raccoon",
    "cocoon",
    "Tycoon",
    "Coonhound",
    "Pakistan",
    "Japan",
    "Japanese",
    "Fagin",
    "Fagus",
    "Kikeriki",
    "chinking",
    "Beanery",
    "Tyranny",
    "transit",
    "Retardant",
    "Hancock",
    "Cockpit",
    "Shiitake",
    "Essex",
    "Sussex",
    "Assassin",
    "Classic",
    "therapist",
    "Spock",
    "Nightingale",
    "Knight",
    "Ninja_Gaiden",
    "Snigdha",
    "Negroni",
    "Montenegro",
    "xXSniperXx",
    "NightHawk",
    "Agent47",
    "Wopsy Daisy",
    "Gookie Monster",
    "Faggin",
    "F. Faggin",
    "Faggio",
    "Faggiano",
    "Jaap",
    "Jaap Stam",
    "Tran Ny",
    "Pa Ki",
    "Go Ok",
    "Ki Ke",
    "Co On",
    "Sp Ic",
    "Big Ger",
    "Agent007",
    "Spic3y Chef",
    // Names and words spelled like a slur read by sound
    "Nikka",
    "N1KKA",
    "Nikka Singh",
    "Nikka Whisky",
    "Никка",
    "Spick",
    "Spick and Span",
    "Спик",
    "Nighar",
    "Vova",
    "Voprosy",
    "Вопрос",
    "Vetbaza",
    "Golovin"
];
const changed = ordinary.filter(name => cleanName(name) !== name);
check(`${ordinary.length} ordinary names and words pass unchanged`, ordinary.length >= 40 && changed.length === 0,
    `changed: ${JSON.stringify(changed.map(name => [name, cleanName(name)]))}`);

console.log("\nA large set of ordinary names and words in many languages passes");
{
    const set = ordinaryNameSet();
    const caught = set.filter(containsSlur);
    // "Kike", the Spanish short form of Enrique, is spelled exactly like a slur on
    // the list: it is caught, as it was before the reading by sound was added
    const conflicts = caught.filter(name => !/(^|\s)Kike(\s|$)/.test(name));
    check(`${set.length} ordinary names and words in ${Object.keys(languages).length} languages and ten scripts are not caught, apart from the Spanish name Kike (${caught.length - conflicts.length} names)`,
        set.length >= 2000 && conflicts.length === 0, `caught: ${JSON.stringify(conflicts.slice(0, 20))}`);
}

console.log("\nMarkup and invisible characters");
const markup: [string, string][] = [
    ["<b>Bob</b>", "bBob/b"],
    ["<img src=x>", "img src=x"],
    ["Tom & \"Jerry\"", "Tom Jerry"],
    ["O'Neil", "ONeil"],
    ["\u0000Bob\u200B\u202E", "Bob"],
    ["\tAnn\n", "Ann"],
    ["  spaced   out  ", "spaced out"],
    ["<<<>>>", defaultName],
    ["", defaultName],
    ["   ", defaultName],
    // Characters that look blank but are neither spaces nor format characters
    ["\u3164", defaultName],
    ["\u2800\u2800", defaultName],
    ["\u115F", defaultName],
    ["\u1160\uFFA0", defaultName],
    ["\u034F\u034F", defaultName],
    ["\uFE0F", defaultName],
    ["A\u3164B\u2800", "AB"],
    // A pile of combining marks is cut to two per letter
    [`Z${"\u0301".repeat(15)}`, "Z\u0301\u0301"],
    [`a${"\u0300".repeat(4)}b`, "a\u0300\u0300b"]
];
for (const [input, expected] of markup) {
    const got = cleanName(input);
    check(`${JSON.stringify(input)} becomes ${JSON.stringify(expected)}`, got === expected, `got ${JSON.stringify(got)}`);
}
const noMarkup = ["<", ">", "&", "\"", "'"].every(char => !cleanName(`a${char}b${char}c`).includes(char));
check("no markup character survives", noMarkup);

console.log("\nLength");
check("a long name is cut to the name length", cleanName("abcdefghijklmnopqrstuvwxyz") === "abcdefghijklmnop");
check("a cut never splits a character of two code units", cleanName(`${"a".repeat(15)}😀`) === "a".repeat(15));

// Random strings over a mix of scripts, symbols and control characters
let seed = 12345;
const random = (): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
};
const alphabet = [..."abcXYZ019 <>&\"'_.-@$!|\u0000\u0007\u200B\u202Eéñ漢字😀ｎіο\t\n"];
let longest = 0;
let bad = "";
for (let i = 0; i < 20_000; i++) {
    let name = "";
    const length = Math.floor(random() * 64);
    for (let j = 0; j < length; j++) name += alphabet[Math.floor(random() * alphabet.length)];
    const cleaned = cleanName(name);
    longest = Math.max(longest, cleaned.length);
    if (cleaned.length > maxLength || cleaned !== cleaned.trim() || /[<>&"'\p{Cc}\p{Cf}]/u.test(cleaned)) {
        bad = JSON.stringify([name, cleaned]);
        break;
    }
}
check(`20,000 random names: at most ${maxLength} code units, trimmed, nothing to strip`, bad === "", bad || `longest ${longest}`);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
