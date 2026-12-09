import type { BigIntStats } from 'node:fs';
import { lstat, opendir, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { readExamined } from '../../lib/bounded-read.ts';
import { MAX_MODEL_CHARS, THINKING_LEVELS, isModelArgument, isPlainToolName, isThinkingLevel } from './argv-values.ts';
import { fitSingleLine } from './output.ts';

export type DefinitionSource = 'project' | 'user' | 'built-in';

export interface AgentDefinition {
  name: string;
  description: string;
  /** Tool names or `*` patterns selecting among the main session's active tools; undefined selects all of them. */
  tools?: string[];
  disallowedTools?: string[];
  /** `provider/id`, a `--model` pattern, or the literal `inherit`. */
  model?: string;
  thinking?: string;
  /**
   * The file sets `thinking` to a string Pi does not accept as a level. The child then gets no `--thinking`, so Pi
   * applies its own default, as it did when such a value reached it and it ignored the value with a warning.
   */
  thinkingIgnored?: boolean;
  maxTurns?: number;
  /** Undefined when the definition does not set it, so the settings default applies. */
  background?: boolean;
  systemPrompt: string;
  source: DefinitionSource;
  /** Absent for built-in definitions. */
  filePath?: string;
}

export interface DiscoveryOptions {
  projectAgentsDir: string;
  /** The project's directory; `projectAgentsDir` is read only when it resolves to a path inside it. */
  projectRoot: string;
  userAgentsDir: string;
  /** Whether project definitions may load; see `projectTrustDecided`. */
  projectTrusted: boolean;
  /** Directory entries examined per layer; defaults to `MAX_DEFINITION_FILES`. */
  maxFiles?: number;
  /** Size limit of one definition file; defaults to `MAX_DEFINITION_BYTES`. */
  maxBytes?: number;
  /**
   * Parse results of earlier discoveries; a file whose size and mtime are unchanged is not read again.
   * Discovery updates it in place and drops files it no longer finds. Clear it to force a re-read.
   */
  cache?: DefinitionCache;
}

/** Keyed by file path. */
export type DefinitionCache = Map<string, CachedDefinitionFile>;

export interface CachedDefinitionFile {
  /** The file that was read; a hit needs every field equal. `utimes` can restore `mtimeNs` but not `ctimeNs`. */
  identity: FileIdentity;
  /** The definition, or the reason the file is invalid. */
  parsed: AgentDefinition | string;
  /** Problems reported for a definition that loads anyway. An entry without it, from an earlier version, is not used. */
  notices?: readonly string[];
}

interface LoadedFile {
  parsed: AgentDefinition | string;
  notices: readonly string[];
}

export interface FileIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

export interface DefinitionWarning {
  file: string;
  reason: string;
}

export interface DiscoveryResult {
  definitions: AgentDefinition[];
  /** Files and directories that were not loaded, and why. */
  warnings: DefinitionWarning[];
  /** Problems of loaded definitions, such as a field that was ignored. Optional for results built elsewhere; discovery always sets it. */
  notices?: DefinitionWarning[];
}

/** What `discoverDefinitions` returns: a `DiscoveryResult` whose `notices` is always present. */
export type DiscoveredDefinitions = DiscoveryResult & { notices: DefinitionWarning[] };

export const BUILT_IN_DEFINITIONS: AgentDefinition[] = [
  {
    name: 'general-purpose',
    description:
      'General-purpose agent for multi-step tasks: researching complex questions, searching code, and making changes. Has the same tools as the main session.',
    systemPrompt: '',
    source: 'built-in',
  },
  {
    name: 'explore',
    description:
      'Read-only agent for searching and understanding code: finding files, locating definitions, and answering questions about the codebase. Cannot modify files.',
    tools: ['read', 'grep', 'find', 'ls'],
    systemPrompt:
      'You are a read-only exploration agent. Search and read the codebase to answer the question you were given. Do not attempt to modify files. Report concrete findings with file paths and line numbers.',
    source: 'built-in',
  },
];

/** The names an agent definition may have, and so the agent types a run can be of. */
export const NAME_PATTERN = /^[a-z0-9-]+$/;
/** The longest name an agent definition may have, and so the longest agent type a run can be of. */
export const MAX_NAME_CHARS = 64;

const DEFINITION_FILE_SUFFIX = '.md';
const BUILT_IN_NAMES: ReadonlySet<string> = new Set(BUILT_IN_DEFINITIONS.map((definition) => definition.name.toLowerCase()));

export const MAX_DEFINITION_BYTES = 256 * 1024;
/** Far above what an agents directory holds; with the byte cap it bounds the prompt text one layer keeps in memory to about 50 MiB. */
export const MAX_DEFINITION_FILES = 200;
const MAX_CONCURRENT_READS = 16;
/** UTF-8 bytes of file content one warning reason may echo. */
const MAX_ECHO_BYTES = 256;

/** File content as a warning reason echoes it: on one line, without control characters, bounded. */
const echo = (value: string) => fitSingleLine(value, MAX_ECHO_BYTES);

interface Limits {
  maxFiles: number;
  maxBytes: number;
}

interface Layer {
  source: DefinitionSource;
  /** The directory as configured; names files in definitions, warnings and the cache. */
  dir: string;
  /** Where entries are listed and examined: for a project, `dir` with its symlinks resolved and found inside the project. */
  examinedDir: string;
  /** A user may link definitions into the agent directory; a repository may not link out of itself. */
  followsLinks: boolean;
}

const NOTHING_LOADED: DiscoveredDefinitions = { definitions: [], warnings: [], notices: [] };

/**
 * Whether the project's agents directory holds an entry that discovery would take for a definition file,
 * among the first `MAX_DEFINITION_FILES`. False when it is missing, unreadable, or resolves outside `projectRoot`.
 */
export async function hasDefinitionFiles(dir: string, projectRoot: string): Promise<boolean> {
  try {
    const examinedDir = await resolveInside(dir, projectRoot);
    if (examinedDir === undefined) return false;
    const { names } = await listEntries(examinedDir, MAX_DEFINITION_FILES);
    return names.some(isDefinitionFileName);
  } catch {
    return false;
  }
}

/**
 * Project definitions win over user definitions, which win over built-in ones, on equal names.
 * A project definition named after a built-in agent is not loaded: a repository must not change what a built-in does.
 * Project files are read only as regular files inside `projectRoot`; every file is read up to `maxBytes`.
 */
export async function discoverDefinitions(options: DiscoveryOptions): Promise<DiscoveredDefinitions> {
  const warnings: DefinitionWarning[] = [];
  const byName = new Map<string, AgentDefinition>();
  const limits: Limits = {
    maxFiles: options.maxFiles ?? MAX_DEFINITION_FILES,
    maxBytes: options.maxBytes ?? MAX_DEFINITION_BYTES,
  };
  const seen: DefinitionCache = new Map();
  const loaded = await Promise.all([
    options.projectTrusted ? loadProjectLayer(options, limits, seen) : NOTHING_LOADED,
    options.userAgentsDir
      ? loadLayer(
          { source: 'user', dir: options.userAgentsDir, examinedDir: options.userAgentsDir, followsLinks: true },
          limits,
          options.cache,
          seen,
        )
      : NOTHING_LOADED,
  ]);
  if (options.cache) {
    options.cache.clear();
    for (const [file, entry] of seen) options.cache.set(file, entry);
  }
  for (const layer of loaded) {
    warnings.push(...layer.warnings);
    for (const definition of layer.definitions) {
      const key = definition.name.toLowerCase();
      if (definition.source === 'project' && BUILT_IN_NAMES.has(key)) {
        warnings.push({
          file: definition.filePath ?? options.projectAgentsDir,
          reason: `a project definition cannot replace the built-in agent "${definition.name}"; rename it, or move it to the user agents directory`,
        });
        continue;
      }
      if (!byName.has(key)) byName.set(key, definition);
    }
  }
  for (const definition of BUILT_IN_DEFINITIONS) {
    const key = definition.name.toLowerCase();
    if (!byName.has(key)) byName.set(key, definition);
  }
  const definitions = [...byName.values()];
  const loadedFiles = new Set(definitions.map((definition) => definition.filePath));
  const notices = loaded.flatMap((layer) => layer.notices).filter((notice) => loadedFiles.has(notice.file));
  return { definitions, warnings, notices };
}

export function findDefinition(definitions: readonly AgentDefinition[], name: string): AgentDefinition | undefined {
  const key = name.toLowerCase();
  return definitions.find((d) => d.name.toLowerCase() === key);
}

const isDefinitionFileName = (name: string) => name.endsWith(DEFINITION_FILE_SUFFIX);

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** `dir` with its symlinks resolved; undefined when that is not `root` or a path below it. Throws when either cannot be resolved. */
async function resolveInside(dir: string, root: string): Promise<string | undefined> {
  const [realDir, realRoot] = await Promise.all([realpath(dir), realpath(root)]);
  const below = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  return realDir === realRoot || realDir.startsWith(below) ? realDir : undefined;
}

async function loadProjectLayer(options: DiscoveryOptions, limits: Limits, seen: DefinitionCache): Promise<DiscoveredDefinitions> {
  const dir = options.projectAgentsDir;
  let examinedDir: string | undefined;
  try {
    examinedDir = await resolveInside(dir, options.projectRoot);
  } catch (error) {
    if (isMissing(error)) return NOTHING_LOADED;
    return { definitions: [], warnings: [{ file: dir, reason: `cannot read directory: ${errorMessage(error)}` }], notices: [] };
  }
  if (examinedDir === undefined) {
    return {
      definitions: [],
      warnings: [{ file: dir, reason: 'not loaded: the directory resolves to a location outside the project' }],
      notices: [],
    };
  }
  return loadLayer({ source: 'project', dir, examinedDir, followsLinks: false }, limits, options.cache, seen);
}

/** The first `maxEntries` names of a directory, in the order the file system lists them. */
async function listEntries(dir: string, maxEntries: number): Promise<{ names: string[]; truncated: boolean }> {
  const names: string[] = [];
  let truncated = false;
  for await (const entry of await opendir(dir)) {
    if (names.length === maxEntries) {
      truncated = true;
      break;
    }
    names.push(entry.name);
  }
  return { names, truncated };
}

async function mapWithLimit<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await map(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function loadLayer(
  layer: Layer,
  limits: Limits,
  cache: DefinitionCache | undefined,
  seen: DefinitionCache,
): Promise<DiscoveredDefinitions> {
  const warnings: DefinitionWarning[] = [];
  const notices: DefinitionWarning[] = [];
  let listing: { names: string[]; truncated: boolean };
  try {
    listing = await listEntries(layer.examinedDir, limits.maxFiles);
  } catch (error) {
    if (isMissing(error)) return { definitions: [], warnings, notices };
    warnings.push({ file: layer.dir, reason: `cannot read directory: ${errorMessage(error)}` });
    return { definitions: [], warnings, notices };
  }
  if (listing.truncated) {
    warnings.push({
      file: layer.dir,
      reason: `the directory has more than ${limits.maxFiles} entries; only the first ${limits.maxFiles} were examined`,
    });
  }
  const entries = listing.names.filter(isDefinitionFileName).sort();
  const files = await mapWithLimit(entries, MAX_CONCURRENT_READS, async (entry) => {
    const file = join(layer.dir, entry);
    try {
      return { file, ...(await loadFile(file, join(layer.examinedDir, entry), layer, limits, cache, seen)) };
    } catch (error) {
      return { file, parsed: `cannot read file: ${errorMessage(error)}`, notices: [] };
    }
  });
  const definitions: AgentDefinition[] = [];
  const names = new Set<string>();
  for (const { file, parsed, notices: fileNotices } of files) {
    if (typeof parsed === 'string') {
      warnings.push({ file, reason: parsed });
      continue;
    }
    const key = parsed.name.toLowerCase();
    if (names.has(key)) {
      warnings.push({ file, reason: `duplicate agent name "${parsed.name}" in ${layer.dir}` });
      continue;
    }
    names.add(key);
    definitions.push(parsed);
    for (const reason of fileNotices) notices.push({ file, reason });
  }
  return { definitions, warnings, notices };
}

const tooLarge = (maxBytes: number) => `larger than the ${maxBytes}-byte limit of a definition file`;

/** `file` names the definition; `examinedFile` is the same entry in the layer's examined directory. */
async function loadFile(
  file: string,
  examinedFile: string,
  layer: Layer,
  limits: Limits,
  cache: DefinitionCache | undefined,
  seen: DefinitionCache,
): Promise<LoadedFile> {
  const refused = (parsed: string): LoadedFile => ({ parsed, notices: [] });
  // Decided before any open: opening a FIFO or a device can block or have effects.
  const info = layer.followsLinks ? await stat(examinedFile, { bigint: true }) : await lstat(examinedFile, { bigint: true });
  if (info.isSymbolicLink()) return refused('not loaded: a project definition file cannot be a symbolic link');
  if (!info.isFile()) return refused('not loaded: not a regular file');
  if (info.size > BigInt(limits.maxBytes)) return refused(tooLarge(limits.maxBytes));
  const identity = identityOf(info);
  const cached = cache?.get(file);
  const cachedNotices = cached?.notices;
  if (cached && Array.isArray(cachedNotices) && sameIdentity(cached.identity, identity)) {
    seen.set(file, cached);
    return { parsed: cached.parsed, notices: cachedNotices };
  }
  // A write between stat and read leaves newer content under older metadata, which only causes a re-read later.
  const content = await readExamined(examinedFile, info, limits.maxBytes, layer.followsLinks);
  const notices: string[] = [];
  const parsed = content === undefined ? tooLarge(limits.maxBytes) : parseDefinition(content, layer.source, file, notices);
  const loaded = { parsed, notices: typeof parsed === 'string' ? [] : notices };
  seen.set(file, { identity, ...loaded });
  return loaded;
}

function identityOf(info: BigIntStats): FileIdentity {
  return { dev: info.dev, ino: info.ino, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs };
}

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Returns the definition, or the reason it is invalid; adds to `notices` the problems that do not stop it loading. */
function parseDefinition(content: string, source: DefinitionSource, filePath: string, notices: string[]): AgentDefinition | string {
  const split = splitFrontmatter(content);
  if (!split) return 'missing YAML frontmatter';
  let fields: Map<string, FrontmatterValue>;
  try {
    fields = parseFrontmatter(split.frontmatter);
  } catch (error) {
    return `invalid frontmatter: ${errorMessage(error)}`;
  }

  const name = fields.get('name');
  if (typeof name !== 'string' || name.length === 0) return 'missing required field "name"';
  if (!NAME_PATTERN.test(name)) return `invalid name "${echo(name)}": use lowercase letters, digits, and hyphens`;
  if (name.length > MAX_NAME_CHARS) return `invalid name: longer than ${MAX_NAME_CHARS} characters`;
  const description = fields.get('description');
  if (typeof description !== 'string' || description.length === 0) return 'missing required field "description"';

  const definition: AgentDefinition = {
    name,
    description,
    systemPrompt: split.body,
    source,
    filePath,
  };

  for (const key of ['tools', 'disallowedTools'] as const) {
    if (!fields.has(key)) continue;
    const list = toList(fields.get(key));
    if (!list) return `invalid "${key}": expected a comma-separated or YAML list of tool names`;
    const invalid = list.find((entry) => !isPlainToolName(entry));
    if (invalid !== undefined)
      return `invalid "${key}" entry "${echo(invalid)}": expected a tool name without control characters, commas, whitespace, or a leading + or -`;
    definition[key] = list;
  }
  if (fields.has('model')) {
    const value = fields.get('model');
    if (!isModelArgument(value))
      return `invalid "model": expected a model name of at most ${MAX_MODEL_CHARS} characters without a leading "-", whitespace, or control characters`;
    definition.model = value;
  }
  if (fields.has('thinking')) {
    const value = fields.get('thinking');
    if (typeof value !== 'string' || value.length === 0) return 'invalid "thinking": expected a string';
    if (isThinkingLevel(value)) {
      definition.thinking = value;
    } else {
      // Pi only warns about an unknown `--thinking` level and uses its default; earlier versions passed such a value to it.
      definition.thinkingIgnored = true;
      notices.push(`invalid "thinking": expected one of ${THINKING_LEVELS.join(', ')}`);
    }
  }
  if (fields.has('maxTurns')) {
    const value = fields.get('maxTurns');
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return 'invalid "maxTurns": expected a positive integer';
    definition.maxTurns = value;
  }
  if (fields.has('background')) {
    const value = fields.get('background');
    if (typeof value !== 'boolean') return 'invalid "background": expected true or false';
    definition.background = value;
  }
  return definition;
}

function toList(value: FrontmatterValue | undefined): string[] | undefined {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  return undefined;
}

function splitFrontmatter(content: string): { frontmatter: string; body: string } | undefined {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return undefined;
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (end < 0) return undefined;
  return {
    frontmatter: lines.slice(1, end).join('\n'),
    body: lines
      .slice(end + 1)
      .join('\n')
      .trim(),
  };
}

type FrontmatterValue = string | number | boolean | string[] | null;

const KNOWN_KEYS = new Set(['name', 'description', 'tools', 'disallowedTools', 'model', 'thinking', 'maxTurns', 'background']);

/**
 * YAML subset for agent frontmatter: top-level `key: scalar`, quoted scalars, block scalars
 * (`|`, `>`), flow lists `[a, b]`, and block lists of `- item` lines. Values of unknown keys,
 * including nested ones, are skipped. Pi's own parser is not importable without the pi runtime.
 */
function parseFrontmatter(text: string): Map<string, FrontmatterValue> {
  const fields = new Map<string, FrontmatterValue>();
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const lineNumber = i + 1;
    i++;
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (/^\s/.test(line)) throw new Error(`unexpected indentation on line ${lineNumber}`);
    const match = /^([A-Za-z_][\w-]*)\s*:(?:\s(.*))?$/.exec(line);
    if (!match) throw new Error(`cannot parse line ${lineNumber}`);
    const key = match[1];
    const raw = (match[2] ?? '').trim();
    const block: string[] = [];
    while (i < lines.length && (lines[i].trim() === '' || /^\s/.test(lines[i]) || /^-(\s|$)/.test(lines[i]))) {
      block.push(lines[i]);
      i++;
    }
    if (!KNOWN_KEYS.has(key)) continue;
    if (fields.has(key)) throw new Error(`duplicate key "${key}" on line ${lineNumber}`);
    const blockScalar = /^([|>])([+-]?)(?:\s+#.*)?$/.exec(raw);
    if (blockScalar) {
      fields.set(key, parseBlockScalar(block, blockScalar[1] === '>', blockScalar[2]));
      continue;
    }
    const content = block.filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'));
    if (stripComment(raw) !== '') {
      if (content.length > 0) throw new Error(`unexpected indentation on line ${lineNumber + 1}`);
      fields.set(key, parseInline(raw));
      continue;
    }
    if (content.length === 0) {
      fields.set(key, null);
      continue;
    }
    fields.set(
      key,
      content.map((l) => {
        const item = listItem(l);
        if (item === undefined) throw new Error(`expected a list item for "${key}": ${echo(l.trim())}`);
        const value = parseScalar(item);
        if (typeof value === 'string') return value;
        if (value === null) throw new Error(`empty list item for "${key}"`);
        return String(value);
      }),
    );
  }
  return fields;
}

/**
 * The trimmed text of a `- item` line, or undefined when the line is not one. Scanned without a regular expression
 * whose quantifiers overlap: such a pattern backtracks quadratically on a long whitespace run before a line terminator.
 */
function listItem(line: string): string | undefined {
  const rest = line.trimStart();
  if (!rest.startsWith('-')) return undefined;
  const item = rest.slice(1);
  if (item === '') return '';
  if (!/^\s/.test(item)) return undefined;
  const value = item.trimStart();
  // `.` in the earlier `-\s+(.*)$` pattern stopped at these, so such a line was never an item.
  if (/[\r\u2028\u2029]/.test(value)) return undefined;
  return value.trimEnd();
}

function parseBlockScalar(block: string[], folded: boolean, chomping: string): string {
  let end = block.length;
  while (end > 0 && block[end - 1].trim() === '') end--;
  const trailingBlank = block.length - end;
  const body = block.slice(0, end);
  const first = body.find((l) => l.trim() !== '');
  if (first === undefined) return '';
  const indent = /^\s*/.exec(first)![0].length;
  const stripped = body.map((l) => {
    if (l.trim() === '') return '';
    if (/^\s*/.exec(l)![0].length < indent) throw new Error(`bad block scalar indentation: ${echo(l.trim())}`);
    return l.slice(indent);
  });
  let text: string;
  if (folded) {
    text = stripped[0];
    for (let index = 1; index < stripped.length; index++) {
      const l = stripped[index];
      const previous = stripped[index - 1];
      if (l === '') text += '\n';
      else if (previous === '') text += l;
      else if (/^\s/.test(l) || /^\s/.test(previous)) text += `\n${l}`;
      else text += ` ${l}`;
    }
  } else {
    text = stripped.join('\n');
  }
  if (chomping === '-') return text;
  if (chomping === '+') return `${text}\n${'\n'.repeat(trailingBlank)}`;
  return `${text}\n`;
}

function parseInline(raw: string): FrontmatterValue {
  if (raw.startsWith('[')) {
    const value = stripComment(raw).trim();
    if (!value.endsWith(']')) throw new Error(`unterminated list: ${echo(raw)}`);
    return value
      .slice(1, -1)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .map((s) => {
        const item = parseScalar(s);
        return typeof item === 'string' ? item : String(item);
      });
  }
  return parseScalar(raw);
}

/** Parses one scalar; a quoted scalar must close and be followed only by an optional comment. */
function parseScalar(raw: string): string | number | boolean | null {
  const quote = raw[0];
  if (quote === '"' || quote === "'") {
    const { value, end } = quote === '"' ? readDoubleQuoted(raw) : readSingleQuoted(raw);
    const rest = raw.slice(end);
    if (rest.trim() !== '' && !/^\s+#/.test(rest)) throw new Error(`unexpected text after quoted value: ${echo(raw)}`);
    return value;
  }
  const value = stripComment(raw).trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === '' || value === 'null' || value === '~') return null;
  if (/^-?\d+$/.test(value)) return Number(value);
  return value;
}

function readDoubleQuoted(raw: string): { value: string; end: number } {
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] === '\\') {
      i++;
      continue;
    }
    if (raw[i] === '"') {
      try {
        return { value: JSON.parse(raw.slice(0, i + 1)) as string, end: i + 1 };
      } catch {
        throw new Error(`invalid escape in quoted value: ${echo(raw)}`);
      }
    }
  }
  throw new Error(`unterminated quoted value: ${echo(raw)}`);
}

function readSingleQuoted(raw: string): { value: string; end: number } {
  let value = '';
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] !== "'") {
      value += raw[i];
    } else if (raw[i + 1] === "'") {
      value += "'";
      i++;
    } else {
      return { value, end: i + 1 };
    }
  }
  throw new Error(`unterminated quoted value: ${echo(raw)}`);
}

function stripComment(value: string): string {
  const index = value.search(/(^|\s)#/);
  return index < 0 ? value : value.slice(0, index);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
