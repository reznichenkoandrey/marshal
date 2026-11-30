// Bring a Claude Code session's window to the front: the exact Terminal/iTerm/Harbor
// tab when the session runs on a tty, the session itself in Claude desktop via
// its claude://code/continue deep link, otherwise the app that hosts it
// (VS Code, …).

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { harborRequest } from "./harbor.ts";
import { listLiveSessions, type ClaudeSession } from "./registry.ts";

const execFileAsync = promisify(execFile);

export type ProcessRow = { pid: number; ppid: number; tty: string | null; command: string };

export type FocusTarget = {
  tty: string | null;
  // Outermost .app bundle among the session's ancestors.
  appPath: string | null;
};

const TTY_PATTERN = /^ttys\d+$/;

/** Parse `ps -axo pid=,ppid=,tty=,comm=`; the command may contain spaces. */
export function parseProcessTable(output: string): Map<number, ProcessRow> {
  const rows = new Map<number, ProcessRow>();
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    rows.set(pid, {
      pid,
      ppid: Number(match[2]),
      tty: TTY_PATTERN.test(match[3]) ? match[3] : null,
      command: match[4].trim()
    });
  }
  return rows;
}

function bundleOf(command: string): string | null {
  const index = command.indexOf(".app/");
  return index === -1 ? null : command.slice(0, index + ".app".length);
}

export function findFocusTarget(rows: Map<number, ProcessRow>, pid: number): FocusTarget {
  const self = rows.get(pid);
  let tty = self?.tty ?? null;
  let appPath: string | null = null;
  // The claude binary itself ships inside a claude.app, so start at the parent.
  let current = self ? rows.get(self.ppid) : undefined;
  const seen = new Set<number>([pid]);
  while (current && !seen.has(current.pid)) {
    seen.add(current.pid);
    tty ??= current.tty;
    appPath = bundleOf(current.command) ?? appPath;
    current = current.ppid > 1 ? rows.get(current.ppid) : undefined;
  }
  return { tty, appPath };
}

export function terminalTabScript(appPath: string, tty: string): string | null {
  if (!TTY_PATTERN.test(tty)) return null;
  const device = `/dev/${tty}`;
  if (appPath.endsWith("/Terminal.app")) {
    return [
      `tell application "${appPath}"`,
      "  repeat with w in windows",
      "    repeat with t in tabs of w",
      `      if tty of t is "${device}" then`,
      // The assistant's sessions start minimised (#340).
      "        set miniaturized of w to false",
      "        set selected of t to true",
      "        set index of w to 1",
      "        activate",
      "        return true",
      "      end if",
      "    end repeat",
      "  end repeat",
      "end tell",
      "return false"
    ].join("\n");
  }
  if (appPath.endsWith("/iTerm.app")) {
    return [
      `tell application "${appPath}"`,
      "  repeat with w in windows",
      "    repeat with t in tabs of w",
      "      repeat with s in sessions of t",
      `        if tty of s is "${device}" then`,
      "          select w",
      "          tell t to select",
      "          tell s to select",
      "          activate",
      "          return true",
      "        end if",
      "      end repeat",
      "    end repeat",
      "  end repeat",
      "end tell",
      "return false"
    ].join("\n");
  }
  return null;
}

/** Claude desktop's link to one Code session (#357); null for any other host. */
export function desktopSessionLink(session: Pick<ClaudeSession, "entrypoint" | "hostSessionId">): string | null {
  if (session.entrypoint !== "claude-desktop" || !session.hostSessionId) return null;
  return `claude://code/continue?session=${encodeURIComponent(session.hostSessionId)}`;
}

/**
 * Desktop sessions open in Claude's front window, from the titles focus-probe reads (#569):
 * a tile heading is the title itself, the window's title is "<title> - …". The longest name
 * that fits wins; a name two live sessions share is never a match, it can't tell them apart.
 */
export function sessionsInFront(live: readonly ClaudeSession[], titles: readonly string[]): Set<string> {
  const desktop = live.filter((session) => desktopSessionLink(session) !== null && session.name !== "");
  const found = new Set<string>();
  for (const title of titles) {
    const fits = desktop.filter((session) => title === session.name || title.startsWith(`${session.name} - `));
    const longest = Math.max(0, ...fits.map((session) => session.name.length));
    const best = fits.filter((session) => session.name.length === longest);
    if (best.length === 1) found.add(best[0].sessionId);
  }
  return found;
}

// "tab" = the session's own terminal tab is in front; "session" = Claude
// desktop was asked to show it, but nothing confirms its composer has focus;
// "app" = only its host app is, showing whatever it had open. Only "tab" is
// safe to type into.
export async function focusSession(pid: number): Promise<"tab" | "session" | "app" | null> {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,tty=,comm="]);
  const target = findFocusTarget(parseProcessTable(stdout), pid);
  if (!target.appPath) return null;

  if (target.tty && target.appPath.endsWith("/Harbor.app")) {
    // Harbor finds any of its sessions by tty over its control socket (#425).
    try {
      if ((await harborRequest({ op: "focus", tty: target.tty })).ok) return "tab";
    } catch (err) {
      console.warn("[claude-sessions] Harbor focus failed:", err instanceof Error ? err.message : err);
    }
  }
  const script = target.tty ? terminalTabScript(target.appPath, target.tty) : null;
  if (script) {
    try {
      const { stdout: found } = await execFileAsync("osascript", ["-e", script]);
      if (found.trim() === "true") return "tab";
    } catch (err) {
      // Automation permission denied or the app's dictionary changed: the
      // app itself is still worth bringing forward.
      console.warn("[claude-sessions] tab focus failed:", err instanceof Error ? err.message : err);
    }
  }
  const session = target.tty ? undefined : listLiveSessions().find((live) => live.pid === pid);
  const link = session ? desktopSessionLink(session) : null;
  if (link) {
    // With Claude's deep-link entry points switched off this only activates the app.
    await execFileAsync("open", [link]);
    return "session";
  }
  await execFileAsync("open", ["-a", target.appPath]);
  return "app";
}
