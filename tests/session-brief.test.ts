import { describe, expect, it } from "vitest";

import {
  aloneInProject,
  briefQuestion,
  closingMicAllowed,
  MISS_FORGET_MS,
  isRepeatQuestion,
  labelSource,
  NO_MISSES,
  noteMicResult,
  parseCompressed,
  parseLabel,
  REPEAT_QUIET_MS,
  SessionLabels,
  shortQuestion
} from "../desktop/assistant/session-brief.ts";
import { describeClosingQuestion } from "../desktop/claude-code/permission-voice.ts";

describe("session label (#589)", () => {
  it("is built from the dossier's Now line, else the owner's last request", () => {
    expect(labelSource("Project: Snoriq\nFeature: W3 audit on feature/w3\nNow: checking night metrics", "ignored")).toBe("checking night metrics");
    expect(labelSource(null, "  перевір   нічні метрики ")).toBe("перевір нічні метрики");
    expect(labelSource("Project: x", null)).toBeNull();
    expect(labelSource(null, null)).toBeNull();
  });

  it("accepts 1–5 plain words and refuses codes, paths and long titles", () => {
    expect(parseLabel("«аудит нічних метрик».")).toBe("аудит нічних метрик");
    expect(parseLabel("night metrics audit\nextra line")).toBe("night metrics audit");
    expect(parseLabel("аудит W3 і D2")).toBeNull();
    expect(parseLabel("fix feature/voice-brief")).toBeNull();
    expect(parseLabel("правка #589")).toBeNull();
    expect(parseLabel("Snoriq MCP file issues from live test")).toBeNull();
    expect(parseLabel("")).toBeNull();
    expect(parseLabel(null)).toBeNull();
  });

  it("says only the project when no other session there could be the one", () => {
    const live = [
      { sessionId: "a", project: "Snoriq", status: "idle" },
      { sessionId: "b", project: "Snoriq", status: "busy" },
      { sessionId: "c", project: "marshal", status: "waiting" }
    ];
    expect(aloneInProject("a", "Snoriq", live)).toBe(true);
    expect(aloneInProject("a", "Snoriq", [...live, { sessionId: "d", project: "Snoriq", status: "waiting" }])).toBe(false);
    expect(aloneInProject("x", "marshal", live)).toBe(false);
  });

  it("falls back to the project alone, never to a title", () => {
    expect(describeClosingQuestion({ project: "Snoriq", title: null }, "Архівуємо сесію?", "uk")).toBe("У проєкті Snoriq сесія питає: Архівуємо сесію?");
  });

  it("is built once per source and waits at most the deadline", async () => {
    const calls: string[] = [];
    let release: (reply: string) => void = () => {};
    const labels = new SessionLabels((request) => {
      calls.push(request.user);
      return new Promise((resolve) => (release = resolve));
    });
    expect(await labels.get("s", "checking metrics", "uk", 5)).toBeNull();
    release("аудит метрик");
    expect(await labels.get("s", "checking metrics", "uk", 5)).toBe("аудит метрик");
    expect(labels.cached("s")).toBe("аудит метрик");
    expect(calls).toEqual(["checking metrics"]);
    // New source: the old label is said until the new one arrives.
    expect(await labels.get("s", "writing tests", "uk", 5)).toBe("аудит метрик");
    release("тести");
    expect(await labels.get("s", "writing tests", "uk", 5)).toBe("тести");
    expect(calls).toEqual(["checking metrics", "writing tests"]);
    expect(await labels.get("s", null, "uk", 5)).toBeNull();
  });
});

describe("short closing question (#590)", () => {
  it("drops quoted options, branches and links deterministically", () => {
    expect(shortQuestion("Мерджити номер 1996, коли гейт стане зеленим: «так, мерджи» чи «почекай»?")).toBe("Мерджити номер 1996, коли гейт стане зеленим?");
    expect(shortQuestion("Архівуємо сесію: «так, архівуй» чи «ні, лишай»?")).toBe("Архівуємо сесію?");
    expect(shortQuestion("Rebase feature/voice-brief onto main now?")).toBe("Rebase onto main now?");
    expect(shortQuestion("Which color?")).toBe("Which color?");
  });

  it("keeps a short last clause of a long question, else gives up", () => {
    const long = "Я перевірив усі дванадцять файлів у трьох модулях і знайшов два місця з дубльованим кодом, тож прибираю обидва?";
    expect(shortQuestion(long)).toBe("Тож прибираю обидва?");
    expect(shortQuestion(`${"слово ".repeat(20)}?`)).toBe("");
  });

  it("accepts the model's sentence only as a short question", () => {
    expect(parseCompressed("Мерджити PR 1996?")).toBe("Мерджити PR 1996?");
    expect(parseCompressed("Мерджити PR 1996.")).toBeNull();
    expect(parseCompressed(`${"слово ".repeat(13)}?`)).toBeNull();
    expect(parseCompressed("Push feature/x?")).toBeNull();
    expect(parseCompressed(null)).toBeNull();
  });

  it("uses the model only for a long question and never waits past the deadline", async () => {
    const long = `${"слово ".repeat(20)}?`;
    let asked = 0;
    expect(await briefQuestion("Архівуємо сесію?", "uk", async () => (asked++, "x?"))).toBe("Архівуємо сесію?");
    expect(asked).toBe(0);
    expect(await briefQuestion(long, "uk", async () => "Прибрати дублі?")).toBe("Прибрати дублі?");
    expect(await briefQuestion(long, "uk", async () => null)).toBe("");
    expect(await briefQuestion(long, "uk", () => new Promise(() => {}), 5)).toBe("");
    expect(describeClosingQuestion({ project: "marshal", title: null }, "", "uk")).toBe("У проєкті marshal сесія питає тебе.");
  });
});

describe("repeat suppression (#590)", () => {
  const asked = { question: "Тут усе — архівуємо?", at: 1_000 };

  it("stays silent on the same question within 30 min", () => {
    expect(isRepeatQuestion(asked, "Тут усе — архівуємо?", 1_000 + 60_000)).toBe(true);
    expect(isRepeatQuestion(asked, "Тут усе, архівуємо?", 1_000 + 60_000)).toBe(true);
    expect(isRepeatQuestion(asked, "Тут усе — архівуємо?", 1_000 + REPEAT_QUIET_MS)).toBe(false);
    expect(isRepeatQuestion(asked, "Мерджити номер 1996?", 1_000 + 60_000)).toBe(false);
    expect(isRepeatQuestion(undefined, "Тут усе — архівуємо?", 1_000)).toBe(false);
  });
});

describe("unanswered closing questions (#590)", () => {
  it("stops opening the mic after two misses until the owner talks again", () => {
    let streak = noteMicResult(NO_MISSES, false, 100, 0);
    expect(closingMicAllowed(streak, 0, 300)).toBe(true);
    streak = noteMicResult(streak, false, 200, 0);
    expect(closingMicAllowed(streak, 0, 300)).toBe(false);
    expect(closingMicAllowed(streak, 150, 300)).toBe(false);
    expect(closingMicAllowed(streak, 250, 300)).toBe(true);
    // Talking resets the count: one more miss does not shut it again.
    streak = noteMicResult(streak, false, 300, 250);
    expect(streak.missed).toBe(1);
    expect(closingMicAllowed(streak, 250, 300)).toBe(true);
  });

  it("forgets misses older than half an hour (#633)", () => {
    const streak = noteMicResult(noteMicResult(NO_MISSES, false, 100, 0), false, 200, 0);
    expect(closingMicAllowed(streak, 0, 200 + MISS_FORGET_MS - 1)).toBe(false);
    expect(closingMicAllowed(streak, 0, 200 + MISS_FORGET_MS)).toBe(true);
  });

  it("an answer resets the count", () => {
    const streak = noteMicResult(noteMicResult(NO_MISSES, false, 100, 0), false, 200, 0);
    expect(noteMicResult(streak, true, 300, 0)).toEqual(NO_MISSES);
  });
});
