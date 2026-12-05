import type { ExtensionContext, SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent';

/**
 * pi's runtime session manager as extensions receive it in `ctx.sessionManager`. Its `ReadonlySessionManager`
 * type omits `getEntryCount` and `getChildren`, which the runtime object carries and extensions probe for.
 */
export type RuntimeSession = ExtensionContext['sessionManager'] & Pick<SessionManager, 'getEntryCount' | 'getChildren'>;

/**
 * The one place a fake session's entries become pi's: tests build entries with only the fields the code under
 * test reads, while pi's `SessionEntry` union types every field of each entry kind.
 */
export function sessionEntries(entries: readonly unknown[]): SessionEntry[] {
  return entries as SessionEntry[];
}

/** `sessionEntries` for a single entry, or `undefined` when there is none. */
export function sessionEntry(entry: unknown): SessionEntry | undefined {
  return entry as SessionEntry | undefined;
}
