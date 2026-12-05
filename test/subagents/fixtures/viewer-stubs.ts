// The transcript viewer draws pi's message components and reads raw keys with
// `matchesKey`. These stubs extend ./pi-stubs.ts (registered first) with those
// documented exports; hooks registered later are consulted first.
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
  escape: ['\\x1b'],
  esc: ['\\x1b'],
  enter: ['\\r'],
  up: ['\\x1b[A'],
  down: ['\\x1b[B'],
  right: ['\\x1b[C'],
  left: ['\\x1b[D'],
  home: ['\\x1b[H', '\\x1b[1~'],
  end: ['\\x1b[F', '\\x1b[4~', '\\x1bOF'],
  pageUp: ['\\x1b[5~'],
  pageDown: ['\\x1b[6~'],
};
export const matchesKey = (data, keyId) => (SEQUENCES[keyId] ?? []).includes(data);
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

/** Every message component the viewer constructed, in order. */
export const viewerStubLog = { users: [], assistants: [], tools: [] };

const textOf = (message) => {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block && block.type === 'text').map((block) => block.text).join('\\n');
};

export class UserMessageComponent {
  constructor(text, markdownTheme) {
    this.text = String(text);
    viewerStubLog.users.push(this);
  }
  invalidate() {}
  render() { return this.text.split('\\n').map((line) => 'user: ' + line); }
}

export class AssistantMessageComponent {
  constructor(message, hideThinkingBlock, markdownTheme) {
    this.message = message;
    this.streaming = false;
    viewerStubLog.assistants.push(this);
  }
  updateContent(message, isStreaming = false) {
    this.message = message;
    this.streaming = isStreaming;
  }
  invalidate() {}
  render() {
    const text = textOf(this.message);
    return text === '' ? [] : text.split('\\n').map((line) => 'assistant: ' + line);
  }
}

export class ToolExecutionComponent {
  constructor(toolName, toolCallId, args, options, toolDefinition, ui, cwd) {
    Object.assign(this, { toolName, toolCallId, args, options, toolDefinition, ui, cwd });
    this.state = 'pending';
    this.expanded = false;
    viewerStubLog.tools.push(this);
  }
  updateArgs(args) { this.args = args; }
  markExecutionStarted() {}
  setArgsComplete() {}
  updateResult(result, isPartial = false) {
    this.result = result;
    this.state = isPartial ? 'partial' : result?.isError ? 'error' : 'done';
  }
  setExpanded(expanded) { this.expanded = expanded; }
  invalidate() {}
  render() { return ['tool ' + this.toolName + ' ' + this.state + ' expanded=' + this.expanded]; }
  /**
   * What pi 1.7.0 would draw, by the paths that reach the terminal: built-in renderers draw argument
   * strings and result details raw (bash.js formatShellCall, render-utils formatToolCallWithArgs expanded,
   * edit's details.diff); a tool without a definition draws its name raw as the title and JSON.stringify(args); result text goes
   * through getTextOutput, which strips ANSI sequences and C0 controls but keeps DEL and C1 controls; with images off, an image block draws its mimeType raw (imageFallback).
   */
  piView() {
    const strings = (value) => typeof value === 'string' ? [value]
      : Array.isArray(value) ? value.flatMap(strings)
      : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
    const call = this.toolDefinition
      ? (this.toolName === 'bash' ? ['$ ' + this.args?.command] : strings(this.args))
      : [this.toolName, JSON.stringify(this.args, null, 2)];
    const content = this.result?.content ?? [];
    const text = content.filter((c) => c.type === 'text').map((c) => piTextOutput(c.text)).join('\\n');
    const images = content.filter((c) => c.type === 'image').map((c) => '[Image: ' + (c.mimeType ?? 'image/unknown') + ']');
    const details = this.toolDefinition ? strings(this.result?.details) : [];
    return [...call, text, ...images, ...details].join('\\n').split('\\n');
  }
}

const ANSI = /\\x1b\\][\\s\\S]*?(?:\\x07|\\x1b\\\\|\\x9c)|[\\x1b\\x9b][[\\]()#;?]*(?:\\d{1,4}(?:[;:]\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]/g;
const piTextOutput = (text) => text.replace(ANSI, '').replace(/[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F]/g, '').replace(/\\r/g, '');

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

export function registerViewerStubs(): void {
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

export interface StubTool {
  toolName: string;
  toolCallId: string;
  toolDefinition: unknown;
  cwd: string;
  state: 'pending' | 'partial' | 'done' | 'error';
  expanded: boolean;
}

export interface ViewerStubLog {
  users: unknown[];
  assistants: unknown[];
  tools: StubTool[];
}

export const VIEWER_KEYS = {
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  pageUp: '\x1b[5~',
  pageDown: '\x1b[6~',
  end: '\x1b[F',
  home: '\x1b[H',
  escape: '\x1b',
} as const;

const BINDINGS: Record<string, string> = {
  'tui.select.up': VIEWER_KEYS.up,
  'tui.select.down': VIEWER_KEYS.down,
  'tui.select.pageUp': VIEWER_KEYS.pageUp,
  'tui.select.pageDown': VIEWER_KEYS.pageDown,
  'tui.select.cancel': VIEWER_KEYS.escape,
};

/** The injected KeybindingsManager with pi's default select bindings. */
export const viewerKeybindings = {
  matches: (data: string, id: string) => BINDINGS[id] === data,
};
