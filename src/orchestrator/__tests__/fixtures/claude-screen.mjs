/** Claude Code's screen as recorded, with made-up text. */

const RULE = '─'.repeat(120);
const NBSP = '\u00a0';

export const MODE = '  ⏵⏵ auto mode on (shift+tab to cycle)';
export const MODE_BUSY = `${MODE} · esc to interrupt`;
export const SPINNER = '✽ Percolating… (12s · ↓ 916 tokens)';
export const QUEUED = '  ⎿  Queued · ctrl+x ctrl+s to send now';
export const QUEUED_PROMPT = 'Press up to edit queued messages';
export const DONE = '✻ Simmered for 20s · done 15:14';

/** An earlier turn that ended. */
export const EARLIER = [
  '❯ What is left?',
  '',
  '● Nothing is left.',
  '',
  '✻ Simmered for 3s · done 15:02',
];

/**
 * @param {string} text - A message Claude Code took
 * @returns {string[]} Its rows in the transcript
 */
export const message = text => `❯ ${text.replaceAll('\n', '\n  ')}`.split('\n');

/**
 * @param {string[]} transcript - Rows above the input box
 * @param {{ input?: string, footer?: string }} [box] - What the box holds and
 * the last row under it
 * @returns {string} The pane
 */
export const claudeScreen = (transcript, { input = '', footer = MODE } = {}) =>
  [
    ...transcript,
    '',
    RULE,
    input ? `❯${NBSP}${input}` : '❯',
    RULE,
    '  5h 1% · week 23%',
    footer,
    '',
  ].join('\n');
