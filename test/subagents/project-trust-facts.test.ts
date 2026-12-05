import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import * as piPackage from '@earendil-works/pi-coding-agent';
import { gatherProjectTrustFacts } from '../../extensions/subagents/project-trust.ts';

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** An empty agent directory and an empty project directory under one temporary root. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'project-trust-facts-'));
  tempDirs.push(root);
  const agentDir = join(root, 'agent-home');
  const cwd = join(root, 'workspace', 'project');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return {
    agentDir,
    cwd,
    parent: join(root, 'workspace'),
    store: new piPackage.ProjectTrustStore(agentDir),
    facts: (argv: string[] = []) => gatherProjectTrustFacts({ agentDir, cwd, argv }),
  };
}

function writeProjectFile(cwd: string, ...path: string[]): void {
  const file = join(cwd, ...path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '{}');
}

describe('the trust facts gathered from pi', () => {
  it('uses the trust exports of the pi package', () => {
    assert.equal(typeof piPackage.ProjectTrustStore, 'function');
    assert.equal(typeof piPackage.parseArgs, 'function');
  });

  it('reports no decision for a project without a saved decision or a flag', () => {
    const s = setup();
    assert.deepEqual(s.facts(), { savedDecision: undefined, approveFlag: false });
  });

  it('reports no decision for a project that only has trust-gated resources', () => {
    const s = setup();
    writeProjectFile(s.cwd, '.pi', 'settings.json');
    assert.deepEqual(s.facts(), { savedDecision: undefined, approveFlag: false });
  });

  describe('the saved decision', () => {
    it("is true when pi's trust store trusts the project", () => {
      const s = setup();
      s.store.set(s.cwd, true);
      assert.equal(s.facts().savedDecision, true);
    });

    it("is false when pi's trust store refuses the project", () => {
      const s = setup();
      s.store.set(s.cwd, false);
      assert.equal(s.facts().savedDecision, false);
    });

    it('is undefined when nothing is saved for the project', () => {
      const s = setup();
      s.store.set(join(s.parent, 'another-project'), true);
      assert.equal(s.facts().savedDecision, undefined);
    });

    it('is the decision saved for a parent directory', () => {
      const s = setup();
      s.store.set(s.parent, true);
      assert.equal(s.facts().savedDecision, true);
    });

    it("is the project's own decision over a parent directory's", () => {
      const s = setup();
      s.store.set(s.parent, true);
      s.store.set(s.cwd, false);
      assert.equal(s.facts().savedDecision, false);
    });

    it('is not read from another agent directory', () => {
      const s = setup();
      const other = setup();
      new piPackage.ProjectTrustStore(other.agentDir).set(s.cwd, true);
      assert.equal(s.facts().savedDecision, undefined);
    });

    it('fails the gathering when the trust store is unreadable', () => {
      const s = setup();
      writeFileSync(join(s.agentDir, 'trust.json'), 'not json');
      assert.throws(() => s.facts(), /trust store/);
    });
  });

  describe('the approve flag', () => {
    it('is set when the command line has --approve', () => {
      assert.equal(setup().facts(['--model', 'a/b', '--approve']).approveFlag, true);
    });

    it('is not set without --approve', () => {
      assert.equal(setup().facts(['--model', 'a/b']).approveFlag, false);
    });

    it('is not set by --no-approve', () => {
      assert.equal(setup().facts(['--no-approve']).approveFlag, false);
    });

    it('is not set by an argument that only has --approve as its value', () => {
      assert.equal(setup().facts(['--model', '--approve']).approveFlag, false);
    });
  });
});
