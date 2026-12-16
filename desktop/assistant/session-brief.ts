// Short session prompts by ear (#589, #590). A session is named by a 2–5 word
// label of what it does now, not by its generated desktop title, and a closing
// question is cut to one short sentence. The model only helps: every rule here
// has a deterministic fallback, and speech never waits on it for long.

import type { OneShotRequest } from "../claude-code/answer-summary.ts";
import type { UiLanguage } from "../i18n/catalog.ts";

export const MAX_LABEL_WORDS = 5;
export const MAX_SHORT_QUESTION_WORDS = 12;
/** How long speech may wait for the model before the deterministic form is said. */
export const SPEECH_WAIT_MS = 1000;
export const REPEAT_QUIET_MS = 30 * 60_000;
/** Closing questions left unanswered in a row before the mic stops opening for them. */
export const MAX_UNANSWERED = 2;
/** Misses older than this no longer shut the mic: last night's questions must not mute this morning's (#633). */
export const MISS_FORGET_MS = 30 * 60_000;
const MAX_CACHED_LABELS = 50;
const MODEL_TIMEOUT_MS = 8000;

// Codes the owner cannot say back: W3, D2, paths, branches, tickets, links.
const CODE = /\p{L}\d|\d\p{L}|[/_\\#@`<>|]|https?:/iu;

function words(text: string): string[] {
  return text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
}

function firstLine(reply: string): string {
  return reply.trim().split("\n")[0]?.trim().replace(/^[«"“„'*\s]+|[»"”'*\s]+$/gu, "").trim() ?? "";
}

/** What the label is built from: the dossier's Now line, else the owner's last request. */
export function labelSource(dossier: string | null, lastRequest: string | null): string | null {
  const now = /^Now:\s*(.+)$/im.exec(dossier ?? "")?.[1]?.trim();
  if (now) return now;
  const request = words(lastRequest ?? "").join(" ");
  return request ? request.slice(0, 400) : null;
}

export function buildLabelRequest(source: string, lang: UiLanguage): OneShotRequest {
  const system =
    lang === "uk"
      ? "Назви 2–5 словами українською, що зараз робить сесія Claude Code, як людина сказала б уголос: «аудит нічних метрик», «правка авторизації». Без назв гілок, шляхів, номерів задач, кодів на кшталт W3 чи D2, без лапок і крапки. Відповідь — лише ця фраза."
      : "Name in 2–5 English words what a Claude Code session is doing now, the way a person would say it aloud: “night metrics audit”, “auth fix”. No branch names, paths, ticket numbers, codes like W3 or D2, no quotes, no period. Reply with the phrase only.";
  return { system, user: source, maxTokens: 40, label: "session label", timeoutMs: MODEL_TIMEOUT_MS };
}

export function parseLabel(reply: string | null): string | null {
  if (!reply) return null;
  const label = firstLine(reply).replace(/[«»"“”„'*.!?…\s]+$/u, "");
  const count = words(label).length;
  if (count === 0 || count > MAX_LABEL_WORDS || CODE.test(label)) return null;
  return label;
}

type LiveSession = { sessionId: string; project: string; status: string | null };

/** The only session of its project the owner could be asked about: the project alone says which one. */
export function aloneInProject(sessionId: string, project: string, live: readonly LiveSession[]): boolean {
  return !live.some((s) => s.sessionId !== sessionId && s.project === project && (s.status === "idle" || s.status === "waiting"));
}

/**
 * The deterministic short form of a closing question: quoted options, branch
 * names and links dropped. "" when it is still longer than a listener holds,
 * so only "the session asks you" is said.
 */
export function shortQuestion(question: string): string {
  const plain = question
    // "…: так, розберись / не зараз?" — options after a colon, split by a slash.
    .replace(/:\s*[^:?]*\s\/\s[^?]*\?$/u, "?")
    .replace(/«[^»]*»|"[^"]*"|“[^”]*”|„[^“”]*[“”]/gu, " ")
    // Asides in brackets are not heard as part of the question.
    .replace(/\([^()]*\)/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\S*[/_\\]\S*/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.:;?])/g, "$1")
    // "— так чи не треба?", "чи ще ні?": a yes/no tail says nothing by ear.
    .replace(/[\s,:;—–-]+(?:(?:так|yes),?\s+)?(?:чи|або|or)\s+(?:(?:ще|поки)\s+)?(?:ні|не\s+треба|no|not(?:\s+yet)?)\?$/iu, "?")
    .replace(/(?:[,:;—–-]?\s*(?<!\p{L})(?:чи|або|or))+\s*\?$/iu, "?")
    .replace(/[,:;—–-]+\s*\?$/u, "?")
    .trim();
  if (!plain.endsWith("?") || plain === "?") return "";
  if (words(plain).length <= MAX_SHORT_QUESTION_WORDS) return plain;
  // "Тести зелені, тож мерджимо?" → the last clause, when it is a question of its own.
  const clause = plain.split(/[,:;—–]\s+/).pop() ?? "";
  const count = words(clause).length;
  // "…, чи спершу план?" is half of a choice, not a question of its own.
  if (count < 3 || count > MAX_SHORT_QUESTION_WORDS || /^(?:чи|або|or)\s/iu.test(clause)) return "";
  return clause.charAt(0).toUpperCase() + clause.slice(1);
}

export function buildCompressRequest(question: string, lang: UiLanguage): OneShotRequest {
  const system =
    lang === "uk"
      ? `Скороти питання до одного речення українською, не довше ${MAX_SHORT_QUESTION_WORDS} слів. Лиши його питанням зі знаком «?» у кінці. Збережи важливі числа (номери PR, кількості). Прибери варіанти відповіді в лапках, назви гілок, шляхи й посилання. Відповідь — лише це речення.`
      : `Shorten the question to one English sentence of at most ${MAX_SHORT_QUESTION_WORDS} words. Keep it a question ending with "?". Keep important numbers (PR numbers, counts). Drop quoted answer options, branch names, paths and links. Reply with that sentence only.`;
  return { system, user: question, maxTokens: 80, label: "question brief", timeoutMs: MODEL_TIMEOUT_MS };
}

export function parseCompressed(reply: string | null): string | null {
  if (!reply) return null;
  const sentence = firstLine(reply);
  const count = words(sentence).length;
  if (!sentence.endsWith("?") || count === 0 || count > MAX_SHORT_QUESTION_WORDS || /https?:|[/_\\`]/.test(sentence)) return null;
  return sentence;
}

type Complete = (request: OneShotRequest) => Promise<string | null>;

function withDeadline<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
    void work.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

/** The short form to say: the deterministic one when it holds, else the model's, else "". */
export async function briefQuestion(question: string, lang: UiLanguage, complete: Complete, waitMs = SPEECH_WAIT_MS): Promise<string> {
  const short = shortQuestion(question);
  if (short) return short;
  return withDeadline(complete(buildCompressRequest(question, lang)).then(parseCompressed), waitMs, null).then((brief) => brief ?? "");
}

function questionTokens(question: string): Set<string> {
  return new Set(question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

export type AskedQuestion = { question: string; at: number };

/** The same session asking the same thing again within half an hour: a notification is enough. */
export function isRepeatQuestion(previous: AskedQuestion | undefined, question: string, now: number): boolean {
  if (!previous || now - previous.at >= REPEAT_QUIET_MS) return false;
  const a = questionTokens(previous.question);
  const b = questionTokens(question);
  if (a.size === 0 || b.size === 0) return previous.question === question;
  const shared = [...a].filter((token) => b.has(token)).length;
  return shared / (a.size + b.size - shared) >= 0.6;
}

export type MicStreak = { missed: number; lastMissAt: number };
export const NO_MISSES: MicStreak = { missed: 0, lastMissAt: 0 };

/** Talking to Marshal after the last miss starts the count again. */
export function noteMicResult(streak: MicStreak, answered: boolean, now: number, ownerTalkAt: number): MicStreak {
  if (answered) return NO_MISSES;
  return { missed: (ownerTalkAt > streak.lastMissAt ? 0 : streak.missed) + 1, lastMissAt: now };
}

export function closingMicAllowed(streak: MicStreak, ownerTalkAt: number, now: number): boolean {
  return streak.missed < MAX_UNANSWERED || ownerTalkAt > streak.lastMissAt || now - streak.lastMissAt >= MISS_FORGET_MS;
}

type CachedLabel = { key: string; label: string | null; pending: Promise<string | null> | null };

/**
 * One label per session, rebuilt only when its source (the dossier's Now line)
 * changes: no timer (#281). While a new label is built, speech waits at most
 * `SPEECH_WAIT_MS` and then says the previous one.
 */
export class SessionLabels {
  private readonly labels = new Map<string, CachedLabel>();

  constructor(private readonly complete: Complete) {}

  cached(sessionId: string): string | null {
    return this.labels.get(sessionId)?.label ?? null;
  }

  async get(sessionId: string, source: string | null, lang: UiLanguage, waitMs = SPEECH_WAIT_MS): Promise<string | null> {
    if (!source) return null;
    const key = `${lang}\n${source}`;
    const entry = this.labels.get(sessionId);
    if (entry?.key === key) return entry.pending ? withDeadline(entry.pending, waitMs, entry.label) : entry.label;
    const previous = entry?.label ?? null;
    const next: CachedLabel = { key, label: previous, pending: null };
    next.pending = this.complete(buildLabelRequest(source, lang)).then((reply) => {
      const label = parseLabel(reply);
      if (this.labels.get(sessionId) === next) {
        next.label = label;
        next.pending = null;
      }
      return label;
    });
    this.labels.delete(sessionId);
    this.labels.set(sessionId, next);
    if (this.labels.size > MAX_CACHED_LABELS) this.labels.delete(this.labels.keys().next().value as string);
    return withDeadline(next.pending, waitMs, previous);
  }
}
