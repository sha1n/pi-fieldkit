import { spawn } from 'node:child_process';
import { constants } from 'node:os';

/** How long a command may outlive a forwarded SIGINT, SIGTERM or SIGHUP before its group gets SIGKILL. */
const CANCEL_GRACE_MS = 5000;

const [seconds, command, ...args] = process.argv.slice(2);
const deadlineSeconds = Number(seconds);
if (!command || !Number.isFinite(deadlineSeconds) || deadlineSeconds <= 0) {
  console.error('usage: run-with-deadline.ts <seconds> <command> [args...]');
  process.exit(2);
}

// A process group of its own lets one signal reach every runner subprocess, including orphans that hold stdio open.
const child = spawn(command, args, { stdio: 'inherit', detached: true });
// The pgid is safe to signal only while the leader is unreaped; Node reaps it before 'exit', after which the id can be
// reused, so the group is forgotten there and never signaled again.
let group = child.pid;
const signalGroup = (signal: NodeJS.Signals) => {
  if (group === undefined) return;
  try {
    process.kill(-group, signal);
  } catch {
    // The group is already gone.
  }
};
const killGroup = () => {
  signalGroup('SIGKILL');
  group = undefined;
};

let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  console.error(`run-with-deadline: '${command}' exceeded its deadline of ${deadlineSeconds}s; killing it`);
  killGroup();
}, deadlineSeconds * 1000);

let escalation: NodeJS.Timeout | undefined;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    if (escalation !== undefined || group === undefined) return;
    signalGroup(signal);
    escalation = setTimeout(killGroup, CANCEL_GRACE_MS);
  });
}

child.on('error', (error) => {
  console.error(`run-with-deadline: ${error.message}`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  group = undefined;
  clearTimeout(timer);
  clearTimeout(escalation);
  if (timedOut) process.exit(1);
  process.exit(signal ? 128 + constants.signals[signal] : (code ?? 1));
});
