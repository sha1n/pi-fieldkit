import { singleLine } from '../../lib/terminal.ts';

export type WebSearchErrorKind = 'input' | 'config' | 'auth' | 'quota' | 'unavailable' | 'contract' | 'upstream' | 'timeout' | 'aborted';

/** Kinds the user must act on; the extension surfaces them in the UI as well as to the model. */
const LOUD_KINDS: ReadonlySet<WebSearchErrorKind> = new Set(['contract', 'auth', 'config']);

/** The longest text from a remote service in one error message, in UTF-16 code units, so the remedy after it stays readable. */
export const MAX_REMOTE_DETAIL_CHARS = 200;

/** The longest notification text, in UTF-16 code units; a backstop, as remote text is already cut to {@link MAX_REMOTE_DETAIL_CHARS}. */
export const MAX_NOTIFY_CHARS = 1000;

/**
 * `text` as one line without control characters, passed through `redact`, at most `max` long; a longer line is cut and
 * ends in `…`. Redaction runs after normalising, so a control character cannot hide a credential, and before the cut,
 * so no cut part of one survives.
 */
function boundedLine(text: string, max: number, redact: (text: string) => string): string {
  const line = redact(singleLine(text));
  if (line.length <= max) return line;
  // A cut between the halves of a surrogate pair would leave an unpaired surrogate.
  const cut = line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '');
  return `${cut.trimEnd()}…`;
}

/** `text` as one line without control characters, at most `max` UTF-16 code units long; a longer line ends in `…`. */
export function cutLine(text: string, max: number): string {
  return boundedLine(text, max, (line) => line);
}

/**
 * The shortest credential a {@link Redactor} replaces. A shorter one (e.g. `data`) would match ordinary text, so it is
 * left in place.
 */
export const MIN_REDACTED_KEY_CHARS = 8;

/** No longer than {@link MIN_REDACTED_KEY_CHARS}, so redaction never makes text longer and every cap still holds. */
const REDACTED = '[secret]';

/**
 * Removes one search's credential from text as it leaves WebSearch. Responses are parsed unaltered, so protocol values
 * stay intact; remote details pass through {@link detail} before they are cut, and every text WebSearch emits passes
 * through {@link text} once more at its output boundary. A credential shorter than {@link MIN_REDACTED_KEY_CHARS} is
 * not redacted.
 */
export class Redactor {
  private readonly credential: string;

  constructor(credential: string) {
    this.credential = credential;
  }

  /**
   * `text` with every occurrence of the credential replaced by `[secret]`, or by a run of a character the credential
   * lacks when the credential overlaps `[secret]`.
   */
  text(text: string): string {
    if (this.credential.length < MIN_REDACTED_KEY_CHARS) return text;
    const redacted = text.replaceAll(this.credential, REDACTED);
    if (!redacted.includes(this.credential)) return redacted;
    // The credential contains a character the fill lacks, so no occurrence can include a fill character; every
    // occurrence inside the unreplaced gaps was already replaced, so the output cannot contain the credential. The fill
    // is ASCII unless the credential holds all 94 printable ASCII characters; then it is at least 94 bytes long and
    // eight 3-byte BMP fill characters (24 bytes) are shorter, so text never grows in characters or bytes.
    return text.replaceAll(this.credential, fillCharacter(this.credential).repeat(REDACTED.length));
  }

  /**
   * Decoded text from a remote service (an error message field, a stream error message) as it may enter an error
   * message: normalised, redacted, then cut.
   */
  detail(text: string): string {
    return boundedLine(text, MAX_REMOTE_DETAIL_CHARS, (line) => this.text(line));
  }
}

const PREFERRED_FILLS = '*#~';
const PRINTABLE_ASCII = Array.from({ length: 0x7e - 0x21 + 1 }, (_, i) => String.fromCharCode(0x21 + i)).join('');
const ASCII_FILLS = PREFERRED_FILLS + [...PRINTABLE_ASCII].filter((c) => !PREFERRED_FILLS.includes(c)).join('');
const FIRST_NON_ASCII_FILL = 0x2580;

/** A character that does not occur in `credential`. */
function fillCharacter(credential: string): string {
  const ascii = [...ASCII_FILLS].find((candidate) => !credential.includes(candidate));
  if (ascii !== undefined) return ascii;
  let codePoint = FIRST_NON_ASCII_FILL;
  while (credential.includes(String.fromCodePoint(codePoint))) codePoint++;
  return String.fromCodePoint(codePoint);
}

/**
 * `message` as one line without control characters, with the credential of `redactor` replaced, at most
 * {@link MAX_NOTIFY_CHARS} long, for `ctx.ui.notify`.
 */
export function notifyText(message: string, redactor: Redactor = new Redactor('')): string {
  return boundedLine(message, MAX_NOTIFY_CHARS, (line) => redactor.text(line));
}

export const TURN_OFF_HINT =
  'Turn WebSearch off with `/websearch off` (this session) or `"webSearch": { "enabled": false }` in settings.json (permanently).';

const OPENAI_CONTRACT_REMEDY = `OpenAI's ChatGPT-plan Responses API no longer behaves as WebSearch expects: the contract changed or the preview ended. ${TURN_OFF_HINT}`;

export class WebSearchError extends Error {
  readonly kind: WebSearchErrorKind;
  readonly loud: boolean;
  /** The message without the `WebSearch failed (kind):` prefix and the remedy. */
  readonly detail: string;

  /**
   * `remedy` is appended to the message. It defaults to the OpenAI-route remedy for `contract` errors and to none
   * otherwise; native routes pass their own.
   */
  constructor(kind: WebSearchErrorKind, detail: string, remedy: string = kind === 'contract' ? OPENAI_CONTRACT_REMEDY : '') {
    super(`WebSearch failed (${kind}): ${detail}${remedy ? ` ${remedy}` : ''}`);
    this.name = 'WebSearchError';
    this.kind = kind;
    this.loud = LOUD_KINDS.has(kind);
    this.detail = detail;
  }

  /** This error with the credential of `redactor` replaced in its message and detail. */
  redacted(redactor: Redactor): WebSearchError {
    const copy = new WebSearchError(this.kind, redactor.text(this.detail), '');
    copy.message = redactor.text(this.message);
    copy.stack = this.stack === undefined ? undefined : redactor.text(this.stack);
    return copy;
  }
}
