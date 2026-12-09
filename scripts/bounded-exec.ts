import { spawn } from 'node:child_process';
import { diagnosticField } from './diagnostic.ts';

export interface ExecLimits {
  timeoutMs: number;
  /** Cap on each of standard output and standard error. */
  maxBytes: number;
}

/** Bounds for the `git` and `gh` commands the release scripts run. */
export const RELEASE_SCRIPT_LIMITS: ExecLimits = { timeoutMs: 60_000, maxBytes: 16 * 1024 * 1024 };

/** The failure of a bounded command. `code` is set when it was killed or could not start; `status` when it exited. */
export interface ExecError extends Error {
  code?: 'ETIMEDOUT' | 'ENOBUFS' | string;
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs `command` with `args`, without a shell, in `cwd` and resolves to its standard output. Rejects when the command
 * fails, cannot start, runs past `limits.timeoutMs` (`code` `ETIMEDOUT`) or writes more than `limits.maxBytes` to
 * either stream (`code` `ENOBUFS`). When the command exits non-zero, the message is `Command failed: ` and the command
 * line, each argument passed through `diagnosticField`, then a second line with its standard error through
 * `diagnosticField` when there is any.
 *
 * On POSIX the command runs in a process group of its own, detached from the controlling terminal. The group gets
 * SIGKILL only while its leader, the command, has not exited: at the deadline or the cap, or when this process receives a
 * SIGINT, SIGTERM or SIGHUP. That kills every descendant still in the group, and the call then fails once the command
 * exits, without waiting for output pipes a descendant may hold. Once the command exits on its own, with status 0 or
 * not, the group is never signaled: its id may already be reused, so descendants the command left behind keep running.
 * The call then settles when the output pipes close, with the output or the exit status; while a leftover descendant
 * holds them, it fails at the deadline instead. A descendant that leaves the group (`setsid`, a detached spawn) is
 * never killed. A received signal kills the live groups on the next check phase, after the exit callbacks of commands
 * reaped with it have run, and is then re-raised only when no other listener is registered for it at that point, so the
 * process still exits by it. A `once` listener that handled the original signal is gone by then, so it does not stop
 * the re-raise.
 *
 * On Windows (`platform` `win32`) only the command itself is killed at the deadline or cap; its descendants are not.
 * The call does not wait for the output pipes after that, so it still fails at the deadline.
 *
 * `platform` exists for tests; callers leave it at the default.
 */
export function execBounded(
  command: string,
  args: string[],
  cwd: URL,
  limits: ExecLimits = RELEASE_SCRIPT_LIMITS,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const ownGroup = platform !== 'win32';
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: ownGroup });
    let group = ownGroup ? child.pid : undefined;
    // The pgid is safe to signal only while the leader is unreaped; Node reaps it before 'exit', after which the id
    // can be reused, so the group is forgotten there and signaled at most once before.
    const forgetGroup = () => {
      const forgotten = group;
      group = undefined;
      if (forgotten === undefined) return undefined;
      running.delete(killGroup);
      if (running.size === 0) removeForwarding();
      return forgotten;
    };
    const killGroup = () => {
      const target = forgetGroup();
      if (target === undefined) return;
      try {
        process.kill(-target, 'SIGKILL');
      } catch {
        // The group is already gone.
      }
    };
    if (group !== undefined) {
      if (running.size === 0) for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
      running.add(killGroup);
    }
    let failure: ExecError | undefined;
    let exited = false;
    let settled = false;
    const collect = (stream: NodeJS.ReadableStream) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      stream.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > limits.maxBytes) stop('ENOBUFS', `${command}: output exceeds ${limits.maxBytes} bytes`);
        else chunks.push(chunk);
      });
      return () => Buffer.concat(chunks).toString('utf8');
    };
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    const error = (message: string, fields: Partial<ExecError> = {}): ExecError =>
      Object.assign(new Error(message), { status: null, signal: null, stdout: stdout(), stderr: stderr(), ...fields });
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      outcome();
    };
    const fail = () => settle(() => reject(failure));
    // Settles once the command has exited, without waiting for output pipes a descendant may hold.
    const terminate = () => {
      // A child that already exited, or never started, emits no further 'exit'.
      if (exited || child.pid === undefined) fail();
      else if (ownGroup) killGroup();
      else child.kill('SIGKILL');
    };
    const stop = (code: string, message: string) => {
      failure ??= error(message, { code });
      terminate();
    };
    const timer = setTimeout(() => stop('ETIMEDOUT', `${command}: killed at its ${limits.timeoutMs} ms deadline`), limits.timeoutMs);
    child.on('error', (spawnError: NodeJS.ErrnoException) => {
      failure ??= Object.assign(spawnError, { status: null, signal: null, stdout: stdout(), stderr: stderr() });
      terminate();
    });
    child.on('exit', () => {
      exited = true;
      forgetGroup();
      if (failure) fail();
    });
    child.on('close', (status, signal) => {
      if (failure) fail();
      else if (status === 0) settle(() => resolve(stdout()));
      else {
        const output = stderr();
        const detail = diagnosticField(output);
        const message = `Command failed: ${[command, ...args].map(diagnosticField).join(' ')}${detail ? `\n${detail}` : ''}`;
        settle(() => reject(error(message, { status, signal })));
      }
    });
  });
}

/** Kills the process group of each running call whose command has not exited. */
const running = new Set<() => void>();
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
let forwarding = false;

// A command in its own process group no longer gets the terminal's signals, so this process kills the groups, then
// re-raises the signal so that its own default handling (exit by that signal) is unchanged.
function forward(signal: NodeJS.Signals): void {
  if (forwarding) return;
  forwarding = true;
  // libuv reaps every exited child before it runs their exit callbacks, so a signal raised from one of those callbacks
  // can arrive while a running call's command is already reaped and its group id free for reuse. The check phase runs
  // after the whole batch, when 'exit' has forgotten each reaped group, so only live groups are left to kill.
  setImmediate(() => {
    forwarding = false;
    for (const killGroup of [...running]) killGroup();
    removeForwarding();
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  });
}

function removeForwarding(): void {
  for (const signal of FORWARDED_SIGNALS) process.removeListener(signal, forward);
}
