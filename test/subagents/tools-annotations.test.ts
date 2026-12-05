import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Registry } from '../../extensions/subagents/registry.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';
import { stub } from '../helpers/stub.ts';
import { SUBAGENT_TOOL_ANNOTATIONS } from './fixtures/tool-annotations.ts';

registerPiStubs();
const { createSubagentTools } = await import('../../extensions/subagents/tools.ts');

describe('subagent tool annotations', () => {
  const tools = createSubagentTools({
    registry: stub<Registry>('registry'),
    definitions: () => [],
    settings: () => DEFAULT_SETTINGS,
    foregroundOnly: () => false,
  });

  it('Agent declares that its child may write, run commands and reach the web', () => {
    assert.deepEqual(tools.agent.annotations, SUBAGENT_TOOL_ANNOTATIONS.Agent);
  });

  it('SendMessage declares the same reach as Agent', () => {
    assert.deepEqual(tools.sendMessage.annotations, SUBAGENT_TOOL_ANNOTATIONS.SendMessage);
  });

  it('TaskStop declares an idempotent, non-destructive stop within the session', () => {
    assert.deepEqual(tools.taskStop.annotations, SUBAGENT_TOOL_ANNOTATIONS.TaskStop);
  });
});
