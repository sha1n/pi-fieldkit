import { execFileSync } from 'node:child_process';

export interface ExecLimits {
  timeoutMs: number;
  /** Cap on each of standard output and standard error. */
  maxBytes: number;
}

/** Bounds for the `git` and `gh` commands the release scripts run. */
export const RELEASE_SCRIPT_LIMITS: ExecLimits = { timeoutMs: 60_000, maxBytes: 16 * 1024 * 1024 };

/**
 * Runs `command` with `args`, without a shell, in `cwd` and returns its standard output. Throws when the command
 * fails, runs past `limits.timeoutMs` or writes more than `limits.maxBytes`. In the last two cases the command is
 * killed with SIGKILL, so it cannot outlive the deadline by ignoring SIGTERM; its descendants are not killed.
 */
export function execBounded(command: string, args: string[], cwd: URL, limits: ExecLimits = RELEASE_SCRIPT_LIMITS): string {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: limits.timeoutMs,
    maxBuffer: limits.maxBytes,
    killSignal: 'SIGKILL',
  });
}
