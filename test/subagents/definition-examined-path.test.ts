import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';
import { discoverDefinitions } from '../../extensions/subagents/definitions.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'definition-examined-path-')));
after(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;

const agentFile = (name: string) => `---\nname: ${name}\ndescription: A test agent.\n---\n\nYou are a test agent.\n`;

/** Records every path opened through node:fs/promises `open`, which the definition reader imports by name. */
function recordOpens(t: TestContext): string[] {
  const opened: string[] = [];
  const original = fsPromises.open;
  t.mock.method(fsPromises, 'open', (path: Parameters<typeof original>[0], ...rest: unknown[]) => {
    opened.push(String(path));
    return (original as (...args: unknown[]) => unknown)(path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return opened;
}

describe('definition files are opened at the examined path', () => {
  it('reads a project definition through the resolved .pi/agents directory when that directory is an in-project link', async (t) => {
    const base = join(root, String(counter++));
    const project = join(base, 'project');
    const realAgents = join(project, 'agent-definitions');
    mkdirSync(realAgents, { recursive: true });
    mkdirSync(join(project, '.pi'));
    writeFileSync(join(realAgents, 'linked.md'), agentFile('linked'));
    symlinkSync(realAgents, join(project, '.pi', 'agents'));

    const opened = recordOpens(t);
    const { definitions, warnings } = await discoverDefinitions({
      projectRoot: project,
      projectAgentsDir: join(project, '.pi', 'agents'),
      userAgentsDir: '',
      projectTrusted: true,
    });

    assert.deepEqual(warnings, []);
    assert.ok(
      definitions.some((d) => d.name === 'linked' && d.source === 'project'),
      'the project definition loads',
    );
    const definitionOpens = opened.filter((path) => path.endsWith('linked.md'));
    assert.deepEqual(definitionOpens, [join(realAgents, 'linked.md')], 'the open targets the resolved path, not the link');
  });

  it('still loads a user definition that is a symbolic link to a regular file', async () => {
    const base = join(root, String(counter++));
    const userAgentsDir = join(base, 'home', '.pi', 'agent', 'agents');
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(userAgentsDir, { recursive: true });
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'target.md'), agentFile('user-linked'));
    symlinkSync(join(elsewhere, 'target.md'), join(userAgentsDir, 'user-linked.md'));

    const { definitions, warnings } = await discoverDefinitions({
      projectRoot: join(base, 'project'),
      projectAgentsDir: join(base, 'project', '.pi', 'agents'),
      userAgentsDir,
      projectTrusted: false,
    });

    assert.deepEqual(warnings, []);
    assert.ok(
      definitions.some((d) => d.name === 'user-linked' && d.source === 'user'),
      'the linked user definition loads',
    );
  });
});
