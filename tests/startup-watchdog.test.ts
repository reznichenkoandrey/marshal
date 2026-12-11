import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { armStartupWatchdog } from "../desktop/startup-watchdog.ts";

function deps(overrides: { ready?: boolean; relaunched?: boolean } = {}) {
  const calls: string[] = [];
  let ready = overrides.ready ?? false;
  return {
    calls,
    setReady: () => { ready = true; },
    value: {
      isReady: () => ready,
      relaunched: overrides.relaunched ?? false,
      relaunch: () => calls.push("relaunch"),
      exit: (code: number) => calls.push(`exit ${code}`),
      log: () => {},
      timeoutMs: 1_000,
    },
  };
}

describe("startup watchdog (#627)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("relaunches once when ready never arrives", () => {
    const d = deps();
    armStartupWatchdog(d.value);
    vi.advanceTimersByTime(999);
    expect(d.calls).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(d.calls).toEqual(["relaunch", "exit 0"]);
  });

  it("exits without another relaunch when the relaunch hangs too", () => {
    const d = deps({ relaunched: true });
    armStartupWatchdog(d.value);
    vi.advanceTimersByTime(1_000);
    expect(d.calls).toEqual(["exit 1"]);
  });

  it("does nothing once cancelled or already ready", () => {
    const cancelled = deps();
    armStartupWatchdog(cancelled.value)();
    const ready = deps();
    armStartupWatchdog(ready.value);
    ready.setReady();
    vi.advanceTimersByTime(5_000);
    expect(cancelled.calls).toEqual([]);
    expect(ready.calls).toEqual([]);
  });
});
