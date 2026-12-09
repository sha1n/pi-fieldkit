import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { defaultInputs, FakeSession, flush, mountFooter, usage } from './footer-harness.ts';

const KIB = 1024;

/** The branch line 1 shows after its branch marker, or undefined when it shows none. */
const shownBranch = (lines: string[]) => /\u2387 ([^\s\u001b]+)/.exec(lines[0] ?? '')?.[1];

function session(): FakeSession {
  const s = new FakeSession();
  s.user();
  s.assistant(usage(1000, 200, 0, 0, 0.01));
  return s;
}

/** Mounts the footer with a pi data provider whose getGitBranch() reports `piBranch` and counts its calls. */
async function mounted(piBranch: string | null) {
  const footer = mountFooter(session(), { ...defaultInputs(), gitBranch: 'main' });
  const piReads = { count: 0 };
  footer.data.getGitBranch = () => {
    piReads.count++;
    return piBranch;
  };
  await footer.start();
  await flush();
  return { footer, piReads };
}

describe('footer branch display: read from HEAD by the package, not through pi', () => {
  it("shows the branch HEAD names, not the one pi's getGitBranch() reports", async () => {
    const { footer, piReads } = await mounted('from-pi');
    assert.equal(shownBranch(footer.render()), 'main');
    assert.equal(piReads.count, 0, "the footer called pi's uncapped getGitBranch()");
  });

  it('re-reads HEAD itself on a branch-change notice', async () => {
    const { footer, piReads } = await mounted('from-pi');
    writeFileSync(join(footer.session.cwd, '.git', 'HEAD'), 'ref: refs/heads/next\n');
    footer.headChanged();
    assert.equal(shownBranch(footer.render()), 'next');
    assert.equal(piReads.count, 0, "the footer called pi's uncapped getGitBranch()");
  });

  it('shows no branch when HEAD is over the cap', async () => {
    const { footer } = await mounted('main');
    const ref = 'ref: refs/heads/huge\n';
    writeFileSync(join(footer.session.cwd, '.git', 'HEAD'), ref + ' '.repeat(4 * KIB + 1 - ref.length));
    footer.headChanged();
    assert.equal(shownBranch(footer.render()), undefined);
  });

  it('shows no branch outside a repository', async () => {
    const { footer } = await mounted('from-pi');
    rmSync(join(footer.session.cwd, '.git'), { recursive: true, force: true });
    footer.headChanged();
    assert.equal(shownBranch(footer.render()), undefined);
  });
});
