import { scrubText } from '#core/scrub.mjs';
import { collapseWhitespace, cutText, truncate } from '#core/text.mjs';
import { visibleText } from '#web/lib/visible-text.mjs';

import { CUT_ROOM, MESSAGE_CHARS } from './constants.mjs';
import { unlisted } from './markup.mjs';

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
  // Vespiary's own alerts ask nothing back: something waits for a person.
  if (kind === 'alert' && category === 'questions') {
    return 'blocked';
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
 * @param {string | null | undefined} publicUrl - Dashboard URL, when configured
 * @param {string} id - A request that waits for a person
 * @returns {string} The action line, with a link when the dashboard has an
 * address
 */
export const answerRequest = (publicUrl, id) =>
  todo(
    publicUrl
      ? `[answer it under Requests](${new URL(`/requests/${id}`, publicUrl).href})`
      : 'answer it under Requests on the dashboard.'
  );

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

/**
 * @param {string} text - Lines of Vespiary's with words somebody else had a
 * part in
 * @returns {string} Them with nothing hidden, no link disguised and no line
 * spelled out as a list of options
 */
export const plainLinks = text =>
  unlisted(visibleText(text).replaceAll('](', '] ('));

/**
 * Words somebody else had a part in, inside a line of Vespiary's: they stay on
 * that line, hide nothing, and neither style it nor disguise a link.
 *
 * @param {string} text - The words
 * @returns {string} Them on one line
 */
export const oneLine = text =>
  plainLinks(
    collapseWhitespace(text)
      .replaceAll(/[*`]/g, '')
      .replace(/^(?:#+ )+/, '')
  );

/**
 * A name somebody gave, such as a job's title, to stand in a bold header or
 * before other words.
 *
 * @param {string} name - The name
 * @param {number} limit - Its most characters
 * @returns {string | null} It on one line without markup, or null when it is empty or masking
 * would take it, and what follows it, for a secret
 */
export const safeLabel = (name, limit) => {
  // Without brackets no title can pass for a link to somewhere else.
  const plain = name.replaceAll(/[*`[\]]/g, '');
  const shown = visibleText(collapseWhitespace(plain));
  // A digest puts it in the body, where a list of options would be spelled out.
  const label = truncate(unlisted(shown), limit);
  return label && scrubText(`${label} x`, Infinity) === `${label} x`
    ? label
    : null;
};

/**
 * @param {number} at - Epoch milliseconds
 * @param {string} timezone - IANA time zone
 * @returns {string} The local date as YYYY-MM-DD
 */
const dayOf = (at, timezone) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(at);

/**
 * @param {number} at - Epoch milliseconds
 * @param {number} now - Current time
 * @param {string} timezone - IANA time zone
 * @returns {string} The time of day, behind its date unless that is today
 */
export const deadline = (at, now, timezone) => {
  const day = dayOf(at, timezone);
  const time = stamp(at, timezone);
  return day === dayOf(now, timezone) ? time : `${day} ${time}`;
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
      return `${dayOf(at, timezone)} ${stamp(at, timezone)}`;
    })
  );

// What shows as emoji: by default, or because a selector or skin tone says so.
// Plain symbols such as ↔ and ✔ are pictographs to Unicode too, as are ©, ®
// and ™, and stay.
const PICTOGRAPH = String.raw`(?![©®™])(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}(?=[\uFE0F\p{Emoji_Modifier}]))(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic}\uFE0F?)*`;

const EMOJI = new RegExp(`${PICTOGRAPH}[ \\t]?`, 'gu');

// Emoji with space before them. Each repetition needs both, so a run splits one
// way only, and the match takes a whole run whatever follows it, so no part of
// it is searched again.
const SPACED_RUN = new RegExp(
  `(?<![ \\t])(?:[ \\t]+${PICTOGRAPH})+[ \\t]?`,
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
  const plain = outsideCode(text, prose =>
    trimLineEnds(prose).replaceAll(EMOJI, '')
  );

  return plain.trim() ? plain : fallback;
};

/** A link that a cut left without its end, or an address cut inside. A label
 * is short, so a bracket far back is one of the text itself. */
const OPEN_LINK =
  /(?:\[[^\]\n]*\]\([^)\s]*|\[[^\]\n]{0,80}|https?:\/\/\S{100,})$/;

/**
 * @param {string} kept - The start of a text
 * @returns {string} It without half a link at its end
 */
const withoutOpenLink = kept => kept.replace(OPEN_LINK, '');

/** The most `closed` adds. */
const CLOSING_CHARS = '\n```**'.length;

/**
 * @param {string} kept - The start of a text
 * @returns {string} It with the code and bold in it closed
 */
const closed = kept => {
  // A code block first: inside it, single marks are only text.
  let text = kept.split('```').length % 2 ? kept : `${kept}\n\`\`\``;
  for (const mark of ['`', '**']) {
    const prose = text.split(CODE).filter((_, index) => index % 2 === 0);
    if (prose.join('').split(mark).length % 2 === 0) {
      text += mark;
    }
  }
  return text;
};

/**
 * One matter in about 400 characters, with its action line, then where the rest
 * of it is.
 *
 * @param {string} text - Markdown
 * @param {string|null|undefined} publicUrl - Dashboard address, when configured
 * @param {string} path - The page that has all of it
 * @returns {string} The text, or its start and a link
 */
export const shorten = (text, publicUrl, path) => {
  if (text.length <= MESSAGE_CHARS + CUT_ROOM) {
    return text;
  }
  const at = text.lastIndexOf('\nTo do: ');
  const action =
    at > 0 && text.length - at <= MESSAGE_CHARS - CUT_ROOM
      ? text.slice(at)
      : '';
  const start = cutText(
    text.slice(0, text.length - action.length),
    MESSAGE_CHARS - action.length - CLOSING_CHARS,
    { trim: withoutOpenLink, wrap: closed }
  );
  const url = publicUrl && new URL(path, publicUrl).href;
  if (url && action.includes(`(${url})`)) {
    return `${start}${action}`;
  }
  return `${start}${action}\n${url ? `Read all of it: ${url}` : 'All of it is on the dashboard.'}`;
};
