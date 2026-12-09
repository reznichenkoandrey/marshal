import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  HOLOS_REQUIREMENTS,
  HOLOS_REVISION,
  HOLOS_SERVER_SCRIPT,
  HolosServer,
  holosCacheFile,
  holosEnv,
  holosPaths,
  holosClauses,
  holosSpeedForRate,
  isHolosInstalled,
  listHolosVoices,
  refreshHolosScript,
  resolveHolosVoice,
  voiceNameFromFile
} from "../desktop/speech/holos.ts";
import { chooseSpeechEngine, normalizeSpeechEngine } from "../desktop/speech/speech-policy.ts";

function installedRoot(voices: string[], custom: string[] = []): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "holos-test-"));
  const paths = holosPaths(root);
  mkdirSync(path.dirname(paths.python), { recursive: true });
  writeFileSync(paths.python, "");
  writeFileSync(paths.script, HOLOS_SERVER_SCRIPT);
  writeFileSync(paths.manifest, JSON.stringify({ revision: HOLOS_REVISION, voices }));
  mkdirSync(paths.voicesDir, { recursive: true });
  for (const name of custom) writeFileSync(path.join(paths.voicesDir, `${name}.npy`), "");
  return root;
}

describe("Holos engine choice", () => {
  it("speaks Ukrainian through Holos once installed, English stays on say", () => {
    expect(chooseSpeechEngine("holos", "uk", true)).toBe("holos");
    expect(chooseSpeechEngine("holos", "en", true)).toBe("macos");
    expect(chooseSpeechEngine("holos", "uk", false)).toBe("macos");
  });

  it("keeps holos as a stored engine", () => {
    expect(normalizeSpeechEngine("holos")).toBe("holos");
  });
});

describe("Holos install state and voices", () => {
  it("counts as installed only with the manifest written last", () => {
    const root = installedRoot(["Speaker_0"]);
    expect(isHolosInstalled(holosPaths(root))).toBe(true);
    expect(isHolosInstalled(holosPaths(path.join(root, "missing")))).toBe(false);
  });

  it("lists presets from the manifest and cloned voices from voices/", () => {
    const root = installedRoot(["Speaker_0", "Гаська Шиян"], ["Анастасія", "alpha"]);
    expect(listHolosVoices(holosPaths(root))).toEqual({
      presets: ["Speaker_0", "Гаська Шиян"],
      custom: ["alpha", "Анастасія"]
    });
  });

  it("passes a cloned voice as its .npy path and a preset by name", () => {
    const root = installedRoot(["Speaker_0"], ["Анастасія"]);
    const paths = holosPaths(root);
    expect(resolveHolosVoice("Анастасія", paths)).toBe(path.join(paths.voicesDir, "Анастасія.npy"));
    expect(resolveHolosVoice("Speaker_0", paths)).toBe("Speaker_0");
    expect(resolveHolosVoice("  ", paths)).toBe("");
  });

  it("never resolves a voice name outside voices/", () => {
    const root = installedRoot([], []);
    const paths = holosPaths(root);
    writeFileSync(path.join(root, "secret.npy"), "");
    expect(resolveHolosVoice("../secret", paths)).toBe("../secret");
  });
});

describe("Holos helpers", () => {
  it("turns a recording file name into a safe voice name", () => {
    expect(voiceNameFromFile("/x/styletts2-anastasiia-pavlenko.wav")).toBe("styletts2-anastasiia-pavlenko");
    expect(voiceNameFromFile("/x/Анастасія (чисто).m4a")).toBe("Анастасія чисто");
    expect(voiceNameFromFile("/x/../.wav")).toBe("voice");
  });

  it("maps the say rate to Holos speed (faster = larger), a bit slower than the model's own pace", () => {
    expect(holosSpeedForRate(190)).toBe(0.85);
    expect(holosSpeedForRate(285)).toBe(1.27);
    expect(holosSpeedForRate("junk")).toBe(0.85);
    // One to three words at 0.85 lost the first sound: «Передаю.» → «Мередаю.» (#603).
    expect(holosSpeedForRate(190, "Передаю.")).toBe(1.15);
    expect(holosSpeedForRate(190, "Бачу, відповів.")).toBe(1.15);
    expect(holosSpeedForRate(190, "Передаю в сесію зараз.")).toBe(0.85);
  });

  it("splits a phrase into clauses with a pause after each mark", () => {
    expect(holosClauses("Тести пройшли, PR відкритий. Мерджимо чи спершу подивишся?")).toEqual([
      { text: "Тести пройшли, PR відкритий.", pause: 0.4 },
      { text: "Мерджимо чи спершу подивишся?", pause: 0 }
    ]);
    expect(holosClauses("У проєкті marshal сесія чекає дозволу: запушити зміни у гілку")).toEqual([
      { text: "У проєкті marshal сесія чекає дозволу:", pause: 0.25 },
      { text: "запушити зміни у гілку", pause: 0 }
    ]);
  });

  it("joins a clause under three words to its neighbour", () => {
    expect(holosClauses("Так, мерджи. Що далі — тести чи реліз?")).toEqual([
      { text: "Так, мерджи. Що далі —", pause: 0.22 },
      { text: "тести чи реліз?", pause: 0 }
    ]);
    expect(holosClauses("Сесія закінчила роботу над тестами. Готово.")).toEqual([
      { text: "Сесія закінчила роботу над тестами. Готово.", pause: 0 }
    ]);
  });

  it("never splits inside «…» quotes and reads the mark before a closing quote", () => {
    expect(holosClauses("Сесія «Аудит, нічні метрики, звіт» питає дозволу. Дозволити це зараз?")).toEqual([
      { text: "Сесія «Аудит, нічні метрики, звіт» питає дозволу.", pause: 0.4 },
      { text: "Дозволити це зараз?", pause: 0 }
    ]);
    expect(holosClauses("Він сказав «почнемо з тестів.» Далі буде реліз")).toEqual([
      { text: "Він сказав «почнемо з тестів.»", pause: 0.4 },
      { text: "Далі буде реліз", pause: 0 }
    ]);
  });

  it("keeps a phrase without marks whole and drops empty input", () => {
    expect(holosClauses("Слухаю")).toEqual([{ text: "Слухаю", pause: 0 }]);
    expect(holosClauses("  ")).toEqual([]);
  });

  it("rewrites an outdated server script on start and leaves a current one alone", () => {
    const paths = holosPaths(installedRoot(["Speaker_0"]));
    expect(refreshHolosScript(paths)).toBe(false);
    writeFileSync(paths.script, "old");
    expect(refreshHolosScript(paths)).toBe(true);
    expect(readFileSync(paths.script, "utf8")).toBe(HOLOS_SERVER_SCRIPT);
  });

  it("runs offline with every cache inside the install dir", () => {
    const paths = holosPaths("/m/holos");
    const env = holosEnv(paths, true);
    expect(env.HF_HOME).toBe("/m/holos/hf");
    expect(env.STANZA_RESOURCES_DIR).toBe("/m/holos/stanza");
    expect(env.HF_HUB_OFFLINE).toBe("1");
    expect(holosEnv(paths, false).HF_HUB_OFFLINE).toBeUndefined();
  });

  it("pins the frontend to commits and the model to a revision", () => {
    const frontend = HOLOS_REQUIREMENTS.filter((req) => req.includes("github.com"));
    expect(frontend).toHaveLength(2);
    for (const line of frontend) expect(line).toMatch(/\/archive\/[0-9a-f]{40}\.tar\.gz$/);
    expect(HOLOS_SERVER_SCRIPT).toContain(`REVISION = "${HOLOS_REVISION}"`);
  });
});

describe("Holos short phrase cache (#610)", () => {
  it("caches only short phrases, keyed by voice and speed", () => {
    const paths = holosPaths(installedRoot(["Speaker_0"]));
    const short = holosCacheFile(paths, "Слухаю.", "Speaker_0", 1.15);
    expect(short).toMatch(/phrase-cache\/[0-9a-f]{32}\.wav$/);
    expect(holosCacheFile(paths, "Слухаю.", "Speaker_1", 1.15)).not.toBe(short);
    expect(holosCacheFile(paths, "Слухаю.", "Speaker_0", 1)).not.toBe(short);
    expect(holosCacheFile(paths, "Це фраза з п'яти слів.", "Speaker_0", 0.85)).toBeNull();
  });

  it("plays a cached phrase without starting Holos", async () => {
    const paths = holosPaths(installedRoot(["Speaker_0"]));
    const cached = holosCacheFile(paths, "Слухаю.", "Speaker_0", 1.15)!;
    mkdirSync(path.dirname(cached), { recursive: true });
    writeFileSync(cached, "RIFF-cached");
    const out = path.join(paths.root, "out.wav");
    const server = new HolosServer(paths);
    await server.synthesize("Слухаю.", "Speaker_0", undefined, out);
    expect(readFileSync(out, "utf8")).toBe("RIFF-cached");
    expect(server.isRunning()).toBe(false);
  });
});
