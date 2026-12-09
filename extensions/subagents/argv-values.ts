/** Rules for values a subagent definition or a stored run places in the child's argv. */

export const MAX_MODEL_CHARS = 256;
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f-\u009f]/;

/** pi's `--thinking` levels (`VALID_THINKING_LEVELS` in its `cli/args.js`); pi matches them case-sensitively. */
export const THINKING_LEVELS: readonly string[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Whether a model or provider can be the value of `--model` or `--provider` without being read as an option. */
export function isModelArgument(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_MODEL_CHARS &&
    !value.startsWith('-') &&
    !WHITESPACE_OR_CONTROL.test(value)
  );
}

export function isThinkingLevel(value: unknown): value is string {
  return typeof value === 'string' && THINKING_LEVELS.includes(value);
}

/**
 * A `tools` or `disallowedTools` entry: pi's `--tools` splits on commas and reads `+name`/`-name` as modifiers of its
 * default tool set, and a control character or line terminator has no place in an argument naming a tool.
 */
export function isPlainToolName(entry: string): boolean {
  return entry.length > 0 && !WHITESPACE_OR_CONTROL.test(entry) && !entry.includes(',') && !/^[+-]/.test(entry);
}
