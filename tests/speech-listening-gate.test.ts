import { afterEach, describe, expect, it, vi } from "vitest";

import { SpeechService, type SpeechSettings } from "../desktop/speech/speech-service.ts";

const SETTINGS: SpeechSettings = { enabled: true, engine: "macos", holosVoice: "", rate: 190, voiceUk: "", voiceEn: "" };

type Internals = { play: (entry: { phrase: { text: string } }) => Promise<string | undefined>; listVoices: () => Promise<unknown> };

/** A service whose playback only records the text: no `say`, no audio. */
function service(othersPlaying: () => Promise<boolean>): { speech: SpeechService; played: string[] } {
  const played: string[] = [];
  const speech = new SpeechService(() => SETTINGS, () => null, () => {}, async () => false, othersPlaying);
  const internals = speech as unknown as Internals;
  vi.spyOn(speech, "isAvailable").mockReturnValue(true);
  internals.listVoices = async () => [{ name: "Samantha", locale: "en_US" }];
  internals.play = async (entry) => {
    played.push(entry.phrase.text);
    return undefined;
  };
  return { speech, played };
}

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("speech waits while another app plays audio (#599)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("holds a phrase until the other audio stops, then speaks it", async () => {
    vi.useFakeTimers();
    let playing = true;
    const { speech, played } = service(async () => playing);
    await speech.speak("The session is waiting for you", { lang: "en" });
    await tick(3_000);
    expect(played).toEqual([]);
    playing = false;
    await tick(1_500);
    expect(played).toEqual(["The session is waiting for you"]);
  });

  it("speaks at once when nothing else plays", async () => {
    vi.useFakeTimers();
    const { speech, played } = service(async () => false);
    await speech.speak("Tests passed", { lang: "en" });
    await tick(10);
    expect(played).toEqual(["Tests passed"]);
  });

  it("lets an answer to the owner's own command through, ahead of a waiting phrase", async () => {
    vi.useFakeTimers();
    const { speech, played } = service(async () => true);
    await speech.speak("A session finished", { lang: "en" });
    await tick(500);
    await speech.speak("Opened the translator", { lang: "en", force: true });
    await tick(500);
    expect(played).toEqual(["Opened the translator"]);
  });

  it("drops a phrase that waited more than three minutes", async () => {
    vi.useFakeTimers();
    let playing = true;
    const { speech, played } = service(async () => playing);
    await speech.speak("Old news about a session", { lang: "en" });
    await tick(3 * 60_000 + 2_000);
    playing = false;
    await tick(2_000);
    expect(played).toEqual([]);
  });
});
