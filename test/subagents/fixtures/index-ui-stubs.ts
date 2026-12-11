// index.ts loads the tools, the panel, and the transcript viewer together, so its UI tests
// need one stub per package with the union of the documented exports those modules use
// (./pi-stubs.ts and ./viewer-stubs.ts each cover only part). Hooks registered later are
// consulted first, so these win over ./pi-stubs.ts.
import { registerHooks } from 'node:module';
import { registerPiStubs } from './pi-stubs.ts';

const module = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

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
export const truncateToWidth = (text, width) => text.slice(0, width);
export const visibleWidth = (text) => text.length;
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

export const Key = {
  escape: 'escape', esc: 'esc', enter: 'enter', up: 'up', down: 'down', left: 'left', right: 'right',
  home: 'home', end: 'end', pageUp: 'pageUp', pageDown: 'pageDown',
  ctrl: (key) => 'ctrl+' + key, shift: (key) => 'shift+' + key, alt: (key) => 'alt+' + key,
};
`);

const PI_CODING_AGENT = module(`
export const defineTool = (tool) => tool;
export const getMarkdownTheme = () => ({});
export const rawKeyHint = (key, description) => key + ' ' + description;
export const CONFIG_DIR_NAME = '.pi';
// pi resolves its agent directory from PI_CODING_AGENT_DIR first; tests point it at a temp dir.
export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR ?? '/nonexistent-pi-agent-dir';
// pi's trust store with nothing saved; tests inject the trust facts instead of reading it.
export class ProjectTrustStore {
  get() { return null; }
}
export const parseArgs = (args) => {
  const result = { messages: [], fileArgs: [], unknownFlags: new Map() };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === '-e' || arg === '--extension') && i + 1 < args.length) {
      result.extensions = [...(result.extensions ?? []), args[++i]];
    } else if (arg === '--no-extensions' || arg === '-ne') {
      result.noExtensions = true;
    } else if (!arg.startsWith('-')) {
      result.messages.push(arg);
    }
  }
  return result;
};
export const parseSessionEntries = () => [];
export const buildSessionContext = () => ({ messages: [], thinkingLevel: 'off', model: null });
const textOf = (message) => {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block && block.type === 'text').map((block) => block.text).join('\\n');
};
export class UserMessageComponent {
  constructor(text) { this.text = String(text); }
  invalidate() {}
  render() { return this.text.split('\\n').map((line) => 'user: ' + line); }
}
export class AssistantMessageComponent {
  constructor(message) { this.message = message; }
  updateContent(message) { this.message = message; }
  invalidate() {}
  render() {
    const text = textOf(this.message);
    return text === '' ? [] : text.split('\\n').map((line) => 'assistant: ' + line);
  }
}
export class ToolExecutionComponent {
  constructor(toolName) { this.toolName = toolName; this.state = 'pending'; this.expanded = false; }
  updateArgs() {}
  markExecutionStarted() {}
  setArgsComplete() {}
  updateResult(result, isPartial = false) { this.state = isPartial ? 'partial' : result?.isError ? 'error' : 'done'; }
  setExpanded(expanded) { this.expanded = expanded; }
  invalidate() {}
  render() { return ['tool ' + this.toolName + ' ' + this.state]; }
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

const STUBS: Record<string, string> = {
  '@earendil-works/pi-tui': PI_TUI,
  '@earendil-works/pi-coding-agent': PI_CODING_AGENT,
};

let registered = false;

export function registerIndexUiStubs(): void {
  registerPiStubs();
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

export const UI_KEYS = {
  up: '\x1b[A',
  down: '\x1b[B',
  enter: '\r',
  escape: '\x1b',
} as const;

const BINDINGS: Record<string, string> = {
  'tui.select.up': UI_KEYS.up,
  'tui.select.down': UI_KEYS.down,
  'tui.select.confirm': UI_KEYS.enter,
  'tui.select.cancel': UI_KEYS.escape,
};

/** The KeybindingsManager handed to `ctx.ui.custom()` factories, with pi's default select bindings. */
export const uiKeybindings = {
  matches: (data: string, id: string) => BINDINGS[id] === data,
};

/** A theme whose styling is visible in the text, to tell styled lines from plain ones. */
export const markingTheme = {
  fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
  bg: (color: string, text: string) => `<bg:${color}>${text}</bg:${color}>`,
  bold: (text: string) => `<b>${text}</b>`,
  italic: (text: string) => `<i>${text}</i>`,
  underline: (text: string) => `<u>${text}</u>`,
  strikethrough: (text: string) => `<s>${text}</s>`,
  dim: (text: string) => `<dim>${text}</dim>`,
};
