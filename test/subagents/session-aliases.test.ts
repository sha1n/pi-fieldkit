import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import fs, { linkSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';
import { SUBAGENT_RUN_ENTRY, createRegistry, type Registry } from '../../extensions/subagents/registry.ts';
import type { ChildLaunch, LaunchInput } from '../../extensions/subagents/run.ts';
import { MAX_TRANSCRIPT_FILE_BYTES } from '../../extensions/subagents/session-file.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { plainTheme } from './fixtures/pi-stubs.ts';
import { registerViewerStubs, viewerKeybindings } from './fixtures/viewer-stubs.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

registerViewerStubs();
const { createTranscriptViewer } = await import('../../extensions/subagents/ui/viewer.ts');

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const CWD = '/work/project';
const QUESTION = { role: 'user', content: 'the question of the owner' };
const SESSION_CONTENT = `${[
  { type: 'session', id: 'header', version: 3, cwd: CWD, timestamp: '2026-01-01T00:00:00Z' },
  { type: 'message', id: 'e0', parentId: null, timestamp: '2026-01-01T00:00:01Z', message: QUESTION },
]
  .map((entry) => JSON.stringify(entry))
  .join('\n')}\n`;
const BELONGS_TO_ANOTHER = 'the session file belongs to another subagent';
const MORE_THAN_ONE_LINK = 'the session file has more than one link';

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];
const registries: Registry[] = [];
const restoreFs: Array<() => void> = [];

afterEach(() => {
  for (const restore of restoreFs.splice(0)) restore();
});

after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * A registry of one parent whose child sessions live in `sessionDir`, holding `owned` (`child.jsonl`, a session file
 * with one message). The child of `agentId` reports `reports[agentId]` through `get_state`; new runs get `ids` in order.
 * `launches` holds every start and resume, by agent id.
 */
function harness(ids: string[] = []) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'session-aliases-')));
  tempDirs.push(root);
  const sessionDir = join(root, 'sessions', '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents');
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const owned = join(sessionDir, 'child.jsonl');
  writeFileSync(owned, SESSION_CONTENT);
  const reports: Record<string, string> = {};
  const launches: Array<{ agentId: string; input: LaunchInput }> = [];
  const pending = [...ids];
  const registry = createRegistry({
    maxConcurrent: 4,
    createAgentId: () => {
      const id = pending.shift();
      assert.ok(id, 'the test named an id for every run it starts');
      return id;
    },
    resolveChild: ({ agentId }) => ({
      systemPrompt: 'You are a test subagent.\n',
      buildLaunch: (input: LaunchInput): ChildLaunch => {
        launches.push({ agentId, input });
        const stubOptions = reports[agentId] === undefined ? {} : { sessionFile: reports[agentId] };
        return {
          command: process.execPath,
          args: [STUB],
          cwd: import.meta.dirname,
          env: { ...process.env, STUB_SCENARIO: 'normal', STUB_OPTIONS: JSON.stringify(stubOptions) },
        };
      },
    }),
    runDefaults: {
      spawn: asSpawn((cmd: string, args: readonly string[], spawnOptions: Record<string, unknown>) => {
        const proc = nodeSpawn(cmd, args, spawnOptions);
        spawned.push(proc);
        return proc;
      }),
      systemPromptDir: sessionDir,
      sessionDir,
      requestTimeoutMs: 2_000,
      abortGraceMs: 2_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
    },
    appendEntry: () => {},
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  return { registry, root, sessionDir, owned, reports, launches };
}

type Harness = ReturnType<typeof harness>;

function record(agentId: string, sessionFile: string) {
  return {
    type: 'custom',
    customType: SUBAGENT_RUN_ENTRY,
    data: {
      agentId,
      type: 'general-purpose',
      description: `Restored ${agentId}`,
      background: false,
      status: 'completed',
      sessionFile,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
      turns: 1,
      startedAt: 1_000,
      endedAt: 2_000,
    },
  };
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

/** The viewer as the extension opens it: on the registry of the session and its subagent session directory. */
function viewerOf(h: Harness, agentId: string) {
  return createTranscriptViewer({
    registry: h.registry,
    agentId,
    tui: { requestRender: () => {}, terminal: { rows: 12 } },
    theme: plainTheme,
    keybindings: viewerKeybindings,
    cwd: CWD,
    openedFromPanel: false,
    now: () => 3_000,
    session,
    sessionDir: h.sessionDir,
    done: () => {},
  });
}

/** The viewer's text once the session file load settled. */
async function settledText(h: Harness, agentId: string): Promise<string> {
  const component = viewerOf(h, agentId);
  const deadline = Date.now() + 2_000;
  for (;;) {
    const text = component.render(200).join('\n');
    if (!text.includes('Loading the transcript')) return text;
    if (Date.now() > deadline) assert.fail(`the load did not settle: ${text}`);
    await sleep(5);
  }
}

/** Resumes `agentId` and returns the rejection text, or undefined when the resume was accepted and completed. */
async function resumeOutcome(h: Harness, agentId: string): Promise<string | undefined> {
  try {
    await h.registry.sendMessage(agentId, 'more');
  } catch (error) {
    return (error as Error).message;
  }
  const outcome = await h.registry.wait(agentId, { untilTerminal: true });
  assert.equal(outcome.kind, 'terminal');
  return undefined;
}

const resumedOn = (h: Harness, agentId: string) =>
  h.launches.filter((launch) => launch.agentId === agentId && launch.input.resumeSessionFile !== undefined);

describe('the transcript viewer of a run whose session file another run owns', () => {
  it('refuses a symbolic link to the file of another run, while the owner still renders it', async () => {
    const h = harness();
    const link = join(h.sessionDir, 'alias.jsonl');
    symlinkSync(h.owned, link);
    h.registry.restore([record('first1', h.owned), record('second', link)]);

    const refused = await settledText(h, 'second');
    assert.match(refused, new RegExp(`Could not load the transcript: ${BELONGS_TO_ANOTHER}`));
    assert.equal(refused.includes(QUESTION.content), false, 'nothing of the other run is shown');
    assert.equal(refused.includes(h.root), false, 'the reason names no path');

    assert.match(await settledText(h, 'first1'), new RegExp(QUESTION.content));
  });

  it('refuses a hard link to the file of another run', async () => {
    const h = harness();
    const link = join(h.sessionDir, 'alias.jsonl');
    linkSync(h.owned, link);
    h.registry.restore([record('first1', h.owned), record('second', link)]);

    const refused = await settledText(h, 'second');
    assert.match(refused, new RegExp(`Could not load the transcript: ${MORE_THAN_ONE_LINK}`));
    assert.equal(refused.includes(QUESTION.content), false, 'nothing of the other run is shown');
  });

  it('renders the file of a run that no other run shares', async () => {
    const h = harness();
    h.registry.restore([record('first1', h.owned)]);
    assert.match(await settledText(h, 'first1'), new RegExp(QUESTION.content));
  });
});

describe('a resume on a session file that is physically another run’s', () => {
  it('is refused for a file with more than one hard link, starting no child', async () => {
    const h = harness();
    const link = join(h.sessionDir, 'alias.jsonl');
    linkSync(h.owned, link);
    h.registry.restore([record('first1', h.owned), record('second', link)]);
    assert.equal(await resumeOutcome(h, 'second'), `agent second did not resume: cannot resume the session: ${MORE_THAN_ONE_LINK}`);
    assert.deepEqual(resumedOn(h, 'second'), []);
  });

  it('is refused for the owner too while its file has a second hard link', async () => {
    const h = harness();
    linkSync(h.owned, join(h.sessionDir, 'alias.jsonl'));
    h.registry.restore([record('first1', h.owned)]);
    assert.equal(await resumeOutcome(h, 'first1'), `agent first1 did not resume: cannot resume the session: ${MORE_THAN_ONE_LINK}`);
    assert.deepEqual(resumedOn(h, 'first1'), []);
  });

  it('is refused when the file the owner resumed on was moved to the path of another run', async () => {
    const h = harness();
    const moved = join(h.sessionDir, 'alias.jsonl');
    h.registry.restore([record('first1', h.owned), record('second', moved)]);
    assert.equal(await resumeOutcome(h, 'first1'), undefined, 'the owner resumes on its file');
    // Same device and inode, one link, a different real path: only the identity the owner's resume checked matches.
    renameSync(h.owned, moved);
    const calls = fsCallSpy();
    assert.equal(await resumeOutcome(h, 'second'), `agent second did not resume: cannot resume the session: ${BELONGS_TO_ANOTHER}`);
    assert.deepEqual(resumedOn(h, 'second'), []);
    assert.deepEqual(
      calls.filter(({ api, path }) => path === moved && /^(open|readFile)/.test(api)),
      [],
      'the refused resume neither opens nor reads the file of the other run',
    );
  });

  const contents: Array<[string, (file: string) => void]> = [
    [
      'malformed',
      (file) =>
        writeFileSync(
          file,
          `${JSON.stringify({ type: 'session', id: 'header', version: 3, cwd: CWD })}\n${JSON.stringify({ type: 'message', id: 'e1', parentId: 'missing' })}\n`,
        ),
    ],
    ['larger than the resume reads', (file) => truncateSync(file, MAX_TRANSCRIPT_FILE_BYTES + 1)],
  ];

  for (const [label, rewrite] of contents) {
    it(`is refused as the other run's file, not for its content, when the moved file is ${label}`, async () => {
      const h = harness();
      const moved = join(h.sessionDir, 'alias.jsonl');
      h.registry.restore([record('first1', h.owned), record('second', moved)]);
      assert.equal(await resumeOutcome(h, 'first1'), undefined, 'the owner resumes on its file');
      renameSync(h.owned, moved);
      // Rewritten in place: the device and inode stay the owner's.
      rewrite(moved);
      const calls = fsCallSpy();
      assert.equal(await resumeOutcome(h, 'second'), `agent second did not resume: cannot resume the session: ${BELONGS_TO_ANOTHER}`);
      assert.deepEqual(resumedOn(h, 'second'), []);
      assert.deepEqual(
        calls.filter(({ api, path }) => path === moved && /^(open|readFile)/.test(api)),
        [],
        'the refused resume neither opens nor reads the file of the other run',
      );
    });
  }
});

describe('a child report that names the exact path another run claimed', () => {
  it('is refused by the claim alone, before any file system call names that path', async () => {
    const h = harness(['live01']);
    h.registry.restore([record('first1', h.owned)]);
    h.reports.live01 = h.owned;
    const calls = fsCallSpy();
    const view = h.registry.start({ type: 'general-purpose', description: 'reports a claimed path', prompt: 'p' });
    assert.equal((await h.registry.wait(view.agentId, { untilTerminal: true })).kind, 'terminal');
    assert.equal(h.registry.get('live01')?.sessionFile, undefined, 'the reporting run keeps no session file');
    assert.deepEqual(
      calls.filter(({ path }) => path === h.owned),
      [],
      'no file system call names the claimed path',
    );
  });
});

/** Holds every `fs.promises.realpath` call made while armed until `release`, through the builtin module seam. */
function gatedRealpath() {
  const original = fs.promises.realpath;
  let armed = false;
  const held: Array<() => void> = [];
  fs.promises.realpath = (async (...args: Parameters<typeof original>) => {
    if (armed) await new Promise<void>((resolve) => held.push(resolve));
    return original(...args);
  }) as typeof original;
  syncBuiltinESMExports();
  restoreFs.push(() => {
    fs.promises.realpath = original;
    syncBuiltinESMExports();
  });
  return {
    held,
    arm: () => {
      armed = true;
    },
    disarm: () => {
      armed = false;
    },
    release: () => {
      for (const resolve of held.splice(0)) resolve();
    },
  };
}

describe('a child report that names another spelling of a file while its owner’s resume check is pending', () => {
  it('is not kept; the owner resumes on its file', async () => {
    const h = harness(['live01']);
    const link = join(h.sessionDir, 'alias.jsonl');
    symlinkSync(h.owned, link);
    h.registry.restore([record('first1', h.owned)]);
    h.reports.live01 = link;

    const gate = gatedRealpath();
    gate.arm();
    const resumed = resumeOutcome(h, 'first1');
    await waitFor(() => gate.held.length > 0, 'the resume check of the owner to resolve the file');
    gate.disarm();
    h.registry.start({ type: 'general-purpose', description: 'reports an alias', prompt: 'p' });
    // The report arrives while the owner's check is held; a decision that waits for it may hold the report.
    await waitFor(() => h.launches.some((launch) => launch.agentId === 'live01'), 'the reporting run to launch');
    await sleep(300);
    gate.release();

    assert.equal(await resumed, undefined, 'the owner resumes');
    assert.equal((await h.registry.wait('live01', { untilTerminal: true })).kind, 'terminal');
    assert.equal(h.registry.get('live01')?.sessionFile, undefined, 'the reporting run keeps no session file');
    assert.deepEqual(
      resumedOn(h, 'first1').map((launch) => launch.input.resumeSessionFile),
      [h.owned],
    );
  });
});

const THROUGH_A_LINK = 'the session file is reached through a symbolic link';

describe('restored run records whose alias of a file precedes its exact owner', () => {
  it('leave the file with the run that names it exactly; the alias is refused', async () => {
    const h = harness();
    const link = join(h.sessionDir, 'alias.jsonl');
    symlinkSync(h.owned, link);
    h.registry.restore([record('second', link), record('first1', h.owned)]);

    assert.match(await settledText(h, 'first1'), new RegExp(QUESTION.content), 'the exact owner still renders its file');
    assert.equal(await resumeOutcome(h, 'first1'), undefined, 'the exact owner resumes');
    assert.deepEqual(
      resumedOn(h, 'first1').map((launch) => launch.input.resumeSessionFile),
      [h.owned],
    );
    assert.equal(await resumeOutcome(h, 'second'), `agent second did not resume: cannot resume the session: ${BELONGS_TO_ANOTHER}`);
    assert.deepEqual(resumedOn(h, 'second'), []);
  });
});

describe('a restored alias retargeted after it was claimed', () => {
  it('is refused as a symbolic link, also once it leads to a file no run owns', async () => {
    const h = harness();
    const link = join(h.sessionDir, 'alias.jsonl');
    symlinkSync(h.owned, link);
    const unowned = join(h.sessionDir, 'unowned.jsonl');
    writeFileSync(unowned, SESSION_CONTENT);
    h.registry.restore([record('first1', h.owned), record('second', link)]);
    rmSync(link);
    symlinkSync(unowned, link);

    assert.equal(await resumeOutcome(h, 'second'), `agent second did not resume: cannot resume the session: ${THROUGH_A_LINK}`);
    assert.deepEqual(resumedOn(h, 'second'), []);
    assert.match(await settledText(h, 'second'), new RegExp(`Could not load the transcript: ${THROUGH_A_LINK}`));
  });
});

/** Records the API and path argument of every stat, lstat, realpath, open and read call, through the builtin module seam. */
function fsCallSpy(): Array<{ api: string; path: string }> {
  const calls: Array<{ api: string; path: string }> = [];
  const promises = fs.promises as unknown as Record<string, (...args: unknown[]) => unknown>;
  const sync = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  const targets: Array<[Record<string, (...args: unknown[]) => unknown>, string[]]> = [
    [promises, ['stat', 'lstat', 'realpath', 'open', 'readFile', 'access']],
    [sync, ['statSync', 'lstatSync', 'realpathSync', 'openSync', 'readFileSync', 'accessSync', 'existsSync']],
  ];
  const restores: Array<() => void> = [];
  for (const [target, names] of targets) {
    for (const name of names) {
      const original = target[name]!;
      target[name] = function (this: unknown, ...args: unknown[]) {
        if (typeof args[0] === 'string') calls.push({ api: name, path: args[0] });
        return original.apply(this, args);
      };
      restores.push(() => {
        target[name] = original;
      });
    }
  }
  syncBuiltinESMExports();
  restoreFs.push(() => {
    for (const restore of restores) restore();
    syncBuiltinESMExports();
  });
  return calls;
}

describe('a restored session file below the session directory that links outside it', () => {
  it('is refused, and no check of any run names the outside target in a file system call', async () => {
    const h = harness();
    const outsideDir = join(h.root, 'outside');
    fs.mkdirSync(outsideDir);
    const outside = join(outsideDir, 'target.jsonl');
    writeFileSync(outside, SESSION_CONTENT);
    const link = join(h.sessionDir, 'alias.jsonl');
    symlinkSync(outside, link);
    h.registry.restore([record('first1', h.owned), record('second', link)]);

    const calls = fsCallSpy();
    assert.equal(await resumeOutcome(h, 'first1'), undefined, 'the owner resumes');
    const refused = (await resumeOutcome(h, 'second')) ?? '';
    assert.ok(refused.startsWith('agent second did not resume: cannot resume the session: '), refused);
    assert.equal(refused.includes(h.root), false, 'the reason names no path');
    assert.match(await settledText(h, 'second'), /Could not load the transcript: /);
    assert.deepEqual(
      calls.filter(({ path }) => path.startsWith(outsideDir)),
      [],
      'no file system call names the outside target',
    );
    assert.deepEqual(resumedOn(h, 'second'), []);
  });
});

describe('a restored session file reached through a linked directory inside the session directory', () => {
  it('is refused as a symbolic link, for a resume and for the viewer', async () => {
    const h = harness();
    const realSub = join(h.sessionDir, 'real-sub');
    fs.mkdirSync(realSub, { mode: 0o700 });
    writeFileSync(join(realSub, 'child.jsonl'), SESSION_CONTENT);
    symlinkSync(realSub, join(h.sessionDir, 'linked'), 'dir');
    h.registry.restore([record('second', join(h.sessionDir, 'linked', 'child.jsonl'))]);

    assert.equal(await resumeOutcome(h, 'second'), `agent second did not resume: cannot resume the session: ${THROUGH_A_LINK}`);
    assert.deepEqual(resumedOn(h, 'second'), []);
    assert.match(await settledText(h, 'second'), new RegExp(`Could not load the transcript: ${THROUGH_A_LINK}`));
  });
});
