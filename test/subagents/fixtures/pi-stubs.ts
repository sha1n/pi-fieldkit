// pi provides these packages at runtime; tests run without pi installed. The
// stubs cover the documented exports the subagents tools and renderers use.
import { registerHooks } from 'node:module';
import type { Theme } from '@earendil-works/pi-coding-agent';

const module = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

const TYPEBOX = module(`
const OPTIONAL = '~optional';
const of = (type) => (options = {}) => ({ ...options, type });
export const Type = {
  Object: (properties, options = {}) => ({
    ...options,
    type: 'object',
    properties,
    required: Object.keys(properties).filter((key) => !properties[key][OPTIONAL]),
  }),
  String: of('string'),
  Boolean: of('boolean'),
  Number: of('number'),
  Integer: of('integer'),
  Optional: (schema) => ({ ...schema, [OPTIONAL]: true }),
  Literal: (value, options = {}) => ({ ...options, const: value }),
  Union: (anyOf, options = {}) => ({ ...options, anyOf }),
  Array: (items, options = {}) => ({ ...options, type: 'array', items }),
};
export default { Type };
`);

const PI_TUI = module(`
class Lines {
  constructor(text = '') { this.text = String(text); }
  setText(text) { this.text = String(text); }
  invalidate() {}
  render() { return this.text.split('\\n'); }
}
export class Text extends Lines {
  constructor(text = '', paddingX = 0, paddingY = 0) { super(text); }
}
export class Markdown extends Lines {
  constructor(text = '', paddingX = 0, paddingY = 0, theme) { super(text); }
}
export class Container {
  constructor() { this.children = []; }
  addChild(child) { this.children.push(child); }
  removeChild(child) { this.children = this.children.filter((c) => c !== child); }
  clear() { this.children = []; }
  invalidate() {}
  render(width) { return this.children.flatMap((child) => child.render(width)); }
}
export class Spacer {
  constructor(lines = 1) { this.lines = lines; }
  invalidate() {}
  render() { return Array.from({ length: this.lines }, () => ''); }
}
// Approximates pi-tui's terminal cell width: wide East Asian characters take two
// cells and zero-width characters none, so column alignment can be checked.
const WIDE = /[\\u1100-\\u115f\\u2e80-\\ua4cf\\uac00-\\ud7a3\\uf900-\\ufaff\\ufe30-\\ufe4f\\uff00-\\uff60\\uffe0-\\uffe6\\u{1f300}-\\u{1f64f}\\u{1f900}-\\u{1f9ff}\\u{20000}-\\u{3fffd}]/u;
const ZERO_WIDTH = /[\\p{Mn}\\p{Me}\\u200b-\\u200f\\u2060\\ufeff]/u;
export const visibleWidth = (text) => {
  let width = 0;
  for (const char of text) width += ZERO_WIDTH.test(char) ? 0 : WIDE.test(char) ? 2 : 1;
  return width;
};
// Cuts at terminal cells, as pi-tui does, so a wide character never overflows the width.
export const truncateToWidth = (text, width) => {
  let out = '';
  let used = 0;
  for (const char of text) {
    const cells = visibleWidth(char);
    if (used + cells > width) break;
    out += char;
    used += cells;
  }
  return out;
};
export const rawKeyHint = (key, description) => key + ' ' + description;
const SEQUENCES = {
  escape: ['\\x1b'], esc: ['\\x1b'], enter: ['\\r'],
  up: ['\\x1b[A'], down: ['\\x1b[B'], right: ['\\x1b[C'], left: ['\\x1b[D'],
  home: ['\\x1b[H', '\\x1b[1~'], end: ['\\x1b[F', '\\x1b[4~', '\\x1bOF'],
  pageUp: ['\\x1b[5~'], pageDown: ['\\x1b[6~'],
};
export const matchesKey = (data, keyId) => (SEQUENCES[keyId] ?? []).includes(data);
// pi decodes a printable key the Kitty keyboard protocol sent as CSI <codepoint> u.
export const decodeKittyPrintable = (data) => {
  const match = /^\\x1b\\[(\\d+)u$/.exec(data);
  return match ? String.fromCodePoint(Number(match[1])) : undefined;
};

`);

const PI_CODING_AGENT = module(`
export const defineTool = (tool) => tool;
export const getMarkdownTheme = () => ({});
export const rawKeyHint = (key, description) => key + ' ' + description;
// Records every call, so tests can check that extension flags come from pi's own parser.
export const parseArgsCalls = [];
export const parseArgs = (args) => {
  parseArgsCalls.push([...args]);
  const result = { messages: [], fileArgs: [], unknownFlags: new Map() };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === '-e' || arg === '--extension') && i + 1 < args.length) {
      result.extensions = [...(result.extensions ?? []), args[++i]];
    } else if (arg === '--no-extensions' || arg === '-ne') {
      result.noExtensions = true;
    } else if (arg === '--no-mcp') {
      result.noMcp = true;
    } else if (arg === '--no-skills' || arg === '-ns') {
      result.noSkills = true;
    } else if (arg === '--no-context-files' || arg === '-nc') {
      result.noContextFiles = true;
    } else if (arg === '--offline') {
      result.offline = true;
    } else if (!arg.startsWith('-')) {
      result.messages.push(arg);
    }
  }
  return result;
};
// pi's trust store with nothing saved; tests inject the trust facts instead of reading it.
export class ProjectTrustStore {
  get() { return null; }
}
// Inert stand-ins for the transcript viewer's message components and built-in tool definitions.
class MessageLines {
  invalidate() {}
  render() { return []; }
}
export class UserMessageComponent extends MessageLines {}
export class AssistantMessageComponent extends MessageLines {
  updateContent() {}
}
export class ToolExecutionComponent extends MessageLines {
  updateArgs() {}
  markExecutionStarted() {}
  setArgsComplete() {}
  updateResult() {}
  setExpanded() {}
}
const definition = (name) => (cwd) => ({ name, cwd, builtin: true });
export const createReadToolDefinition = definition('read');
export const createBashToolDefinition = definition('bash');
export const createEditToolDefinition = definition('edit');
export const createWriteToolDefinition = definition('write');
export const createGrepToolDefinition = definition('grep');
export const createFindToolDefinition = definition('find');
export const createLsToolDefinition = definition('ls');
`);

const PI_AI = module(`
export const StringEnum = (values, options = {}) => ({ ...options, type: 'string', enum: [...values] });
`);

const STUBS: Record<string, string> = {
  typebox: TYPEBOX,
  '@earendil-works/pi-tui': PI_TUI,
  '@earendil-works/pi-coding-agent': PI_CODING_AGENT,
  '@earendil-works/pi-ai': PI_AI,
};

/**
 * Imports the stub registered for a pi package, typed as the caller declares. The stubs export
 * test-only members, such as `viewerStubLog`, that pi's declarations lack, so the type cannot be checked.
 */
export const importStub = async <T>(specifier: '@earendil-works/pi-coding-agent' | '@earendil-works/pi-tui'): Promise<T> =>
  (await import(specifier)) as T;

let registered = false;

export function registerPiStubs(): void {
  if (registered) return;
  registered = true;
  registerHooks({
    resolve(specifier, context, next) {
      const url = STUBS[specifier];
      if (url) return { url, shortCircuit: true };
      return next(specifier, context);
    },
  });
}

/** A theme that leaves text unstyled, so renderer output can be compared as plain text. */
export const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  strikethrough: (text: string) => text,
  dim: (text: string) => text,
};

/**
 * `plainTheme` as pi's `Theme`, for renderers typed against it. `Theme` is a class with private
 * members, so no object literal can satisfy it; `satisfies` still checks the methods renderers call.
 */
export const plainPiTheme = plainTheme satisfies Pick<
  Theme,
  'fg' | 'bg' | 'bold' | 'italic' | 'underline' | 'strikethrough'
> as unknown as Theme;
