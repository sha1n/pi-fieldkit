const PANE = 'block:01a29dd3-acae-7700-8f67-e944416cd03d';
const CHECK = 'orca orchestration check --run run_1 --terminal term_2';

interface OrcaNotice {
  count?: number;
  /** Follows the message count, with its leading space, such as ` (msg_1, msg_2)`. */
  ids?: string;
  check?: string;
}

const messages = (count: number) => (count === 1 ? 'message' : 'messages');

/** A notice as Rex types it into the terminal, without a newline around it. */
export const rexNotice = ({ event = 'settled', title = 'Fix the footer', pane = PANE } = {}) =>
  `[rex-worker] ${event}: ${title} (worker ${pane})`;

/** The text of Orca's first notice for new messages; Orca types a newline before and after it. */
export const orcaNotice = ({ count = 1, ids = '', check = CHECK }: OrcaNotice = {}) =>
  `You have ${count} orchestration ${messages(count)}${ids}. Run \`${check}\`.`;

/** The text of Orca's notice for messages that arrived after an unacknowledged delivery. */
export const orcaRepeatNotice = ({ count = 2, ids = '', check = CHECK }: OrcaNotice = {}) =>
  `You have ${count} new orchestration ${messages(count)}${ids} after delivery dlv_7, which you have not acknowledged. ` +
  `If you no longer have it, run \`${check}\` to see it again; once it is handled, run \`${check} --ack dlv_7\`, ` +
  `then \`${check}\` for the new mail.`;
