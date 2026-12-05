import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { type DefinitionSource, type DiscoveryOptions, discoverDefinitions } from '../../extensions/subagents/definitions.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'definition-name-length-')));
after(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;

const LONGEST_NAME = 'a'.repeat(64);
const TOO_LONG_NAME = 'a'.repeat(65);

/** Discovery options whose `source` directory (a trusted project, or the user's) holds `agent.md` named `name`. */
function layoutWith(source: Exclude<DefinitionSource, 'built-in'>, name: string): { options: DiscoveryOptions; file: string } {
  const base = join(root, String(counter++));
  const projectAgentsDir = join(base, 'project', '.pi', 'agents');
  const userAgentsDir = join(base, 'home', '.pi', 'agent', 'agents');
  const dir = source === 'project' ? projectAgentsDir : userAgentsDir;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'agent.md');
  writeFileSync(file, `---\nname: ${name}\ndescription: Name length\n---\n\nYou are a test agent.\n`);
  return { options: { projectRoot: join(base, 'project'), projectAgentsDir, userAgentsDir, projectTrusted: true }, file };
}

for (const source of ['user', 'project'] as const) {
  describe(`the name of a ${source} agent definition`, () => {
    it('may be 64 characters long', async () => {
      const { options } = layoutWith(source, LONGEST_NAME);
      const { definitions, warnings } = await discoverDefinitions(options);
      assert.deepEqual(warnings, []);
      const definition = definitions.find((d) => d.name === LONGEST_NAME);
      assert.ok(definition, 'the definition is registered');
      assert.equal(definition.source, source);
    });

    it('makes the definition invalid at 65 characters', async () => {
      const { options, file } = layoutWith(source, TOO_LONG_NAME);
      const { definitions, warnings } = await discoverDefinitions(options);
      assert.equal(
        definitions.some((d) => d.name === TOO_LONG_NAME),
        false,
        'the definition is not registered',
      );
      assert.equal(warnings.length, 1, JSON.stringify(warnings));
      assert.equal(warnings[0]!.file, file);
      assert.ok(warnings[0]!.reason.length > 0);
    });
  });
}
