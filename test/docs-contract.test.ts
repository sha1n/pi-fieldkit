import assert from 'node:assert/strict';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import { type PublicInterface, readSnapshot, UPDATING_SNAPSHOT } from './helpers/public-interface.ts';
import { readFileBelow, scanFiles } from './helpers/scan.ts';

const ROOT = join(import.meta.dirname, '..');
// The README defers the help a user asks for to this skill, so a name it documents counts.
const SINGLE_DOCS = ['README.md', 'skills/pi-fieldkit-help/SKILL.md'];

// pi's built-in commands the docs refer to. pi lists them in BUILTIN_SLASH_COMMANDS, which its package entry point does not export.
const PI_COMMANDS = ['export', 'fork', 'login', 'new', 'reload', 'resume', 'trust'];

interface Doc {
  path: string;
  text: string;
}

async function readDocs(): Promise<Doc[]> {
  const docs: Doc[] = [];
  for (const path of SINGLE_DOCS) {
    docs.push({ path, text: await readFileBelow(ROOT, path) });
  }
  for await (const item of scanFiles(ROOT, ['docs'], (name) => name.endsWith('.md'))) {
    if (item.kind === 'problem') assert.fail(item.problem);
    if (item.kind === 'file') docs.push({ path: item.path, text: item.text });
  }
  return docs;
}

/** The contents of every inline code span. */
function codeSpans(text: string): string[] {
  return [...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]);
}

/** The names a reader can find in code spans: tool names, environment variables, keys such as `ctrl+alt+c`. */
function codeTokens(docs: Doc[]): Set<string> {
  return new Set(docs.flatMap(({ text }) => codeSpans(text).flatMap((span) => span.split(/[^A-Za-z0-9_+]+/))));
}

// `/name` at the start of a span or after a space or an opening bracket, ending at a space, punctuation other than a colon, or the span's end; neither a path such as `a/b` or `/tmp/x` nor a skill such as `/skill:name` is a command.
const COMMAND_REFERENCE = /(?<=^|[\s([{])\/([a-z][a-z0-9-]*)(?=$|[\s.,;!?)\]}|])/g;

/** The slash commands the docs name: every `/name` in a code span that stands as its own word, such as `/agents list` or `/agents or /bogus`. */
function documentedCommands(docs: Doc[]): Map<string, string[]> {
  const commands = new Map<string, string[]>();
  for (const { path, text } of docs) {
    for (const span of codeSpans(text)) {
      for (const [, name] of span.matchAll(COMMAND_REFERENCE)) commands.set(name, [...new Set([...(commands.get(name) ?? []), path])]);
    }
  }
  return commands;
}

interface SettingsSection {
  object: string;
  path: string;
  keys: string[];
}

/**
 * Every Settings section of the docs, in order: under a "Settings" heading, the sentence "The `<object>` object"
 * names the object, and the first column of the table that follows names its keys.
 */
function documentedSettings(docs: Doc[]): SettingsSection[] {
  const settings: SettingsSection[] = [];
  for (const { path, text } of docs) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!/^#+ Settings\s*$/.test(lines[i])) continue;
      let object: string | undefined;
      const keys: string[] = [];
      for (i++; i < lines.length && !lines[i].startsWith('#'); i++) {
        object ??= /The `([A-Za-z]+)` object/.exec(lines[i])?.[1];
        const key = /^\|\s*`([^`]+)`\s*\|/.exec(lines[i])?.[1];
        if (key !== undefined) keys.push(key);
      }
      i--;
      assert.ok(object, `${path}: a Settings section does not say which object it describes ("The \`<object>\` object")`);
      settings.push({ object, path, keys: keys.sort() });
    }
  }
  return settings;
}

/** The documented commands that neither the snapshot nor pi provides, as `/name (paths)`. */
function staleCommands(commands: PublicInterface['commands'], documented: Map<string, string[]>): string[] {
  return [...documented]
    .filter(([name]) => !Object.hasOwn(commands, name) && !PI_COMMANDS.includes(name))
    .map(([name, paths]) => `/${name} (${paths.join(', ')})`);
}

/** How every Settings section, and every settings object no section documents, differs from the snapshot's keys. */
function settingsDifferences(settings: PublicInterface['settings'], sections: SettingsSection[]): string[] {
  const differences = sections.flatMap(({ object, path, keys }) => {
    if (!Object.hasOwn(settings, object)) return [`${object}: documented in ${path} but read by no extension`];
    const actual = settings[object];
    return [
      ...actual.filter((key) => !keys.includes(key)).map((key) => `${object}.${key}: missing from a Settings section in ${path}`),
      ...keys.filter((key) => !actual.includes(key)).map((key) => `${object}.${key}: in a Settings section in ${path} but not accepted`),
    ];
  });
  const undocumented = Object.keys(settings)
    .filter((object) => !sections.some((section) => section.object === object))
    .map((object) => `${object}: no Settings section names "The \`${object}\` object"`);
  return [...differences, ...undocumented];
}

// test/public-interface.test.ts rewrites the snapshot in an update run, concurrently with this file.
const UPDATE_SKIP = UPDATING_SNAPSHOT && 'the snapshot is being rewritten; run `npm test` again to check the docs against it';

describe('the docs and the public interface', { skip: UPDATE_SKIP }, () => {
  let snapshot: PublicInterface;
  let docs: Doc[];

  before(async () => {
    snapshot = await readSnapshot();
    docs = await readDocs();
  });

  it('name every tool, shortcut and environment variable in a code span', () => {
    const tokens = codeTokens(docs);
    const names = [
      ...Object.keys(snapshot.tools).map((name) => `tool ${name}`),
      ...Object.keys(snapshot.shortcuts).map((name) => `shortcut ${name}`),
      ...snapshot.environment.map((name) => `environment variable ${name}`),
    ];
    const missing = names.filter((entry) => !tokens.has(entry.slice(entry.lastIndexOf(' ') + 1)));
    assert.deepEqual(missing, [], `${SINGLE_DOCS.join(', ')} and docs/*.md do not name these parts of test/fixtures/public-interface.json`);
  });

  it('name every command, and only commands that exist here or in pi', () => {
    const documented = documentedCommands(docs);
    const missing = Object.keys(snapshot.commands).filter((name) => !documented.has(name));
    assert.deepEqual(missing, [], 'these commands are in test/fixtures/public-interface.json but no doc names them as `/command`');
    const stale = staleCommands(snapshot.commands, documented);
    assert.deepEqual(
      stale,
      [],
      "the docs name commands that neither this package nor pi provides (PI_COMMANDS in test/docs-contract.test.ts lists pi's)",
    );
    const unused = PI_COMMANDS.filter((name) => !documented.has(name));
    assert.deepEqual(unused, [], 'PI_COMMANDS (test/docs-contract.test.ts) lists pi commands the docs no longer name; remove them');
  });

  it('list exactly the keys of every settings object, in its Settings section', () => {
    const differences = settingsDifferences(snapshot.settings, documentedSettings(docs));
    assert.deepEqual(
      differences,
      [],
      'the Settings sections of the docs and the settings keys in test/fixtures/public-interface.json differ',
    );
  });
});

describe('the docs contract checks', () => {
  it('find every command reference in a code span, however it is joined', () => {
    const docs = [
      {
        path: 'a.md',
        text: 'Run `/agents list`, `Use /bogus`, `/agents or /other.`, `(/paren)`, `/skill:name`, `a/b`, `/tmp/x` and `~/.pi`.',
      },
    ];
    assert.deepEqual([...documentedCommands(docs).keys()].sort(), ['agents', 'bogus', 'other', 'paren']);
  });

  it('take only own keys as registered commands and documented settings objects', () => {
    const documented = new Map([
      ['constructor', ['a.md']],
      ['agents', ['a.md']],
    ]);
    assert.deepEqual(staleCommands({ agents: { description: 'x' } }, documented), ['/constructor (a.md)']);
    assert.deepEqual(settingsDifferences({}, [{ object: 'toString', path: 'a.md', keys: [] }]), [
      'toString: documented in a.md but read by no extension',
    ]);
  });

  it('check every Settings section, so a later correct one cannot hide a stale earlier one', () => {
    const section = (keys: string[]) => [
      '## Settings',
      '',
      'The `thing` object:',
      '',
      '| Key | Meaning |',
      '| --- | --- |',
      ...keys.map((key) => `| \`${key}\` | x |`),
      '',
    ];
    const docs = [{ path: 'a.md', text: [...section(['stale', 'kept']), ...section(['kept'])].join('\n') }];
    const sections = documentedSettings(docs);
    assert.equal(sections.length, 2);
    assert.deepEqual(settingsDifferences({ thing: ['kept'] }, sections), ['thing.stale: in a Settings section in a.md but not accepted']);
  });
});
