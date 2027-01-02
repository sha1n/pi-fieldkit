export interface WorkerNoticeSplit {
  /** The notices in order of appearance, without the newlines typed around them. */
  notices: string[];
  /** The text with the notices removed, otherwise unchanged. */
  draft: string;
}

const REX_PREFIX = /\[rex-worker\] (?:settled|blocked|error|gone|timeout): /g;
const NOTICE_START = new RegExp(`${REX_PREFIX.source}|You have \\d+ (?:new )?orchestration message`, 'g');
const REX_SUFFIX = / \(worker [^\s()]+\)/g;
const ORCA_CHECK = /\sorchestration check(?:\s|$)/;
const ORCA_NEW = /You have \d+ orchestration messages?(?: \([^\s(),]+(?:, [^\s(),]+)*\))?\. Run `(?<check>[^`\n]+)`\./y;
const ORCA_REPEAT =
  /You have \d+ new orchestration messages?(?: \([^\s(),]+(?:, [^\s(),]+)*\))? after delivery (?<id>[^\s,]+), which you have not acknowledged\. If you no longer have it, run `(?<check>[^`\n]+)` to see it again; once it is handled, run `\k<check> --ack \k<id>`, then `\k<check>` for the new mail\./y;

/**
 * Returns a function that finds where a Rex notice ends, or -1, given the start of its title. Calls must pass
 * increasing positions: the next suffix and the last title start before it are kept between calls, so that many
 * notice prefixes before one suffix, or without any, do not each search the same text.
 */
function rexEndFinder(text: string): (titleStart: number) => number {
  let suffixStart = -1;
  let suffixEnd = -1;
  let lastTitleStart = -1;
  return (titleStart) => {
    // With an empty title, the space that ends the prefix also starts the suffix.
    const searchStart = titleStart - 1;
    if (suffixStart < searchStart) {
      REX_SUFFIX.lastIndex = searchStart;
      const suffix = REX_SUFFIX.exec(text);
      suffixStart = suffix ? suffix.index : Number.POSITIVE_INFINITY;
      suffixEnd = suffix ? REX_SUFFIX.lastIndex : -1;
      lastTitleStart = suffix ? findLastTitleStart(text, titleStart, suffixStart) : -1;
    }
    return titleStart === lastTitleStart ? suffixEnd : -1;
  };
}

/** Returns where the title of the last Rex prefix before `suffixStart` starts, or -1 if it is blank or not one line. */
function findLastTitleStart(text: string, firstTitleStart: number, suffixStart: number): number {
  let last = firstTitleStart;
  for (const prefix of text.slice(firstTitleStart, suffixStart + 1).matchAll(REX_PREFIX)) {
    last = firstTitleStart + prefix.index + prefix[0].length;
  }
  const title = text.slice(last, suffixStart);
  return title.trim() === '' || title.includes('\n') ? -1 : last;
}

function orcaEnd(text: string, start: number): number {
  for (const form of [ORCA_NEW, ORCA_REPEAT]) {
    form.lastIndex = start;
    // Looking for the subcommand inside the pattern would backtrack over a long command.
    const check = form.exec(text)?.groups?.check;
    if (check !== undefined && ORCA_CHECK.test(check)) return form.lastIndex;
  }
  return -1;
}

/** Separates the notices Orca and Rex type into the editor from the user's own text around them. */
export function splitWorkerNotices(text: string): WorkerNoticeSplit {
  const notices: string[] = [];
  const rexEnd = rexEndFinder(text);
  let draft = '';
  let from = 0;
  let prevIsRex = false;
  NOTICE_START.lastIndex = 0;
  for (let match = NOTICE_START.exec(text); match; match = NOTICE_START.exec(text)) {
    const start = match.index;
    const isRex = text[start] === '[';
    const end = isRex ? rexEnd(NOTICE_START.lastIndex) : orcaEnd(text, start);
    if (end < 0) continue;
    notices.push(text.slice(start, end));
    // Orca types a newline before and after its notice. Rex types none around a notice, but joins a batch with one
    // space; the keeper submits notices joined by LF, and pi puts a queued submission back into the editor on abort.
    const isRexBatchGap = prevIsRex && isRex && start - from === 1 && (text[from] === ' ' || text[from] === '\n');
    const draftEnd = isRexBatchGap || (!isRex && start > from && text[start - 1] === '\n') ? start - 1 : start;
    draft += text.slice(from, draftEnd);
    from = !isRex && text[end] === '\n' ? end + 1 : end;
    prevIsRex = isRex;
    NOTICE_START.lastIndex = from;
  }
  return { notices, draft: draft + text.slice(from) };
}
