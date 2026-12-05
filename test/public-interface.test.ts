import assert from 'node:assert/strict';
import { dirname, posix } from 'node:path';
import { before, describe, it } from 'node:test';
import type { Node } from 'typescript/unstable/ast';
import {
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isImportDeclaration,
  isImportSpecifier,
  isPropertyAccessExpression,
  isVariableDeclaration,
} from 'typescript/unstable/ast/is';
import { NodeFlags } from 'typescript/unstable/ast';
import {
  KNOWN as collapseToolOutputKeys,
  readSettings as collapseToolOutputSettings,
} from '../extensions/collapse-tool-output/settings.ts';
import { KNOWN as contextUsageKeys, readSettings as contextUsageSettings } from '../extensions/context-usage/settings.ts';
import { KNOWN as promptSearchKeys, readSettings as promptSearchSettings } from '../extensions/prompt-search/settings.ts';
import { CHECKS as subagentsChecks, readSettings as subagentsSettings } from '../extensions/subagents/settings.ts';
import { CHECKS as webSearchChecks, readConfig as webSearchConfig } from '../extensions/web-search/config.ts';
import { environmentReads } from './helpers/environment.ts';
import { registrationsAtStartup, STARTUP_CONDITIONS } from './helpers/extensions.ts';
import { type PublicInterface, readSnapshot, UPDATING_SNAPSHOT, writeSnapshot } from './helpers/public-interface.ts';
import { declarationOf, isRelative, lineOf, literalText, parseSources, shippedSources } from './helpers/sources.ts';

interface ToolView {
  name: string;
  label?: unknown;
  description?: unknown;
  parameters?: unknown;
  annotations?: unknown;
}
interface DescribedView {
  description?: unknown;
}

/** A settings reader, called with the extension's whole settings object as pi hands it over. */
type SettingsReader = (settings: unknown) => unknown;

interface SettingsModule {
  /** The module that declares the reader. */
  module: string;
  /** The name the module exports the reader under. */
  reader: string;
  read: SettingsReader;
  /** The keys the reader accepts: the constant its validation checks every key against. */
  keys: readonly string[];
}

/** The settings object each extension reads, by the module that reads and validates it. */
const SETTINGS_READERS: Record<string, SettingsModule> = {
  collapseToolOutput: {
    module: 'extensions/collapse-tool-output/settings.ts',
    reader: 'readSettings',
    read: collapseToolOutputSettings,
    keys: collapseToolOutputKeys,
  },
  contextUsage: {
    module: 'extensions/context-usage/settings.ts',
    reader: 'readSettings',
    read: contextUsageSettings,
    keys: contextUsageKeys,
  },
  promptSearch: {
    module: 'extensions/prompt-search/settings.ts',
    reader: 'readSettings',
    read: promptSearchSettings,
    keys: promptSearchKeys,
  },
  subagents: {
    module: 'extensions/subagents/settings.ts',
    reader: 'readSettings',
    read: subagentsSettings,
    keys: Object.keys(subagentsChecks),
  },
  webSearch: { module: 'extensions/web-search/config.ts', reader: 'readConfig', read: webSearchConfig, keys: Object.keys(webSearchChecks) },
};

/** Whether `read` rejects an unknown key in `object`, with a problem or by throwing: whether it reads that object. */
function readsObject(object: string, read: SettingsReader): boolean {
  try {
    const problems = (read({ [object]: { publicInterfaceProbe: true } }) as { problems?: unknown }).problems;
    return Array.isArray(problems) && problems.length > 0;
  } catch {
    return true;
  }
}

interface SettingsRead {
  /** `module#reader` of the reader the settings go to, or `undefined` when they go anywhere else. */
  reader?: string;
  where: string;
}

/**
 * Every place shipped code names pi's `getSettings`, and the reader it hands the settings to. The one supported form
 * is `reader(pi.getSettings())` with `reader` imported by name from a shipped module; a member access by a literal or
 * a local string constant (`pi['getSettings']`, `pi[KEY]`) counts as naming it, with no reader.
 */
function settingsReads(files: Record<string, string>): SettingsRead[] {
  return parseSources(files, (file, sourceFile) => {
    const found: SettingsRead[] = [];
    const constant = (node: Node): string | undefined => {
      if (!isIdentifier(node)) return literalText(node);
      const declaration = declarationOf(node);
      const isConst = declaration !== undefined && isVariableDeclaration(declaration) && (declaration.parent.flags & NodeFlags.Const) !== 0;
      return isConst ? literalText(declaration.initializer) : undefined;
    };
    const visit = (node: Node): void => {
      if (isElementAccessExpression(node) && constant(node.argumentExpression) === 'getSettings') {
        found.push({ reader: undefined, where: `${file}:${lineOf(sourceFile, node)}` });
      }
      if (isIdentifier(node) && node.text === 'getSettings') {
        const where = `${file}:${lineOf(sourceFile, node)}`;
        const access = node.parent;
        const call = access.parent;
        const outer = call?.parent;
        let reader: string | undefined;
        if (
          isPropertyAccessExpression(access) &&
          access.name === node &&
          isCallExpression(call) &&
          call.expression === access &&
          call.arguments.length === 0 &&
          isCallExpression(outer) &&
          outer.arguments.length === 1 &&
          outer.arguments[0] === call &&
          isIdentifier(outer.expression)
        ) {
          const declaration = declarationOf(outer.expression);
          const statement = declaration && isImportSpecifier(declaration) ? declaration.parent.parent.parent : undefined;
          const specifier = statement && isImportDeclaration(statement) ? literalText(statement.moduleSpecifier) : undefined;
          if (declaration && isImportSpecifier(declaration) && specifier !== undefined && isRelative(specifier)) {
            reader = `${posix.join(dirname(file), specifier)}#${(declaration.propertyName ?? declaration.name).text}`;
          }
        }
        found.push({ reader, where });
      }
      node.forEachChild(visit);
    };
    visit(sourceFile);
    return found;
  });
}

/** `value` with every object's keys in sorted order and `undefined` members dropped, as JSON keeps it. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

async function publicInterface(signal: AbortSignal): Promise<PublicInterface> {
  const registered = await registrationsAtStartup<{ tool: ToolView; command: DescribedView; shortcut: DescribedView }>(
    STARTUP_CONDITIONS,
    undefined,
    { signal },
  );
  const described = (map: Map<string, DescribedView>) =>
    Object.fromEntries([...map].map(([name, { description }]) => [name, { description }]));
  const tools = [...registered.tools].map(([name, { label, description, parameters, annotations }]) => [
    name,
    // Through JSON, as pi sends the schema to the model: TypeBox's symbol-keyed metadata is not part of it.
    JSON.parse(JSON.stringify({ label, description, parameters, annotations })),
  ]);
  const settings = Object.fromEntries(Object.entries(SETTINGS_READERS).map(([object, { keys }]) => [object, [...keys].sort()]));
  return canonical({
    commands: described(registered.commands),
    environment: environmentReads(await shippedSources()).names,
    settings,
    shortcuts: described(registered.shortcuts),
    tools: Object.fromEntries(tools),
  }) as PublicInterface;
}

describe('the public interface', () => {
  let actual: PublicInterface;

  before(async ({ signal }) => {
    actual = await publicInterface(signal);
    if (UPDATING_SNAPSHOT) writeSnapshot(actual);
  });

  it('matches the checked-in snapshot of tools, commands, shortcuts, settings keys and environment variables', async () => {
    assert.deepEqual(
      actual,
      await readSnapshot(),
      'A public-interface change: tools, commands, shortcuts, settings keys or environment variables differ from test/fixtures/public-interface.json. ' +
        'Update the snapshot with `UPDATE_PUBLIC_INTERFACE=1 npm test` and call out the change, breaking or not, in the pull request ' +
        '(docs/engineering-standards.md, section "Public interface").',
    );
  });

  it('hands every settings read to a reader in SETTINGS_READERS, and each reader validates the object it is listed under', async () => {
    const reads = settingsReads(await shippedSources());
    const known = new Set(Object.values(SETTINGS_READERS).map(({ module, reader }) => `${module}#${reader}`));
    const unaccounted = reads
      .filter(({ reader }) => reader === undefined || !known.has(reader))
      .map(({ reader, where }) => `${where} (${reader ?? 'not `reader(pi.getSettings())`'})`);
    assert.deepEqual(
      unaccounted,
      [],
      'shipped code reads settings other than through a reader in SETTINGS_READERS (test/public-interface.test.ts), so their keys are not in the snapshot',
    );
    const unused = [...known].filter((reader) => !reads.some((read) => read.reader === reader));
    assert.deepEqual(unused, [], 'SETTINGS_READERS lists readers no extension hands its settings to');
    const misnamed = Object.entries(SETTINGS_READERS)
      .filter(([object, { read }]) => !readsObject(object, read))
      .map(([object]) => object);
    assert.deepEqual(misnamed, [], 'these readers do not read the settings object SETTINGS_READERS lists them under');
  });

  it('accounts for every settings read, however the settings are reached', () => {
    const files = {
      'extensions/a/index.ts': [
        "import { readSettings } from './settings.ts';",
        "import { other } from './other.ts';",
        'export default function (pi: any) {',
        '  readSettings(pi.getSettings());',
        '  const all = pi.getSettings();',
        '  other(pi.getSettings());',
        '  const { getSettings } = pi;',
        '}',
      ].join('\n'),
    };
    assert.deepEqual(settingsReads(files), [
      { reader: 'extensions/a/settings.ts#readSettings', where: 'extensions/a/index.ts:4' },
      { reader: undefined, where: 'extensions/a/index.ts:5' },
      { reader: 'extensions/a/other.ts#other', where: 'extensions/a/index.ts:6' },
      { reader: undefined, where: 'extensions/a/index.ts:7' },
    ]);
  });

  it('accounts for a settings read through a literal member access or a constant naming getSettings', () => {
    const files = {
      'extensions/a/index.ts': [
        'export default function (pi: any) {',
        "  pi['getSettings']().extra;",
        '  pi[`getSettings`]();',
        "  const KEY = 'getSettings';",
        '  pi[KEY]();',
        '}',
      ].join('\n'),
    };
    const unaccounted = settingsReads(files)
      .filter(({ reader }) => reader === undefined)
      .map(({ where }) => where);
    for (const where of ['extensions/a/index.ts:2', 'extensions/a/index.ts:3', 'extensions/a/index.ts:5']) {
      assert.ok(unaccounted.includes(where), `${where} reads settings unaccounted: ${JSON.stringify(unaccounted)}`);
    }
  });

  it('reads environment variables only in forms the inventory follows', async () => {
    assert.deepEqual(
      environmentReads(await shippedSources()).problems,
      [],
      'see ENV_NAME in test/helpers/environment.ts for the forms an environment read may take',
    );
  });

  it('follows the environment through bindings, and reports aliases and destructuring', () => {
    const files = {
      'extensions/a/names.ts': "export const IMPORTED = 'FROM_IMPORT';",
      'extensions/a/index.ts': [
        "import { IMPORTED } from './names.ts';",
        "const LOCAL = 'FROM_CONST';",
        'function inner(env: Record<string, string | undefined>) {',
        "  const LOCAL = 'SHADOWED';",
        '  return env[LOCAL];',
        '}',
        'function copyEnvironment(parentEnv: Record<string, string | undefined>) {',
        '  return { ...parentEnv, CHILD: "1" };',
        '}',
        'export default function () {',
        '  inner(process.env);',
        '  copyEnvironment(process.env).COPIED;',
        '  const env = process.env;',
        '  env[IMPORTED];',
        '  process.env[LOCAL];',
        '  const alias = process.env;',
        '  const { DESTRUCTURED } = process.env;',
        '  const { env: renamed } = process;',
        '  let dynamic = "X";',
        '  process.env[dynamic];',
        '  return { ...process.env };',
        '}',
      ].join('\n'),
    };
    assert.deepEqual(environmentReads(files), {
      names: ['COPIED', 'FROM_CONST', 'FROM_IMPORT', 'SHADOWED'],
      problems: [
        'extensions/a/index.ts:16: the environment read other than by member name or handed to a binding not named like `env`',
        'extensions/a/index.ts:17: the environment read other than by member name or handed to a binding not named like `env`',
        'extensions/a/index.ts:18: `process` used other than as `process.<member>`',
        'extensions/a/index.ts:20: an environment variable whose name is not a string constant',
        'extensions/a/index.ts:21: a copy of the environment that is neither returned by an `*Environment` function nor stored under an env name',
      ],
    });
  });

  it('starts the extensions under each startup condition it is given', async ({ signal }) => {
    const inSubagent = STARTUP_CONDITIONS.filter(({ subagentDepth }) => subagentDepth !== undefined).slice(0, 1);
    const outside = STARTUP_CONDITIONS.filter(({ subagentDepth }) => subagentDepth === undefined).slice(0, 1);
    assert.equal(
      (await registrationsAtStartup(inSubagent, undefined, { signal })).commands.has('agents'),
      false,
      'a subagent registers no subagent command',
    );
    assert.equal((await registrationsAtStartup(outside, undefined, { signal })).commands.has('agents'), true);
  });
});
