import assert from 'node:assert/strict';
import { stripVTControlCharacters } from 'node:util';

/** A theme that records its styling in the text: `<color>text</>` and `[b]text[/b]`. */
export const recordingTheme = {
  fg: (color: string, text: string) => `<${color}>${text}</>`,
  bold: (text: string) => `[b]${text}[/b]`,
};

const MARK = /<([a-zA-Z]+)>|<\/>/g;

/** The text of a line drawn with `recordingTheme`, without its marks and without escape sequences. */
export function unmarked(line: string): string {
  return stripVTControlCharacters(line).replaceAll('[b]', '').replaceAll('[/b]', '').replace(MARK, '');
}

/**
 * The theme colors of the visible characters of `fragment` in a line drawn with `recordingTheme`, without
 * duplicates; `undefined` stands for unstyled characters. Spaces are not counted, so padding may sit inside
 * or outside a styled span.
 */
export function colorsOf(line: string, fragment: string): Array<string | undefined> {
  const source = stripVTControlCharacters(line).replaceAll('[b]', '').replaceAll('[/b]', '');
  let text = '';
  const colors: Array<string | undefined> = [];
  const open: string[] = [];
  let at = 0;
  const take = (end: number) => {
    for (let i = at; i < end; i++) {
      text += source[i];
      colors.push(open.at(-1));
    }
  };
  for (const mark of source.matchAll(MARK)) {
    take(mark.index);
    at = mark.index + mark[0].length;
    if (mark[1] === undefined) open.pop();
    else open.push(mark[1]);
  }
  take(source.length);
  const start = text.indexOf(fragment);
  assert.ok(start >= 0, `${JSON.stringify(fragment)} in ${JSON.stringify(text)}`);
  const found = new Set<string | undefined>();
  for (let i = start; i < start + fragment.length; i++) if (text[i] !== ' ') found.add(colors[i]);
  return [...found];
}
