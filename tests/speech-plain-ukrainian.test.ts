import { describe, expect, it } from "vitest";
import { acceptRewrite, buildPlainUkrainianPrompt, foreignWords, plainUkrainian } from "../desktop/speech/plain-ukrainian.ts";

describe("plain Ukrainian rewrite (#615)", () => {
  it("finds English words but not abbreviations, team terms or kept names", () => {
    expect(foreignWords("Лишився e2e smoke. Сповіщення прийде само.", [])).toEqual(["e2e", "smoke"]);
    expect(foreignWords("PR змерджено, CI зелений, деплой завтра.", [])).toEqual([]);
    expect(foreignWords("У Snoriq все добре, JSON валідний.", ["Snoriq"])).toEqual([]);
    expect(foreignWords("Готово.", [])).toEqual([]);
    expect(foreignWords("У проєкті funky rabbit сесія питає", ["funky-rabbit"])).toEqual([]);
  });

  it("puts only kept terms that occur in the phrase into the prompt", () => {
    expect(buildPlainUkrainianPrompt("У Snoriq падає smoke", ["Snoriq", "marshal"])).toBe("Keep list: Snoriq\nPhrase: У Snoriq падає smoke");
    expect(buildPlainUkrainianPrompt("падає smoke", ["Snoriq"])).toBe("Phrase: падає smoke");
  });

  it("takes the first line without quotes and rejects empty or runaway replies", () => {
    expect(acceptRewrite("Лишився e2e smoke.", "«Лишилась остання перевірка.»\nextra")).toBe("Лишилась остання перевірка.");
    expect(acceptRewrite("Лишився e2e smoke.", "  ")).toBeNull();
    expect(acceptRewrite("smoke", "x".repeat(200))).toBeNull();
  });

  it("rejects a reply that lost or gained a negation (#623)", () => {
    expect(acceptRewrite("Відкрити PR — так чи не зараз?", "Відкрити запит — так чи зараз?")).toBeNull();
    expect(acceptRewrite("Build not green.", "Збірка не зелена.")).toBe("Збірка не зелена.");
    expect(acceptRewrite("Ready to ship.", "Не готово.")).toBeNull();
  });

  it("does not call the model for a phrase without English words", async () => {
    let asked = 0;
    const text = await plainUkrainian("Передаю.", { ask: async () => String(++asked), keep: () => [], timeoutMs: 100 });
    expect(text).toBe("Передаю.");
    expect(asked).toBe(0);
  });

  it("speaks the rewrite, and the original when the model fails or is slow", async () => {
    const keep = () => ["Snoriq"];
    expect(await plainUkrainian("Лишився e2e smoke.", { ask: async () => "Лишилась остання перевірка.", keep, timeoutMs: 100 })).toBe(
      "Лишилась остання перевірка."
    );
    expect(
      await plainUkrainian("Лишився e2e smoke.", { ask: () => Promise.reject(new Error("down")), keep, timeoutMs: 100 })
    ).toBe("Лишився e2e smoke.");
    expect(
      await plainUkrainian("Лишився e2e smoke.", { ask: () => new Promise(() => undefined), keep, timeoutMs: 20 })
    ).toBe("Лишився e2e smoke.");
  });
});
