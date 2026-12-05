import { join } from 'node:path';
import { readFileBelow, replaceFileBelow } from './scan.ts';

const ROOT = join(import.meta.dirname, '..', '..');
/** The checked-in snapshot of the package's public interface, relative to the repository; `test/public-interface.test.ts` keeps it current. */
export const SNAPSHOT = 'test/fixtures/public-interface.json';
const MAX_SNAPSHOT_BYTES = 1024 * 1024;

/** The package's public interface as one deterministic object, with every object's keys sorted. */
export interface PublicInterface {
  /** Slash commands by name, without the slash. */
  commands: Record<string, { description?: string }>;
  /** Environment variables shipped code reads. */
  environment: string[];
  /** The keys each settings object accepts, by the object's name in pi's settings. */
  settings: Record<string, string[]>;
  /** Keyboard shortcuts a default startup registers, by key. */
  shortcuts: Record<string, { description?: string }>;
  /** Tools by name, with what pi sends the model about them. */
  tools: Record<string, { annotations?: unknown; description?: string; label?: string; parameters?: unknown }>;
}

/**
 * Whether this run rewrites the snapshot (`UPDATE_PUBLIC_INTERFACE=1 npm test`). Tests that read the snapshot skip
 * in such a run, so none reads it while it is replaced; run `npm test` again afterwards to check them.
 */
export const UPDATING_SNAPSHOT = process.env.UPDATE_PUBLIC_INTERFACE === '1';

/** The checked-in snapshot, read through real directories without following a link. */
export async function readSnapshot(): Promise<PublicInterface> {
  return JSON.parse(await readFileBelow(ROOT, SNAPSHOT, MAX_SNAPSHOT_BYTES)) as PublicInterface;
}

/** Replaces the checked-in snapshot with `snapshot`, without writing through a link. */
export function writeSnapshot(snapshot: PublicInterface): void {
  replaceFileBelow(ROOT, SNAPSHOT, `${JSON.stringify(snapshot, null, 2)}\n`);
}
