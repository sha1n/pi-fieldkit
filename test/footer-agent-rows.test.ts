import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { AGENT_ROWS_HOST, AGENT_ROWS_SOURCE, type AgentRow, type AgentRowsSource, isAgentRowsHost } from '../lib/agent-rows.ts';
import { FakeSession, flush, mountFooter } from './footer-harness.ts';

const RUN: AgentRow = {
  mark: '●',
  type: 'explore',
  description: 'Find footer layout tests',
  status: '12 tools',
  contextTokens: 38_000,
  contextWindow: 200_000,
  model: 'claude-haiku-4-5',
  elapsed: '42s',
};

/** A source whose rows the test replaces between renders. */
function fakeSource(rows: AgentRow[] = [RUN], hidden = 0) {
  const state = { rows, hidden, calls: 0 };
  const source: AgentRowsSource & { state: typeof state } = {
    state,
    rows() {
      state.calls++;
      return { rows: state.rows, hidden: state.hidden, hint: 'alt+a agents' };
    },
  };
  return source;
}

/** A mounted footer that records what it emits on the host channel. */
async function mounted(mode: 'tui' | 'rpc' = 'tui') {
  const footer = mountFooter(new FakeSession());
  const hosts: unknown[] = [];
  footer.pi.events.on(AGENT_ROWS_HOST, (data) => hosts.push(data));
  if (mode === 'tui') await footer.start();
  else {
    footer.ctx.mode = 'rpc';
    await footer.emit('session_start', { reason: 'startup' });
  }
  await flush();
  return { footer, hosts };
}

const plain = (lines: string[]) => lines.map((line) => stripVTControlCharacters(line));

describe('footer agent rows host', () => {
  it('offers itself as a host when its footer mounts', async () => {
    const { footer, hosts } = await mounted();
    const host = hosts.at(-1);
    assert.ok(isAgentRowsHost(host), `no host emitted: ${JSON.stringify(hosts)}`);
    const before = footer.tui.renders;
    host.requestRender();
    assert.equal(footer.tui.renders, before + 1);
  });

  it('detaches when its footer is disposed', async () => {
    const { footer, hosts } = await mounted();
    const count = hosts.length;
    footer.dispose();
    assert.equal(hosts.length, count + 1);
    assert.equal(isAgentRowsHost(hosts.at(-1)), false);
  });

  it('offers no host outside TUI mode', async () => {
    const { hosts } = await mounted('rpc');
    assert.deepEqual(hosts.filter(isAgentRowsHost), []);
  });

  it('stops forwarding render requests once disposed', async () => {
    const { footer, hosts } = await mounted();
    const host = hosts.at(-1);
    assert.ok(isAgentRowsHost(host));
    footer.dispose();
    const before = footer.tui.renders;
    host.requestRender();
    assert.equal(footer.tui.renders, before);
  });
});

describe('footer agent rows', () => {
  it('draws the source rows as a tree under the main row, with the hint on line 1', async () => {
    const { footer } = await mounted();
    footer.pi.events.emit(AGENT_ROWS_SOURCE, fakeSource([RUN, { ...RUN, mark: '○', type: 'general-purpose', status: 'queued' }]));
    const out = plain(footer.render(140));
    assert.ok(out[0]!.endsWith('alt+a agents'), out[0]);
    assert.match(out[1]!, /^ ◆ main {2,}/);
    assert.match(out[2]!, /^ ├─● explore {2,}haiku-4-5 {2,}Find footer layout tests {2,}12 tools {2,}38k\/200k {2,}42s$/);
    assert.match(out[3]!, /^ └─○ general-purpose {2,}haiku-4-5 {2,}Find footer layout tests {2,}queued {2,}38k\/200k {2,}42s$/);
    for (const line of out) assert.ok(line.length <= 140, line);
  });

  it('draws a source published before the footer mounted', async () => {
    const footer = mountFooter(new FakeSession());
    footer.pi.events.emit(AGENT_ROWS_SOURCE, fakeSource());
    await footer.start();
    await flush();
    assert.ok(plain(footer.render(140)).some((line) => line.includes('├─') || line.includes('└─')));
  });

  it('shows the latest rows on every render, so a host render request shows a change', async () => {
    const { footer } = await mounted();
    const source = fakeSource();
    footer.pi.events.emit(AGENT_ROWS_SOURCE, source);
    assert.ok(plain(footer.render(140)).some((line) => line.includes('12 tools')));
    source.state.rows = [{ ...RUN, status: '13 tools' }];
    const out = plain(footer.render(140));
    assert.ok(
      out.some((line) => line.includes('13 tools')),
      out.join('\n'),
    );
  });

  it('draws the +n more line after the run rows', async () => {
    const { footer } = await mounted();
    footer.pi.events.emit(AGENT_ROWS_SOURCE, fakeSource([RUN], 4));
    const out = plain(footer.render(140));
    assert.ok(out[2]!.startsWith(' ├─● explore'), out[2]);
    assert.equal(out[3]!.trimEnd(), ' └ +4 more');
  });

  it('draws only the main row while the source has no rows', async () => {
    const { footer } = await mounted();
    footer.pi.events.emit(AGENT_ROWS_SOURCE, fakeSource([]));
    const out = plain(footer.render(140));
    assert.equal(out.length, 2);
    assert.doesNotMatch(out[0]!, /alt\+a agents/);
  });

  it('ignores a malformed source', async () => {
    const { footer } = await mounted();
    const before = footer.render(140);
    footer.pi.events.emit(AGENT_ROWS_SOURCE, { rows: 'not a function' });
    assert.deepEqual(footer.render(140), before);
  });

  it('drops malformed rows and keeps drawing the main row and the well-formed rows', async () => {
    const { footer } = await mounted();
    const malformed = [
      null,
      'row',
      { ...RUN, type: 1 },
      { ...RUN, mark: undefined },
      { ...RUN, description: {} },
      { ...RUN, status: null },
      { ...RUN, model: 7 },
      { ...RUN, elapsed: [] },
      { ...RUN, contextTokens: '38k' },
      { ...RUN, contextWindow: Number.NaN },
    ];
    const source = fakeSource([...(malformed as unknown as AgentRow[]), RUN]);
    footer.pi.events.emit(AGENT_ROWS_SOURCE, source);
    const out = plain(footer.render(140));
    assert.match(out[1]!, /^ ◆ main {2,}/);
    assert.equal(out.length, 3, out.join('\n'));
    assert.match(out[2]!, /^ └─● explore {2,}haiku-4-5 {2,}Find footer layout tests/);
  });

  it('draws only the main row when the source gives a result that is not rows', async () => {
    const { footer } = await mounted();
    const before = plain(footer.render(140));
    for (const result of [null, 7, { rows: [null] }, { rows: {} }]) {
      footer.pi.events.emit(AGENT_ROWS_SOURCE, { rows: () => result });
      assert.deepEqual(plain(footer.render(140)), before, JSON.stringify(result));
    }
  });

  it('draws the run context as a padded inverse-video chip inside its band colour', async () => {
    const { footer } = await mounted();
    footer.pi.events.emit(AGENT_ROWS_SOURCE, fakeSource([{ ...RUN, contextTokens: 121_000 }]));
    const row = footer.render(140)[2]!;
    // countingTheme paints an unknown token, such as a band colour, as SGR 39, and muted as SGR 90.
    assert.match(row, /\x1b\[39m\x1b\[7m 121k\/200k \x1b\[27m\x1b\[0m {2,}\x1b\[90m42s\x1b\[0m$/);
  });

  it('ends a line cut through a context chip with inverse video turned off', async () => {
    const { footer } = await mounted();
    footer.pi.events.emit(AGENT_ROWS_SOURCE, fakeSource([RUN]));
    // The main reading ` 0/200k ` and the run reading ` 38k/200k ` are both wider than these widths.
    for (const width of [4, 6]) {
      for (const line of footer.render(width).slice(1, 3)) {
        const plainLine = stripVTControlCharacters(line);
        assert.ok(plainLine.length <= width && !plainLine.endsWith(' '), `${width}: the chip is not cut in ${JSON.stringify(line)}`);
        const open = line.lastIndexOf('\x1b[7m');
        assert.ok(open >= 0, `${width}: no chip in ${JSON.stringify(line)}`);
        assert.match(line.slice(open + '\x1b[7m'.length), /\x1b\[(?:0|27)?m/, `${width}: inverse video leaks past ${JSON.stringify(line)}`);
      }
    }
  });
});
