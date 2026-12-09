import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseSessionEntries } from '@earendil-works/pi-coding-agent';
import { registerViewerStubs } from './fixtures/viewer-stubs.ts';

registerViewerStubs();
const { loadSessionMessages } = await import('../../extensions/subagents/ui/viewer.ts');

type Entry = Record<string, unknown>;

const INVALID_TREE = 'the session file holds an invalid entry tree';

// The viewer projects parsed entries with pi's `buildSessionContext`, which does not migrate an older session as
// `SessionManager` does (pi 1.8.0 `dist/core/session-manager.js:285-297` against `_loadEntries`, :744-757). So an older
// file's links reach the projection as written.
const entry = (id: string, parentId: string | null): Entry => ({ type: 'message', id, parentId, message: { role: 'user', content: id } });

function sessionFile(version: number | undefined, entries: readonly Entry[]): string {
  const file = join(mkdtempSync(join(tmpdir(), 'subagents-session-legacy-')), 'child.jsonl');
  const header: Entry = { type: 'session', id: 'header', cwd: '/work', timestamp: '2026-01-01T00:00:00Z' };
  if (version !== undefined) header.version = version;
  writeFileSync(file, `${[header, ...entries].map((value) => JSON.stringify(value)).join('\n')}\n`);
  return file;
}

/** Pi's parser, and its projection's walk bounded so that a loop throws instead of running forever. */
function boundedPiSession() {
  let projections = 0;
  return {
    get projections() {
      return projections;
    },
    parseSessionEntries: (content: string) => parseSessionEntries(content) as unknown[],
    buildSessionContext(entries: never[]) {
      projections++;
      const list = entries as Entry[];
      const byId = new Map(list.map((value) => [value.id, value]));
      const path: Entry[] = [];
      for (let current = list.at(-1); current; current = current.parentId ? byId.get(current.parentId as string) : undefined) {
        if (path.length > list.length) throw new Error('pi projection would not terminate');
        path.unshift(current);
      }
      return { messages: path.map((value) => value.message) };
    },
  };
}

describe('transcript viewer with an older session file whose links loop', () => {
  for (const version of [1, undefined]) {
    for (const uncompacted of [false, true]) {
      it(`refuses a ${version === undefined ? 'versionless' : `version ${version}`} file${uncompacted ? ' when un-compacted' : ''} without projecting its links`, async () => {
        const session = boundedPiSession();
        const file = sessionFile(version, [entry('a', 'b'), entry('b', 'a')]);
        await assert.rejects(loadSessionMessages(file, session, { uncompacted }), (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message, INVALID_TREE);
          return true;
        });
        assert.equal(session.projections, 0);
      });
    }
  }
});
