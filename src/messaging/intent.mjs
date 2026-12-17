import { MAX_COMMAND_ARGS } from './constants.mjs';

/** @import { ApprovalAnswer, Command } from './types.d.ts' */
/**
 * Reading what a chat message means: approval answers, refs and commands.
 */

const YES_WORDS = 'yes|y|ok|approve|approved|lgtm';
const NO_WORDS = 'no|n|deny|denied|reject|rejected';
/**
 * A word boundary that knows accented letters: "não" is not "n" followed by
 * something.
 */
const END = '(?![\\p{L}\\p{N}])';
const INTENT_WORD = `(?:${YES_WORDS}|${NO_WORDS})${END}`;
const YES = new RegExp(`^\\s*(?:${YES_WORDS})${END}`, 'iu');
const NO = new RegExp(`^\\s*(?:${NO_WORDS})${END}`, 'iu');
const LEADING_INTENT = new RegExp(`^\\s*${INTENT_WORD}`, 'iu');
const LEADING_PHONE_MENTIONS = /^\s*(?:@\d{5,}[\s,:]*)+/;
const LEADING_NAME_MENTION = new RegExp(
  `^\\s*@[^\\s@]+(?:\\s+[^\\s@]+){0,3}?[\\s,:]+(?=${INTENT_WORD})`,
  'iu'
);
/**
 * The approval ref alphabet (src/core/ids.mjs) without the letters that are
 * never used: I, L, O, U.
 */
const REF_TOKEN =
  /(?<![\p{L}\p{N}])([A-HJKMNP-TV-Z2-9]{4}|[A-HJKMNP-TV-Z2-9]{6})(?![\p{L}\p{N}])/giu;
const BARE_ANSWER = new RegExp(
  `^\\s*${INTENT_WORD}[\\s,:.!-]*[A-HJKMNP-TV-Z2-9]{4,6}[\\s.!]*$`,
  'iu'
);
const COMMAND = /^\s*\/([a-z][a-z0-9_-]{0,31})(?:@[\w.]+)?(?:\s+([\s\S]*))?$/i;
const EMOJI_MODIFIERS = /[\u{1F3FB}-\u{1F3FF}]|️/gu;

/**
 * Drops LEADING @-mentions so "@15555550100 yes K7Q2" and "@Alice Example yes
 * K7Q2" read as "yes K7Q2". A typed name is at most four words and must be
 * followed by the yes/no word. Only the start is touched: the sender's role and
 * the pending ref still decide everything.
 *
 * @param {string} text - Message text
 * @returns {string} The text without its leading mentions
 */
export const stripMentions = text =>
  text.replace(LEADING_PHONE_MENTIONS, '').replace(LEADING_NAME_MENTION, '');

/**
 * Reads the yes or no a message starts with.
 *
 * @param {string} text - Message text, mentions already stripped
 * @returns {'yes' | 'no' | null} The answer, or null when it starts with
 * neither
 */
export const intentOf = text => {
  if (YES.test(text)) {
    return 'yes';
  }

  if (NO.test(text)) {
    return 'no';
  }

  return null;
};

/**
 * Every ref-shaped token in a text, upper case.
 *
 * @param {string} text - Text to scan
 * @returns {string[]} The tokens in order of appearance
 */
const refTokens = text =>
  [...text.matchAll(REF_TOKEN)].map(match =>
    /** @type {string} */ (match[1]).toUpperCase()
  );

/**
 * Reads an approval answer. Only refs the person typed count: a quoted message
 * answers an approval through its recorded binding, never through ref-looking
 * words in its text, since anyone (a member, the orchestrator) can write those.
 *
 * @param {string} text - The reply, mentions not yet stripped
 * @returns {ApprovalAnswer} The intent and the refs it may be about
 */
export const parseApprovalAnswer = text => {
  const clean = stripMentions(text);
  const intent = intentOf(clean);
  const rest = intent ? clean.replace(LEADING_INTENT, '') : clean;

  return { intent, candidates: [...new Set(refTokens(rest).toReversed())] };
};

/**
 * Tells whether the message is nothing but an answer: "yes K7Q2", "no, K7Q2".
 * Used to tell a stale-ref answer (worth an explanation) from ordinary text
 * that happens to start with "ok".
 *
 * @param {string} text - Message text
 * @returns {boolean} True for a bare yes/no plus ref
 */
export const isBareAnswer = text => BARE_ANSWER.test(stripMentions(text));

/**
 * Parses a slash command: "/prio j_abc up" →
 * { name: 'prio', args: ['j_abc', 'up'] }. Telegram's "/status@my_bot" form is
 * accepted.
 *
 * @param {string} text - Message text
 * @returns {Command | null} The command, or null when the text is not one
 */
export const parseCommand = text => {
  const match = COMMAND.exec(stripMentions(text));

  if (!match?.[1]) {
    return null;
  }

  const rest = (match[2] ?? '').trim();
  const args = rest.split(/\s+/).filter(Boolean).slice(0, MAX_COMMAND_ARGS);

  return { name: match[1].toLowerCase(), args, rest };
};

/**
 * Strips skin-tone modifiers and variation selectors, so reactions compare by
 * their base emoji.
 *
 * @param {string} emoji - Emoji as a platform reports it
 * @returns {string} The base emoji
 */
export const baseEmoji = emoji => emoji.replaceAll(EMOJI_MODIFIERS, '');
