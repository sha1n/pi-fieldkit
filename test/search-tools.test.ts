import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import searchTools from '../extensions/search-tools.ts';
import { fakePi, type EventName } from './helpers/fake-pi.ts';

function fakeTools(active: string[]) {
  const state = { active };
  const { pi, emitPartial } = fakePi({
    getActiveTools: () => [...state.active],
    setActiveTools(names: string[]) {
      state.active = names;
    },
  });
  return {
    pi,
    get active() {
      return state.active;
    },
    async emit(event: EventName, reason: 'startup' | 'reload' = 'startup') {
      await emitPartial(event, { reason }, {});
    },
  };
}

describe('search-tools', () => {
  it('adds grep and find to the active tools at session start', async () => {
    const pi = fakeTools(['read', 'bash', 'edit', 'write']);
    searchTools(pi.pi);
    await pi.emit('session_start');
    assert.deepEqual(pi.active, ['read', 'bash', 'edit', 'write', 'grep', 'find']);
  });

  it('keeps an already active tool once', async () => {
    const pi = fakeTools(['read', 'find']);
    searchTools(pi.pi);
    await pi.emit('session_start');
    assert.deepEqual(pi.active, ['read', 'find', 'grep']);
  });

  it('keeps grep and find inactive on reload when the user deactivated them', async () => {
    const pi = fakeTools(['read', 'bash', 'grep']);
    searchTools(pi.pi);
    await pi.emit('session_start', 'reload');
    assert.deepEqual(pi.active, ['read', 'bash', 'grep']);
  });

  it('keeps grep and find active on reload when they were active', async () => {
    const pi = fakeTools(['read', 'grep', 'find']);
    searchTools(pi.pi);
    await pi.emit('session_start', 'reload');
    assert.deepEqual(pi.active, ['read', 'grep', 'find']);
  });

  it('leaves the active tools unchanged before session start', () => {
    const pi = fakeTools(['read']);
    searchTools(pi.pi);
    assert.deepEqual(pi.active, ['read']);
  });
});
