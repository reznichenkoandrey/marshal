import { dictionary } from "cmu-pronouncing-dictionary";
import { describe, expect, it } from "vitest";

import { buildPhoneTable, englishToCyrillic, tableLookup } from "../desktop/speech/en-phonetics.ts";

import {
  DEFAULT_SPEECH_RATE,
  MAX_QUEUED_ITEMS,
  MAX_SPEECH_RATE,
  MIN_SPEECH_RATE,
  SpeechQueue,
  detectSpeechLang,
  normalizeSpeechRate,
  numberToUkrainian,
  parseSayVoices,
  pickVoice,
  pronounceForUkrainian,
  voiceBaseName,
  type SystemVoice
} from "../desktop/speech/speech-policy.ts";

// Real `say -v '?'` lines from a Mac with a Ukrainian UI: display names are
// localized and the enhanced variant prints identically to the compact one.
const SAY_OUTPUT = [
  "Albert              en_US    # Hello! My name is Albert.",
  "Bells               en_US    # Hello! My name is Bells.",
  "Daniel              en_GB    # Hello! My name is Daniel.",
  "Eddy (Англійська (Велика Британія)) en_GB    # Hello! My name is Eddy.",
  "Lesya (Українська (Україна)) uk_UA    # Привіт! Мене звуть Леся.",
  "Lesya (Українська (Україна)) uk_UA    # Привіт! Мене звуть Леся.",
  "Samantha (Англійська (США)) en_US    # Hello! My name is Samantha.",
  "Alice               it_IT    # Ciao! Mi chiamo Alice.",
  ""
].join("\n");

describe("parseSayVoices", () => {
  it("keeps localized names verbatim and drops duplicate variants", () => {
    const voices = parseSayVoices(SAY_OUTPUT);
    expect(voices).toContainEqual({ name: "Lesya (Українська (Україна))", locale: "uk_UA" });
    expect(voices.filter((voice) => voice.locale === "uk_UA")).toHaveLength(1);
    expect(voices).toHaveLength(7);
  });

  it("ignores lines that are not voices", () => {
    expect(parseSayVoices("Voice `x' not found.\n\n")).toEqual([]);
  });
});

describe("voiceBaseName", () => {
  it("strips the localized language suffix", () => {
    expect(voiceBaseName("Lesya (Українська (Україна))")).toBe("Lesya");
    expect(voiceBaseName("Daniel")).toBe("Daniel");
  });
});

describe("pickVoice", () => {
  const voices = parseSayVoices(SAY_OUTPUT);

  it("finds the Ukrainian voice without knowing its name", () => {
    expect(pickVoice(voices, "uk")?.locale).toBe("uk_UA");
  });

  it("returns null when no voice exists for the language instead of borrowing another", () => {
    const englishOnly: SystemVoice[] = voices.filter((voice) => !voice.locale.startsWith("uk"));
    expect(pickVoice(englishOnly, "uk")).toBeNull();
  });

  it("prefers a real English voice over novelty ones listed first", () => {
    expect(voiceBaseName(pickVoice(voices, "en")?.name ?? "")).toBe("Samantha");
  });

  it("honours the Settings choice while it is installed", () => {
    expect(pickVoice(voices, "en", "Daniel")?.name).toBe("Daniel");
    expect(voiceBaseName(pickVoice(voices, "en", "Removed Voice")?.name ?? "")).toBe("Samantha");
  });

  it("ignores a preferred voice of the wrong language", () => {
    expect(pickVoice(voices, "uk", "Daniel")?.locale).toBe("uk_UA");
  });
});

describe("detectSpeechLang", () => {
  it("detects plain Ukrainian and English", () => {
    expect(detectSpeechLang("Сесія завершила задачу.")).toBe("uk");
    expect(detectSpeechLang("The session finished its task.")).toBe("en");
  });

  it("keeps a Ukrainian sentence Ukrainian despite English terms and identifiers", () => {
    expect(detectSpeechLang("Тести пройшли, rate limit більше не б'є по API.")).toBe("uk");
    expect(detectSpeechLang("Оновлено `desktop/speech/speech-service.ts` і speechQueue, PR відкрито.")).toBe("uk");
    expect(detectSpeechLang("Виправлено fix у backend retry logic.")).toBe("uk");
  });

  it("does not let a single Ukrainian word flip an English sentence", () => {
    expect(detectSpeechLang("Build passed, all tests green, PR opened for review — дякую")).toBe("en");
  });

  it("uses the fallback when the text has no words", () => {
    expect(detectSpeechLang("42 / 17", "en")).toBe("en");
    expect(detectSpeechLang("", "uk")).toBe("uk");
  });
});

describe("normalizeSpeechRate", () => {
  it("clamps and defaults", () => {
    expect(normalizeSpeechRate(undefined)).toBe(DEFAULT_SPEECH_RATE);
    expect(normalizeSpeechRate("abc")).toBe(DEFAULT_SPEECH_RATE);
    expect(normalizeSpeechRate(10)).toBe(MIN_SPEECH_RATE);
    expect(normalizeSpeechRate(9_999)).toBe(MAX_SPEECH_RATE);
    expect(normalizeSpeechRate("220")).toBe(220);
  });
});

describe("SpeechQueue", () => {
  it("speaks in arrival order", () => {
    const queue = new SpeechQueue();
    queue.enqueue({ text: "a", lang: "uk" });
    queue.enqueue({ text: "b", lang: "en" });
    expect(queue.take()?.text).toBe("a");
    expect(queue.take()?.text).toBe("b");
    expect(queue.take()).toBeUndefined();
  });

  it("replaces a session's unspoken update in place", () => {
    const queue = new SpeechQueue();
    queue.enqueue({ text: "s1 old", lang: "uk", key: "s1" });
    queue.enqueue({ text: "s2", lang: "uk", key: "s2" });
    queue.enqueue({ text: "s1 new", lang: "uk", key: "s1" });
    expect(queue.size).toBe(2);
    expect(queue.take()?.text).toBe("s1 new");
    expect(queue.take()?.text).toBe("s2");
  });

  it("puts an interrupted phrase back at the front", () => {
    const queue = new SpeechQueue();
    queue.enqueue({ text: "next", lang: "uk" });
    queue.requeue({ text: "cut", lang: "uk", key: "s1" });
    expect(queue.take()?.text).toBe("cut");
  });

  it("drops an interrupted phrase once a newer one for its session is waiting", () => {
    const queue = new SpeechQueue();
    queue.enqueue({ text: "s1 newer", lang: "uk", key: "s1" });
    queue.requeue({ text: "s1 cut", lang: "uk", key: "s1" });
    expect(queue.size).toBe(1);
    expect(queue.take()?.text).toBe("s1 newer");
  });

  it("drops the oldest phrase when flooded", () => {
    const queue = new SpeechQueue();
    for (let i = 0; i <= MAX_QUEUED_ITEMS; i++) queue.enqueue({ text: String(i), lang: "en" });
    expect(queue.size).toBe(MAX_QUEUED_ITEMS);
    expect(queue.take()?.text).toBe("1");
  });

  it("clears", () => {
    const queue = new SpeechQueue();
    queue.enqueue({ text: "a", lang: "uk" });
    queue.clear();
    expect(queue.size).toBe(0);
  });
});

describe("pronounceForUkrainian", () => {
  it("says known terms the way the team does", () => {
    expect(pronounceForUkrainian("Відкрив PR, deploy пройшов, JSON валідний")).toBe(
      "Відкрив пі-ар, деплой пройшов, джейсон валідний"
    );
  });

  it("prefers the longest term and ignores case", () => {
    expect(pronounceForUkrainian("Pull request змерджено в GitHub")).toBe("пул реквест змерджено в гітхаб");
  });

  it("spells unknown abbreviations with English letter names", () => {
    expect(pronounceForUkrainian("Тест AAT і CI зелені")).toBe("Тест ей-ей-ті і сі-ай зелені");
  });

  it("does not read a term inside a longer word as that term", () => {
    expect(pronounceForUkrainian("prompts, PRX1, bugfix, APIv2")).toBe("промптс, пі-ар-екс один, бугфікс, Апів два");
  });

  it("spells leftover Latin in Cyrillic so no voice swallows it", () => {
    expect(pronounceForUkrainian("У проєкті cpap одна сесія чекає")).toBe("У проєкті сі-пап одна сесія чекає");
    expect(pronounceForUkrainian("У проєкті snoriq і funky rabbit")).toBe("У проєкті снорік і функі раббіт");
    expect(pronounceForUkrainian("Snoriq готовий")).toBe("Снорік готовий");
  });

  it("reads decimals and size units as words, not «три.шість ГБ» (#622)", () => {
    expect(pronounceForUkrainian("Qwen3.6, 13.9 ГБ")).toBe("Квен три кома шість, тринадцять кома девʼять гігабайт");
    expect(pronounceForUkrainian("45,6 GB і 300 МБ")).toBe("сорок пʼять кома шість гігабайт і триста мегабайт");
    expect(pronounceForUkrainian("Варіанти 1, 2.")).toBe("Варіанти один, два.");
  });

  it("keeps Ukrainian text and inflection suffixes after a hyphen", () => {
    expect(pronounceForUkrainian("Два PR-и чекають")).toBe("Два пі-ар-и чекають");
  });
});

describe("numbers in Ukrainian speech (#595)", () => {
  it("reads integers as cardinal words", () => {
    expect(numberToUkrainian(0)).toBe("нуль");
    expect(numberToUkrainian(4)).toBe("чотири");
    expect(numberToUkrainian(13)).toBe("тринадцять");
    expect(numberToUkrainian(553)).toBe("пʼятсот пʼятдесят три");
    expect(numberToUkrainian(1998)).toBe("одна тисяча девʼятсот девʼяносто вісім");
    expect(numberToUkrainian(2000)).toBe("дві тисячі");
    expect(numberToUkrainian(11_000)).toBe("одинадцять тисяч");
    expect(numberToUkrainian(25_005)).toBe("двадцять пʼять тисяч пʼять");
    expect(numberToUkrainian(3_000_001)).toBe("три мільйони один");
  });

  it("speaks numbers in a phrase, digit by digit when they are not quantities", () => {
    expect(pronounceForUkrainian("Мерджити номер 1998 і робити 4 зміни")).toBe(
      "Мерджити номер одна тисяча девʼятсот девʼяносто вісім і робити чотири зміни"
    );
    expect(pronounceForUkrainian("Код 007, PR1 готовий")).toBe("Код нуль нуль сім, пі-ар один готовий");
  });
});

describe("English words in Ukrainian speech (#596)", () => {
  const phones = tableLookup(buildPhoneTable(dictionary));

  it("finds words in the sorted phone table", () => {
    expect(phones("file")).toBe("F AY L");
    expect(phones("aardvark")).toBeDefined();
    expect(phones("zzzz")).toBeUndefined();
    expect(phones("snoriq")).toBeUndefined();
  });

  it("writes English words by sound, not letter by letter", () => {
    expect(pronounceForUkrainian("file issues from live test", phones)).toBe("файл ішʼюз фром лайв тест");
    expect(pronounceForUkrainian("pre-flight і user prompts", phones)).toBe("прі-флайт і юзер промптс");
    expect(pronounceForUkrainian("Claude vs Telegram", phones)).toBe("клод проти телеграм");
    expect(pronounceForUkrainian("ci.yml зелений", phones)).toBe("сі-ай.ямл зелений");
  });

  it("splits camelCase and keeps unknown words letter by letter", () => {
    expect(pronounceForUkrainian("У проєкті traidingBot і snoriq", phones)).toBe("У проєкті траідінг Бот і снорік");
    expect(pronounceForUkrainian("Snoriq готовий", phones)).toBe("Снорік готовий");
  });

  it("keeps the capital of a word that starts a sentence", () => {
    expect(englishToCyrillic("Flight", "F L AY T")).toBe("Флайт");
    expect(englishToCyrillic("yes", "Y EH S")).toBe("єс");
  });
});
