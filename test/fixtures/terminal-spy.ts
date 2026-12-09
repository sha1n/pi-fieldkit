// lib/terminal.ts as a module under test sees it when a test redirects that module's import here: the same
// functions, with the argument of each call to the sanitizers below recorded.
import * as terminal from '../../lib/terminal.ts';

export * from '../../lib/terminal.ts';

export const terminalCalls: { name: 'stripAnsi' | 'stripControlCharsByLine' | 'singleLine'; text: string }[] = [];

export function stripAnsi(text: string): string {
  terminalCalls.push({ name: 'stripAnsi', text });
  return terminal.stripAnsi(text);
}

export function stripControlCharsByLine(...args: Parameters<typeof terminal.stripControlCharsByLine>): string {
  terminalCalls.push({ name: 'stripControlCharsByLine', text: args[0] });
  return terminal.stripControlCharsByLine(...args);
}

export function singleLine(text: string): string {
  terminalCalls.push({ name: 'singleLine', text });
  return terminal.singleLine(text);
}
