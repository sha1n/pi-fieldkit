import { appendFileSync } from 'node:fs';

// Preloaded with `--import` into a script under test: appends each `process.kill` call, as a JSON line `{ pid, signal }`,
// to the file RECORD_PROCESS_KILL_FILE names, then makes the call. The variable is removed so children do not record.
const file = process.env.RECORD_PROCESS_KILL_FILE;
delete process.env.RECORD_PROCESS_KILL_FILE;
if (file) {
  const kill = process.kill.bind(process);
  process.kill = ((pid: number, signal?: string | number) => {
    appendFileSync(file, `${JSON.stringify({ pid, signal: signal ?? 'SIGTERM' })}\n`);
    return kill(pid, signal);
  }) as typeof process.kill;
}
