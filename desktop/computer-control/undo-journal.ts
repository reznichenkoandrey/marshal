// Undo for the reversible changes of `general` (#574, docs/COMPUTER_CONTROL.md §5.3).
// In `ask` mode a change that can be put back exactly runs without a spoken
// question: before it runs, the gate reads what it will need to put things
// back and keeps that here. `rm` is turned into a move to the Trash.
// The rule is "never guess": when the previous state cannot be read, there is
// no entry and the change goes back to the spoken question. Undo puts back only
// what still looks exactly like the change left it.
// Synchronous file reads and writes only; no timers, no processes (#281).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { Change, Confirm } from "./action-gate.ts";

/** Files bigger than this are not kept in memory: a change to them gets the spoken question. */
export const UNDO_MAX_BYTES = 1024 * 1024;
/** Entries kept for the session; older ones can no longer be undone. */
export const UNDO_MAX_ENTRIES = 20;

type Op =
  | { op: "move"; from: string; to: string; id: string }
  | { op: "trash"; from: string; trashed: string; id: string }
  | { op: "copy"; copy: string; hash: string }
  | { op: "created-file"; path: string }
  | { op: "times"; path: string; atimeMs: number; mtimeMs: number }
  | { op: "made-dir"; path: string; child: string | null }
  | { op: "write"; path: string; before: Buffer | null; afterHash: string };

export type UndoEntry = { confirm: Confirm; ops: Op[] };

/** What the gate does with a change it could prepare. */
export type Prepared =
  | { kind: "journal"; entry: UndoEntry }
  // Nothing to put back: the change leaves no trace (mkdir -p of a folder that exists).
  | { kind: "no-op" };

export type UndoResult =
  | { kind: "nothing" }
  | { kind: "undone"; entry: UndoEntry }
  | { kind: "not-done"; entry: UndoEntry }
  | { kind: "changed"; entry: UndoEntry }
  | { kind: "failed"; entry: UndoEntry; error: string };

const sha = (data: Buffer | string): string => crypto.createHash("sha256").update(data).digest("hex");

// The inode alone is not enough: ext4 hands a freed inode to the next new file at once.
// rename keeps all three, so a moved file still matches and a new one in its place does not.
function fileId(info: fs.Stats | null): string {
  return info ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}` : "";
}

function stat(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/** A regular file small enough to keep, or null. */
function smallFile(target: string): Buffer | null {
  const info = stat(target);
  if (!info?.isFile() || info.size > UNDO_MAX_BYTES) return null;
  try {
    return fs.readFileSync(target);
  } catch {
    return null;
  }
}

/** Where `mv a b` or `cp a b` puts `a`: inside `b` when it is a folder. */
function destination(source: string, target: string): string {
  return stat(target)?.isDirectory() ? path.join(target, path.basename(source)) : target;
}

function parentIsDir(target: string): fs.Stats | null {
  const parent = stat(path.dirname(target));
  return parent?.isDirectory() ? parent : null;
}

/** What Claude Code's Edit leaves in the file, or null when the edit is not exact (it may then match loosely). */
export function editedText(before: string, oldString: string, newString: string, replaceAll: boolean): string | null {
  if (!oldString) return null;
  const parts = before.split(oldString);
  if (parts.length < 2 || (parts.length > 2 && !replaceAll)) return null;
  return parts.join(newString);
}

function prepareOps(change: Change, trash: (from: string) => string | null): Op[] | null {
  switch (change.op) {
    case "mv": {
      const [from, target] = change.paths;
      const source = stat(from);
      const to = destination(from, target);
      const parent = parentIsDir(to);
      // An existing destination would be overwritten; another volume changes the inode.
      if (!source || !parent || stat(to) || parent.dev !== source.dev) return null;
      return [{ op: "move", from, to, id: fileId(source) }];
    }
    case "cp": {
      const [from, target] = change.paths;
      const data = smallFile(from);
      const copy = destination(from, target);
      if (!data || !parentIsDir(copy) || stat(copy)) return null;
      return [{ op: "copy", copy, hash: sha(data) }];
    }
    case "touch":
      return change.paths.map((target): Op | null => {
        const info = stat(target);
        if (info) return { op: "times", path: target, atimeMs: info.atimeMs, mtimeMs: info.mtimeMs };
        return parentIsDir(target) ? { op: "created-file", path: target } : null;
      }).reduce<Op[] | null>((all, op) => (all && op ? [...all, op] : null), []);
    case "mkdir": {
      const ops: Op[] = [];
      for (const target of change.paths) {
        if (stat(target)) {
          if (!change.parents) return null;
          continue;
        }
        // The folders this call creates, from the top one that is missing down to the target.
        const created: string[] = [];
        let dir = target;
        while (!stat(dir)) {
          created.unshift(dir);
          if (!change.parents && created.length > 1) return null;
          const up = path.dirname(dir);
          if (up === dir) return null;
          dir = up;
        }
        if (!stat(dir)?.isDirectory()) return null;
        created.forEach((made, i) => ops.push({ op: "made-dir", path: made, child: created[i + 1] ? path.basename(created[i + 1]) : null }));
      }
      return ops;
    }
    case "rm": {
      const ops: Op[] = [];
      for (const target of change.paths) {
        // rm without -r refuses a folder; Marshal does not do more than rm would.
        if (!stat(target)?.isFile()) return null;
      }
      for (const from of change.paths) {
        const id = fileId(stat(from));
        const trashed = trash(from);
        if (!trashed) {
          // Put back what was already moved: either all of it goes to the Trash or none.
          for (const done of ops.reverse()) if (done.op === "trash") fs.renameSync(done.trashed, done.from);
          return null;
        }
        ops.push({ op: "trash", from, trashed, id });
      }
      return ops;
    }
    case "write":
    case "edit": {
      const info = stat(change.path);
      if (!parentIsDir(change.path)) return null;
      let before: Buffer | null = null;
      if (info) {
        before = smallFile(change.path);
        if (!before) return null;
      } else if (change.op === "edit") {
        return null;
      }
      const after = change.op === "write"
        ? change.content
        : editedText(before?.toString("utf8") ?? "", change.oldString, change.newString, change.replaceAll);
      if (after === null || Buffer.byteLength(after) > UNDO_MAX_BYTES) return null;
      return [{ op: "write", path: change.path, before, afterHash: sha(after) }];
    }
  }
}

/**
 * Reads what undo will need before the change runs, or null when it cannot:
 * the change then gets the spoken question. For `rm` it moves the files to
 * the Trash itself, so the call must not run afterwards.
 */
export function prepareUndo(change: Change, confirm: Confirm, trashDir: string): Prepared | null {
  const ops = prepareOps(change, (from) => moveToTrash(from, trashDir));
  if (!ops) return null;
  return ops.length === 0 ? { kind: "no-op" } : { kind: "journal", entry: { confirm, ops } };
}

/** Moves a file into the Trash folder under a free name, as Finder does; null when it cannot be done in one rename. */
export function moveToTrash(from: string, trashDir: string, now = new Date()): string | null {
  const trash = stat(trashDir);
  if (!trash?.isDirectory() || trash.dev !== stat(from)?.dev) return null;
  const ext = path.extname(from);
  const stem = path.basename(from, ext);
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, "0")).join(".");
  const names = [`${stem}${ext}`, `${stem} ${time}${ext}`, ...Array.from({ length: 20 }, (_, i) => `${stem} ${time} ${i + 2}${ext}`)];
  const free = names.map((name) => path.join(trashDir, name)).find((candidate) => !stat(candidate));
  if (!free) return null;
  try {
    fs.renameSync(from, free);
    return free;
  } catch {
    return null;
  }
}

type OpState = "applied" | "absent" | "changed";

function isEmptyBut(dir: string, child: string | null): boolean {
  try {
    return fs.readdirSync(dir).every((name) => name === child);
  } catch {
    return false;
  }
}

/** Whether the change is still there exactly as it was made, never happened, or was changed since. */
function opState(op: Op): OpState {
  switch (op.op) {
    case "move":
    case "trash": {
      const at = op.op === "move" ? op.to : op.trashed;
      const now = stat(at);
      if (now && fileId(now) === op.id && !stat(op.from)) return "applied";
      if (op.op === "move" && !now && fileId(stat(op.from)) === op.id) return "absent";
      return "changed";
    }
    case "copy": {
      if (!stat(op.copy)) return "absent";
      const data = smallFile(op.copy);
      return data && sha(data) === op.hash ? "applied" : "changed";
    }
    case "created-file": {
      const info = stat(op.path);
      if (!info) return "absent";
      return info.isFile() && info.size === 0 ? "applied" : "changed";
    }
    case "times": {
      const info = stat(op.path);
      if (!info) return "changed";
      return info.mtimeMs === op.mtimeMs ? "absent" : "applied";
    }
    case "made-dir": {
      const info = stat(op.path);
      if (!info) return "absent";
      return info.isDirectory() && isEmptyBut(op.path, op.child) ? "applied" : "changed";
    }
    case "write": {
      const info = stat(op.path);
      if (!info) return op.before === null ? "absent" : "changed";
      const data = smallFile(op.path);
      if (!data) return "changed";
      if (sha(data) === op.afterHash) return "applied";
      return op.before !== null && data.equals(op.before) ? "absent" : "changed";
    }
  }
}

function reverse(op: Op): void {
  switch (op.op) {
    case "move":
      fs.renameSync(op.to, op.from);
      return;
    case "trash":
      fs.renameSync(op.trashed, op.from);
      return;
    case "copy":
    case "created-file":
      fs.unlinkSync(op.op === "copy" ? op.copy : op.path);
      return;
    case "times":
      fs.utimesSync(op.path, op.atimeMs / 1000, op.mtimeMs / 1000);
      return;
    case "made-dir":
      fs.rmdirSync(op.path);
      return;
    case "write":
      if (op.before === null) fs.unlinkSync(op.path);
      else fs.writeFileSync(op.path, op.before);
  }
}

/** Puts back the newest entry. It leaves the journal either way: a refused undo is not retried. */
export function undoLast(journal: UndoEntry[]): UndoResult {
  const entry = journal.pop();
  if (!entry) return { kind: "nothing" };
  const states = entry.ops.map(opState);
  if (states.includes("changed")) return { kind: "changed", entry };
  if (states.every((state) => state === "absent")) return { kind: "not-done", entry };
  // Newest op first: the deepest folder before its parent, the last trashed file first.
  const applied = entry.ops.filter((_, i) => states[i] === "applied").reverse();
  try {
    for (const op of applied) {
      // A source taken by something else since: never overwrite it.
      if ((op.op === "move" || op.op === "trash") && stat(op.from)) throw new Error(`${path.basename(op.from)} exists again`);
      reverse(op);
    }
  } catch (err) {
    return { kind: "failed", entry, error: err instanceof Error ? err.message : String(err) };
  }
  return { kind: "undone", entry };
}

/** Adds an entry; the oldest one goes once the journal is full. */
export function pushUndo(journal: UndoEntry[], entry: UndoEntry): void {
  journal.push(entry);
  if (journal.length > UNDO_MAX_ENTRIES) journal.splice(0, journal.length - UNDO_MAX_ENTRIES);
}

const UNDONE: Record<Confirm["verb"], [uk: string, en: string]> = {
  delete: ["Повернув з кошика", "Put back from the Trash"],
  move: ["Повернув на місце", "Moved back"],
  copy: ["Прибрав копію", "Removed the copy"],
  create: ["Прибрав створене", "Removed what was created"],
  write: ["Повернув як було", "Put back as it was"],
  edit: ["Повернув як було", "Put back as it was"],
  open: ["Повернув як було", "Put back as it was"],
  script: ["Повернув як було", "Put back as it was"]
};

/** What Marshal says after "скасуй" / "undo". */
export function describeUndo(result: UndoResult, lang: "uk" | "en"): string {
  const uk = lang === "uk";
  if (result.kind === "nothing") return uk ? "Нічого скасовувати." : "Nothing to undo.";
  const what = result.entry.confirm.what;
  if (result.kind === "undone") {
    const [ukLine, enLine] = UNDONE[result.entry.confirm.verb];
    return `${uk ? ukLine : enLine}: ${what}.`;
  }
  if (result.kind === "not-done") return uk ? `Остання дія не виконалась, повертати нічого: ${what}.` : `The last action did not happen, nothing to put back: ${what}.`;
  if (result.kind === "changed") return uk ? `Не скасовую: ${what} відтоді змінилось.` : `I won't undo it: ${what} has changed since.`;
  return uk ? `Не вийшло скасувати: ${what}.` : `Could not undo: ${what}.`;
}

/** The action-log line for an undo; the result's kind is enough, no file contents. */
export function undoLogLine(result: UndoResult, at: Date): string {
  const what = result.kind === "nothing" ? "" : result.entry.confirm.what;
  return `${JSON.stringify({ at: at.toISOString(), tool: "undo", what, verdict: result.kind === "undone" ? "allow" : "deny", kind: "undo", reason: result.kind === "failed" ? result.error : result.kind })}\n`;
}
