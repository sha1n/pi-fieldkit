#!/usr/bin/env node
// Minimal stub of `pi --mode rpc` that reports a session file, for run tests
// that need `get_state` data (resume) or a rejected prompt.
//
// Options (STUB_OPTIONS, JSON object):
//   sessionFile    reported by `get_state` as data.sessionFile
//   rejectPrompt   when set, `prompt` fails with this error text
//   recordFile     append one JSONL line {argv} at start and {received} per stdin record
//
// `prompt` is answered with one assistant turn whose text is "answer: <prompt>",
// then agent_settled. `steer` and `abort` are acknowledged. The process exits
// when stdin closes.
import { appendFileSync } from 'node:fs';

const options = JSON.parse(process.env.STUB_OPTIONS || '{}');

function record(entry) {
  if (options.recordFile) appendFileSync(options.recordFile, `${JSON.stringify(entry)}\n`);
}

function emit(record_) {
  process.stdout.write(`${JSON.stringify(record_)}\n`);
}

const usage = {
  input: 7,
  output: 3,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 10,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function respond(command, fields) {
  emit({ type: 'response', id: command.id, command: command.type, ...fields });
}

function runPrompt(command) {
  if (options.rejectPrompt) {
    respond(command, { success: false, error: options.rejectPrompt });
    return;
  }
  respond(command, { success: true, data: { disposition: 'started' } });
  const user = { role: 'user', content: String(command.message ?? ''), timestamp: 1 };
  const answer = {
    role: 'assistant',
    content: [{ type: 'text', text: `answer: ${command.message ?? ''}` }],
    usage,
    stopReason: 'stop',
    timestamp: 1,
  };
  for (const event of [
    { type: 'agent_start' },
    { type: 'turn_start' },
    { type: 'message_start', message: user },
    { type: 'message_end', message: user },
    { type: 'message_start', message: { ...answer, content: [], stopReason: 'pending' } },
    { type: 'message_end', message: answer },
    { type: 'turn_end', message: answer, toolResults: [] },
    { type: 'agent_end', messages: [], willRetry: false },
    { type: 'agent_settled', aborted: false },
  ]) {
    emit(event);
  }
}

function handle(command) {
  record({ received: command });
  switch (command.type) {
    case 'get_state':
      respond(command, { success: true, data: { sessionFile: options.sessionFile, isStreaming: false } });
      return;
    case 'prompt':
      runPrompt(command);
      return;
    case 'steer':
    case 'abort':
      respond(command, { success: true });
      return;
    default:
      respond(command, { success: false, error: `Unknown command: ${command.type}` });
  }
}

record({ argv: process.argv.slice(2) });

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\n');
    if (line.trim() !== '') handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.stdout.write('', () => process.exit(0)));
