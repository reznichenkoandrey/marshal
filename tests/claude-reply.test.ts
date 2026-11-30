import { describe, expect, it } from "vitest";

import type { FocusProbeResult } from "../desktop/dictation/focus-paste.ts";
import type { ClaudeSession } from "../desktop/claude-code/registry.ts";
import { mayPressReturn, replyToSession, type ReplyDeps } from "../desktop/claude-code/reply.ts";

const TERMINAL = "/System/Applications/Utilities/Terminal.app";
const SLACK = "/Applications/Slack.app";

const focus = (overrides: Partial<FocusProbeResult>): FocusProbeResult => ({
  isTextInput: true, role: "AXTextArea", subrole: "", axError: 0, axTrusted: true, frontmostApp: "Термінал", frontmostPath: TERMINAL, ...overrides
});

const session: ClaudeSession = {
  pid: 7, sessionId: "f", name: "funky-rabbit", cwd: "/p", status: "idle", waitingFor: null,
  entrypoint: "cli", socketPath: "/tmp/f.sock", startedAt: 0, statusUpdatedAt: null
};

function deps(probes: FocusProbeResult[], shown: "tab" | "session" | "app" | null = "tab", rest: FocusProbeResult = focus({})) {
  const calls: string[] = [];
  const replyDeps: ReplyDeps = {
    hostApp: async () => TERMINAL,
    focusSession: async () => shown,
    probe: async () => probes.shift() ?? rest,
    sleep: async () => {},
    writeClipboard: (text) => calls.push(`clipboard ${text}`),
    sendKey: async (key) => {
      calls.push(`key ${key}`);
    },
    activate: async (app) => {
      calls.push(`activate ${app}`);
    }
  };
  return { replyDeps, calls };
}

describe("mayPressReturn", () => {
  it("needs the session's host in front with a text field focused, whatever its localized name", () => {
    expect(mayPressReturn(focus({}), TERMINAL)).toBe(true);
    expect(mayPressReturn(focus({ frontmostApp: "Slack", frontmostPath: SLACK }), TERMINAL)).toBe(false);
    expect(mayPressReturn(focus({ isTextInput: false }), TERMINAL)).toBe(false);
    expect(mayPressReturn(focus({ isTextInput: false, axError: -25204, role: "" }), TERMINAL)).toBe(false);
    expect(mayPressReturn(focus({ frontmostPath: "" }), "")).toBe(false);
  });
});

describe("replyToSession", () => {
  it("pastes, presses Return and brings back the owner's app", async () => {
    const { replyDeps, calls } = deps([focus({ frontmostApp: "Slack", frontmostPath: SLACK }), focus({})]);
    expect(await replyToSession(session, "так, архівуй", replyDeps)).toBe("ok");
    expect(calls).toEqual(["clipboard так, архівуй", `activate ${TERMINAL}`, "key v", "key return", `activate ${SLACK}`]);
  });

  it("leaves the words on the clipboard when the input field never gets focus", async () => {
    const slack = focus({ frontmostApp: "Slack", frontmostPath: SLACK });
    const { replyDeps, calls } = deps([slack], "tab", focus({ isTextInput: false, role: "AXGroup" }));
    const result = await replyToSession(session, "так", replyDeps);
    expect(result).toContain("on the clipboard");
    expect(result).toContain("AXGroup in Термінал");
    expect(calls).toEqual(["clipboard так", `activate ${TERMINAL}`]);
  });

  it("waits for Claude desktop to focus the composer after the session opens (#567)", async () => {
    const slack = focus({ frontmostApp: "Slack", frontmostPath: SLACK });
    const notYet = focus({ isTextInput: false, role: "AXWebArea" });
    const { replyDeps, calls } = deps([slack, notYet, notYet, notYet, focus({})], "session");
    expect(await replyToSession(session, "давай третій варіант", replyDeps)).toBe("ok");
    expect(calls).toEqual(["clipboard давай третій варіант", `activate ${TERMINAL}`, "key v", "key return", `activate ${SLACK}`]);
  });

  it("never types when only the host app came forward", async () => {
    const { replyDeps, calls } = deps([focus({}), focus({})], "app");
    expect(await replyToSession(session, "так", replyDeps)).toContain("on the clipboard");
    expect(calls).toEqual(["clipboard так"]);
  });
});
