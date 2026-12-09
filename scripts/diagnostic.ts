import { singleLine, stripAnsi } from '../lib/terminal.ts';

/** The most UTF-16 code units `diagnosticField` returns, its trailing ellipsis included. */
export const MAX_DIAGNOSTIC_FIELD_CHARS = 500;

/**
 * Makes an untrusted value safe to print as one field of a diagnostic line: escape sequences and control characters
 * are removed, line breaks and other whitespace runs become one space, and a result longer than
 * `MAX_DIAGNOSTIC_FIELD_CHARS` is cut to that length, ending in `…`, without splitting a surrogate pair.
 */
export function diagnosticField(text: string): string {
  const clean = singleLine(stripAnsi(text)).toWellFormed();
  if (clean.length <= MAX_DIAGNOSTIC_FIELD_CHARS) return clean;
  let end = MAX_DIAGNOSTIC_FIELD_CHARS - 1;
  const last = clean.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${clean.slice(0, end)}…`;
}
