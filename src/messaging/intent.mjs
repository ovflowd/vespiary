import { MAX_COMMAND_ARGS } from './constants.mjs';

/** @import { Command } from './types.d.ts' */
/**
 * @typedef {object} ApprovalAnswer
 * @property {'approve' | 'deny' | 'dismiss'} [command] - Explicit slash
 * command, if any
 * @property {'yes' | 'no' | 'dismiss' | null} intent - What it starts with
 * @property {string[]} candidates - Command arguments or ref-shaped words, in order
 * @property {boolean} bare - Whether it says nothing else: the word and at most
 * one ref
 * @property {boolean} near - Whether other words stand between a mention and a
 * yes or no: no answer, but it may have been meant as one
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
/**
 * Mentions with up to three more words before a yes or no. It can ask somebody
 * else ("@Bob approve"), hold the rest of a name ("@Alice Example yes") or turn
 * the answer round ("@Bob please don't approve"), which nothing here can tell
 * apart.
 */
const MENTIONS_AND_WORDS = new RegExp(
  `^\\s*(?:@[^\\s@,:]+[\\s,:]+)+(?:[^\\s@,:]+[\\s,:]+){0,3}?(?=${INTENT_WORD})`,
  'iu'
);
const REF = '(?:[A-HJKMNP-TV-Z2-9]{4}|[A-HJKMNP-TV-Z2-9]{6})';
const REF_TOKEN = new RegExp(`(?<![\\p{L}\\p{N}])${REF}${END}`, 'giu');
/**
 * What may stand around a ref without saying anything: marks and the emphasis
 * of a copied `ref`.
 */
const FILLER = '[\\s,:.!`*_\\p{Pd}]*';
const BARE_ANSWER = new RegExp(`^${FILLER}(?:${REF}${FILLER})?$`, 'iu');
const COMMAND = /^\s*\/([a-z][a-z0-9_-]{0,31})(?:@[\w.]+)?(?:\s+([\s\S]*))?$/i;
/** `dismiss K7Q2`, or `dismiss` alone as a reply to the approval. */
const DISMISS = new RegExp(
  `^\\s*dismiss(?![\\p{L}\\p{N}])${FILLER}(${REF})?${FILLER}$`,
  'iu'
);
const EMOJI_MODIFIERS = /[\u{1F3FB}-\u{1F3FF}]|️/gu;

/**
 * Reads the yes or no a message starts with.
 *
 * @param {string} text - Message text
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
  [...text.matchAll(REF_TOKEN)].map(match => match[0].toUpperCase());

/**
 * Reads an approval answer, and whether it is nothing but one: "yes K7Q2" is,
 * "yes K7Q2, but not AB23" and "ok, what does K7Q2 do?" are not. Only refs the
 * person typed count: a quoted message answers an approval through its recorded
 * binding, never through ref-looking words in its text, since anyone (a member,
 * the orchestrator) can write those. The platforms drop a mention of the bot in
 * front; behind any other mention there is no answer.
 *
 * @param {string} text - The reply
 * @param {Command | null} [command] - Parsed command for a direct reply
 * @returns {ApprovalAnswer} The intent and the refs it may be about
 */
export const parseApprovalAnswer = (text, command = null) => {
  if (command?.name === 'dismiss') {
    return {
      command: command.name,
      intent: 'dismiss',
      candidates: command.args.map(arg => arg.toUpperCase()),
      bare: command.args.length <= 1,
      near: false,
    };
  }
  const dismissed = DISMISS.exec(text);
  if (dismissed) {
    return {
      intent: 'dismiss',
      candidates: dismissed[1] ? [dismissed[1].toUpperCase()] : [],
      bare: true,
      near: false,
    };
  }

  if (command?.name === 'approve' || command?.name === 'deny') {
    return {
      command: command.name,
      intent: command.name === 'approve' ? 'yes' : 'no',
      candidates: command.args.map(arg => arg.toUpperCase()),
      bare: command.args.length <= 1,
      near: false,
    };
  }

  const intent = intentOf(text);
  const rest = intent ? text.replace(LEADING_INTENT, '') : text;

  return {
    intent,
    candidates: [...new Set(refTokens(rest))],
    bare: intent !== null && BARE_ANSWER.test(rest),
    near: intent === null && MENTIONS_AND_WORDS.test(text),
  };
};

/**
 * Tells whether the message is nothing but an answer to a ref: "yes K7Q2",
 * "no, K7Q2". Used to tell a stale-ref answer (worth an explanation) from
 * ordinary text that happens to start with "ok".
 *
 * @param {string | ApprovalAnswer} reply - Message text or its parsed answer
 * @returns {boolean} True for a bare yes/no plus ref
 */
export const isBareAnswer = reply => {
  const { bare, candidates } =
    typeof reply === 'string' ? parseApprovalAnswer(reply) : reply;

  return bare && candidates.length > 0;
};

/**
 * Parses a slash command: "/prio j_abc up" →
 * { name: 'prio', args: ['j_abc', 'up'] }. Telegram's "/status@my_bot" form is
 * accepted.
 *
 * @param {string} text - Message text
 * @returns {Command | null} The command, or null when the text is not one
 */
export const parseCommand = text => {
  const match = COMMAND.exec(text);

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
