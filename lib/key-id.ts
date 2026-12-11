// pi-tui's key grammar (keys.ts `KeyId` and `parseKeyId`), which it does not export as a runtime check.
const MODIFIERS = ['shift', 'alt', 'ctrl', 'super'] as const;
const SPECIAL_KEYS =
  'escape esc enter return tab space backspace delete insert clear home end pageup pagedown up down left right f1 f2 f3 f4 f5 f6 f7 f8 f9 f10 f11 f12';
const BASE_KEYS: ReadonlySet<string> = new Set([
  ..."abcdefghijklmnopqrstuvwxyz0123456789`-=[]\\;',./!@#$%^&*()_+|~{}:<>?",
  ...SPECIAL_KEYS.split(' '),
]);
/** Longer than the longest key id, `ctrl+shift+alt+super+backspace`, so that a huge value is not scanned. */
const MAX_KEY_ID_LENGTH = 64;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

/**
 * Whether `value` names a key pi can bind: modifiers, each at most once, then one key, such as `ctrl+alt+c`, in any
 * ASCII letter case. Stricter than pi, which lowercases first: a non-ASCII character that lowercases to an ASCII one
 * is rejected.
 */
export function isKeyId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_KEY_ID_LENGTH || !PRINTABLE_ASCII.test(value)) return false;
  let key = value.toLowerCase();
  const used = new Set<string>();
  for (;;) {
    const modifier = MODIFIERS.find((name) => key.startsWith(`${name}+`));
    if (!modifier) break;
    if (used.has(modifier)) return false;
    used.add(modifier);
    key = key.slice(modifier.length + 1);
  }
  return BASE_KEYS.has(key);
}

const KEY_ALIASES: Record<string, string> = { esc: 'escape', return: 'enter' };

/**
 * One spelling for every key id that names the same key: lowercase, the modifiers in a fixed order, and pi's
 * aliases folded, so that `Alt+Ctrl+Esc` and `ctrl+alt+escape` compare equal. `value` passes {@link isKeyId}.
 */
export function canonicalKeyId(value: string): string {
  let key = value.toLowerCase();
  const used = new Set<string>();
  for (;;) {
    const modifier = MODIFIERS.find((name) => key.startsWith(`${name}+`));
    if (!modifier) break;
    used.add(modifier);
    key = key.slice(modifier.length + 1);
  }
  return [...MODIFIERS.filter((name) => used.has(name)), KEY_ALIASES[key] ?? key].join('+');
}
