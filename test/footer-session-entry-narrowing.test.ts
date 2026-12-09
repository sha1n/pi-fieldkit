import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultInputs, FakeSession, flush, fromScratch, mountFooter, usage, type Usage } from './footer-harness.ts';

// A session name longer than this, before trimming, is malformed and its session_info entry is skipped.
const MAX_SESSION_NAME_LENGTH = 1024;
const WIDTH = 1400;

const VALID = usage(1000, 2000, 300, 40, 0.5);
const withUsage = (fields: Partial<Record<keyof Usage, unknown>>) => ({ ...VALID, ...fields });
const withCost = (total: unknown) => ({ ...VALID, cost: { ...VALID.cost, total } });

// Object entries a session file can hold, as Pi parses it without validation.
const MALFORMED: { type: string; [k: string]: unknown }[] = [
  { type: 'session_info', name: 5 },
  { type: 'session_info', name: { trim: 'x' } },
  { type: 'session_info', name: ['x'] },
  { type: 'session_info', name: true },
  { type: 'session_info', name: 'n'.repeat(MAX_SESSION_NAME_LENGTH + 1) },
  { type: 'message', message: null },
  { type: 'message', message: 5 },
  { type: 'message', message: { role: 'assistant', usage: 5 } },
  { type: 'message', message: { role: 'assistant', usage: null } },
  { type: 'message', message: { role: 'assistant', usage: withUsage({ cost: undefined }) } },
  { type: 'message', message: { role: 'assistant', usage: withUsage({ cost: null }) } },
  { type: 'message', message: { role: 'assistant', usage: withCost('5') } },
  { type: 'message', message: { role: 'assistant', usage: withCost(-1) } },
  { type: 'message', message: { role: 'assistant', usage: withCost(Number.POSITIVE_INFINITY) } },
  { type: 'message', message: { role: 'assistant', usage: withUsage({ input: '1000' }) } },
  { type: 'message', message: { role: 'assistant', usage: withUsage({ output: Number.NaN }) } },
  { type: 'message', message: { role: 'assistant', usage: withUsage({ cacheRead: -5 }) } },
  { type: 'message', message: { role: 'assistant', usage: withUsage({ cacheWrite: Number.POSITIVE_INFINITY }) } },
  { type: 'message', message: { role: 'toolResult', usage: withUsage({ input: null }) } },
  { type: 'usage', usage: 'x' },
  { type: 'usage', usage: withUsage({ output: undefined }) },
  { type: 'compaction', summary: 's', usage: withCost({ total: 1 }) },
  { type: 'branch_summary', summary: 's', usage: [] },
];
// Values Pi's parser keeps from a session line that is not an object.
const NON_OBJECTS: unknown[] = [null, 5, 'session_info', true, [], [{ type: 'session_info', name: 'array' }]];

/** A session with one name and one assistant usage on its branch. */
function validSession(cwd?: string) {
  const session = new FakeSession(cwd);
  session.sessionInfo('good');
  session.assistant(VALID);
  return session;
}

/** Appends each entry as a root of its own, off the branch, and returns to the branch's leaf. */
function appendOffBranch(session: FakeSession, entries: typeof MALFORMED) {
  const leaf = session.leafId!;
  for (const entry of entries) session.append(entry, null);
  session.branch(leaf);
}

const plain = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ''));

describe('footer session entry narrowing', () => {
  it('mounts and renders a session holding malformed entries as the session without them', async () => {
    const session = validSession();
    appendOffBranch(session, MALFORMED);
    const footer = mountFooter(session);
    await footer.start();
    await flush();
    const expected = await fromScratch(validSession(session.cwd), defaultInputs(), WIDTH);
    assert.deepEqual(plain(footer.render(WIDTH)), plain(expected));
  });

  it('mounts and renders when the session entries include values that are not objects', async () => {
    const session = validSession();
    const footer = mountFooter(session);
    const view = footer.ctx.sessionManager;
    const entries = view.getEntries;
    view.getEntries = () => [...(NON_OBJECTS as ReturnType<typeof entries>), ...entries()];
    await footer.start();
    await flush();
    const expected = await fromScratch(validSession(session.cwd), defaultInputs(), WIDTH);
    assert.deepEqual(plain(footer.render(WIDTH)), plain(expected));
  });

  it('keeps rendering when malformed entries arrive on the branch after the footer mounted', async () => {
    const session = validSession();
    const footer = mountFooter(session);
    await footer.start();
    footer.render(WIDTH);
    await flush();
    for (const entry of MALFORMED) session.append(entry);
    footer.render(WIDTH);
    await flush();
    const lines = footer.render(WIDTH);

    // The same branch length with entries that carry no usage or name.
    const clean = validSession(session.cwd);
    for (let i = 0; i < MALFORMED.length; i++) clean.user();
    assert.deepEqual(plain(lines), plain(await fromScratch(clean, defaultInputs(), WIDTH)));
  });

  it('never renders a non-finite total when finite usages overflow it', async () => {
    const huge = usage(1e308, 1e308, 1e308, 1e308, 1e308);
    const session = validSession();
    session.assistant(huge);
    session.assistant(huge);
    session.usageEntry(huge);
    const footer = mountFooter(session);
    await footer.start();
    await flush();
    const text = plain(footer.render(WIDTH)).join('\n');
    assert.doesNotMatch(text, /Infinity|NaN/);
  });

  it('renders a finite cache-hit rate when 100 times the cache read overflows but the prompt does not', async () => {
    const read = Number.MAX_VALUE / 10;
    assert.ok(Number.isFinite(1 + read) && !Number.isFinite(100 * read));
    const session = new FakeSession();
    session.assistant(usage(1, 0, read, 0, 0));
    const footer = mountFooter(session);
    await footer.start();
    await flush();
    const text = plain(footer.render(WIDTH)).join('\n');
    assert.doesNotMatch(text, /Infinity|NaN/);
    assert.match(text, /CH100\.0%/);
  });

  it('shows a session name at the length cap and skips one past it', async () => {
    const atCap = 'a'.repeat(MAX_SESSION_NAME_LENGTH);
    const session = validSession();
    session.sessionInfo(atCap);
    const footer = mountFooter(session);
    await footer.start();
    await flush();
    const shown = plain(footer.render(WIDTH + MAX_SESSION_NAME_LENGTH)).join('\n');
    assert.ok(shown.includes(atCap), 'a name at the cap is not shown');
    assert.ok(!shown.includes('good'), 'a name at the cap did not replace the earlier name');

    const over = validSession();
    over.sessionInfo('b'.repeat(MAX_SESSION_NAME_LENGTH + 1));
    const overFooter = mountFooter(over);
    await overFooter.start();
    await flush();
    const overShown = plain(overFooter.render(WIDTH + MAX_SESSION_NAME_LENGTH)).join('\n');
    assert.ok(!overShown.includes('bbbb'), 'a name past the cap is shown');
    assert.ok(overShown.includes('good'), 'a name past the cap replaced the earlier name');
  });

  it("clears the name for a session_info without a name or with a blank one, as Pi's getSessionName does", async () => {
    // Pi 1.8.0 dist/core/session-manager.js:524-525 and 974-975: `entry.name?.trim() || undefined`.
    for (const name of [null, undefined, '   ']) {
      const session = validSession();
      session.append({ type: 'session_info', name });
      const footer = mountFooter(session);
      await footer.start();
      await flush();
      assert.ok(!plain(footer.render(WIDTH)).join('\n').includes('good'), JSON.stringify(name));
    }
  });

  it('draws a session name without its control characters', async () => {
    const session = validSession();
    session.sessionInfo('na\x1b[31mme\x07 one\nline\x9b2J\x1b]8;;https://evil\x07x');
    const footer = mountFooter(session);
    await footer.start();
    await flush();
    const lines = footer.render(WIDTH);
    assert.ok(
      plain(lines).some((line) => line.includes('na') && line.includes('line')),
      'the name is not drawn',
    );
    // No theme color here is SGR 31, so a red foreground can only come from the name.
    for (const line of lines) assert.ok(!line.includes('\x1b[31m'), JSON.stringify(line));
    for (const line of plain(lines)) {
      // The theme's own SGR sequences are removed above; nothing of the name's controls may remain.
      assert.doesNotMatch(line, /[\x00-\x1f\x7f-\x9f]/, JSON.stringify(line));
    }
  });
});
