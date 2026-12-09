import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { selfEcho, stopPhrase, wakeCommand, wakeContextLine, WakeListener, wakeMode } from "../desktop/assistant/wake/wake-listener.ts";

describe("wakeContextLine", () => {
  it("drops duplicates, blanks and line breaks", () => {
    expect(wakeContextLine(["Snoriq", " Снорік ", "", "Snoriq", "a\nb"])).toBe("context Snoriq\tСнорік\ta b");
  });
});

describe("stopPhrase (#576)", () => {
  it("stops on a stop word with or without the name", () => {
    for (const text of ["Маршал, стоп.", "Марша стоп", "Маршал, досить", "stop", "Marshal, stop!", "Гей, Маршал, замовкни", "be quiet", "Стоп, будь ласка"]) {
      expect(stopPhrase(text)).toBe("stop");
    }
  });

  it("waits while only the name is heard", () => {
    expect(stopPhrase("Маршал")).toBe("maybe");
    expect(stopPhrase("Марша")).toBe("maybe");
    expect(stopPhrase("Марш")).toBe("maybe");
    expect(stopPhrase("Маршал, сто")).toBe("maybe");
    expect(stopPhrase("Марша, дос")).toBe("maybe");
    expect(stopPhrase("")).toBe("maybe");
  });

  it("drops anything else heard while Marshal speaks", () => {
    expect(stopPhrase("Маршал, відкрий перекладач")).toBe("no");
    expect(stopPhrase("Ма")).toBe("no");
    expect(stopPhrase("сто машин")).toBe("no");
    expect(stopPhrase("стоп машина")).toBe("no");
    expect(stopPhrase("ну все, досить уже, стоп, стоп")).toBe("no");
    expect(stopPhrase("сьогодні зустріч о третій")).toBe("no");
  });
});

describe("selfEcho (#576)", () => {
  const spoken = "У проєкті Снорік дві сесії чекають. Скажи «Маршал, стоп», якщо треба.";

  it("recognizes Marshal's own words run in order", () => {
    expect(selfEcho("Маршал, стоп", spoken)).toBe(true);
    expect(selfEcho("Марша стоп", spoken)).toBe(true);
    expect(selfEcho("стоп", spoken)).toBe(true);
    expect(selfEcho("скажи маршал стоп", spoken)).toBe(true);
  });

  it("lets the owner's stop phrase through", () => {
    expect(selfEcho("Маршал, досить", spoken)).toBe(false);
    expect(selfEcho("Маршал, стоп", "У проєкті Снорік дві сесії чекають.")).toBe(false);
    expect(selfEcho("Маршал, будь ласка, стоп", spoken)).toBe(false);
    expect(selfEcho("стоп Маршал", spoken)).toBe(false);
    expect(selfEcho("Маршал, стоп", "")).toBe(false);
    expect(selfEcho("", spoken)).toBe(false);
  });
});

describe("wakeMode (#576)", () => {
  it("pauses for a command, listens for a stop phrase while speaking", () => {
    expect(wakeMode({ dictating: false, transcribing: false, speaking: false })).toBe("listen");
    expect(wakeMode({ dictating: false, transcribing: false, speaking: true })).toBe("speaking");
    expect(wakeMode({ dictating: true, transcribing: false, speaking: true })).toBe("busy");
    expect(wakeMode({ dictating: false, transcribing: true, speaking: false })).toBe("busy");
  });
});

describe("wakeCommand (#274)", () => {
  it("keeps what follows the name", () => {
    expect(wakeCommand("Маршал, відкрий перекладач.")).toBe("відкрий перекладач.");
    expect(wakeCommand("Marshal, what's next?")).toBe("what's next?");
    expect(wakeCommand("Гей, маршале, котра година?")).toBe("котра година?");
    expect(wakeCommand("Маршалл — запиши дзвінок")).toBe("запиши дзвінок");
    expect(wakeCommand("Слухай, Маршал, что там по сессиях?")).toBe("что там по сессиях?");
  });

  it("is empty for the name alone", () => {
    expect(wakeCommand("Маршал.")).toBe("");
    expect(wakeCommand(" marshal ")).toBe("");
  });

  it("finds the name at the start of a later sentence: the clip starts before it", () => {
    expect(wakeCommand("Ну добре. Маршал, що там по сесіях?")).toBe("що там по сесіях?");
  });

  it("ignores words the spotter confuses with the name and the name mid-sentence", () => {
    expect(wakeCommand("Поїхали на маршрут.")).toBeNull();
    expect(wakeCommand("Маршрутка вже тут.")).toBeNull();
    expect(wakeCommand("Скажи marshal, що час спати.")).toBeNull();
    expect(wakeCommand("The martial arts class.")).toBeNull();
    expect(wakeCommand("")).toBeNull();
  });
});

describe("WakeListener", () => {
  it("transcribes the clip after a spot and passes the command on", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-helper");
    // Spots at once, then 2 s of silence: longer than the pause after the name alone.
    writeFileSync(
      bin,
      `#!/bin/sh
echo ready
echo wake
i=0
while [ $i -lt 20 ]; do echo "level -60.0"; sleep 0.1; i=$((i+1)); done &
read cmd clip
echo "clip $clip"
cat > /dev/null
`
    );
    chmodSync(bin, 0o755);
    const phases: string[] = [];
    const command = await new Promise<string>((resolve, reject) => {
      const listener = new WakeListener({
        binPath: bin,
        paths: { lib: dir, model: dir, keywords: path.join(dir, "keywords.txt") },
        transcribe: async () => "Маршал, відкрий перекладач.",
        allowed: async () => true,
        onCommand: (text) => {
          listener.stop();
          resolve(text);
        },
        onNameOnly: () => reject(new Error("name only")),
        onPhase: ({ dictating, transcribing }) => phases.push(dictating ? "listening" : transcribing ? "thinking" : "idle")
      });
      listener.start();
    });
    expect(command).toBe("відкрий перекладач.");
    expect(phases.slice(0, 2)).toEqual(["listening", "thinking"]);
  }, 10_000);

  it("waits through the pause after the name instead of ending the clip there (#427)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-helper");
    // Tail of the name (0.5 s), the comma pause (1.2 s), the command (0.5 s), then silence.
    // Readings go out on an absolute 100 ms clock: a shell `sleep` loop drifted past the
    // 1.5 s name pause on a busy CI runner. The clip path is how many had gone out.
    const levels = [...Array(5).fill(-20), ...Array(12).fill(-60), ...Array(5).fill(-20), ...Array(20).fill(-60)];
    writeFileSync(
      bin,
      `#!${process.execPath}
const levels = ${JSON.stringify(levels)};
let sent = 0;
console.log("ready");
console.log("wake");
const start = Date.now();
const tick = () => {
  if (sent >= levels.length) return;
  console.log("level " + levels[sent++]);
  setTimeout(tick, start + sent * 100 - Date.now());
};
tick();
require("node:readline").createInterface({ input: process.stdin }).on("line", () => {
  console.log("clip " + sent);
  process.exit(0);
});
`
    );
    chmodSync(bin, 0o755);
    const sent = await new Promise<number>((resolve, reject) => {
      const listener = new WakeListener({
        binPath: bin,
        paths: { lib: dir, model: dir, keywords: path.join(dir, "keywords.txt") },
        transcribe: async (wavPath) => {
          listener.stop();
          resolve(Number(wavPath));
          return "";
        },
        allowed: async () => true,
        onCommand: () => undefined,
        onNameOnly: () => undefined,
        onPhase: () => undefined
      });
      listener.start();
      setTimeout(() => reject(new Error("no clip")), 8_000).unref();
    });
    // Past the command (reading 22), not inside the comma pause.
    expect(sent).toBeGreaterThan(22);
  }, 10_000);

  it("apple engine: holds the stretch once the name shows up and takes the final text as the command (#432)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-speech");
    // Room talk first (no hold), then the name; held, it reports levels until Marshal says end.
    writeFileSync(
      bin,
      `#!${process.execPath}
const log = [];
console.log("ready");
console.log("partial поїхали на маршрут");
console.log("partial Маршал");
let timer = null;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  log.push(line);
  if (line === "hold") {
    const levels = [-20, -20, -20, ...Array(25).fill(-60)];
    let i = 0;
    timer = setInterval(() => { if (i < levels.length) console.log("level " + levels[i++]); }, 100);
  }
  if (line === "end") {
    clearInterval(timer);
    console.log("final Маршал, відкрий перекладач. [" + log.join(",") + "]");
  }
});
`
    );
    chmodSync(bin, 0o755);
    const command = await new Promise<string>((resolve, reject) => {
      const listener = new WakeListener({
        engine: "apple",
        binPath: bin,
        transcribe: async () => reject(new Error("whisper is not needed")) as never,
        allowed: async () => true,
        onCommand: (text) => {
          listener.stop();
          resolve(text);
        },
        onNameOnly: () => reject(new Error("name only")),
        onPhase: () => undefined,
        context: () => ["Snoriq", "Снорік", "Snoriq"]
      });
      listener.start();
    });
    expect(command).toBe("відкрий перекладач. [context Snoriq\tСнорік,hold,end]");
  }, 10_000);

  it("apple engine: a quiet voice still counts while its text keeps coming (#433)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-speech");
    // Every reading is below speechDb; only the transcript shows the command arriving after a pause.
    writeFileSync(
      bin,
      `#!${process.execPath}
let last = "Маршал";
console.log("partial " + last);
const start = Date.now();
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "hold") {
    setInterval(() => console.log("level -45"), 100);
    for (const [ms, text] of [[1300, "Маршал, відкрий"], [1900, "Маршал, відкрий пере"], [2500, "Маршал, відкрий перекладач"]]) {
      setTimeout(() => console.log("partial " + (last = text)), ms);
    }
  }
  if (line === "end") console.log("final " + last + " @" + (Date.now() - start));
});
`
    );
    chmodSync(bin, 0o755);
    const command = await new Promise<string>((resolve, reject) => {
      const listener = new WakeListener({
        engine: "apple",
        binPath: bin,
        transcribe: async () => "",
        allowed: async () => true,
        onCommand: (text) => {
          listener.stop();
          resolve(text);
        },
        onNameOnly: () => reject(new Error("name only")),
        onPhase: () => undefined
      });
      listener.start();
    });
    expect(command).toMatch(/^відкрий перекладач @\d+$/);
  }, 10_000);

  it("apple engine: after the name alone the next words are the command, no name needed (#433)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-speech");
    writeFileSync(
      bin,
      `#!${process.execPath}
let held = 0;
let timer = null;
console.log("partial Маршал");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "hold") {
    held++;
    timer = setInterval(() => console.log("level -60"), 100);
  }
  if (line === "end") {
    clearInterval(timer);
    console.log(held === 1 ? "final Маршал" : "final відкрий перекладач");
    if (held === 1) setTimeout(() => console.log("partial відкрий"), 300);
  }
});
`
    );
    chmodSync(bin, 0o755);
    const command = await new Promise<string>((resolve, reject) => {
      const listener = new WakeListener({
        engine: "apple",
        binPath: bin,
        transcribe: async () => "",
        allowed: async () => true,
        onCommand: (text) => {
          listener.stop();
          resolve(text);
        },
        onNameOnly: () => listener.listenForCommand(3_000),
        onPhase: () => undefined
      });
      listener.start();
      setTimeout(() => reject(new Error("no command")), 9_000).unref();
    });
    expect(command).toBe("відкрий перекладач");
  }, 10_000);

  it("apple engine: hears the answer to Marshal's own question and does not run it as a command", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-speech");
    writeFileSync(
      bin,
      `#!${process.execPath}
let timer = null;
setTimeout(() => console.log("partial Snoriq"), 300);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "hold") timer = setInterval(() => console.log("level -60"), 100);
  if (line === "end") {
    clearInterval(timer);
    console.log("final Snoriq");
  }
});
`
    );
    chmodSync(bin, 0o755);
    const commands: string[] = [];
    const listener = new WakeListener({
      engine: "apple",
      binPath: bin,
      transcribe: async () => "",
      allowed: async () => true,
      onCommand: (text) => commands.push(text),
      onNameOnly: () => undefined,
      onPhase: () => undefined
    });
    listener.start();
    const answer = await listener.listenForAnswer(3_000);
    listener.stop();
    expect(answer).toBe("Snoriq");
    expect(commands).toEqual([]);
  }, 10_000);

  it("apple engine: a quiet voice well above the floor keeps the answer open without new partials (#607)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-speech");
    writeFileSync(
      bin,
      `#!${process.execPath}
let timer = null;
let heldAt = 0;
setTimeout(() => console.log("partial Перевір чи"), 300);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "hold") {
    heldAt = Date.now();
    let n = 0;
    // Floor -70 dB, then a voice at -50 dB (under the absolute -38) for 1.5 s, then quiet.
    timer = setInterval(() => { n++; console.log(n <= 3 || n > 18 ? "level -70" : "level -50"); }, 100);
  }
  if (line === "end") {
    clearInterval(timer);
    console.log(Date.now() - heldAt >= 2_000 ? "final Перевір чи CI зелений" : "final Перевір чи");
  }
});
`
    );
    chmodSync(bin, 0o755);
    const listener = new WakeListener({
      engine: "apple",
      binPath: bin,
      transcribe: async () => "",
      allowed: async () => true,
      onCommand: () => undefined,
      onNameOnly: () => undefined,
      onPhase: () => undefined
    });
    listener.start();
    const answer = await listener.listenForAnswer(5_000);
    listener.stop();
    expect(answer).toBe("Перевір чи CI зелений");
  }, 10_000);

  it("apple engine: room talk far under the owner's peak does not keep a command open (#608)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-speech");
    writeFileSync(
      bin,
      `#!${process.execPath}
let timer = null;
let heldAt = 0;
setTimeout(() => console.log("partial Котра година"), 300);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "hold") {
    heldAt = Date.now();
    let n = 0;
    // Floor -79, owner at -33 for 0.5 s, then room talk at -58 for the rest.
    timer = setInterval(() => { n++; console.log(n <= 2 ? "level -79" : n <= 7 ? "level -33" : "level -58"); }, 100);
  }
  if (line === "end") {
    clearInterval(timer);
    console.log(Date.now() - heldAt < 2_500 ? "final Котра година" : "final too long");
  }
});
`
    );
    chmodSync(bin, 0o755);
    const listener = new WakeListener({
      engine: "apple",
      binPath: bin,
      transcribe: async () => "",
      allowed: async () => true,
      onCommand: () => undefined,
      onNameOnly: () => undefined,
      onPhase: () => undefined
    });
    listener.start();
    const answer = await listener.listenForAnswer(8_000);
    listener.stop();
    expect(answer).toBe("Котра година");
  }, 15_000);

  it("apple engine: an answer cancelled mid-capture is null and its words are no command (#551)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-speech");
    writeFileSync(
      bin,
      `#!${process.execPath}
let timer = null;
setTimeout(() => console.log("partial так"), 200);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "hold") timer = setInterval(() => console.log("level -60"), 100);
  if (line === "end") {
    clearInterval(timer);
    console.log("final так");
  }
});
`
    );
    chmodSync(bin, 0o755);
    const commands: string[] = [];
    const listener = new WakeListener({
      engine: "apple",
      binPath: bin,
      transcribe: async () => "",
      allowed: async () => true,
      onCommand: (text) => commands.push(text),
      onNameOnly: () => undefined,
      onPhase: () => undefined
    });
    listener.start();
    const answer = listener.listenForAnswer(3_000);
    setTimeout(() => listener.cancelAnswer(), 500);
    expect(await answer).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    listener.stop();
    expect(commands).toEqual([]);
  }, 10_000);

  it("apple engine: no answer in the window is null", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-speech");
    writeFileSync(bin, `#!${process.execPath}\nprocess.stdin.resume();\n`);
    chmodSync(bin, 0o755);
    const listener = new WakeListener({
      engine: "apple",
      binPath: bin,
      transcribe: async () => "",
      allowed: async () => true,
      onCommand: () => undefined,
      onNameOnly: () => undefined,
      onPhase: () => undefined
    });
    listener.start();
    const answer = await listener.listenForAnswer(300);
    listener.stop();
    expect(answer).toBeNull();
  });

  it("apple engine: logs what was heard when a closed stretch had no name (#603)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-speech");
    writeFileSync(
      bin,
      `#!${process.execPath}
console.log("ready");
console.log("partial Марш");
console.log("partial Маршрутка їде");
console.log("closed -41.6");
console.log("closed -48.2");
console.log("quiet -57.4");
setInterval(() => undefined, 1000);
`
    );
    chmodSync(bin, 0o755);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await new Promise<void>((resolve, reject) => {
        const listener = new WakeListener({
          engine: "apple",
          binPath: bin,
          transcribe: async () => "",
          allowed: async () => true,
          onCommand: (text) => reject(new Error(`command: ${text}`)),
          onNameOnly: () => reject(new Error("name only")),
          onPhase: () => undefined
        });
        listener.start();
        setTimeout(() => {
          listener.stop();
          resolve();
        }, 1_500);
      });
      const lines = log.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => /not a command|no words|under the gate/.test(line));
      // #612: a stretch with no words and sound under the gate leave a trace too.
      expect(lines).toEqual([
        '[wake] not a command "Маршрутка їде" (peak -42 dB)',
        "[wake] no words (peak -48 dB)",
        "[wake] sound under the gate (-57 dB)"
      ]);
    } finally {
      log.mockRestore();
    }
  }, 10_000);

  it("apple engine: while Marshal speaks only a stop phrase stops it, other talk is dropped (#576)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-speech");
    writeFileSync(
      bin,
      `#!${process.execPath}
const log = [];
console.log("ready");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  log.push(line);
  if (line === "speaking") {
    console.log("speaking listen");
    console.log("partial Маршал, відкрий перекладач");
  }
  // The stop phrase only comes after the dropped talk was cancelled.
  if (line === "cancel" && log.filter((l) => l === "cancel").length === 1) {
    console.log("partial Марша");
    console.log("partial Маршал");
    console.log("partial Маршал, сто");
    console.log("partial Маршал, стоп");
  }
});
`
    );
    chmodSync(bin, 0o755);
    const heard: string[] = [];
    let stops = 0;
    await new Promise<void>((resolve, reject) => {
      const listener = new WakeListener({
        engine: "apple",
        binPath: bin,
        transcribe: async () => "",
        allowed: async () => true,
        onCommand: (text) => {
          heard.push(text);
          reject(new Error(`command while speaking: ${text}`));
        },
        onNameOnly: () => reject(new Error("name only")),
        onStop: () => {
          stops += 1;
          setTimeout(() => {
            listener.stop();
            resolve();
          }, 300);
        },
        onPhase: () => undefined
      });
      listener.start();
      listener.setMode("speaking");
      setTimeout(() => reject(new Error("no stop")), 5_000).unref();
    });
    expect(stops).toBe(1);
    expect(heard).toEqual([]);
  }, 10_000);

  it("apple engine: a stop phrase inside Marshal's own words is its echo and is dropped (#576)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-speech");
    writeFileSync(
      bin,
      `#!${process.execPath}
console.log("ready");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "speaking") console.log("partial Маршал, стоп");
  // The owner speaks only after the echo was cancelled.
  if (line === "cancel" && !globalThis.owner) {
    globalThis.owner = true;
    console.log("partial Маршал, досить");
  }
});
`
    );
    chmodSync(bin, 0o755);
    const heardStops: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const listener = new WakeListener({
        engine: "apple",
        binPath: bin,
        transcribe: async () => "",
        allowed: async () => true,
        spokenText: () => "Якщо треба, скажи Маршал, стоп.",
        onCommand: (text) => reject(new Error(`command while speaking: ${text}`)),
        onNameOnly: () => reject(new Error("name only")),
        onStop: () => {
          heardStops.push("stop");
          setTimeout(() => {
            listener.stop();
            resolve();
          }, 300);
        },
        onPhase: () => undefined
      });
      listener.start();
      listener.setMode("speaking");
      setTimeout(() => reject(new Error("no stop")), 5_000).unref();
    });
    expect(heardStops).toEqual(["stop"]);
  }, 10_000);

  it("apple engine: with the speaker check on, the stop phrase's audio is verified first (#576)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "marshal-wake-"));
    const bin = path.join(dir, "fake-speech");
    writeFileSync(
      bin,
      `#!${process.execPath}
console.log("ready");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "speaking") console.log("partial Маршал, стоп");
  if (line.startsWith("end ")) console.log("final Маршал, стоп");
});
`
    );
    chmodSync(bin, 0o755);
    const clips: (string | null)[] = [];
    const stopped = await new Promise<boolean>((resolve) => {
      const listener = new WakeListener({
        engine: "apple",
        binPath: bin,
        transcribe: async () => "",
        allowed: async () => true,
        speaker: {
          enabled: () => true,
          verify: async (clip) => {
            clips.push(clip);
            setTimeout(() => {
              listener.stop();
              resolve(false);
            }, 300);
            return false;
          }
        },
        onCommand: () => undefined,
        onNameOnly: () => undefined,
        onStop: () => resolve(true),
        onPhase: () => undefined
      });
      listener.start();
      listener.setMode("speaking");
    });
    expect(stopped).toBe(false);
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatch(/marshal-wake-.*\.wav$/);
  }, 10_000);
});
