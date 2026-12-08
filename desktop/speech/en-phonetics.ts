import { readFileSync } from "node:fs";

/** ARPAbet phones of a lowercase English word, without stress digits, or undefined. */
export type PhoneLookup = (word: string) => string | undefined;

// One Ukrainian spelling per ARPAbet phone. AA and AH follow the spelled vowel
// (spokenVowel), because the team says "промпт" and "фром", not "прамт", "фрам".
const PHONES: Readonly<Record<string, string>> = {
  AA: "а", AE: "е", AH: "а", AO: "о", AW: "ау", AY: "ай", B: "б", CH: "ч", D: "д", DH: "з", EH: "е", ER: "ер",
  EY: "ей", F: "ф", G: "ґ", HH: "х", IH: "і", IY: "і", JH: "дж", K: "к", L: "л", M: "м", N: "н", NG: "нг",
  OW: "оу", OY: "ой", P: "п", R: "р", S: "с", SH: "ш", T: "т", TH: "т", UH: "у", UW: "у", V: "в", W: "в",
  Y: "й", Z: "з", ZH: "ж"
};
// Y before a vowel is written with an iotated letter: "user" → «юзер», "yes" → «єс».
const IOTATED: Readonly<Record<string, string>> = {
  AA: "я", AE: "є", AH: "я", EH: "є", ER: "єр", IH: "ї", IY: "ї", UH: "ю", UW: "ю", AO: "йо", OW: "йоу"
};
const VOWEL_PHONES = new Set(["AA", "AE", "AH", "AO", "AW", "AY", "EH", "ER", "EY", "IH", "IY", "OW", "OY", "UH", "UW"]);
const VOWEL_LETTERS = /[aeiou]+|(?<=.)y/g;

function spokenVowel(phone: string, spelled: string | undefined): string {
  if (phone === "AA") return spelled?.startsWith("o") ? "о" : "а";
  if (phone !== "AH") return PHONES[phone];
  if (spelled?.startsWith("o")) return "о";
  if (spelled?.startsWith("e")) return "е";
  if (spelled?.startsWith("i")) return "і";
  return "а";
}

/** Writes an English word in Ukrainian letters from its dictionary phones. */
export function englishToCyrillic(word: string, phones: string): string {
  const groups = word.toLowerCase().match(VOWEL_LETTERS) ?? [];
  const list = phones.split(" ");
  let spoken = "";
  let vowel = 0;
  for (let i = 0; i < list.length; i++) {
    const phone = list[i];
    const next = list[i + 1];
    if (phone === "Y" && next && IOTATED[next]) {
      spoken += IOTATED[next];
      vowel++;
      i++;
      continue;
    }
    if (VOWEL_PHONES.has(phone)) spoken += spokenVowel(phone, groups[vowel++]);
    else spoken += PHONES[phone] ?? "";
  }
  if (!spoken) return word;
  return word[0] === word[0].toUpperCase() ? spoken[0].toUpperCase() + spoken.slice(1) : spoken;
}

/** Sorted `word\tPHONES` lines, as written into dist by postbuild from the CMU dictionary. */
export function buildPhoneTable(dictionary: Readonly<Record<string, string>>): string {
  return Object.entries(dictionary)
    .filter(([word]) => /^[a-z]+$/.test(word))
    .map(([word, phones]) => `${word}\t${phones.replace(/\d/g, "")}`)
    .sort((a, b) => (a < b ? -1 : 1))
    .join("\n");
}

/** Binary search over a phone table string, so 117k words cost one 2.8 MB string and no index. */
export function tableLookup(table: string): PhoneLookup {
  return (word) => {
    let low = 0;
    let high = table.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      const start = table.lastIndexOf("\n", middle - 1) + 1;
      const tab = table.indexOf("\t", start);
      const newline = table.indexOf("\n", start);
      const end = newline === -1 ? table.length : newline;
      const key = table.slice(start, tab);
      if (key === word) return table.slice(tab + 1, end);
      if (key < word) low = end + 1;
      else high = start;
    }
    return undefined;
  };
}

let bundled: PhoneLookup | null | undefined;

/** The table postbuild puts next to this module; read on the first English word, kept after (~6 MB). */
export const bundledPhones: PhoneLookup = (word) => {
  if (bundled === undefined) {
    try {
      bundled = tableLookup(readFileSync(new URL("./en-phones.tsv", import.meta.url), "latin1"));
    } catch {
      // Source checkout or a bundle without the table: English falls back to letter-by-letter reading.
      bundled = null;
    }
  }
  return bundled?.(word);
};
