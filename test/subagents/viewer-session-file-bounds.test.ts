import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { createTranscript } from '../../extensions/subagents/transcript.ts';
import { plainTheme } from './fixtures/pi-stubs.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';
import { registerViewerStubs, viewerKeybindings } from './fixtures/viewer-stubs.ts';

registerViewerStubs();
const { createTranscriptViewer, loadSessionMessages, MAX_SESSION_LINE_CHARS, MAX_TRANSCRIPT_FILE_BYTES } = await import(
  '../../extensions/subagents/ui/viewer.ts'
);

const CWD = '/work/project';
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;
const LOAD_ERROR = 'Could not load the transcript';
const userMessage = (text: string) => ({ role: 'user', content: text });

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'subagents-session-file-bounds-'));
  tempDirs.push(dir);
  return dir;
}

function sessionLines(messages: unknown[]): string {
  const header = { type: 'session', id: 'header', version: 3, cwd: CWD, timestamp: '2026-01-01T00:00:00Z' };
  const entries = messages.map((message, i) => ({
    type: 'message',
    id: `e${i}`,
    parentId: i === 0 ? null : `e${i - 1}`,
    timestamp: '2026-01-01T00:00:01Z',
    message,
  }));
  return `${[header, ...entries].map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

/** A session file of exactly `bytes` bytes: one message, padded with blank lines, which pi's parser skips. */
function sessionFileOfSize(bytes: number, name = 'child.jsonl'): string {
  const content = sessionLines([userMessage('the question')]);
  assert.ok(content.length <= bytes, 'the size leaves room for one message');
  const file = join(tempDir(), name);
  writeFileSync(file, content + '\n'.repeat(bytes - content.length));
  return file;
}

const session = {
  parseSessionEntries: (content: string) =>
    content
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as unknown),
  buildSessionContext: (entries: never[]) => ({
    messages: (entries as Array<Record<string, unknown>>).filter((entry) => entry.type === 'message').map((entry) => entry.message),
  }),
};

/** A FIFO at `path`, or a skip of the test where the platform cannot create one. */
function fifo(t: TestContext, name = 'child.jsonl'): string | undefined {
  const path = join(tempDir(), name);
  try {
    execFileSync('mkfifo', [path], { stdio: 'ignore' });
    return path;
  } catch {
    t.skip('this platform cannot create a FIFO (no mkfifo)');
    return undefined;
  }
}

/** Opening a FIFO for reading blocks until a writer opens it; this lets a reader that did block finish. */
function releaseReaderOf(path: string): void {
  try {
    closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
  } catch {
    // No reader is waiting, which is the expected outcome.
  }
}

/** Settles as the load does, or rejects when it is still pending after two seconds. */
async function withoutBlocking<T>(what: string, pipe: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const blocked = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} blocked on a FIFO`)), 2_000);
  });
  try {
    return await Promise.race([work, blocked]);
  } finally {
    clearTimeout(timer);
    releaseReaderOf(pipe);
    await work.catch(() => {});
  }
}

function releasedRun(file: string | undefined): RunView {
  const transcript = createTranscript();
  transcript.release();
  return { ...runView({ agentId: 'a1', state: 'completed', endedAt: NOW, sessionFile: file }), transcript };
}

function viewerOf(run: RunView) {
  const registry = fakeRegistry([run]);
  return createTranscriptViewer({
    registry: { ...registry, get: (agentId: string) => registry.list().find((view) => view.agentId === agentId) },
    agentId: run.agentId,
    tui: { requestRender: () => {}, terminal: { rows: 12 } },
    theme: plainTheme,
    keybindings: viewerKeybindings,
    cwd: CWD,
    openedFromPanel: false,
    now: () => NOW,
    session,
    done: () => {},
  });
}

/** The viewer's line that reports a failed load, once it shows one. */
async function loadErrorOf(component: { render(width: number): readonly string[] }, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const line = component.render(200).find((text) => text.includes(LOAD_ERROR));
    if (line !== undefined) return line;
    if (Date.now() > deadline) assert.fail(`no load error was shown: ${component.render(200).join(' | ')}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const limitText = (bytes: number) => new RegExp(`\\b${bytes / (1024 * 1024)} MiB\\b|\\b${bytes / 1024} KiB\\b|\\b${bytes}\\b`);

describe('the size limit of a transcript file', () => {
  it('is a byte count that leaves room for the largest session lines the viewer accepts', () => {
    assert.equal(Number.isSafeInteger(MAX_TRANSCRIPT_FILE_BYTES), true);
    assert.ok(MAX_TRANSCRIPT_FILE_BYTES > 2 * MAX_SESSION_LINE_CHARS);
  });
});

describe('loading a session file for the transcript', () => {
  it('loads a file of exactly the byte limit', async () => {
    const loaded = await loadSessionMessages(sessionFileOfSize(1024), session, { maxBytes: 1024 });
    assert.deepEqual(loaded, [userMessage('the question')]);
  });

  it('refuses a file one byte over the limit, with an error that states the limit', async () => {
    const load = loadSessionMessages(sessionFileOfSize(1025), session, { maxBytes: 1024 });
    await assert.rejects(load, (error: Error) => {
      assert.match(error.message, limitText(1024));
      return true;
    });
  });

  it('refuses a file over MAX_TRANSCRIPT_FILE_BYTES by default, without reading it', async () => {
    assert.equal(typeof MAX_TRANSCRIPT_FILE_BYTES, 'number', 'MAX_TRANSCRIPT_FILE_BYTES is exported');
    const file = sessionFileOfSize(1024);
    // Sparse: the size is over the limit although nothing was written, so only a read of the whole file is slow.
    truncateSync(file, MAX_TRANSCRIPT_FILE_BYTES + 1);
    await assert.rejects(loadSessionMessages(file, session), (error: Error) => {
      assert.match(error.message, limitText(MAX_TRANSCRIPT_FILE_BYTES));
      return true;
    });
  });

  it('refuses a directory', async () => {
    const dir = join(tempDir(), 'child.jsonl');
    mkdirSync(dir);
    await assert.rejects(loadSessionMessages(dir, session));
  });

  it('refuses a FIFO without opening it', async (t) => {
    const pipe = fifo(t);
    if (pipe === undefined) return;
    await assert.rejects(withoutBlocking('the load', pipe, loadSessionMessages(pipe, session)), (error: Error) => {
      assert.doesNotMatch(error.message, /blocked on a FIFO/);
      return true;
    });
  });
});

describe('the transcript viewer of a run whose session file cannot be loaded', () => {
  it('says so for a run without a session file', () => {
    const component = viewerOf(releasedRun(undefined));
    assert.ok(component.render(200).some((line) => line.includes('the run has no session file')));
    component.dispose();
  });

  it('shows a load error for a directory', async () => {
    const dir = join(tempDir(), 'child.jsonl');
    mkdirSync(dir);
    const component = viewerOf(releasedRun(dir));
    assert.doesNotMatch(await loadErrorOf(component), CONTROL_CHARACTER);
    component.dispose();
  });

  it('shows a load error for a FIFO, without blocking on it', async (t) => {
    const pipe = fifo(t);
    if (pipe === undefined) return;
    const component = viewerOf(releasedRun(pipe));
    try {
      assert.doesNotMatch(await loadErrorOf(component), CONTROL_CHARACTER);
    } finally {
      releaseReaderOf(pipe);
      component.dispose();
    }
  });

  it('shows a load error that states the limit for a file over it, without control characters', async (t) => {
    assert.equal(typeof MAX_TRANSCRIPT_FILE_BYTES, 'number', 'MAX_TRANSCRIPT_FILE_BYTES is exported');
    let file: string;
    try {
      file = sessionFileOfSize(1024, 'child\x1b[31m\x07.jsonl');
    } catch (error) {
      if (!['EINVAL', 'EILSEQ', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      t.skip('this filesystem does not allow control characters in file names');
      return;
    }
    truncateSync(file, MAX_TRANSCRIPT_FILE_BYTES + 1);
    const component = viewerOf(releasedRun(file));
    const line = await loadErrorOf(component, 10_000);
    assert.match(line, limitText(MAX_TRANSCRIPT_FILE_BYTES));
    assert.doesNotMatch(line, CONTROL_CHARACTER);
    component.dispose();
  });
});
