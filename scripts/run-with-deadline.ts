import { spawn } from 'node:child_process';
import { constants } from 'node:os';

const [seconds, command, ...args] = process.argv.slice(2);
const deadlineSeconds = Number(seconds);
if (!command || !Number.isFinite(deadlineSeconds) || deadlineSeconds <= 0) {
  console.error('usage: run-with-deadline.ts <seconds> <command> [args...]');
  process.exit(2);
}

// A process group of its own lets one signal reach every runner subprocess, including orphans that hold stdio open.
const child = spawn(command, args, { stdio: 'inherit', detached: true });
const killGroup = (signal: NodeJS.Signals) => {
  try {
    process.kill(-child.pid!, signal);
  } catch {}
};

let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  console.error(`run-with-deadline: '${command}' exceeded its deadline of ${deadlineSeconds}s; killing it`);
  killGroup('SIGKILL');
}, deadlineSeconds * 1000);

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => killGroup(signal));
}

child.on('error', (error) => {
  console.error(`run-with-deadline: ${error.message}`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  clearTimeout(timer);
  killGroup('SIGKILL');
  if (timedOut) process.exit(1);
  process.exit(signal ? 128 + constants.signals[signal] : (code ?? 1));
});
