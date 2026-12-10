// desktop/speech/plain-ukrainian.ts
//
// Holos is Ukrainian-only: it reads phonemes, so Latin comes out letter by letter
// ("e2e smoke" → «і два і смоук»). A Ukrainian phrase with English words that are
// not names or known team terms is rewritten in plain spoken Ukrainian first (#615).

import { SPOKEN_TERMS } from "./speech-policy.ts";

export const PLAIN_UKRAINIAN_SYSTEM_PROMPT = [
  "You rewrite one phrase that a Ukrainian voice will read aloud. The voice cannot pronounce English.",
  "Say it in plain spoken Ukrainian, as a Ukrainian would explain it to a colleague: translate the meaning of every English word into ordinary Ukrainian words.",
  "Never transliterate English into Cyrillic: «смоук», «грін», «ретрай», «е2е» are wrong. Describe what the word means instead.",
  "Keep in Latin letters only: names of projects, products, apps, companies, people, files, branches and commands, and every term from the keep list.",
  "Keep numbers and abbreviations in capitals (PR, CI, API) as they are, and team words Ukrainians already say (деплой, мердж, коміт, тест).",
  "Same meaning: add nothing, drop nothing. No quotes, no explanations. Reply with the rewritten phrase only.",
  "",
  "Examples:",
  "Лишився e2e smoke. → Лишилась остання перевірка застосунку.",
  "Мерджити, коли CI стане green? → Мерджити, коли CI стане зеленим?",
  "Review знайшов два bugs у retry logic. → Перевірка коду знайшла дві помилки в повторних спробах.",
  "У Snoriq падає build на Playwright. → У Snoriq не збирається проєкт на Playwright."
].join("\n");

const LATIN_WORD = /[A-Za-z][A-Za-z0-9]*(?:[-'][A-Za-z0-9]+)*/gu;
// Spelled letter by letter by pronounceForUkrainian, and that sounds right (AAT → «ей-ей-ті»).
const ABBREVIATION = /^[A-Z]{2,6}$/u;
const MAX_GROWTH = 2;
const NEGATION = /(?<!\p{L})(?:не|ні|ніколи|not|no|never)(?!\p{L})/giu;
const negations = (text: string): number => text.match(NEGATION)?.length ?? 0;

const knownTerms = new Set(
  Object.keys(SPOKEN_TERMS)
    .flatMap((term) => term.split(/\s+/u))
    .map((word) => word.toLowerCase())
);

/** Latin words that would come out mangled: not an abbreviation, a team term or a kept name. */
export function foreignWords(text: string, keep: readonly string[]): string[] {
  // A project folder `funky-rabbit` is spoken as «funky rabbit» (#623).
  const kept = new Set(keep.flatMap((term) => term.split(/[\s_-]+/u)).map((word) => word.toLowerCase()));
  return (text.match(LATIN_WORD) ?? []).filter(
    (word) => !ABBREVIATION.test(word) && !knownTerms.has(word.toLowerCase()) && !kept.has(word.toLowerCase())
  );
}

export function buildPlainUkrainianPrompt(text: string, keep: readonly string[]): string {
  const present = keep.filter((term) => text.toLowerCase().includes(term.toLowerCase()));
  return `${present.length ? `Keep list: ${present.join(", ")}\n` : ""}Phrase: ${text}`;
}

/** The model's line, or null when it is empty, grew far past the phrase or lost a negation. */
export function acceptRewrite(original: string, reply: string): string | null {
  const line = reply.trim().split("\n")[0]?.trim().replace(/^["«„]|["»“]$/gu, "").trim() ?? "";
  if (!line || line.length > original.length * MAX_GROWTH + 40) return null;
  // «так чи не зараз» came back as «так чи зараз»: a flipped question is worse than a mumbled word (#623).
  if (negations(line) !== negations(original)) return null;
  return line;
}

export interface PlainUkrainianDeps {
  ask: (prompt: string) => Promise<string>;
  keep: () => readonly string[];
  timeoutMs: number;
}

/** The phrase in plain Ukrainian; the original when nothing needs it, the model fails or is too slow. */
export async function plainUkrainian(text: string, deps: PlainUkrainianDeps): Promise<string> {
  const keep = deps.keep();
  if (foreignWords(text, keep).length === 0) return text;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), deps.timeoutMs);
  });
  try {
    const reply = await Promise.race([deps.ask(buildPlainUkrainianPrompt(text, keep)), timeout]);
    return (reply === null ? null : acceptRewrite(text, reply)) ?? text;
  } catch (err) {
    console.warn("[speech] plain Ukrainian rewrite failed:", err instanceof Error ? err.message : err);
    return text;
  } finally {
    clearTimeout(timer);
  }
}
