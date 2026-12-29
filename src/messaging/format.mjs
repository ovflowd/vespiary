import { cutText, truncate } from '#core/text.mjs';

import { bold, italic, renderText } from './markup.mjs';
import { HEADERS, headerKey, localizeTimes, stamp } from './style.mjs';

export { stamp };

/** @import { FormatOptions, PlatformName } from './types.d.ts' */

/** How much of the agent's text a message carries, before styling. */
export const BODY_LIMITS = Object.freeze({
  whatsapp: 3200,
  telegram: 3600,
  discord: 1700,
  slack: 3600,
  memory: 3600,
  web: 8000,
});

/**
 * What a finished message may measure: the platforms' hard limits (Discord
 * 2000, Telegram 4096, Slack 40 000, WhatsApp 65 536) less room for the mention
 * tags the adapters append.
 */
const MESSAGE_LIMITS = Object.freeze({
  whatsapp: 60_000,
  telegram: 3900,
  discord: 1900,
  slack: 39_000,
  memory: 3900,
  web: 12_000,
});

/**
 * The last characters of an id, as chat shows job and request ids.
 *
 * @param {string} id - Full id
 * @returns {string} Its last six characters
 */
export const shortId = id => id.slice(-6);

/**
 * Formats a count compactly: 1234 → "1.2k", 2_500_000 → "2.5M".
 *
 * @param {number} value - Count to format
 * @returns {string} The count with a k or M suffix when large
 */
export const compact = value => {
  if (value >= 1_000_000) {
    return `${Math.round(value / 100_000) / 10}M`;
  }

  if (value >= 1000) {
    return `${Math.round(value / 100) / 10}k`;
  }

  return String(value);
};

/**
 * The dashboard chat is a conversation on a page of its own: what somebody
 * wrote to you there carries no header, nor does the inbox digest.
 *
 * @param {PlatformName} platform - Where the message goes
 * @param {FormatOptions} options - What the message says
 * @param {string} key - Its header key
 * @returns {boolean} Whether the body stands alone
 */
const bare = (platform, options, key) =>
  platform === 'web' &&
  (Boolean(options.inbox) || key === 'reply' || key === 'messages');

/**
 * Builds the message around an already cut body text.
 *
 * @param {PlatformName} platform - Where the message goes
 * @param {FormatOptions} options - What the message says and how
 * @param {string} text - The body text, already cut to its budget
 * @returns {string} The finished message
 */
const compose = (platform, options, text) => {
  const body = renderText(platform, text, { issueBase: options.issueBase });
  const key = headerKey(options);

  if (bare(platform, options, key)) {
    return body;
  }

  const [emoji, label] = HEADERS[key];
  const title = options.title ? `${label}: ${options.title}` : label;
  const time = stamp(options.at, options.timezone ?? 'UTC');
  const footer = italic(
    platform,
    options.ref ? `ref ${options.ref} · ${time}` : time
  );

  return `${emoji} ${bold(platform, title)}\n${body}\n\n${footer}`;
};

/** Below this many characters a mark would take more room than the text. */
const MARK_ROOM = 100;

/**
 * @param {string} text - The body
 * @param {number} budget - The most characters of it
 * @returns {string} The body, marked as cut unless there is no room for that
 */
const body = (text, budget) =>
  budget > MARK_ROOM ? cutText(text, budget) : truncate(text, budget);

/**
 * Builds a complete message: `<emoji> <bold label>`, the styled body, then a
 * footer with the time and, for answerable messages only, the ref (a ref on
 * every notice made people quote the wrong one). Styling, issue links and the
 * header grow the text, so the finished message is measured and the text cut
 * further until it fits.
 *
 * @param {PlatformName} platform - Where the message goes
 * @param {FormatOptions} options - What the message says and how
 * @param {()=>void} [onCut] - Report a shortened body to digest batching
 * @returns {string} The message, within the platform's size limit
 */
export const formatMessage = (platform, options, onCut) => {
  const limit = MESSAGE_LIMITS[platform] ?? MESSAGE_LIMITS.memory;
  const text = localizeTimes(options.text, options.timezone ?? 'UTC');
  /** @type {number} */
  let budget = BODY_LIMITS[platform] ?? BODY_LIMITS.memory;
  let message = compose(platform, options, body(text, budget));

  while (message.length > limit && budget > 1) {
    budget = Math.max(
      1,
      Math.min(budget - 1, Math.floor((budget * limit) / message.length))
    );
    message = compose(platform, options, body(text, budget));
  }

  if (text.length > budget) {
    onCut?.();
  }
  return message;
};
