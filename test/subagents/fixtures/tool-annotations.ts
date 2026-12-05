import type { ToolAnnotations } from '@earendil-works/pi-coding-agent';

/** The annotations each subagent tool declares. */
export const SUBAGENT_TOOL_ANNOTATIONS: Record<'Agent' | 'SendMessage' | 'TaskStop', ToolAnnotations> = {
  // The child may use any of the parent's tools, including writes, shell and the web; each call starts new work.
  Agent: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  // Steering or resuming a child gives it a new turn with the same tool reach as Agent.
  SendMessage: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  // Stopping ends a run of this session (resumable with SendMessage); stopping a stopped agent changes nothing.
  TaskStop: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
