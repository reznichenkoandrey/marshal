export const STARTUP_READY_TIMEOUT_MS = 30_000;
export const RELAUNCHED_FLAG = "--marshal-relaunched";

export interface StartupWatchdogDeps {
  isReady: () => boolean;
  /** This process is already the relaunch: a second hang exits instead of looping. */
  relaunched: boolean;
  relaunch: () => void;
  exit: (code: number) => void;
  log: (line: string) => void;
  timeoutMs?: number;
}

/**
 * A login-item start once never got `ready` (#627): no tray, no window, no log line, and the
 * stuck process held the single-instance lock, so opening Marshal again did nothing.
 * Returns the cancel to call once `ready` arrives.
 */
export function armStartupWatchdog(deps: StartupWatchdogDeps): () => void {
  const timeoutMs = deps.timeoutMs ?? STARTUP_READY_TIMEOUT_MS;
  const timer = setTimeout(() => {
    if (deps.isReady()) return;
    if (deps.relaunched) {
      deps.log(`[marshal] still not ready ${timeoutMs} ms after a relaunch, exiting`);
      deps.exit(1);
      return;
    }
    deps.log(`[marshal] not ready ${timeoutMs} ms after start, relaunching`);
    deps.relaunch();
    deps.exit(0);
  }, timeoutMs);
  return () => clearTimeout(timer);
}
