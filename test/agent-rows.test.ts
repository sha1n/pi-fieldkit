import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AGENT_ROWS_HOST, AGENT_ROWS_SOURCE, isAgentRow, isAgentRowsHost, isAgentRowsSource } from '../lib/agent-rows.ts';

describe('agent rows channels', () => {
  it('are two distinct pi.events channels in the footer namespace', () => {
    assert.match(AGENT_ROWS_SOURCE, /^footer:/);
    assert.match(AGENT_ROWS_HOST, /^footer:/);
    assert.notEqual(AGENT_ROWS_SOURCE, AGENT_ROWS_HOST);
  });
});

describe('isAgentRowsSource', () => {
  it('accepts an object with a rows function', () => {
    assert.equal(isAgentRowsSource({ rows: () => ({ rows: [], hidden: 0 }) }), true);
  });

  for (const [label, value] of [
    ['undefined', undefined],
    ['null', null],
    ['a string', 'rows'],
    ['a function', () => ({ rows: [], hidden: 0 })],
    ['an object without rows', {}],
    ['an object whose rows is not a function', { rows: [] }],
  ] as const) {
    it(`rejects ${label}`, () => {
      assert.equal(isAgentRowsSource(value), false);
    });
  }
});

describe('isAgentRowsHost', () => {
  it('accepts an object with a requestRender function', () => {
    assert.equal(isAgentRowsHost({ requestRender() {} }), true);
  });

  for (const [label, value] of [
    ['undefined, the detach signal', undefined],
    ['null', null],
    ['a detach record without a host', { host: undefined }],
    ['an object whose requestRender is not a function', { requestRender: true }],
  ] as const) {
    it(`rejects ${label}`, () => {
      assert.equal(isAgentRowsHost(value), false);
    });
  }
});

describe('isAgentRow selection flag', () => {
  const row = { mark: '●', type: 'explore', description: 'Find auth code', status: '2 tools' };

  it('accepts a row without the flag, and with it as a boolean', () => {
    assert.equal(isAgentRow(row), true);
    assert.equal(isAgentRow({ ...row, selected: true }), true);
    assert.equal(isAgentRow({ ...row, selected: false }), true);
  });

  for (const selected of ['true', 1, null, {}]) {
    it(`rejects a row whose flag is ${JSON.stringify(selected)}`, () => {
      assert.equal(isAgentRow({ ...row, selected }), false);
    });
  }
});
