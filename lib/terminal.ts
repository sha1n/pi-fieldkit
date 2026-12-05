const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/** Removes C0 controls, DEL and C1 controls, which a terminal could interpret as escape sequences. */
export function stripControlChars(text: string): string {
  return text.replace(CONTROL_CHARS, '');
}

/** Makes an untrusted string safe for one terminal row: whitespace runs, newlines included, become one space, and control characters are removed. */
export function singleLine(text: string): string {
  // Collapse whitespace first: stripControlChars deletes `\n` without leaving a separator.
  return stripControlChars(text.replace(/\s+/g, ' ')).trim();
}

const CONTROL_CHARS_EXCEPT_TAB = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g;

/** Removes control characters from untrusted multi-line text, keeping its line breaks, and its tabs when `keepTabs` is set. */
export function stripControlCharsByLine(text: string, options: { keepTabs?: boolean } = {}): string {
  const strip = options.keepTabs ? (line: string) => line.replace(CONTROL_CHARS_EXCEPT_TAB, '') : stripControlChars;
  return text.split(/\r?\n/).map(strip).join('\n');
}
