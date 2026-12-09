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

const CONTROL_CHARS_EXCEPT_LF = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
const CONTROL_CHARS_EXCEPT_TAB_AND_LF = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * Removes control characters from untrusted multi-line text, keeping its line breaks (CRLF becomes LF), and its tabs
 * when `keepTabs` is set.
 */
export function stripControlCharsByLine(text: string, options: { keepTabs?: boolean } = {}): string {
  // Replacing instead of splitting into lines keeps a text of many lines from becoming as many strings.
  return text.replace(/\r\n/g, '\n').replace(options.keepTabs ? CONTROL_CHARS_EXCEPT_TAB_AND_LF : CONTROL_CHARS_EXCEPT_LF, '');
}

/** The index after the CSI sequence whose parameters start at `i`, or -1 when no final byte ends it. */
function csiEnd(text: string, i: number): number {
  while (i < text.length && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x3f) i++;
  while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++;
  return i < text.length && text.charCodeAt(i) >= 0x40 && text.charCodeAt(i) <= 0x7e ? i + 1 : -1;
}

/** The index after the ESC sequence whose intermediate bytes start at `i`, or -1 when no final byte ends it. */
function escEnd(text: string, i: number): number {
  while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++;
  return i < text.length && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x7e ? i + 1 : -1;
}

/** The index after the BEL or ST that ends the OSC string starting at `i`, or -1 when none does. */
function oscEnd(text: string, i: number): number {
  for (; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x07 || c === 0x9c) return i + 1;
    if (c === 0x1b && text[i + 1] === '\\') return i + 2;
  }
  return -1;
}

/**
 * Removes complete CSI and OSC sequences, with 7-bit or 8-bit introducers, and other complete ESC sequences, such as
 * a charset designation (`ESC ( B`) or `ESC 7`, so that removing control characters afterwards leaves no remnant
 * such as `[31m`. Incomplete sequences are left for {@link stripControlChars}. Runs in time linear in the length
 * of `text`.
 */
export function stripAnsi(text: string): string {
  let out = '';
  let from = 0;
  // Once an OSC string has no terminator after it, no later one has either; skipping the search keeps this linear.
  let unterminatedOsc = false;
  for (let i = 0; i < text.length; ) {
    const c = text.charCodeAt(i);
    let end = -1;
    if (c === 0x9b) end = csiEnd(text, i + 1);
    else if (c === 0x1b && text[i + 1] !== '[' && text[i + 1] !== ']') end = escEnd(text, i + 1);
    else if (c === 0x1b && text[i + 1] === '[') end = csiEnd(text, i + 2);
    else if (!unterminatedOsc && (c === 0x9d || (c === 0x1b && text[i + 1] === ']'))) {
      end = oscEnd(text, c === 0x9d ? i + 1 : i + 2);
      unterminatedOsc = end < 0;
    }
    if (end < 0) {
      i++;
      continue;
    }
    out += text.slice(from, i);
    from = i = end;
  }
  return out + text.slice(from);
}

const OSC8_INTRODUCER = '\x1b]8;';

/**
 * Removes every OSC 8 hyperlink sequence from `line`, keeping the linked text and any other escape sequence. A
 * sequence ends at BEL or ST (`ESC \`); an unterminated one is removed to the end of the line, as a terminal would
 * consume it.
 */
export function stripHyperlinks(line: string): string {
  let start = line.indexOf(OSC8_INTRODUCER);
  if (start < 0) return line;
  let out = '';
  let from = 0;
  while (start >= 0) {
    out += line.slice(from, start);
    let end = start + OSC8_INTRODUCER.length;
    while (end < line.length && line[end] !== '\x07' && !(line[end] === '\x1b' && line[end + 1] === '\\')) end++;
    from = end >= line.length ? line.length : end + (line[end] === '\x07' ? 1 : 2);
    start = line.indexOf(OSC8_INTRODUCER, from);
  }
  return out + line.slice(from);
}

/** The longest hyperlink target emitted, in UTF-16 code units; the same cap pi-tui's `hyperlink` applies. */
export const MAX_HYPERLINK_TARGET_LENGTH = 8192;

/** Whether `target` is an `https:` URL without control characters, at most {@link MAX_HYPERLINK_TARGET_LENGTH} long. */
function isAllowedTarget(target: unknown): target is string {
  if (typeof target !== 'string' || target.length > MAX_HYPERLINK_TARGET_LENGTH || stripControlChars(target) !== target) return false;
  try {
    return new URL(target).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * The only sanctioned way to emit an OSC 8 hyperlink (`test/hyperlink-policy.test.ts`). Wraps `text` in a link to
 * `target` when it is an `https:` URL without control characters, at most {@link MAX_HYPERLINK_TARGET_LENGTH} long;
 * otherwise returns `text` unchanged.
 */
export function hyperlink(text: string, target: unknown): string {
  if (!isAllowedTarget(target)) return text;
  return `\x1b]8;;${target}\x1b\\${text}\x1b]8;;\x1b\\`;
}

/**
 * Removes from `line` every OSC 8 sequence that opens a link to a target {@link hyperlink} would refuse, keeping the
 * linked text, the sequences that close a link and those that open an allowed one. For lines drawn by a component that
 * links targets from untrusted text, such as pi's Markdown. A sequence ends as in {@link stripHyperlinks}; an
 * unterminated one is removed to the end of the line.
 */
export function stripDisallowedHyperlinks(line: string): string {
  let start = line.indexOf(OSC8_INTRODUCER);
  if (start < 0) return line;
  let out = '';
  let from = 0;
  while (start >= 0) {
    out += line.slice(from, start);
    let end = start + OSC8_INTRODUCER.length;
    while (end < line.length && line[end] !== '\x07' && !(line[end] === '\x1b' && line[end + 1] === '\\')) end++;
    const next = end >= line.length ? line.length : end + (line[end] === '\x07' ? 1 : 2);
    if (end < line.length) {
      // The parameters end at the first `;`; the target is the rest.
      const body = line.slice(start + OSC8_INTRODUCER.length, end);
      const target = body.slice(body.indexOf(';') + 1);
      if (body.includes(';') && (target === '' || isAllowedTarget(target))) out += line.slice(start, next);
    }
    from = next;
    start = line.indexOf(OSC8_INTRODUCER, from);
  }
  return out + line.slice(from);
}
