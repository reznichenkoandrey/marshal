import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AssistantDispatcher, type DispatcherDeps } from "../desktop/assistant/dispatcher.ts";
import { buildHelperScript } from "../desktop/assistant/dispatcher-files.ts";
import { ClaudeHookService } from "../desktop/claude-code/hook-service.ts";
import { classifyAction, type GateContext } from "../desktop/computer-control/action-gate.ts";
import {
  describeUndo,
  editedText,
  moveToTrash,
  prepareUndo,
  pushUndo,
  UNDO_MAX_BYTES,
  UNDO_MAX_ENTRIES,
  undoLast,
  type UndoEntry
} from "../desktop/computer-control/undo-journal.ts";

let root = "";
let work = "";
let trash = "";

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "marshal-undo-"));
  work = path.join(root, "work");
  trash = path.join(root, "Trash");
  fs.mkdirSync(work);
  fs.mkdirSync(trash);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const ctx = (): GateContext => ({ helperPath: "/h/marshal", probePath: "/h/probe", home: root, readRoots: [work] });
const file = (name: string, text = "") => {
  fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
  fs.writeFileSync(path.join(work, name), text);
};
const read = (name: string) => fs.readFileSync(path.join(work, name), "utf8");
const exists = (name: string) => fs.existsSync(path.join(work, name));

/** What the gate does for one call: classify, then prepare its undo; the call then runs as `run` says. */
function prepare(payload: Record<string, unknown>, journal: UndoEntry[]): "journal" | "no-op" | "ask" {
  const result = classifyAction(JSON.stringify({ ...payload, cwd: work }), ctx());
  if (!result.change || !result.confirm) throw new Error(`not a named change: ${result.reason}`);
  const prepared = prepareUndo(result.change, result.confirm, trash);
  if (!prepared) return "ask";
  if (prepared.kind === "journal") pushUndo(journal, prepared.entry);
  return prepared.kind;
}
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });

describe("undo journal (#574)", () => {
  it("moves back what mv moved, also into a folder, and only while it is the same file", () => {
    const journal: UndoEntry[] = [];
    file("a.md", "A");
    fs.mkdirSync(path.join(work, "dir"));
    expect(prepare(bash("mv a.md dir"), journal)).toBe("journal");
    fs.renameSync(path.join(work, "a.md"), path.join(work, "dir", "a.md"));
    expect(describeUndo(undoLast(journal), "uk")).toBe("Повернув на місце: a.md → dir.");
    expect(read("a.md")).toBe("A");
    expect(exists("dir/a.md")).toBe(false);

    // Another file took the destination's name since: nothing is moved.
    file("b.md", "B");
    expect(prepare(bash("mv b.md c.md"), journal)).toBe("journal");
    fs.rmSync(path.join(work, "b.md"));
    file("c.md", "other");
    expect(undoLast(journal).kind).toBe("changed");
    expect(read("c.md")).toBe("other");
  });

  it("asks when mv or cp would overwrite, because the old file could not be put back", () => {
    file("a.md", "A");
    file("b.md", "B");
    expect(prepare(bash("mv a.md b.md"), [])).toBe("ask");
    expect(prepare(bash("cp a.md b.md"), [])).toBe("ask");
    expect(prepare(bash("mv missing.md x.md"), [])).toBe("ask");
  });

  it("removes only the copy, and only while it is still the copy", () => {
    const journal: UndoEntry[] = [];
    file("a.md", "A");
    expect(prepare(bash("cp a.md b.md"), journal)).toBe("journal");
    fs.copyFileSync(path.join(work, "a.md"), path.join(work, "b.md"));
    expect(undoLast(journal).kind).toBe("undone");
    expect(exists("b.md")).toBe(false);
    expect(read("a.md")).toBe("A");

    expect(prepare(bash("cp a.md b.md"), journal)).toBe("journal");
    file("b.md", "edited since");
    expect(describeUndo(undoLast(journal), "en")).toBe("I won't undo it: a.md → b.md has changed since.");
    expect(read("b.md")).toBe("edited since");
  });

  it("takes back a new empty file and the old times of a touched one", () => {
    const journal: UndoEntry[] = [];
    file("old.txt", "x");
    const old = path.join(work, "old.txt");
    fs.utimesSync(old, 1_000_000, 1_000_000);
    expect(prepare(bash("touch new.txt old.txt"), journal)).toBe("journal");
    fs.writeFileSync(path.join(work, "new.txt"), "");
    fs.utimesSync(old, new Date(), new Date());
    expect(undoLast(journal).kind).toBe("undone");
    expect(exists("new.txt")).toBe(false);
    expect(fs.statSync(old).mtimeMs).toBe(1_000_000_000);

    // A new file that got contents is not deleted.
    expect(prepare(bash("touch notes.txt"), journal)).toBe("journal");
    file("notes.txt", "important");
    expect(undoLast(journal).kind).toBe("changed");
    expect(read("notes.txt")).toBe("important");
  });

  it("removes made folders only while they are empty", () => {
    const journal: UndoEntry[] = [];
    expect(prepare(bash("mkdir -p a/b/c"), journal)).toBe("journal");
    fs.mkdirSync(path.join(work, "a/b/c"), { recursive: true });
    expect(describeUndo(undoLast(journal), "uk")).toBe("Прибрав створене: c.");
    expect(exists("a")).toBe(false);

    expect(prepare(bash("mkdir drafts"), journal)).toBe("journal");
    file("drafts/one.md", "text");
    expect(undoLast(journal).kind).toBe("changed");
    expect(read("drafts/one.md")).toBe("text");

    // mkdir -p of a folder that is there changes nothing: no entry.
    expect(prepare(bash("mkdir -p drafts"), journal)).toBe("no-op");
    expect(journal).toHaveLength(0);
  });

  it("turns rm into a move to the Trash and puts it back on undo", () => {
    const journal: UndoEntry[] = [];
    file("a.md", "A");
    file("b.md", "B");
    fs.writeFileSync(path.join(trash, "a.md"), "older a in the Trash");
    expect(prepare(bash("rm a.md b.md"), journal)).toBe("journal");
    expect(exists("a.md")).toBe(false);
    expect(fs.readdirSync(trash).sort()).toHaveLength(3);
    expect(fs.readFileSync(path.join(trash, "a.md"), "utf8")).toBe("older a in the Trash");
    expect(describeUndo(undoLast(journal), "uk")).toBe("Повернув з кошика: a.md, b.md.");
    expect(read("a.md")).toBe("A");
    expect(read("b.md")).toBe("B");
    expect(fs.readdirSync(trash)).toEqual(["a.md"]);
  });

  it("does not trash a folder or a missing file, and moves none when one cannot go", () => {
    file("a.md", "A");
    fs.mkdirSync(path.join(work, "dir"));
    expect(prepare(bash("rm dir"), [])).toBe("ask");
    expect(prepare(bash("rm a.md missing.md"), [])).toBe("ask");
    expect(read("a.md")).toBe("A");
    expect(moveToTrash(path.join(work, "a.md"), path.join(root, "no-such-trash"))).toBeNull();
  });

  it("does not put back a file the owner made again after rm", () => {
    const journal: UndoEntry[] = [];
    file("a.md", "A");
    prepare(bash("rm a.md"), journal);
    file("a.md", "new");
    expect(undoLast(journal).kind).toBe("changed");
    expect(read("a.md")).toBe("new");
  });

  it("puts back what Write and Edit replaced, only while the file is what they wrote", () => {
    const journal: UndoEntry[] = [];
    file("notes.md", "one two two");
    expect(prepare({ tool_name: "Write", tool_input: { file_path: path.join(work, "notes.md"), content: "rewritten" } }, journal)).toBe("journal");
    file("notes.md", "rewritten");
    expect(describeUndo(undoLast(journal), "uk")).toBe("Повернув як було: notes.md.");
    expect(read("notes.md")).toBe("one two two");

    expect(prepare({ tool_name: "Edit", tool_input: { file_path: path.join(work, "notes.md"), old_string: "two", new_string: "три", replace_all: true } }, journal)).toBe("journal");
    file("notes.md", "one три три");
    expect(undoLast(journal).kind).toBe("undone");
    expect(read("notes.md")).toBe("one two two");

    // A new file goes away on undo; one edited after Write stays.
    expect(prepare({ tool_name: "Write", tool_input: { file_path: path.join(work, "new.md"), content: "x" } }, journal)).toBe("journal");
    file("new.md", "x");
    expect(prepare({ tool_name: "Write", tool_input: { file_path: path.join(work, "notes.md"), content: "y" } }, journal)).toBe("journal");
    file("notes.md", "y, then the owner typed more");
    expect(undoLast(journal).kind).toBe("changed");
    expect(read("notes.md")).toBe("y, then the owner typed more");
    expect(undoLast(journal).kind).toBe("undone");
    expect(exists("new.md")).toBe(false);
  });

  it("asks for an Edit that may match loosely and for files of 1 MB and more", () => {
    file("notes.md", "two two");
    const edit = (oldString: string, replaceAll = false) => prepare({ tool_name: "Edit", tool_input: { file_path: path.join(work, "notes.md"), old_string: oldString, new_string: "x", replace_all: replaceAll } }, []);
    expect(edit("two")).toBe("ask");
    expect(edit("“quoted”")).toBe("ask");
    expect(edit("two", true)).toBe("journal");
    file("big.bin", "a".repeat(UNDO_MAX_BYTES + 1));
    expect(prepare({ tool_name: "Write", tool_input: { file_path: path.join(work, "big.bin"), content: "small" } }, [])).toBe("ask");
    expect(prepare({ tool_name: "Write", tool_input: { file_path: path.join(work, "out.bin"), content: "a".repeat(UNDO_MAX_BYTES + 1) } }, [])).toBe("ask");
    expect(prepare({ tool_name: "Write", tool_input: { file_path: path.join(work, "no/such/dir/x.md"), content: "x" } }, [])).toBe("ask");
    expect(editedText("a$&b", "$&", "$1", false)).toBe("a$1b");
  });

  it("says when there is nothing to undo or the change never happened, and forgets the oldest entries", () => {
    const journal: UndoEntry[] = [];
    expect(describeUndo(undoLast(journal), "uk")).toBe("Нічого скасовувати.");
    file("a.md", "A");
    prepare(bash("mv a.md b.md"), journal);
    expect(undoLast(journal).kind).toBe("not-done");
    expect(journal).toHaveLength(0);
    for (let i = 0; i < UNDO_MAX_ENTRIES + 5; i += 1) prepare(bash(`touch f${i}.txt`), journal);
    expect(journal).toHaveLength(UNDO_MAX_ENTRIES);
    expect(journal[0].confirm.what).toBe("f5.txt");
  });
});

describe("the gate in ask mode with undo (#574)", () => {
  it("runs reversible changes without a question, trashes rm itself, asks for the rest, and undoes the last", async () => {
    const hookDir = path.join(root, "claude-code");
    const asked: string[] = [];
    const deps: DispatcherDeps = {
      userDataDir: root,
      hookDir: () => hookDir,
      settings: () => ({ model: "haiku", generalDir: work, generalMode: "bypass", routingRoots: [] }),
      liveSessions: () => [],
      context: async () => "off",
      say: () => undefined,
      ask: async (question) => {
        asked.push(question);
        return "ні";
      },
      language: () => "uk",
      trashDir: trash,
      runAction: async () => "",
      announce: () => undefined,
      focus: () => undefined,
      insert: async () => "",
      reply: async () => "ok"
    };
    const dispatcher = new AssistantDispatcher(deps);
    const service = new ClaudeHookService(hookDir, () => undefined);
    service.setAssistantRoutes(dispatcher);
    await service.start();
    const helper = path.join(root, "helper.sh");
    fs.writeFileSync(helper, buildHelperScript(hookDir), { mode: 0o700 });
    const gate = (command: string) => new Promise<{ code: number; stderr: string }>((resolve) => {
      const child = execFile("/bin/sh", [helper, "gate-action"], (err, _stdout, stderr) => resolve({ code: err ? (err as { code?: number }).code ?? 1 : 0, stderr }));
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: work }));
    });
    file("a.md", "A");
    file("b.md", "B");
    const before = process.env.MARSHAL_GENERAL_GATE;
    process.env.MARSHAL_GENERAL_GATE = "ask";
    try {
      expect(await gate("mkdir drafts")).toEqual({ code: 0, stderr: "" });
      fs.mkdirSync(path.join(work, "drafts"));
      const trashed = await gate("rm a.md");
      expect(trashed.code).toBe(2);
      expect(trashed.stderr).toMatch(/moved a\.md to the Trash/);
      expect(exists("a.md")).toBe(false);
      // Overwriting cannot be put back: the spoken question, and "ні" refuses it.
      expect((await gate("mv b.md drafts")).code).toBe(0);
      expect((await gate("cp drafts/b.md drafts/b.md")).code).toBe(2);
      expect((await gate("sudo rm b.md")).code).toBe(2);
    } finally {
      if (before === undefined) delete process.env.MARSHAL_GENERAL_GATE;
      else process.env.MARSHAL_GENERAL_GATE = before;
      service.stop();
    }
    expect(asked).toEqual(["Асистент хоче скопіювати: b.md → b.md. Дозволити?"]);
    // The mv was journaled but never run here: undo says so and goes no further back.
    expect(dispatcher.undoLastAction("uk")).toBe("Остання дія не виконалась, повертати нічого: b.md → drafts.");
    expect(dispatcher.undoLastAction("uk")).toBe("Повернув з кошика: a.md.");
    expect(read("a.md")).toBe("A");
    expect(dispatcher.undoLastAction("en")).toBe("Removed what was created: drafts.");
    expect(dispatcher.undoLastAction("en")).toBe("Nothing to undo.");
    const log = fs.readFileSync(dispatcher.actionLogPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(log.filter((entry) => entry.undo === true).map((entry) => entry.what)).toEqual(["mkdir drafts", "rm a.md", "mv b.md drafts"]);
    expect(log.filter((entry) => entry.tool === "undo").map((entry) => entry.reason)).toEqual(["not-done", "undone", "undone", "nothing"]);
  });
});
