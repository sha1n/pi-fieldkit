import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { linksAllowed, prColor, prLabel, prLinkTarget, type Check, type Pr } from '../extensions/pr-status/status.ts';

const passed: Check = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' };

function pr(overrides: Partial<Pr> = {}): Pr {
  return {
    number: 1234,
    url: 'https://github.com/o/r/pull/1234',
    state: 'OPEN',
    isDraft: false,
    reviewDecision: 'APPROVED',
    mergeable: 'MERGEABLE',
    statusCheckRollup: [passed],
    ...overrides,
  };
}

describe('prColor', () => {
  it('is grey for a draft', () => {
    assert.equal(prColor(pr({ isDraft: true })), 'dim');
  });

  it("is GitHub's merged purple for a merged PR", () => {
    assert.equal(prColor(pr({ state: 'MERGED' })), 'merged');
  });

  it('is red for a closed PR', () => {
    assert.equal(prColor(pr({ state: 'CLOSED' })), 'error');
  });

  it('ignores the draft flag once a PR is merged or closed', () => {
    assert.equal(prColor(pr({ state: 'MERGED', isDraft: true })), 'merged');
    assert.equal(prColor(pr({ state: 'CLOSED', isDraft: true })), 'error');
  });

  it('is green when open, approved and all checks passed', () => {
    assert.equal(prColor(pr()), 'success');
  });

  it('is green when no review is required and there are no checks', () => {
    assert.equal(prColor(pr({ reviewDecision: '', statusCheckRollup: [] })), 'success');
  });

  // gh emits `"statusCheckRollup": null` when the PR has no commits (api/export_pr.go).
  it('treats a null check rollup as no checks', () => {
    assert.equal(prColor(pr({ statusCheckRollup: null })), 'success');
  });

  it('is green when checks are skipped or neutral', () => {
    const checks: Check[] = [
      { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SKIPPED' },
      { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'NEUTRAL' },
      { __typename: 'StatusContext', state: 'SUCCESS' },
    ];
    assert.equal(prColor(pr({ statusCheckRollup: checks })), 'success');
  });

  it('is yellow when a check run is in progress', () => {
    const running: Check = { __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: '' };
    assert.equal(prColor(pr({ statusCheckRollup: [passed, running] })), 'warning');
  });

  it('is yellow when a commit status is pending', () => {
    assert.equal(prColor(pr({ statusCheckRollup: [{ __typename: 'StatusContext', state: 'PENDING' }] })), 'warning');
  });

  it('is yellow when a review is required', () => {
    assert.equal(prColor(pr({ reviewDecision: 'REVIEW_REQUIRED' })), 'warning');
  });

  it('is red when a check run failed', () => {
    const failed: Check = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' };
    assert.equal(prColor(pr({ statusCheckRollup: [passed, failed] })), 'error');
  });

  it('is red when a commit status errored', () => {
    assert.equal(prColor(pr({ statusCheckRollup: [{ __typename: 'StatusContext', state: 'ERROR' }] })), 'error');
  });

  it('is red when changes are requested', () => {
    assert.equal(prColor(pr({ reviewDecision: 'CHANGES_REQUESTED' })), 'error');
  });

  it('is red when there is a merge conflict', () => {
    assert.equal(prColor(pr({ mergeable: 'CONFLICTING' })), 'error');
  });

  describe('with superseded check runs', () => {
    // gh lists every run of a check on the head commit, including runs superseded by a re-run.
    function run(name: string, startedAt: string, status: string, conclusion: string) {
      return { __typename: 'CheckRun', name, workflowName: 'CI', status, conclusion, startedAt };
    }
    const codecov = {
      __typename: 'CheckRun',
      name: 'codecov/patch',
      workflowName: '',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      startedAt: '2026-11-27T13:28:03Z',
    };

    it('is green when a cancelled run was superseded by a successful re-run', () => {
      const cancelled = run('Lint', '2026-11-27T13:01:35Z', 'COMPLETED', 'CANCELLED');
      const succeeded = run('Lint', '2026-11-27T13:16:16Z', 'COMPLETED', 'SUCCESS');
      assert.equal(prColor(pr({ statusCheckRollup: [cancelled, succeeded, codecov] })), 'success');
      assert.equal(prColor(pr({ statusCheckRollup: [succeeded, codecov, cancelled] })), 'success');
    });

    it('is red when the latest run was cancelled after an earlier success', () => {
      const succeeded = run('Lint', '2026-11-27T13:01:35Z', 'COMPLETED', 'SUCCESS');
      const cancelled = run('Lint', '2026-11-27T13:16:16Z', 'COMPLETED', 'CANCELLED');
      assert.equal(prColor(pr({ statusCheckRollup: [succeeded, cancelled, codecov] })), 'error');
      assert.equal(prColor(pr({ statusCheckRollup: [cancelled, codecov, succeeded] })), 'error');
    });

    it('is red when the latest run failed after an earlier success', () => {
      const succeeded = run('Lint', '2026-11-27T13:01:35Z', 'COMPLETED', 'SUCCESS');
      const failed = run('Lint', '2026-11-27T13:16:16Z', 'COMPLETED', 'FAILURE');
      assert.equal(prColor(pr({ statusCheckRollup: [succeeded, failed, codecov] })), 'error');
      assert.equal(prColor(pr({ statusCheckRollup: [failed, codecov, succeeded] })), 'error');
    });

    it('is yellow when a re-run is in progress after an earlier failure', () => {
      const failed = run('Lint', '2026-11-27T13:01:35Z', 'COMPLETED', 'FAILURE');
      const running = run('Lint', '2026-11-27T13:16:16Z', 'IN_PROGRESS', '');
      assert.equal(prColor(pr({ statusCheckRollup: [failed, running, codecov] })), 'warning');
      assert.equal(prColor(pr({ statusCheckRollup: [running, codecov, failed] })), 'warning');
    });

    it('keeps same-named checks from different workflows apart', () => {
      const ciFailed = { ...run('build', '2026-11-27T13:01:35Z', 'COMPLETED', 'FAILURE'), workflowName: 'CI' };
      const releaseSucceeded = { ...run('build', '2026-11-27T13:16:16Z', 'COMPLETED', 'SUCCESS'), workflowName: 'Release' };
      assert.equal(prColor(pr({ statusCheckRollup: [ciFailed, releaseSucceeded] })), 'error');
      assert.equal(prColor(pr({ statusCheckRollup: [releaseSucceeded, ciFailed] })), 'error');
    });

    // A non-Actions app reports no workflow; its runs are matched by name alone.
    it('matches re-runs by name when the workflow name is empty', () => {
      const cancelled = { ...run('app/check', '2026-11-27T13:01:35Z', 'COMPLETED', 'CANCELLED'), workflowName: '' };
      const succeeded = { ...run('app/check', '2026-11-27T13:16:16Z', 'COMPLETED', 'SUCCESS'), workflowName: '' };
      assert.equal(prColor(pr({ statusCheckRollup: [cancelled, succeeded] })), 'success');
      assert.equal(prColor(pr({ statusCheckRollup: [succeeded, cancelled] })), 'success');
    });

    // gh reports the zero time for a run that is queued but not started.
    it('is yellow when a queued re-run with the zero start time follows a failure', () => {
      const failed = run('Lint', '2026-11-27T13:01:35Z', 'COMPLETED', 'FAILURE');
      const queued = run('Lint', '0001-01-01T00:00:00Z', 'QUEUED', '');
      assert.equal(prColor(pr({ statusCheckRollup: [failed, queued] })), 'warning');
      assert.equal(prColor(pr({ statusCheckRollup: [queued, failed] })), 'warning');
    });

    it('treats a run without a start time as the newest', () => {
      const dated = run('Lint', '2026-11-27T13:01:35Z', 'COMPLETED', 'FAILURE');
      const { startedAt: _, ...undated } = run('Lint', '2026-11-27T13:16:16Z', 'COMPLETED', 'SUCCESS');
      assert.equal(prColor(pr({ statusCheckRollup: [dated, undated] })), 'success');
      assert.equal(prColor(pr({ statusCheckRollup: [undated, dated] })), 'success');
    });

    it('is red when runs of a check started at the same time and one failed', () => {
      const failed = run('Lint', '2026-11-27T13:01:35Z', 'COMPLETED', 'FAILURE');
      const succeeded = run('Lint', '2026-11-27T13:01:35Z', 'COMPLETED', 'SUCCESS');
      assert.equal(prColor(pr({ statusCheckRollup: [failed, succeeded] })), 'error');
      assert.equal(prColor(pr({ statusCheckRollup: [succeeded, failed] })), 'error');
    });

    // A commit status has no start time, so duplicates of a context fall back to the most severe state.
    it('is red when a commit status context reports both success and failure', () => {
      const succeeded = { __typename: 'StatusContext', context: 'ci/legacy', state: 'SUCCESS' };
      const failed = { __typename: 'StatusContext', context: 'ci/legacy', state: 'FAILURE' };
      assert.equal(prColor(pr({ statusCheckRollup: [succeeded, failed] })), 'error');
      assert.equal(prColor(pr({ statusCheckRollup: [failed, succeeded] })), 'error');
    });
  });

  it('prefers red over yellow', () => {
    const failed: Check = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'TIMED_OUT' };
    assert.equal(prColor(pr({ reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: [failed] })), 'error');
  });
});

describe('prLinkTarget', () => {
  it('accepts an https URL', () => {
    assert.equal(prLinkTarget('https://github.com/o/r/pull/1234'), 'https://github.com/o/r/pull/1234');
  });

  it('rejects an http URL', () => {
    assert.equal(prLinkTarget('http://github.com/o/r/pull/1234'), undefined);
  });

  it('rejects a javascript: URL', () => {
    assert.equal(prLinkTarget('javascript:alert(1)'), undefined);
  });

  it('rejects a URL containing control characters', () => {
    assert.equal(prLinkTarget('https://github.com/o/r/pull/1\x1b]8;;\x07'), undefined);
    assert.equal(prLinkTarget('https://github.com/\x9bo'), undefined);
    assert.equal(prLinkTarget('https://github.com/o\x7f'), undefined);
  });

  it('rejects an unparseable URL', () => {
    assert.equal(prLinkTarget('not a url'), undefined);
  });

  it('rejects a non-string', () => {
    assert.equal(prLinkTarget(undefined), undefined);
    assert.equal(prLinkTarget(42), undefined);
    assert.equal(prLinkTarget({ href: 'https://github.com' }), undefined);
  });
});

describe('linksAllowed', () => {
  const tty = true;

  it('allows links in a terminal pi cannot identify, such as one reached over SSH', () => {
    assert.equal(linksAllowed({ TERM: 'xterm-256color' }, tty), true);
  });

  it('allows links inside tmux', () => {
    assert.equal(linksAllowed({ TERM: 'tmux-256color', TMUX: '/tmp/tmux-1/default,1,0' }, tty), true);
    assert.equal(linksAllowed({ TERM: 'screen-256color', TMUX: '/tmp/tmux-1/default,1,0' }, tty), true);
  });

  it('honors PI_HYPERLINKS=0', () => {
    assert.equal(linksAllowed({ TERM: 'xterm-256color', PI_HYPERLINKS: '0' }, tty), false);
  });

  it('honors PI_HYPERLINKS=1 over every other signal', () => {
    assert.equal(linksAllowed({ TERM: 'dumb', PI_HYPERLINKS: '1' }, false), true);
  });

  it('disallows links when stdout is not a terminal', () => {
    assert.equal(linksAllowed({ TERM: 'xterm-256color' }, false), false);
  });

  it('disallows links in a dumb or unset TERM', () => {
    assert.equal(linksAllowed({ TERM: 'dumb' }, tty), false);
    assert.equal(linksAllowed({ TERM: '' }, tty), false);
    assert.equal(linksAllowed({}, tty), false);
  });

  it('disallows links in GNU screen outside tmux', () => {
    assert.equal(linksAllowed({ TERM: 'screen-256color' }, tty), false);
  });
});

describe('prLabel', () => {
  it('marks a passing PR with a filled dot', () => {
    assert.deepEqual(prLabel(pr()), { color: 'success', text: '● PR #1234' });
  });

  it('marks a pending PR with a half dot', () => {
    assert.deepEqual(prLabel(pr({ reviewDecision: 'REVIEW_REQUIRED' })), { color: 'warning', text: '◐ PR #1234' });
  });

  it('marks a failing PR with a cross', () => {
    assert.deepEqual(prLabel(pr({ mergeable: 'CONFLICTING' })), { color: 'error', text: '✗ PR #1234' });
  });

  it('marks a draft PR with an empty dot', () => {
    assert.deepEqual(prLabel(pr({ isDraft: true })), { color: 'dim', text: '○ PR #1234' });
  });

  it('marks a merged PR with a diamond', () => {
    assert.deepEqual(prLabel(pr({ state: 'MERGED' })), { color: 'merged', text: '◆ PR #1234' });
  });

  it('marks a closed PR with a slashed circle, distinct from a failing PR', () => {
    assert.deepEqual(prLabel(pr({ state: 'CLOSED' })), { color: 'error', text: '⊘ PR #1234' });
  });

  it('rejects a PR number that is not a positive safe integer', () => {
    for (const number of ['1234', 0, -5, NaN, 1.5, Infinity, 2 ** 53]) {
      assert.equal(prLabel(pr({ number: number as number })), undefined, String(number));
    }
  });

  it('accepts a positive integer PR number', () => {
    assert.deepEqual(prLabel(pr({ number: 1 })), { color: 'success', text: '● PR #1' });
  });
});
