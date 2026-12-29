/**
 * The one standard for outbound chat messages (docs/messaging.md, "How
 * messages look"). Every message is a header (emoji and bold label), what
 * happened, a "To do:" line only when the person must act, and a footer with
 * the time in the instance time zone. Emoji mark the category and appear
 * nowhere else, so producers write plain text and this module adds them.
 */

/** Header key → [emoji, label]. Keys are notification categories and a few
 * kinds of message that have no category of their own. */
export const HEADERS = Object.freeze({
  approvals: ['\u{1F510}', 'Approval needed'],
  outcome: ['\u{1F510}', 'Approval update'],
  questions: ['❓', 'Question'],
  blocked: ['❓', 'Blocked'],
  waiting: ['❓', 'Requests waiting'],
  errors: ['⛔', 'Error'],
  warnings: ['⚠️', 'Warning'],
  info: ['ℹ️', 'Notice'],
  usage: ['\u{1FAAB}', 'Usage limit'],
  failed: ['❌', 'Job failed'],
  finished: ['✅', 'Job done'],
  progress: ['\u{1F4CA}', 'Progress'],
  brief: ['☀️', 'Daily brief'],
  digest: ['\u{1F5C2}️', 'Digest'],
  messages: ['\u{1F4AC}', 'Message'],
  reply: ['\u{1F4AC}', 'Reply'],
  test: ['\u{1F514}', 'Test message'],
});

/** @typedef {keyof typeof HEADERS} HeaderKey */

/** How a job or approval state is worded everywhere. */
export const STATES = Object.freeze({
  queued: 'Queued',
  started: 'Started',
  succeeded: 'Done',
  failed: 'Failed',
  requeued: 'Back in the queue',
  parked: 'Parked',
  held: 'Held',
  cancelled: 'Cancelled',
});

/** Kinds that name their header whatever the category says. */
const KIND_HEADERS = Object.freeze({
  test: 'test',
  reply: 'reply',
  approval: 'approvals',
  approved: 'outcome',
  rejected: 'outcome',
  expired: 'outcome',
  brief: 'brief',
  blocked: 'blocked',
  request: 'waiting',
});

/** For messages without a category, such as entries from before categories. */
const KIND_FALLBACKS = Object.freeze({
  question: 'questions',
  alert: 'errors',
  progress: 'progress',
});

/**
 * @template {object} T
 * @param {T} table - Lookup table
 * @param {string} key - Possibly unknown key
 * @returns {T[keyof T] | undefined} The own entry
 */
const own = (table, key) =>
  Object.hasOwn(table, key) ? table[/** @type {keyof T} */ (key)] : undefined;

/**
 * @param {{ kind: string, category?: string, replyTo?: object, digest?: boolean }} message - Notice
 * @returns {HeaderKey} Which header it gets
 */
export const headerKey = ({ kind, category, replyTo, digest }) => {
  if (digest) {
    return category === 'brief' || kind === 'brief' ? 'brief' : 'digest';
  }
  // Only the outcome of an approval quotes the message that announced it.
  if (replyTo && Object.keys(replyTo).length > 0) {
    return 'outcome';
  }
  const fixed = own(KIND_HEADERS, kind);
  if (fixed) {
    return fixed;
  }
  if (category && Object.hasOwn(HEADERS, category)) {
    return /** @type {HeaderKey} */ (category);
  }
  return own(KIND_FALLBACKS, kind) ?? 'messages';
};

/**
 * One line of a message that lists several things.
 *
 * @param {string} category - Header key of the line
 * @param {string} text - Plain line
 * @returns {string} The line behind its category's emoji
 */
export const marked = (category, text) =>
  `${(own(HEADERS, category) ?? HEADERS.info)[0]} ${text}`;

/**
 * @param {string} text - What the person must do, starting in lower case
 * @returns {string} The action line
 */
export const todo = text => `To do: ${text}`;

/**
 * @param {string | null | undefined} publicUrl - Dashboard URL, when configured
 * @param {string} path - Page path
 * @param {string} page - The page's name
 * @returns {string} "open <page>", as a link when the dashboard has an address
 */
export const openPage = (publicUrl, path, page) =>
  publicUrl
    ? `[open ${page}](${new URL(path, publicUrl).href})`
    : `open ${page} on the dashboard`;

/**
 * Formats a time of day as "14:05 UTC" in a time zone.
 *
 * @param {number} at - Epoch milliseconds
 * @param {string} timezone - IANA time zone
 * @returns {string} Hours, minutes and the zone's short name
 */
export const stamp = (at, timezone) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timezone,
    timeZoneName: 'short',
  }).formatToParts(new Date(at));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));

  return `${values.hour ?? ''}:${values.minute ?? ''} ${values.timeZoneName ?? ''}`.trim();
};

const UTC_TIME = /\b(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC\b/g;
const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;

/**
 * @param {string} text - Markdown
 * @param {(prose: string) => string} change - Applied outside code
 * @returns {string} The changed text, code untouched
 */
const outsideCode = (text, change) =>
  text
    .split(CODE)
    .map((part, index) => (index % 2 ? part : change(part)))
    .join('');

/**
 * Some producers, such as usage limits, word times in UTC. Chat shows every
 * time in the instance time zone.
 *
 * @param {string} text - Markdown
 * @param {string} timezone - IANA time zone
 * @returns {string} The text with its UTC date-times converted
 */
export const localizeTimes = (text, timezone) =>
  outsideCode(text, prose =>
    prose.replaceAll(UTC_TIME, (match, date, time) => {
      const at = Date.parse(`${date}T${time}:00Z`);
      if (Number.isNaN(at)) {
        return match;
      }
      const day = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
      }).format(at);
      return `${day} ${stamp(at, timezone)}`;
    })
  );

// What shows as emoji: by default, or because a selector or skin tone says so.
// Plain symbols such as ↔ and ✔ are pictographs to Unicode too, as are ©, ®
// and ™, and stay.
const PICTOGRAPH = String.raw`(?![©®™])(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}(?=[\uFE0F\p{Emoji_Modifier}]))(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic}\uFE0F?)*`;
// Inbox titles can already have had the black flag removed, leaving its tags.
const TAG_FLAG = String.raw`\u{1F3F4}?[\u{E0020}-\u{E007F}]+`;
const EMOJI_SEQUENCE = String.raw`(?:[0-9#*]\uFE0F?\u20E3|${TAG_FLAG}|${PICTOGRAPH})`;

const EMOJI = new RegExp(`${EMOJI_SEQUENCE}+([ \\t]?)`, 'gu');

// Emoji with space before them. Each repetition needs both, so a run splits one
// way only, and the match takes a whole run whatever follows it, so no part of
// it is searched again.
const SPACED_RUN = new RegExp(
  `(?<![ \\t])(?:[ \\t]+${EMOJI_SEQUENCE})+[ \\t]?`,
  'gu'
);

/**
 * @param {string} text - Prose
 * @returns {string} It without the emoji ending its lines, nor the space before
 * them
 */
const trimLineEnds = text =>
  text.replaceAll(SPACED_RUN, (run, at) => {
    const end = at + run.length;
    return end === text.length || text[end] === '\n' ? '' : run;
  });

/**
 * Drops the emoji an agent put in its own text: emoji mean a category, and
 * only the header carries it. Code is left as written.
 *
 * @param {string} text - Agent-written Markdown
 * @param {string} [fallback] - Text to use if removing emoji leaves no text
 * @returns {string} The text without emoji, or the fallback when empty
 */
export const plainText = (text, fallback = text) => {
  const plain = outsideCode(text, prose => {
    const trimmed = trimLineEnds(prose);
    return trimmed.replaceAll(EMOJI, (run, space, at) =>
      /\S/u.test(trimmed.charAt(at - 1)) &&
      /\S/u.test(trimmed.charAt(at + run.length))
        ? space
        : ''
    );
  });

  return plain.trim() ? plain : fallback;
};
