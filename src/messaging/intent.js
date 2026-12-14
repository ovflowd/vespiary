/**
 * Reading what a chat message means: approval answers, refs and commands. Pure functions, unit-tested against the
 * legacy inbox cases.
 */

const YES_WORDS = "yes|y|ok|approve|approved|lgtm";
const NO_WORDS = "no|n|deny|denied|reject|rejected";
/** A word boundary that knows accented letters: "não" is not "n" followed by something. */
const END = "(?![\\p{L}\\p{N}])";
const INTENT_WORD = `(?:${YES_WORDS}|${NO_WORDS})${END}`;
const YES = new RegExp(`^\\s*(?:${YES_WORDS})${END}`, "iu");
const NO = new RegExp(`^\\s*(?:${NO_WORDS})${END}`, "iu");
/** The approval ref alphabet (src/core/ids.js) without the letters that are never used: I, L, O, U. */
const REF_TOKEN = /(?<![\p{L}\p{N}])([A-HJKMNP-TV-Z2-9]{4}|[A-HJKMNP-TV-Z2-9]{6})(?![\p{L}\p{N}])/giu;

/**
 * Drops LEADING @-mentions so "@15555550100 yes K7Q2" and "@Alice Example yes K7Q2" read as "yes K7Q2". A typed name
 * is at most four words and must be followed by the yes/no word. Only the start is touched: the sender's role and the
 * pending ref still decide everything.
 * @param {string} text
 */
export function stripMentions(text) {
  const digits = text.replace(/^\s*(?:@\d{5,}[\s,:]*)+/, "");
  return digits.replace(new RegExp(`^\\s*@[^\\s@]+(?:\\s+[^\\s@]+){0,3}?[\\s,:]+(?=${INTENT_WORD})`, "iu"), "");
}

/**
 * @param {string} text
 * @returns {'yes' | 'no' | null}
 */
export function intentOf(text) {
  if (YES.test(text)) return "yes";
  if (NO.test(text)) return "no";
  return null;
}

/** @param {string} text */
const refTokens = (text) =>
  [...text.matchAll(REF_TOKEN)].map((match) => /** @type {string} */ (match[1]).toUpperCase());

/**
 * @typedef {object} ApprovalAnswer
 * @property {'yes' | 'no' | null} intent
 * @property {string[]} candidates   refs typed in the reply, the last one first
 */

/**
 * Only refs the person typed count. A quoted message answers an approval through its recorded binding, never through
 * ref-looking words in its text: anyone (a member, the orchestrator) can write those.
 * @param {string} text    the reply, mentions not yet stripped
 * @returns {ApprovalAnswer}
 */
export function parseApprovalAnswer(text) {
  const clean = stripMentions(text);
  const intent = intentOf(clean);
  const rest = intent ? clean.replace(new RegExp(`^\\s*${INTENT_WORD}`, "iu"), "") : clean;
  return { intent, candidates: [...new Set(refTokens(rest).toReversed())] };
}

/**
 * True when the message is nothing but an answer: "yes K7Q2", "no, K7Q2". Used to tell a stale-ref answer (worth an
 * explanation) from ordinary text that happens to start with "ok".
 * @param {string} text
 */
export function isBareAnswer(text) {
  return new RegExp(`^\\s*${INTENT_WORD}[\\s,:.!-]*[A-HJKMNP-TV-Z2-9]{4,6}[\\s.!]*$`, "iu").test(stripMentions(text));
}

/**
 * @typedef {object} Command
 * @property {string} name   lower case, without the slash
 * @property {string[]} args
 */

/**
 * "/prio j_abc up" → { name: 'prio', args: ['j_abc', 'up'] }. Telegram's "/status@my_bot" form is accepted.
 * @param {string} text
 * @returns {Command | null}
 */
export function parseCommand(text) {
  const match = /^\s*\/([a-z][a-z0-9_-]{0,31})(?:@[\w.]+)?(?:\s+([\s\S]*))?$/i.exec(stripMentions(text));
  if (!match?.[1]) return null;
  const args = (match[2] ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 8);
  return { name: match[1].toLowerCase(), args };
}

/**
 * Reactions arrive with skin-tone modifiers or variation selectors; compare their base emoji.
 * @param {string} emoji
 */
export function baseEmoji(emoji) {
  return emoji.replace(/[\u{1F3FB}-\u{1F3FF}]|\uFE0F/gu, "");
}

export const THUMBS_UP = "\u{1F44D}";
export const THUMBS_DOWN = "\u{1F44E}";
/** "Received": deliberately not a thumbs up, which would read as an approval. */
export const RECEIVED = "\u{1F4E8}";
