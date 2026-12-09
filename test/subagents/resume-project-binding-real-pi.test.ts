import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { type CraftedPaths, craftedSessions, flagValues, runRecord, textOf } from './fixtures/crafted-session.ts';
import { PI_CLI } from './fixtures/real-pi.ts';

// The parent is this extension under a fake pi whose project has a saved trust decision; the resumed child is the
// installed pi, started with the argv the extension builds. Each project holds an inert project extension that only
// writes a marker file when pi loads it, so a marker shows which project's trust-gated resources the child loaded.
// The model is a scripted OpenAI-compatible endpoint on loopback that always answers "done".

const MODEL_ID = 'scripted';
const PROVIDER = 'fieldkit-resume';

let server: Server;
let baseUrl: string;

function handle(req: IncomingMessage, res: ServerResponse): void {
  req.resume();
  req.on('end', () => {
    if (!req.url?.endsWith('/chat/completions')) {
      res.writeHead(400).end();
      return;
    }
    const chunk = (fields: object) =>
      `data: ${JSON.stringify({ id: 'e2e', object: 'chat.completion.chunk', created: 0, model: MODEL_ID, ...fields })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: null }] }));
    res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
    res.write(chunk({ usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, choices: [] }));
    res.end('data: [DONE]\n\n');
  });
}

const sessions = craftedSessions();
const homes: string[] = [];

before(async () => {
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await sessions.cleanup();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

/** The variables naming the marker files the parent project's and the other project's extensions write. */
const PARENT_MARKER_VAR = 'FIELDKIT_TEST_PARENT_MARKER';
const OTHER_MARKER_VAR = 'FIELDKIT_TEST_OTHER_MARKER';

interface Isolated {
  env: Record<string, string | undefined>;
  parentMarker: string;
  otherMarker: string;
}

/**
 * An isolated home and agent directory whose `models.json` names the scripted endpoint, and an environment that names
 * the marker files, in that home, the marker extensions write.
 */
function isolatedEnvironment(): Isolated {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'fieldkit-resume-home-')));
  homes.push(home);
  const agentDir = join(home, '.pi', 'agent');
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, 'models.json'),
    JSON.stringify({
      providers: {
        [PROVIDER]: {
          baseUrl: `${baseUrl}/v1`,
          api: 'openai-completions',
          apiKey: 'no-key',
          models: [{ id: MODEL_ID, reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096 }],
        },
      },
    }),
  );
  const parentMarker = join(home, 'parent-loaded');
  const otherMarker = join(home, 'other-loaded');
  return {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: '1',
      PI_SKIP_VERSION_CHECK: '1',
      [PARENT_MARKER_VAR]: parentMarker,
      [OTHER_MARKER_VAR]: otherMarker,
    },
    parentMarker,
    otherMarker,
  };
}

// Constant sources: the marker path reaches the extension through the child's environment, never through generated code.
const PARENT_MARKER_EXTENSION = [
  "import { writeFileSync } from 'node:fs';",
  "export default function () { writeFileSync(process.env.FIELDKIT_TEST_PARENT_MARKER, 'loaded'); }",
  '',
].join('\n');
const OTHER_MARKER_EXTENSION = [
  "import { writeFileSync } from 'node:fs';",
  "export default function () { writeFileSync(process.env.FIELDKIT_TEST_OTHER_MARKER, 'loaded'); }",
  '',
].join('\n');

/** Gives `project` the inert project extension `source`, which writes its marker when pi loads it. */
function withMarkerExtension(project: string, source: string): void {
  const dir = join(project, '.pi', 'extensions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'load-marker.ts'), source);
}

/**
 * A parent session, trusted by a saved decision, with a completed run `abc123` whose session file header names the
 * directory `headerCwd` picks; both the parent project and another project carry a marker extension.
 */
async function resumableRun(headerCwd: (paths: CraftedPaths & { other: string }) => string) {
  const isolated = isolatedEnvironment();
  const h = await sessions.sessionWith(
    (paths) => {
      const other = join(paths.root, 'other-project');
      mkdirSync(other);
      withMarkerExtension(paths.cwd, PARENT_MARKER_EXTENSION);
      withMarkerExtension(other, OTHER_MARKER_EXTENSION);
      mkdirSync(paths.sessionDir, { recursive: true, mode: 0o700 });
      const file = join(paths.sessionDir, 'child.jsonl');
      const header = {
        type: 'session',
        version: 3,
        id: '0198c0de-0000-7000-8000-000000000001',
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd: headerCwd({ ...paths, other }),
      };
      writeFileSync(file, `${JSON.stringify(header)}\n`);
      return [runRecord('abc123', file, { model: `${PROVIDER}/${MODEL_ID}` })];
    },
    {
      model: { provider: PROVIDER, id: MODEL_ID },
      deps: {
        env: isolated.env,
        piExecutable: { command: process.execPath, args: [PI_CLI] },
        projectTrustFacts: () => ({ savedDecision: true, approveFlag: false }),
      },
    },
  );
  return { ...h, parentMarker: isolated.parentMarker, otherMarker: isolated.otherMarker };
}

describe('resuming a child session with a real pi child', { timeout: 120_000 }, () => {
  it('resumed child cannot transfer approval to a different project', async () => {
    const h = await resumableRun(({ other }) => other);
    const resumed = await h.call('SendMessage', { to: 'abc123', message: 'continue' });
    assert.equal(existsSync(h.otherMarker), false, "the other project's extension was not loaded");
    assert.deepEqual(h.spawns, [], 'no child is spawned for the resume');
    assert.equal(resumed.isError, true, textOf(resumed));
    assert.match(textOf(resumed), /cannot resume the session: /);
  });

  it('resumed child keeps its approval in the parent project', async () => {
    const h = await resumableRun(({ cwd }) => cwd);
    const resumed = await h.call('SendMessage', { to: 'abc123', message: 'continue' });
    assert.notEqual(resumed.isError, true, textOf(resumed));
    assert.equal(h.spawns.length, 1);
    assert.ok(h.spawns[0]!.includes('--approve'), `the child is approved: ${h.spawns[0]!.join(' ')}`);
    assert.deepEqual(flagValues(h.spawns[0]!, '--session'), [join(h.sessionDir, 'child.jsonl')]);
    assert.equal(existsSync(h.parentMarker), true, "the parent project's extension was loaded");
    assert.equal(existsSync(h.otherMarker), false, "the other project's extension was not loaded");
  });
});
