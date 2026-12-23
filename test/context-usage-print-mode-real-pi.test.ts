import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { extensionEntryPoints } from './helpers/extensions.ts';
import { PI_CLI } from './subagents/fixtures/real-pi.ts';

// Runs the installed pi as `pi -p` with this extension and an isolated agent directory and project. The model is a
// scripted OpenAI-compatible endpoint on loopback, whose reported usage sets the percentage of each reading.

const ENTRY_POINT = extensionEntryPoints().find((path) => path === 'context-usage/index.ts');
assert.ok(ENTRY_POINT !== undefined, 'context-usage is an extension entry point');
const EXTENSION = join(import.meta.dirname, '..', 'extensions', ENTRY_POINT);
const PROVIDER = 'fieldkit-print';
const MODEL_ID = 'scripted';
const CONTEXT_WINDOW = 128_000;
const RUN_DEADLINE_MS = 25_000;
const MAX_CAPTURE_CHARS = 64 * 1024;
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const ANSWER = 'The scripted answer.';
const FILE_TEXT = 'text of the note';

interface Reply {
  /** Prompt tokens the model reports for the request. */
  promptTokens: number;
  /** The answer's text, or a call of the `read` tool on `path`. */
  output: { text: string } | { path: string };
}

interface Conversation {
  replies: Reply[];
  /** The `messages` of each request, serialized. */
  requests: string[];
}

const baseDir = mkdtempSync(join(tmpdir(), 'fieldkit-context-usage-print-'));
const conversations = new Map<string, Conversation>();
/** Settles with each child's end. Node's runner does not wait for a canceled test's function, so cleanup waits for these. */
const childEnds: Promise<unknown>[] = [];
let server: Server;
let baseUrl: string;

function respond(res: ServerResponse, { promptTokens, output }: Reply): void {
  const chunk = (fields: object) =>
    `data: ${JSON.stringify({ id: 'e2e', object: 'chat.completion.chunk', created: 0, model: MODEL_ID, ...fields })}\n\n`;
  const call = (path: string) => ({
    index: 0,
    id: 'call_read',
    type: 'function',
    function: { name: 'read', arguments: JSON.stringify({ path }) },
  });
  const delta = 'text' in output ? { content: output.text } : { tool_calls: [call(output.path)] };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(chunk({ choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] }));
  res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'text' in output ? 'stop' : 'tool_calls' }] }));
  res.write(chunk({ usage: { prompt_tokens: promptTokens, completion_tokens: 1, total_tokens: promptTokens + 1 }, choices: [] }));
  res.end('data: [DONE]\n\n');
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  // Each run's models.json names its own path segment, so requests of different runs never mix.
  const conversation = conversations.get(req.url?.split('/')[1] ?? '');
  const chunks: Buffer[] = [];
  let bytes = 0;
  req.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > MAX_REQUEST_BYTES) req.destroy();
    else chunks.push(chunk);
  });
  req.on('end', () => {
    const reply = conversation?.replies[conversation.requests.length];
    if (!conversation || !reply || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(400).end();
      return;
    }
    const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages: unknown };
    conversation.requests.push(JSON.stringify(messages));
    respond(res, reply);
  });
}

interface PrintRun {
  stdout: string;
  stderr: string;
  status: number | null;
  requests: string[];
}

/**
 * Runs `pi -p` to its exit against a model that gives `replies` in order, one per request. Aborting `signal` kills
 * the child; the run rejects once it has exited.
 */
async function runPrint(key: string, replies: Reply[], signal: AbortSignal): Promise<PrintRun> {
  const home = join(baseDir, key, 'home');
  const agentDir = join(home, '.pi', 'agent');
  const project = join(baseDir, key, 'project');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(project);
  writeFileSync(join(project, 'note.txt'), FILE_TEXT);
  const model = { id: MODEL_ID, reasoning: false, input: ['text'], contextWindow: CONTEXT_WINDOW, maxTokens: 4096 };
  const provider = { baseUrl: `${baseUrl}/${key}/v1`, api: 'openai-completions', apiKey: 'no-key', models: [model] };
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { [PROVIDER]: provider } }));
  const conversation: Conversation = { replies, requests: [] };
  conversations.set(key, conversation);

  const selection = ['--model', `${PROVIDER}/${MODEL_ID}`, '--thinking', 'off', '--tools', 'read'];
  const child = spawn(process.execPath, [PI_CLI, '-p', '--no-session', ...selection, '-e', EXTENSION, 'Answer the question.'], {
    cwd: project,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: '1',
      PI_SKIP_VERSION_CHECK: '1',
    },
    // pi appends piped input to the prompt, so it would wait for an open stdin.
    stdio: ['ignore', 'pipe', 'pipe'],
    signal,
    timeout: RUN_DEADLINE_MS,
    killSignal: 'SIGKILL',
  });
  const ended = new Promise<number | null>((resolve, reject) => {
    let failure: Error | undefined;
    // An aborted spawn emits 'error' while the child still runs; 'close' follows its exit.
    child.once('error', (error) => {
      failure = error;
    });
    child.once('close', (code) => (failure ? reject(failure) : resolve(code)));
  });
  childEnds.push(ended);
  const output = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr'] as const)
    child[name].setEncoding('utf8').on('data', (text: string) => {
      output[name] = (output[name] + text).slice(0, MAX_CAPTURE_CHARS);
    });
  const status = await ended;
  return { ...output, status, requests: conversation.requests };
}

const readingsIn = (request: string | undefined) => request?.match(/\[context-usage\] \d+% of \S+ tokens\./g) ?? [];

before(async () => {
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await Promise.allSettled(childEnds);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(baseDir, { recursive: true, force: true });
});

describe('a real pi print run with the context-usage extension', { timeout: 60_000 }, () => {
  it('prints the answer of a run that uses no tools and exits 0', async (t) => {
    const run = await runPrint('answer', [{ promptTokens: 0.45 * CONTEXT_WINDOW, output: { text: ANSWER } }], t.signal);

    assert.equal(run.requests.length, 1, run.stderr);
    assert.equal(run.stdout, `${ANSWER}\n`, run.stderr);
    assert.equal(run.status, 0, run.stderr);
  });

  it('gives the model the reading of a turn that used a tool, then prints the final answer and exits 0', async (t) => {
    // The final turn is in a higher step bucket than the reading, so by the step rules alone it would get one too.
    const replies: Reply[] = [
      { promptTokens: 0.12 * CONTEXT_WINDOW, output: { path: 'note.txt' } },
      { promptTokens: 0.45 * CONTEXT_WINDOW, output: { text: ANSWER } },
    ];
    const run = await runPrint('tool', replies, t.signal);

    assert.equal(run.requests.length, 2, run.stderr);
    assert.ok(run.requests[1]?.includes(FILE_TEXT), 'the tool result reaches the model');
    assert.deepEqual(readingsIn(run.requests[0]), []);
    assert.deepEqual(readingsIn(run.requests[1]), ['[context-usage] 12% of 128k tokens.']);
    assert.equal(run.stdout, `${ANSWER}\n`, run.stderr);
    assert.equal(run.status, 0, run.stderr);
  });
});
