import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { HarborRequest } from "../desktop/claude-code/harbor.ts";
import { AssistantCommandQueue, MAX_QUEUED_COMMANDS, QUEUED_COMMAND_TTL_MS } from "../desktop/assistant/command-queue.ts";
import {
  AssistantDispatcher,
  formatRecentTurns,
  sessionIdleMs,
  unregisteredOwnSessions,
  type DispatcherDeps
} from "../desktop/assistant/dispatcher.ts";
import {
  buildHelperScript,
  dispatcherCommandLine,
  findNamedClaudePids,
  findProject,
  generalCommandLine,
  HOST_SESSION_ENV,
  isValidSessionName,
  parseHelperArgs,
  screenshotCommand,
  sessionsForDispatcher,
  spawnProjects,
  terminalScript,
  withoutHostSessionEnv,
  withTrustedFolder
} from "../desktop/assistant/dispatcher-files.ts";
import { ClaudeHookService, rejectHookRequest } from "../desktop/claude-code/hook-service.ts";
import { isUnderRoots } from "../desktop/claude-code/context-router.ts";
import { SessionNotifier, type SpokenSessionEvent } from "../desktop/claude-code/session-notifier.ts";
import type { ClaudeSession } from "../desktop/claude-code/registry.ts";

const tmpDirs: string[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marshal-dispatcher-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function session(overrides: Partial<ClaudeSession>): ClaudeSession {
  return {
    pid: 1, sessionId: "s", name: "s", cwd: "/p", status: "idle", waitingFor: null,
    entrypoint: "cli", socketPath: "/tmp/s.sock", startedAt: 0, statusUpdatedAt: null,
    ...overrides
  };
}

describe("command queue", () => {
  it("delivers to a listening dispatcher, holds commands while none listens", () => {
    let now = 1_000;
    const queue = new AssistantCommandQueue(() => now);
    expect(queue.submit("перший")).toBe(false);
    expect(queue.submit("другий", { target: "marshal" })).toBe(false);
    expect(queue.listening).toBe(false);

    const lines: string[] = [];
    const sink = { write: (line: string) => lines.push(line) };
    queue.connect(sink);
    expect(queue.listening).toBe(true);
    const sent = lines.map((line) => JSON.parse(line) as { id: string; text: string; target?: string });
    expect(sent.map((c) => c.text)).toEqual(["перший", "другий"]);
    expect(sent[1].target).toBe("marshal");
    // Same millisecond, distinct ids.
    expect(sent[0].id).not.toBe(sent[1].id);

    now += 1;
    expect(queue.submit("третій")).toBe(true);
    expect(lines).toHaveLength(3);
    queue.disconnect(sink);
    expect(queue.listening).toBe(false);
  });

  it("drops stale and excess commands, sends to the newest stream only", () => {
    let now = 0;
    const queue = new AssistantCommandQueue(() => now);
    queue.submit("old");
    now = QUEUED_COMMAND_TTL_MS + 1;
    for (let i = 0; i < MAX_QUEUED_COMMANDS + 5; i += 1) queue.submit(`c${i}`);
    const first: string[] = [];
    const second: string[] = [];
    queue.connect({ write: (line) => first.push(line) });
    expect(first).toHaveLength(MAX_QUEUED_COMMANDS);
    expect(first.join("")).not.toContain("\"old\"");

    queue.connect({ write: (line) => second.push(line) });
    queue.submit("once");
    expect(second).toHaveLength(1);
    expect(first).toHaveLength(MAX_QUEUED_COMMANDS);
  });
});

describe("dispatcher files", () => {
  it("lets the assistant routes through only when they are set", () => {
    const req = { method: "GET", url: "/assistant/sessions", host: "127.0.0.1:4000", origin: undefined, authorization: "Bearer t" };
    expect(rejectHookRequest(req, 4000, "t")).toBe(404);
    expect(rejectHookRequest(req, 4000, "t", true)).toBeNull();
    expect(rejectHookRequest({ ...req, method: "DELETE" }, 4000, "t", true)).toBe(404);
    expect(rejectHookRequest({ ...req, origin: "https://evil.example" }, 4000, "t", true)).toBe(403);
    expect(rejectHookRequest({ ...req, authorization: "Bearer x" }, 4000, "t", true)).toBe(401);
  });

  it("lists sessions for the dispatcher without itself, newest first, with socket addresses", () => {
    const live = [
      session({ name: "old", cwd: "/a/old", startedAt: 1, socketPath: "/s/old" }),
      session({ name: "marshal-dispatcher", cwd: "/data/assistant/dispatcher/", startedAt: 9 }),
      session({ name: "new", cwd: "/a/new", startedAt: 2, statusUpdatedAt: 5, status: "waiting", waitingFor: "permission prompt", socketPath: "/s/new" })
    ];
    expect(sessionsForDispatcher(live, "/data/assistant/dispatcher", () => true)).toEqual([
      { name: "new", folder: "new", status: "waiting", waitingFor: "permission prompt", address: "uds:/s/new" },
      { name: "old", folder: "old", status: "idle", waitingFor: null, address: "uds:/s/old" }
    ]);
  });

  it("lists no session outside the allowed folders (#592)", () => {
    const live = [
      session({ name: "marshal", cwd: "/htdocs/marshal" }),
      session({ name: "NSB-628 audit", cwd: "/work/shop" })
    ];
    const readable = (cwd: string) => isUnderRoots(cwd, ["/htdocs"]);
    expect(sessionsForDispatcher(live, "/data/assistant/dispatcher", readable).map((s) => s.name)).toEqual(["marshal"]);
    expect(sessionsForDispatcher(live, "/data/assistant/dispatcher", (cwd) => isUnderRoots(cwd, []))).toEqual([]);
  });

  it("finds spawn projects by folder name, general first, live folders before roots", () => {
    const projects = spawnProjects(
      [session({ cwd: "/work/Funky-Rabbit" })],
      ["/htdocs/funky-rabbit", "/htdocs/marshal", "/htdocs/general"],
      "/data/assistant/general"
    );
    expect([...projects.keys()]).toEqual(["general", "funky-rabbit", "marshal"]);
    expect(findProject(projects, " Funky Rabbit ")).toBe("/work/Funky-Rabbit");
    expect(findProject(projects, "general")).toBe("/data/assistant/general");
    expect(findProject(projects, "snoriq")).toBeNull();
  });

  it("marks a folder trusted once and keeps the rest of ~/.claude.json", () => {
    const state = { numStartups: 3, projects: { "/x": { allowedTools: ["Bash"] } } };
    const next = withTrustedFolder(state, "/x/");
    expect(next).toEqual({ numStartups: 3, projects: { "/x": { allowedTools: ["Bash"], hasTrustDialogAccepted: true } } });
    expect(withTrustedFolder(next!, "/x")).toBeNull();
    expect(withTrustedFolder({}, "/y")).toEqual({ projects: { "/y": { hasTrustDialogAccepted: true } } });
  });

  it("quotes paths and titles for the shell and for AppleScript", () => {
    const script = terminalScript("/Users/me/it's \"here\"", "claude --name 'x'", "it's");
    expect(script).toContain("do script \"printf '\\\\033]0;%s\\\\007' 'it'\\\\''s'; cd '/Users/me/it'\\\\''s \\\"here\\\"' && env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_BASE_URL -u CLAUDECODE ");
    expect(script).toContain(" -u CLAUDE_CODE_CHILD_SESSION ");
    expect(script).toContain(" -u CLAUDE_AGENT_SDK_VERSION claude --name 'x'; exit\"");
    expect(script).toContain("set miniaturized of front window to true");
    expect(dispatcherCommandLine("", "bypass")).toBe("claude --name marshal-dispatcher --no-chrome --permission-mode bypassPermissions --settings '{\"skipDangerousModePermissionPrompt\":true}' --model 'haiku' --setting-sources project 'Start the monitor and wait for commands.'");
    expect(generalCommandLine("/a b/p.md", "auto")).toBe("claude --name general --no-chrome --permission-mode auto --append-system-prompt \"$(cat '/a b/p.md')\"");
    expect(generalCommandLine("/p.md", "default")).not.toContain("--permission-mode");
  });

  it("validates session names and parses helper arguments", () => {
    expect(isValidSessionName("фіча-1494_b")).toBe(true);
    expect(isValidSessionName("a b")).toBe(false);
    expect(isValidSessionName("x;rm")).toBe(false);
    expect(isValidSessionName("x".repeat(41))).toBe(false);
    expect(parseHelperArgs("marshal\n feature 1 \n\n")).toEqual(["marshal", "feature 1"]);
  });

});

describe("sessions started from a Claude desktop session (#388)", () => {
  it("drops the host's session variables and keeps the rest", () => {
    const env = { PATH: "/bin", HOME: "/h", CLAUDE_CODE_CHILD_SESSION: "1", CLAUDECODE: "1", CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/1.sock", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "9" };
    expect(withoutHostSessionEnv(env)).toEqual({ PATH: "/bin", HOME: "/h", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "9" });
    expect(env.CLAUDE_CODE_CHILD_SESSION).toBe("1");
    expect(HOST_SESSION_ENV).toContain("CLAUDE_CODE_CHILD_SESSION");
  });

  it("finds a named claude process by its own argv only", () => {
    const ps = [
      "70908 claude --name marshal-dispatcher --no-chrome --model haiku",
      "  70945 /Users/me/.local/bin/claude --no-chrome --name general --append-system-prompt x",
      "  111 /bin/zsh -c claude --name general",
      "  112 vim --name general",
      "  113 claude --name general-2",
      "  114 /Applications/Claude.app/claude --output-format stream-json"
    ].join("\n");
    expect(findNamedClaudePids(ps, "general")).toEqual([70945]);
    expect(findNamedClaudePids(ps, "marshal-dispatcher")).toEqual([70908]);
    expect(findNamedClaudePids("", "general")).toEqual([]);
  });

  it("adds own sessions the registry misses, only when their socket exists", () => {
    const registered = [session({ pid: 5, name: "general" })];
    const extra = unregisteredOwnSessions(
      registered,
      [{ name: "general", cwd: "/g", pids: [5, 6, 7] }],
      (socket) => socket !== "/tmp/cc-socks/7.sock"
    );
    expect(extra).toHaveLength(1);
    expect(extra[0]).toMatchObject({ pid: 6, name: "general", cwd: "/g", socketPath: "/tmp/cc-socks/6.sock", sessionId: "pid:6" });
  });

  it("reads the idle limit for spawned sessions from the environment", () => {
    expect(sessionIdleMs({})).toBe(30 * 60_000);
    expect(sessionIdleMs({ MARSHAL_ASSISTANT_SESSION_IDLE_MIN: "5" })).toBe(5 * 60_000);
    expect(sessionIdleMs({ MARSHAL_ASSISTANT_SESSION_IDLE_MIN: "0" })).toBe(0);
    expect(sessionIdleMs({ MARSHAL_ASSISTANT_SESSION_IDLE_MIN: "soon" })).toBe(0);
  });
});

describe("dispatcher over the hook receiver", () => {
  function setup(live: ClaudeSession[], overrides: Partial<DispatcherDeps> = {}) {
    const userDataDir = tmpDir();
    const hookDir = path.join(userDataDir, "claude-code");
    const said: string[] = [];
    const actions: string[] = [];
    const scripts: string[] = [];
    const inserted: string[] = [];
    const deps: DispatcherDeps = {
      userDataDir,
      hookDir: () => hookDir,
      settings: () => ({ model: "haiku", generalDir: "", generalMode: "auto", routingRoots: [] }),
      liveSessions: () => live,
      context: async () => "off",
      say: (text) => said.push(text),
      ask: async (question) => (question.includes("якій") ? "у маршалі" : null),
      runAction: async (action) => {
        actions.push(action);
        return `ran ${action}`;
      },
      announce: () => undefined,
      focus: () => undefined,
      insert: async (text) => {
        inserted.push(text);
        return "pasted";
      },
      reply: async (target, text) => {
        inserted.push(`${target.name}: ${text}`);
        return "ok";
      },
      runAppleScript: async (script) => {
        scripts.push(script);
      },
      claudeStatePath: path.join(userDataDir, ".claude.json"),
      ...overrides
    };
    const dispatcher = new AssistantDispatcher(deps);
    const service = new ClaudeHookService(hookDir, () => undefined);
    service.setAssistantRoutes(dispatcher);
    return { dispatcher, service, said, actions, scripts, inserted, hookDir };
  }

  const helper = (hookDir: string, args: string[]) => new Promise<string>((resolve, reject) => {
    const file = path.join(path.dirname(hookDir), "helper.sh");
    fs.writeFileSync(file, buildHelperScript(hookDir), { mode: 0o700 });
    execFile("/bin/sh", [file, ...args], (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

  it("logs where each voice command went (#398)", async () => {
    const live = [session({ name: "marshal", cwd: "/htdocs/marshal", socketPath: "/s/m" })];
    const routes: string[] = [];
    const added: string[] = [];
    const { dispatcher, service, hookDir } = setup(live, {
      commands: { add: (text) => added.push(text), route: (route) => routes.push(`${route.kind}:${route.target}:${route.outcome}`) }
    });
    await service.start();
    try {
      dispatcher.submit("відкрий перекладач");
      expect(added).toEqual(["відкрий перекладач"]);
      await helper(hookDir, ["do", "translator"]);
      await helper(hookDir, ["sent", "marshal"]);
      await helper(hookDir, ["say", "Готово"]);
      expect(routes).toEqual(["feature:translator:answered", "session:marshal:sent", "general:marshal:answered"]);
    } finally {
      service.stop();
    }
  });

  it("answers the real helper script: sessions, say with quotes, do", async () => {
    const live = [
      session({ name: "marshal", cwd: "/htdocs/marshal", socketPath: "/s/m" }),
      session({ name: "shop", sessionId: "w", cwd: "/work/shop", socketPath: "/s/w" })
    ];
    const { dispatcher, service, said, actions, inserted, hookDir } = setup(live, {
      settings: () => ({ model: "haiku", generalDir: "", generalMode: "auto", routingRoots: ["/htdocs"] })
    });
    await service.start();
    try {
      const sessions = JSON.parse(await helper(hookDir, ["sessions"])) as { address: string }[];
      expect(sessions.map((s) => s.address)).toEqual(["uds:/s/m"]);
      // Outside the allowed folders (#592): not listed, not read, still reachable by name.
      expect(await helper(hookDir, ["peek", "shop"])).toBe("Outside the folders Marshal may read.\n");
      expect(await helper(hookDir, ["reply", "shop", "так"])).toBe("ok\n");
      inserted.length = 0;
      expect(await helper(hookDir, ["say", "Передав \"marshal\"; $(rm -rf /)"])).toBe("ok\n");
      expect(said).toEqual(["Передав \"marshal\"; $(rm -rf /)"]);
      expect(await helper(hookDir, ["ask", "В якій сесії?"])).toBe("у маршалі\n");
      expect(await helper(hookDir, ["ask", "Що далі?"])).toBe("(no answer)\n");
      expect(await helper(hookDir, ["do", "skip"])).toBe("ran skip\n");
      expect(actions).toEqual(["skip"]);
      expect(await helper(hookDir, ["insert", "Буду за 5 хвилин"])).toBe("pasted\n");
      expect(inserted).toEqual(["Буду за 5 хвилин"]);
      expect(await helper(hookDir, ["sent", "nobody"])).toBe("No live session named \"nobody\".\n");
      expect(await helper(hookDir, ["sent", "marshal"])).toBe("ok\n");
      expect(dispatcher.answersVoiceCommand(live[0]!.sessionId, false)).toBe(true);
      expect(dispatcher.answersVoiceCommand(live[0]!.sessionId, true)).toBe(true);
      expect(dispatcher.answersVoiceCommand(live[0]!.sessionId, true)).toBe(false);
    } finally {
      service.stop();
    }
  });

  it("types a reply only into an idle session and waits for its answer aloud", async () => {
    const live = [
      session({ name: "funky-rabbit", sessionId: "f" }),
      session({ name: "snoriq", sessionId: "n", status: "waiting", waitingFor: "permission prompt" }),
      session({ name: "busy", sessionId: "b", status: "busy" })
    ];
    const { dispatcher, service, inserted, hookDir } = setup(live);
    await service.start();
    try {
      expect(await helper(hookDir, ["reply", "funky-rabbit", "так, архівуй"])).toBe("ok\n");
      expect(inserted).toEqual(["funky-rabbit: так, архівуй"]);
      expect(dispatcher.answersVoiceCommand("f", true)).toBe(true);
      expect(await helper(hookDir, ["reply", "snoriq", "так"])).toBe("snoriq shows a dialog; answer it there.\n");
      expect(await helper(hookDir, ["reply", "busy", "так"])).toBe("busy is busy; try again when it stops.\n");
      expect(await helper(hookDir, ["reply", "funky-rabbit"])).toBe("usage: marshal reply <session> <owner's words>\n");
      expect(inserted).toHaveLength(1);
    } finally {
      service.stop();
    }
  });

  it("streams a queued command to the watcher and a live one after it", async () => {
    const { dispatcher, service, hookDir } = setup([]);
    dispatcher.submit("відкрий перекладач");
    await service.start();
    const port = fs.readFileSync(path.join(hookDir, "port"), "utf8").trim();
    const auth = fs.readFileSync(path.join(hookDir, "auth-header"), "utf8").trim().replace(/^Authorization: /, "");
    const lines: string[] = [];
    const req = http.get({ host: "127.0.0.1", port, path: "/assistant/commands", headers: { Authorization: auth } }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => lines.push(...chunk.split("\n").filter(Boolean)));
    });
    try {
      await vi.waitFor(() => expect(lines).toHaveLength(1));
      expect(dispatcher.listening).toBe(true);
      dispatcher.submit("скажи marshal запусти тести");
      await vi.waitFor(() => expect(lines).toHaveLength(2));
      expect(lines.map((line) => (JSON.parse(line) as { text: string }).text)).toEqual(["відкрий перекладач", "скажи marshal запусти тести"]);
    } finally {
      req.destroy();
      service.stop();
    }
  });

  it("tells the dispatcher where the last command went while the conversation goes on (#412)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const live = [session({ name: "marshal", sessionId: "m", socketPath: "/s/m" })];
    const { dispatcher, service, hookDir } = setup(live);
    await service.start();
    const port = fs.readFileSync(path.join(hookDir, "port"), "utf8").trim();
    const auth = fs.readFileSync(path.join(hookDir, "auth-header"), "utf8").trim().replace(/^Authorization: /, "");
    const events: { text: string; previous?: string }[] = [];
    const req = http.get({ host: "127.0.0.1", port, path: "/assistant/commands", headers: { Authorization: auth } }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => events.push(...chunk.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { text: string; previous?: string })));
    });
    try {
      await vi.waitFor(() => expect(dispatcher.listening).toBe(true));
      dispatcher.submit("скажи marshal запусти тести");
      await helper(hookDir, ["sent", "marshal"]);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      // A long turn: the two minutes count from the answer, not from the send.
      dispatcher.answersVoiceCommand("m", true);
      dispatcher.submit("а що впало?");
      await helper(hookDir, ["say", "Так, я тут."]);
      dispatcher.submit("ти тут?");
      vi.setSystemTime(Date.now() + 3 * 60_000);
      dispatcher.submit("відкрий перекладач");
      await vi.waitFor(() => expect(events).toHaveLength(4));
      expect(events.map((event) => event.previous)).toEqual([undefined, "marshal", "marshal-dispatcher", undefined]);
    } finally {
      vi.useRealTimers();
      req.destroy();
      service.stop();
    }
  });

  it("reveal opens a missing dispatcher in plain sight, then un-minimises it while it starts", async () => {
    const { dispatcher, scripts } = setup([]);
    await dispatcher.reveal();
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("--name marshal-dispatcher");
    expect(scripts[0]).not.toContain("miniaturized");
    expect(scripts[0]).toContain("activate");
    await dispatcher.reveal();
    expect(scripts[1]).toContain("set miniaturized of w to false");
    expect(scripts[1]).toContain("contains \"marshal-dispatcher\"");
    // `general` still opens minimised; the dispatcher is not opened twice.
    await dispatcher.start();
    expect(scripts).toHaveLength(3);
    expect(scripts[2]).toContain("--name general");
  });

  it("opens sessions in Harbor's System group instead of Terminal when Harbor is the host (#425)", async () => {
    const requests: HarborRequest[] = [];
    const { dispatcher, scripts } = setup([], {
      useHarbor: () => true,
      harbor: async (request) => {
        requests.push(request);
        return { ok: true };
      }
    });
    await dispatcher.start();
    expect(scripts).toEqual([]);
    expect(requests.map((r) => r.op === "open" && [r.name, r.reveal])).toEqual([["marshal-dispatcher", false], ["general", false]]);
    const open = requests[0]!;
    expect(open.op === "open" && open.command).toMatch(/^env -u ANTHROPIC_API_KEY .*claude .*--name marshal-dispatcher/);
    // Still starting: reveal asks Harbor to show it by name.
    await dispatcher.reveal();
    expect(requests.at(-1)).toEqual({ op: "focus", name: "marshal-dispatcher" });
  });

  it("reports Harbor's refusal as a launch failure", async () => {
    const { dispatcher, said } = setup([], { useHarbor: () => true, harbor: async () => ({ ok: false, error: "No window record" }) });
    await dispatcher.start();
    expect(said.at(-1)).toContain("Harbor: No window record");
  });

  it("opens the dispatcher and general once, in minimised Terminal windows", async () => {
    const { dispatcher, scripts } = setup([]);
    await dispatcher.start();
    await dispatcher.start();
    expect(scripts).toHaveLength(2);
    expect(scripts[0]).toContain("--name marshal-dispatcher");
    expect(scripts[1]).toContain("--name general");
    expect(fs.readFileSync(path.join(dispatcher.dispatcherDir, "CLAUDE.md"), "utf8")).toContain("./marshal watch");
    expect(fs.readFileSync(path.join(dispatcher.dispatcherDir, "CLAUDE.md"), "utf8")).toContain("режим дозволів асистента інший");
    expect(fs.statSync(path.join(dispatcher.dispatcherDir, "marshal")).mode & 0o777).toBe(0o700);
    const trusted = JSON.parse(fs.readFileSync(path.join(path.dirname(dispatcher.dispatcherDir), "..", ".claude.json"), "utf8")) as { projects: Record<string, unknown> };
    expect(Object.keys(trusted.projects)).toEqual([dispatcher.dispatcherDir, dispatcher.generalDir()]);
  });

  it("reuses an unregistered dispatcher and general, keeps one dispatcher, and stops it", async () => {
    const killed: number[] = [];
    const ps = ["10 claude --name marshal-dispatcher", "11 claude --name marshal-dispatcher", "12 claude --name general"].join("\n");
    const { dispatcher, scripts } = setup([], { processList: () => ps, socketExists: () => true, kill: (pid) => killed.push(pid) });
    await dispatcher.start();
    expect(scripts).toEqual([]);
    expect(killed).toEqual([11]);
    dispatcher.stop();
    expect(killed).toEqual([11, 10, 11]);
  });

  it("closes a spawned session once it stays idle, never while it works or waits", async () => {
    vi.useFakeTimers();
    try {
      const root = tmpDir();
      fs.mkdirSync(path.join(root, "shop"));
      const live: ClaudeSession[] = [];
      const killed: number[] = [];
      const { dispatcher } = setup(live, {
        settings: () => ({ model: "haiku", generalDir: "", generalMode: "auto", routingRoots: [root] }),
        kill: (pid) => killed.push(pid),
        sessionIdleMs: 60_000,
        runAppleScript: async () => {
          live.push(session({ pid: 42, sessionId: "s-shop", name: "shop", cwd: path.join(root, "shop"), status: "busy" }));
        }
      });
      const spawned = await (dispatcher as unknown as { spawn(args: string[]): Promise<string> }).spawn(["shop"]);
      expect(spawned).toBe("Ready: shop");

      // Busy when the clock runs out: left alone, the next finished turn restarts it.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(killed).toEqual([]);

      live[0]!.status = "idle";
      dispatcher.noteSessionEvent("s-shop", "finished");
      await vi.advanceTimersByTimeAsync(30_000);
      dispatcher.noteSessionEvent("s-shop", "waiting");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(killed).toEqual([]);

      dispatcher.noteSessionEvent("s-shop", "finished");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(killed).toEqual([42]);

      // Unknown sessions (the owner's own) are never touched.
      dispatcher.noteSessionEvent("someone-else", "finished");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(killed).toEqual([42]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("spoken session events", () => {
  it("speaks a finished summary and a waiting prompt", async () => {
    const spoken: SpokenSessionEvent[] = [];
    const notifier = new SessionNotifier({
      notify: () => undefined,
      speak: (event) => spoken.push(event),
      summarize: async () => "Тести пройшли.",
      findSession: () => session({ sessionId: "s1", name: "marshal" }),
      focus: () => undefined,
      setTimer: () => 1 as unknown as NodeJS.Timeout,
      clearTimer: () => undefined
    });
    await notifier.handle({ type: "stop", sessionId: "s1", cwd: "/p", lastMessage: "line one\nline two" });
    await notifier.handle({ type: "attention", sessionId: "s1", cwd: "/p", reason: "confirmation", message: "Allow Bash?" });
    expect(spoken).toEqual([
      { kind: "finished", sessionId: "s1", name: "marshal", cwd: "/p", summary: "Тести пройшли.", question: null },
      { kind: "waiting", sessionId: "s1", name: "marshal", cwd: "/p", message: "Allow Bash?", confirmation: true }
    ]);
  });
});

describe("formatRecentTurns", () => {
  it("gives the dispatcher the last turns to retell, not the whole transcript", () => {
    const turns = Array.from({ length: 8 }, (_, index) => ({ role: index % 2 ? "assistant" as const : "user" as const, text: `t${index}` }));
    expect(formatRecentTurns({ branch: "main", turns })).toBe(
      ["Branch: main", "Owner: t2", "Claude: t3", "Owner: t4", "Claude: t5", "Owner: t6", "Claude: t7"].join("\n"),
    );
    expect(formatRecentTurns(null)).toBe("No conversation yet.");
    expect(formatRecentTurns({ branch: null, turns: [] })).toBe("No conversation yet.");
  });
});

describe("screenshotCommand", () => {
  it("puts the note first and the image path on its own last line", () => {
    expect(screenshotCommand("  marshal:\n кнопка Save не працює ", "/tmp/a b.png")).toBe("marshal: кнопка Save не працює\n\nScreenshot: /tmp/a b.png");
  });
  it("still says something when the note is empty", () => {
    expect(screenshotCommand("", "/x.png")).toBe("Look at this screenshot.\n\nScreenshot: /x.png");
  });
});
