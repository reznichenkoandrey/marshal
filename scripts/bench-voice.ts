// Voice routing bench (#575): every labelled command goes through the real
// simple-mode prompt and the real model, and the action the model picked is
// compared with the label. Local only: each case is a model turn on the
// subscription. Results go outside the repo, next to the previous runs.
//   npm run bench:voice                                # tests/fixtures/voice-bench.json
//   npm run bench:voice -- --model sonnet --concurrency 2
//   npm run bench:voice -- --only tell-               # case ids starting with tell-
//   npm run bench:voice -- --from-log <command-log.json>  # label template, outside the repo
//   npm run bench:voice -- --cases <labelled.json>    # run a labelled file
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildConversationPrompt, CONVERSATION_SYSTEM_PROMPT, parseConversationReply } from "../desktop/assistant/conversation.ts";
import { parseCommandLog } from "../desktop/assistant/command-log.ts";
import { HOST_SESSION_ENV } from "../desktop/assistant/dispatcher-files.ts";
import { ClaudeProcessPool } from "../desktop/translator/backends/claude-cli-backend.ts";
import {
  accuracy,
  benchFacts,
  benchHistory,
  casesFromLog,
  diffRuns,
  expectedLabels,
  labelMatches,
  localLabel,
  parseFixture,
  replyLabel,
  type BenchCase,
  type BenchRun,
  type CaseResult
} from "./voice-bench.ts";

const FIXTURE = path.resolve(import.meta.dirname, "../tests/fixtures/voice-bench.json");
const OUT_DIR = process.env.MARSHAL_BENCH_DIR ?? path.join(os.homedir(), "Screenshots", "marshal", "bench");
/** The production first turn is cut at 8 s (TURN_TIMEOUT_MS); a bench with parallel cold processes needs more. */
const ASK_TIMEOUT_MS = 30_000;

function flag(name: string): string | null {
  const at = process.argv.indexOf(name);
  return at >= 0 ? (process.argv[at + 1] ?? null) : null;
}

function fromLog(logPath: string): void {
  const target = path.join(OUT_DIR, "owner-cases.json");
  const fixture = parseFixture(fs.readFileSync(FIXTURE, "utf8"));
  const known = fs.existsSync(target) ? parseFixture(fs.readFileSync(target, "utf8")) : { state: fixture.state, cases: [] };
  const cases = casesFromLog(parseCommandLog(fs.readFileSync(logPath, "utf8")), known.cases);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify({ state: known.state, cases }, null, 2)}\n`, { mode: 0o600 });
  const open = cases.filter((item) => item.expect === null).length;
  console.log(`${target}: ${cases.length} cases, ${open} to label. Set "expect", put the real sessions and apps in "state", then:`);
  console.log(`npm run bench:voice -- --cases ${JSON.stringify(target)}`);
}

/** The newest saved run on the same model: a diff across models says nothing about the prompt. */
function lastRun(model: string): BenchRun | null {
  if (!fs.existsSync(OUT_DIR)) return null;
  const runs = fs.readdirSync(OUT_DIR).filter((name) => /^voice-\d.*\.json$/.test(name)).sort().reverse();
  for (const name of runs) {
    const run = JSON.parse(fs.readFileSync(path.join(OUT_DIR, name), "utf8")) as BenchRun;
    if (run.model === model) return run;
  }
  return null;
}

async function main(): Promise<void> {
  const logPath = flag("--from-log");
  if (logPath) return fromLog(logPath);

  const casesPath = flag("--cases") ?? FIXTURE;
  const model = flag("--model") ?? "haiku";
  const concurrency = Math.max(1, Number(flag("--concurrency") ?? 3));
  const only = flag("--only");
  const fixture = parseFixture(fs.readFileSync(casesPath, "utf8"));
  const facts = benchFacts(fixture.state);
  const cases = fixture.cases.filter((item) => expectedLabels(item).length > 0 && (!only || item.id.startsWith(only)));
  // Run from a Claude Code session, the child `claude` would take the host's auth and fail to log in.
  for (const key of HOST_SESSION_ENV) delete process.env[key];
  const pool = new ClaudeProcessPool(() => model, CONVERSATION_SYSTEM_PROMPT, ASK_TIMEOUT_MS);

  const results: CaseResult[] = new Array(cases.length);
  const runCase = async (item: BenchCase): Promise<CaseResult> => {
    const expect = expectedLabels(item);
    const local = localLabel(item.said);
    if (local) return { id: item.id, said: item.said, expect, got: local, pass: labelMatches(expect, local), say: null, ms: null };
    const started = Date.now();
    let got: string;
    let say: string | null = null;
    try {
      const reply = parseConversationReply(await pool.ask(buildConversationPrompt(item.said, facts, benchHistory(item, fixture.state))));
      got = replyLabel(reply, fixture.state.apps);
      say = reply?.say ?? null;
    } catch (err) {
      got = "error";
      say = err instanceof Error ? err.message.slice(0, 200) : String(err);
    }
    return { id: item.id, said: item.said, expect, got, pass: labelMatches(expect, got), say, ms: Date.now() - started };
  };

  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, cases.length) }, async () => {
    while (next < cases.length) {
      const index = next++;
      const result = await runCase(cases[index] as BenchCase);
      results[index] = result;
      const time = result.ms === null ? "local" : `${(result.ms / 1000).toFixed(1)}s`;
      const detail = result.pass ? "" : `  expected ${result.expect.join(" | ")}`;
      console.log(`${result.pass ? "PASS" : "FAIL"} ${result.id.padEnd(22)} ${result.got.padEnd(28)} ${time.padStart(6)}  ${JSON.stringify(result.said)}${detail}`);
    }
  }));
  pool.dispose();

  const run: BenchRun = { at: new Date().toISOString(), model, cases: results };
  const previous = casesPath === FIXTURE ? lastRun(model) : null;
  const score = accuracy(results);
  const timed = results.filter((item) => item.ms !== null).map((item) => item.ms as number).sort((a, b) => a - b);
  console.log("");
  console.log(`Accuracy: ${score.passed}/${score.total} (${score.pct}%) on ${model}; model turns: ${timed.length}, median ${timed.length ? (timed[Math.floor(timed.length / 2)]! / 1000).toFixed(1) : "-"} s`);
  for (const item of results.filter((result) => !result.pass)) console.log(`  FAIL ${item.id}: got ${item.got}, said ${JSON.stringify(item.say)}`);

  if (previous) {
    const changes = diffRuns(previous, run);
    console.log("");
    console.log(changes.length === 0 ? `No change since ${previous.at}.` : `Changed since ${previous.at}:`);
    for (const change of changes) {
      const mark = change.fixed ? "fixed" : change.broke ? "BROKE" : "changed";
      console.log(`  ${mark.padEnd(7)} ${change.id}: ${change.before ?? "(new)"} -> ${change.after}`);
    }
  }
  if (casesPath === FIXTURE && !only) {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(OUT_DIR, `voice-${run.at.replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(file, `${JSON.stringify(run, null, 2)}\n`);
    console.log(`\nSaved ${file}`);
  }
}

await main();
