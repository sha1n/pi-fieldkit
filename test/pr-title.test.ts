import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkPrTitle } from '../scripts/pr-title.ts';

const TYPES = ['feat', 'fix', 'docs', 'test', 'refactor', 'perf', 'ci', 'build', 'chore', 'revert'];

const assertRejected = (title: string) => {
  const problem = checkPrTitle(title);
  assert.equal(typeof problem, 'string', `expected ${JSON.stringify(title)} to be rejected`);
  assert.notEqual(problem, '');
};

describe('checkPrTitle', () => {
  describe('accepts', () => {
    for (const title of [
      'feat(collapse-tool-output)!: replace styles with minimal and off',
      'chore(deps): bump pi-coding-agent and pi-tui to 1.8.0, minimatch and cross-spawn',
      'fix(footer,pr-status): strip terminal control characters from status text',
      'ci: pin actions to commit SHAs and drop persisted checkout credentials',
      'chore: add the MIT license and a security policy',
    ]) {
      it(`the repository title "${title}"`, () => {
        assert.equal(checkPrTitle(title), undefined);
      });
    }

    for (const type of TYPES) {
      it(`the type ${type}`, () => {
        assert.equal(checkPrTitle(`${type}: change something`), undefined);
      });
    }

    it('a breaking marker without a scope', () => {
      assert.equal(checkPrTitle('feat!: drop the old setting'), undefined);
    });

    it('a scope of digits and hyphens', () => {
      assert.equal(checkPrTitle('fix(web-search-2): retry once'), undefined);
    });

    it('a summary that contains colons, periods and parentheses', () => {
      assert.equal(checkPrTitle('docs: explain v1.2 (footer): what changed'), undefined);
    });
  });

  describe('rejects', () => {
    for (const title of [
      'Bump typescript from 7.0.1 to 7.0.2',
      'feat:missing space',
      'feat(): empty scope',
      'feat(Scope): uppercase scope',
      'wip: something',
      'fix: ends with a period.',
      'fix: ',
      '',
    ]) {
      it(`the title "${title}"`, () => {
        assertRejected(title);
      });
    }

    it('an uppercase type', () => {
      assertRejected('Feat: add a thing');
      assertRejected('FIX: repair a thing');
    });

    it('a type that only starts with an allowed type', () => {
      assertRejected('feature: add a thing');
    });

    it('a scope with a space after the comma', () => {
      assertRejected('fix(footer, pr-status): strip control characters');
    });

    it('a scope with an empty name between or after commas', () => {
      assertRejected('fix(footer,): strip control characters');
      assertRejected('fix(,footer): strip control characters');
      assertRejected('fix(footer,,pr-status): strip control characters');
    });

    it('a scope with characters outside lowercase letters, digits and hyphens', () => {
      assertRejected('fix(pr_status): strip control characters');
      assertRejected('fix(lib/format): strip control characters');
    });

    it('a breaking marker before the scope', () => {
      assertRejected('feat!(footer): drop the old setting');
    });

    it('a space before the colon', () => {
      assertRejected('feat : add a thing');
    });

    it('a summary that starts with whitespace', () => {
      assertRejected('fix:  two spaces');
      assertRejected('fix: \tafter a tab');
    });

    it('a separator other than a colon and one space', () => {
      assertRejected('fix:\tadd a thing');
      assertRejected('fix - add a thing');
    });

    it('a title with no summary', () => {
      assertRejected('fix:');
      assertRejected('fix(footer)');
    });

    it('leading or trailing whitespace on the whole title', () => {
      assertRejected(' fix: add a thing');
      assertRejected('fix: add a thing ');
      assertRejected('fix: add a thing\n');
    });
  });

  it('lists every allowed type when the type is unknown', () => {
    for (const title of ['wip: something', 'Feat: add a thing']) {
      const problem = checkPrTitle(title);
      assert.ok(problem, `expected ${JSON.stringify(title)} to be rejected`);
      for (const type of TYPES) assert.match(problem, new RegExp(`\\b${type}\\b`));
    }
  });
});
