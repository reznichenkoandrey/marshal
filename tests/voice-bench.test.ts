import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { parseConversationReply } from "../desktop/assistant/conversation.ts";
import {
  accuracy,
  benchFacts,
  casesFromLog,
  diffRuns,
  expectedLabels,
  labelMatches,
  localLabel,
  parseFixture,
  replyLabel,
  type BenchRun,
  type CaseResult
} from "../scripts/voice-bench.ts";

function result(id: string, got: string, pass: boolean): CaseResult {
  return { id, said: id, expect: [], got, pass, say: null, ms: 1 };
}

describe("voice bench labels", () => {
  it("labels every kind of model reply", () => {
    const label = (raw: string) => replyLabel(parseConversationReply(raw));
    expect(label('{"say": "Ok."}')).toBe("say");
    expect(label('{"say": "x", "action": {"type": "feature", "name": "board", "words": "схема"}}')).toBe("feature:board");
    expect(label('{"say": "x", "action": {"type": "tell_session", "session": "webshop", "text": "go"}}')).toBe("tell:webshop");
    expect(label('{"say": "x", "action": {"type": "open_app", "app": "YouTube", "media": "play-pause"}}')).toBe("app:YouTube+play-pause");
    expect(label('{"say": "x", "action": {"type": "recall", "days": 3}}')).toBe("recall:*");
    expect(label('{"say": "x", "action": {"type": "ask"}}')).toBe("ask");
    expect(label("not json")).toBe("invalid");
    // An app the model was not given opens nothing; the owner hears only that it is not installed (#580).
    const app = '{"say": "Відкриваю Photoshop.", "action": {"type": "open_app", "app": "Photoshop"}}';
    expect(replyLabel(parseConversationReply(app), ["Safari", "YouTube"])).toBe("say");
    expect(replyLabel(parseConversationReply(app), ["photoshop"])).toBe("app:Photoshop");
  });

  it("routes what main catches before the model, in main's order", () => {
    expect(localLabel("Маршал, спати")).toBe("sleep:sleep");
    expect(localLabel("Маршал, йди спати, я втомився")).toBe("sleep:sleep");
    expect(localLabel("відкрий перекладач")).toBe("local:translator");
    expect(localLabel("ти тут?")).toBe("local:presence");
    expect(localLabel("ідея: темна тема")).toBe("idea");
    expect(localLabel("відкрий той перекладач що в маршалі")).toBeNull();
  });

  it("matches labels case-insensitively against any accepted one", () => {
    expect(labelMatches(["say", "peek:Notes-App"], "peek:notes-app")).toBe(true);
    expect(labelMatches(["tell:webshop"], "open:webshop")).toBe(false);
    expect(expectedLabels({ id: "a", said: "a", expect: null })).toEqual([]);
  });
});

describe("voice bench scoring", () => {
  it("counts accuracy", () => {
    expect(accuracy([result("a", "say", true), result("b", "ask", false), result("c", "say", true)])).toEqual({ passed: 2, total: 3, pct: 66.7 });
    expect(accuracy([])).toEqual({ passed: 0, total: 0, pct: 0 });
  });

  it("reports fixed, broken, changed and new cases, and nothing on a first run", () => {
    const before: BenchRun = { at: "t0", model: "haiku", cases: [result("a", "say", true), result("b", "ask", false), result("c", "say", true), result("d", "open:x", false)] };
    const after: BenchRun = { at: "t1", model: "haiku", cases: [result("a", "say", true), result("b", "tell:x", true), result("c", "ask", false), result("d", "peek:x", false), result("e", "say", true)] };
    expect(diffRuns(before, after)).toEqual([
      { id: "b", said: "b", before: "ask", after: "tell:x", fixed: true, broke: false },
      { id: "c", said: "c", before: "say", after: "ask", fixed: false, broke: true },
      { id: "d", said: "d", before: "open:x", after: "peek:x", fixed: false, broke: false },
      { id: "e", said: "e", before: null, after: "say", fixed: false, broke: false }
    ]);
    expect(diffRuns(null, after)).toEqual([]);
  });

  it("turns a command log into a labelling template and keeps existing labels", () => {
    const known = [{ id: "k1", said: "відкрий сафарі", expect: "app:Safari" }];
    const cases = casesFromLog([
      { text: "відкрий сафарі", kind: "feature", target: "Safari", outcome: "answered" },
      { text: " скажи webshop задеплоїти ", kind: "session", target: "webshop", outcome: "sent" },
      { text: "", kind: null, target: null, outcome: "failed" }
    ], known);
    expect(cases).toEqual([
      known[0],
      { id: "log-2", said: "скажи webshop задеплоїти", expect: null, hint: "session:webshop (sent)" }
    ]);
  });
});

describe("voice bench fixture", () => {
  const fixture = parseFixture(fs.readFileSync(path.join(import.meta.dirname, "fixtures/voice-bench.json"), "utf8"));

  it("is labelled, and its local cases are what the matchers really catch", () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(100);
    for (const item of fixture.cases) {
      const expected = expectedLabels(item);
      expect(expected.length, item.id).toBeGreaterThan(0);
      const local = localLabel(item.said);
      const wantsLocal = expected.some((label) => /^(local|sleep|idea)/.test(label));
      if (wantsLocal || local) expect(local !== null && labelMatches(expected, local), item.id).toBe(true);
    }
  });

  it("names only sessions, apps and projects from its own state", () => {
    const facts = benchFacts(fixture.state);
    const names = new Set([...facts.sessions.map((s) => s.name), ...facts.apps, ...facts.projects, "*"].map((n) => n.toLowerCase()));
    for (const label of fixture.cases.flatMap(expectedLabels)) {
      const target = /^(tell|open|peek|app|recall|start):(.+?)(\+.*)?$/.exec(label)?.[2];
      if (target) expect(names.has(target.toLowerCase()), label).toBe(true);
    }
  });
});
