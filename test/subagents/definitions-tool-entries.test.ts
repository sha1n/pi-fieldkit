import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { discoverDefinitions, type DiscoveryResult } from '../../extensions/subagents/definitions.ts';

let root: string;
let counter = 0;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'subagents-definitions-tool-entries-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

async function discover(frontmatter: string[]): Promise<DiscoveryResult> {
  const base = join(root, String(counter++));
  const userAgentsDir = join(base, 'user');
  mkdirSync(userAgentsDir, { recursive: true });
  writeFileSync(
    join(userAgentsDir, 'agent.md'),
    `---\nname: tester\ndescription: Test agent.\n${frontmatter.join('\n')}\n---\n\nYou are a test agent.\n`,
  );
  return discoverDefinitions({ projectRoot: base, projectAgentsDir: join(base, 'project'), userAgentsDir, projectTrusted: true });
}

/**
 * pi's `--tools` splits on commas and treats `+name`/`-name` entries as modifiers of the default
 * tools, so such entries must never reach the child invocation. Whether the fix drops the entry or
 * rejects the file, the file must be reported and the entry must not survive.
 */
function assertToolEntryRefused(result: DiscoveryResult, entry: string): void {
  const warnings = result.warnings.filter((w) => w.file.endsWith('agent.md'));
  assert.ok(warnings.length > 0, `no warning for tools entry ${JSON.stringify(entry)}`);
  assert.ok(
    warnings.some((w) => w.reason.includes('"tools"') && w.reason.includes(entry)),
    `warning does not name "tools" and ${JSON.stringify(entry)}: ${JSON.stringify(warnings)}`,
  );
  const definition = result.definitions.find((d) => d.name === 'tester');
  assert.ok(!definition?.tools?.includes(entry), `invalid entry kept: ${JSON.stringify(definition?.tools)}`);
}

describe('tool entry validation', () => {
  it('refuses a +name modifier, which pi applies to its default tools instead of allowlisting', async () => {
    assertToolEntryRefused(await discover(['tools: +bash']), '+bash');
  });

  it('refuses a -name modifier mixed with plain names, which pi rejects at startup', async () => {
    assertToolEntryRefused(await discover(['tools: read, -bash']), '-bash');
  });

  it('refuses a -name modifier in a block list', async () => {
    assertToolEntryRefused(await discover(['tools:', '  - read', '  - "-bash"']), '-bash');
  });

  it('refuses a comma-containing entry, which pi splits past the excluded-tools filter', async () => {
    assertToolEntryRefused(await discover(['tools:', '  - read,Agent']), 'read,Agent');
  });

  it('refuses an entry containing whitespace', async () => {
    assertToolEntryRefused(await discover(['tools: [read bash]']), 'read bash');
  });

  it('refuses an empty entry', async () => {
    const result = await discover(['tools: [read, ""]']);
    const warnings = result.warnings.filter((w) => w.file.endsWith('agent.md') && w.reason.includes('"tools"'));
    assert.ok(warnings.length > 0, 'no warning for empty tools entry');
    const definition = result.definitions.find((d) => d.name === 'tester');
    assert.ok(!definition?.tools?.includes(''), `empty entry kept: ${JSON.stringify(definition?.tools)}`);
  });

  it('rejects the file for an invalid disallowedTools entry, since dropping a deny entry widens the tool set', async () => {
    const result = await discover(['disallowedTools:', '  - bash,write']);
    assert.equal(
      result.definitions.find((d) => d.name === 'tester'),
      undefined,
      'definition loaded',
    );
    assert.ok(
      result.warnings.some((w) => w.file.endsWith('agent.md') && w.reason.includes('"disallowedTools"')),
      `no disallowedTools warning: ${JSON.stringify(result.warnings)}`,
    );
  });

  it('still accepts plain names and patterns', async () => {
    const result = await discover(['tools: read, grep, mcp__*']);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.definitions.find((d) => d.name === 'tester')?.tools, ['read', 'grep', 'mcp__*']);
  });
});
