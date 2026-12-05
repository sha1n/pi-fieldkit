import type { AgentToolResult, ExtensionAPI } from '@earendil-works/pi-coding-agent';

/**
 * pi's `UsageRecord`, which pi exports only from 1.8.0: built from types pi 1.7.0 also exports,
 * so the extension typechecks on both.
 */
export interface UsageRecord {
  kind: string;
  provider: string;
  model: string;
  usage: NonNullable<AgentToolResult<unknown>['usage']>;
  note?: string;
}

/** The extension API with `appendUsage`, which pi 1.7.0 lacks; callers check for it at runtime. */
export type UsageRecordingAPI = ExtensionAPI & { appendUsage?: (record: UsageRecord) => void };
