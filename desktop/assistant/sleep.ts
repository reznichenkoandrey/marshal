// "Маршал, спати" / "Маршал, прокинься" (#375). Matched in main before the
// dispatcher: no model round trip, and it works while the dispatcher is down.
// Only a whole short utterance counts, so "скажи marshal, що час спати" still
// goes to a session.

export type SleepCommand = "sleep" | "wake";

const NAMES = new Set(["маршал", "маршале", "маршалл", "маршала", "marshal", "marshall", "hey", "гей", "агов"]);
const FILLER = new Set(["будь", "ласка", "please", "давай", "можеш", "іди", "йди", "піди", "лягай", "go", "to", "up", "now", "зараз", "вже", "пора", "час"]);
const SLEEP = new Set(["спати", "спать", "спи", "засинай", "засни", "заснути", "відпочинь", "відпочивай", "sleep"]);
const WAKE = new Set(["прокинься", "прокидайся", "прокинутись", "проснись", "просыпайся", "вставай", "wake", "awake"]);
const MAX_WORDS = 5;
// A short reason after the verb (#581): «Маршал, йди спати, я втомився». Only these words, so
// «йди спати, а потім нагадай…» or «я не втомився» still go to the model.
const REASON = new Set([
  "я", "так", "дуже", "трохи", "вже", "втомився", "втомилася", "втомилась", "втомлений", "втомлена", "стомився",
  "стомилася", "стомилась", "на", "сьогодні", "все", "добраніч", "надобраніч", "бувай",
  "i", "i'm", "i’m", "im", "am", "so", "very", "tired", "good", "night", "goodnight", "that's", "that’s", "all", "for", "today"
]);
const MAX_REASON_WORDS = 4;

export function matchSleepCommand(text: string): SleepCommand | null {
  const words = withoutReason(text.toLowerCase().replace(/[^\p{L}\s'’-]/gu, " ").split(/\s+/).filter(Boolean));
  if (words.length === 0 || words.length > MAX_WORDS) return null;
  const rest = words.filter((word) => !NAMES.has(word) && !FILLER.has(word));
  if (rest.length !== 1) return null;
  if (SLEEP.has(rest[0])) return "sleep";
  if (WAKE.has(rest[0])) return "wake";
  return null;
}

function withoutReason(words: string[]): string[] {
  const verb = words.findIndex((word) => SLEEP.has(word));
  const tail = verb < 0 ? [] : words.slice(verb + 1);
  const reason = tail.filter((word) => !FILLER.has(word) && !NAMES.has(word));
  if (reason.length === 0 || reason.length > MAX_REASON_WORDS || !reason.every((word) => REASON.has(word))) return words;
  return words.slice(0, verb + 1);
}
