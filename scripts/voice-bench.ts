// Pure parts of the voice routing bench (#575): fixture parsing, the label of
// a route, scoring and the diff against the last saved run. The runner with
// the real model is scripts/bench-voice.ts.

import { installedApp, type ConversationFacts, type ConversationReply, type Exchange } from "../desktop/assistant/conversation.ts";
import { matchIdeaCommand } from "../desktop/assistant/ideas.ts";
import { matchLocalCommand } from "../desktop/assistant/local-command.ts";
import { matchSleepCommand } from "../desktop/assistant/sleep.ts";

export type BenchState = {
  /** Local wall-clock time, "YYYY-MM-DDTHH:MM". */
  now: string;
  sessions: ConversationFacts["sessions"];
  apps: string[];
  projects: string[];
  meeting: { title: string; inMinutes: number } | null;
};
/** expect: one label or several acceptable ones; null = not labelled yet (skipped). */
export type BenchCase = { id: string; said: string; expect: string | string[] | null; history?: { said: string; answer: string }[]; hint?: string };
export type BenchFixture = { state: BenchState; cases: BenchCase[] };

export type CaseResult = { id: string; said: string; expect: string[]; got: string; pass: boolean; say: string | null; ms: number | null };
export type BenchRun = { at: string; model: string; cases: CaseResult[] };
export type CaseChange = { id: string; said: string; before: string | null; after: string; fixed: boolean; broke: boolean };

export function parseFixture(text: string): BenchFixture {
  const value = JSON.parse(text) as BenchFixture;
  if (!value?.state || !Array.isArray(value.cases)) throw new Error("fixture needs { state, cases }");
  const ids = new Set<string>();
  for (const item of value.cases) {
    if (typeof item.id !== "string" || typeof item.said !== "string") throw new Error(`bad case ${JSON.stringify(item)}`);
    if (ids.has(item.id)) throw new Error(`duplicate case id ${item.id}`);
    ids.add(item.id);
  }
  return value;
}

export function benchFacts(state: BenchState): ConversationFacts {
  const now = new Date(state.now);
  return {
    now,
    sessions: state.sessions,
    apps: state.apps,
    projects: state.projects,
    meeting: state.meeting ? { title: state.meeting.title, start: new Date(now.getTime() + state.meeting.inMinutes * 60_000) } : null
  };
}

export function benchHistory(item: BenchCase, state: BenchState): Exchange[] {
  const at = new Date(state.now).getTime() - 60_000;
  return (item.history ?? []).map((exchange) => ({ ...exchange, at }));
}

/** What main does before the model, in its order (handleVoiceCommand): sleep, local command, idea. */
export function localLabel(said: string): string | null {
  const sleep = matchSleepCommand(said);
  if (sleep) return `sleep:${sleep}`;
  const local = matchLocalCommand(said);
  if (local) return local.kind === "action" ? `local:${local.action}` : `local:${local.kind}`;
  return matchIdeaCommand(said) ? "idea" : null;
}

/**
 * A model reply as a label; null = the reply broke the contract. With `apps`, an app outside the list
 * is labelled "say": the conversation opens nothing and only says it is not installed (#580).
 */
export function replyLabel(reply: ConversationReply | null, apps?: readonly string[]): string {
  const action = reply?.action;
  if (!reply) return "invalid";
  if (!action) return "say";
  switch (action.kind) {
    case "feature": return `feature:${action.action.split(" ")[0]}`;
    case "tell": return `tell:${action.session}`;
    case "open": return `open:${action.session}`;
    case "peek": return `peek:${action.session}`;
    case "app":
      if (apps && !installedApp(apps, action.app)) return "say";
      return action.media ? `app:${action.app}+${action.media}` : `app:${action.app}`;
    case "recall": return `recall:${action.project}`;
    case "ask": return "ask";
    case "start": return `start:${action.project}`;
  }
}

export function expectedLabels(item: BenchCase): string[] {
  if (item.expect === null || item.expect === undefined) return [];
  return Array.isArray(item.expect) ? item.expect : [item.expect];
}

export function labelMatches(expected: readonly string[], got: string): boolean {
  const normal = got.trim().toLowerCase();
  return expected.some((label) => label.trim().toLowerCase() === normal);
}

export function accuracy(cases: readonly CaseResult[]): { passed: number; total: number; pct: number } {
  const passed = cases.filter((item) => item.pass).length;
  return { passed, total: cases.length, pct: cases.length === 0 ? 0 : Math.round((passed / cases.length) * 1000) / 10 };
}

/** Cases whose label changed since the previous run, and new cases; same label = no change. */
export function diffRuns(previous: BenchRun | null, current: BenchRun): CaseChange[] {
  const before = new Map(previous?.cases.map((item) => [item.id, item]) ?? []);
  const changes: CaseChange[] = [];
  for (const item of current.cases) {
    const old = before.get(item.id);
    if (old && old.got === item.got && old.pass === item.pass) continue;
    if (!old && !previous) continue;
    changes.push({
      id: item.id,
      said: item.said,
      before: old?.got ?? null,
      after: item.got,
      fixed: item.pass && old?.pass === false,
      broke: !item.pass && old?.pass === true
    });
  }
  return changes;
}

/** A labelling template from the owner's command log (desktop/assistant/command-log.ts); known labels are kept. */
export function casesFromLog(log: readonly { text: string; kind: string | null; target: string | null; outcome: string }[], known: readonly BenchCase[]): BenchCase[] {
  const bySaid = new Map(known.map((item) => [item.said, item]));
  const out = [...known];
  for (const entry of log) {
    const said = entry.text.trim();
    if (!said || bySaid.has(said)) continue;
    const item: BenchCase = { id: `log-${out.length + 1}`, said, expect: null, hint: `${entry.kind ?? "?"}:${entry.target ?? "?"} (${entry.outcome})` };
    bySaid.set(said, item);
    out.push(item);
  }
  return out;
}
