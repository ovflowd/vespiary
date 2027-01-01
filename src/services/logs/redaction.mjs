import { nameMasked } from '#core/actors.mjs';
import { MAX_REDACT_DEPTH } from '#core/constants.mjs';
import { redactDeep } from '#core/logger.mjs';
import {
  maskDiagnosticBlocks,
  MAX_LOG_TEXT,
  scrubText as scrubDiagnostic,
} from '#core/scrub.mjs';
import { senderText } from '#web/lib/actors.mjs';
import { redactText } from '#web/lib/redact.mjs';

/**
 * Clean terminal output before applying the shared diagnostic masks and limit.
 * @param {string} text - Log text
 * @param {number} [max] - Output limit
 * @param {...(string | null | undefined)} secrets - Known credentials
 * @returns {string} Clean log text
 */
export const scrubText = (text, max = MAX_LOG_TEXT, ...secrets) =>
  scrubDiagnostic(redactText(maskDiagnosticBlocks(text)), max, ...secrets);

/** How many scrubbed texts one memory keeps. */
const SCRUBBED_KEPT = 4000;
/** Longer texts are scrubbed each time, so that the memory stays small. */
const SCRUBBED_TEXT = 2000;

/**
 * Keeps what texts scrubbed to, for pages that read the same few hundred
 * again and again: masking them costs far more than reading them.
 *
 * Never put a scrub through it that takes known secrets, names or anything
 * else beyond the text and the limit: only those two name an answer, so one
 * caller would get what was masked for another, and a secret learned later
 * would stay readable.
 *
 * @param {(text: string, max: number) => string} scrub - The masking
 * @returns {(text: string, max: number) => string} The same, remembering
 */
export const remembered = scrub => {
  /** @type {Map<string, string>} */
  const kept = new Map();

  return (text, max) => {
    const key = `${max} ${text}`;
    let clean = kept.get(key);
    // The longest unused goes first.
    kept.delete(key);
    clean ??= scrub(text, max);

    if (key.length <= SCRUBBED_TEXT) {
      kept.set(key, clean);

      if (kept.size > SCRUBBED_KEPT) {
        kept.delete(/** @type {string} */ (kept.keys().next().value));
      }
    }

    return clean;
  };
};

/** What live and stored data says, as pages and streams show it. */
const shown = remembered((text, max) => nameMasked(scrubText(text, max)));

/** The most items an array of a recorded entry keeps. */
const MAX_LOG_ITEMS = 20;

/** How deep a recorded entry's data may nest. */
const MAX_LOG_DEPTH = 4;

/**
 * An actor's prefix and label, after the name a caller may have given itself.
 * An MCP client's label can hold a "via" too, so it is read whole.
 */
const ACTOR = /^(?:(?!token:oauth:)(.*?)( via ))?((?:token|passkey):)(\S.*)$/s;

/**
 * Scrubs the label separately to preserve token and passkey actor prefixes.
 *
 * @param {string} actor - Audit identity, e.g. `CI via token:ops`
 * @returns {string} The identity with its label scrubbed
 */
export const scrubActor = actor => {
  const [, given = '', via = '', prefix = '', label = actor] =
    ACTOR.exec(actor) ?? [];

  return scrubText(given, Infinity) + via + prefix + scrubText(label, Infinity);
};

/**
 * Bounds a value for the log: strings scrubbed and clipped, arrays and depth
 * cut short.
 *
 * @param {unknown} value - The value, redacted already
 * @param {number} [depth] - How deep the recursion already is
 * @param {boolean} [clip] - Limit the size of new log records only
 * @returns {unknown} The bounded copy
 */
const bound = (value, depth = 0, clip = true) => {
  if (typeof value === 'string') {
    return clip
      ? nameMasked(scrubText(value, MAX_LOG_TEXT))
      : shown(value, Infinity);
  }

  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (depth >= (clip ? MAX_LOG_DEPTH : MAX_REDACT_DEPTH)) {
    return '[…]';
  }

  if (Array.isArray(value)) {
    return (clip ? value.slice(0, MAX_LOG_ITEMS) : value).map(item =>
      bound(item, depth + 1, clip)
    );
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      bound(item, depth + 1, clip),
    ])
  );
};

/** The fields in which Vespiary records who did or asked for something. */
const ACTOR_FIELDS = ['by', 'actor', 'requestedBy'];

/**
 * Puts the actors back into a masked copy: `token:<label>` names a token,
 * while the same characters in free text could be the token itself. Only
 * Vespiary fills these fields, so what a caller nests deeper stays masked.
 *
 * @template {Record<string, unknown>} T
 * @param {T} clean - The masked copy, changed in place
 * @param {Record<string, unknown>} data - The original
 * @returns {T} The copy
 */
export const keepActors = (clean, data) => {
  for (const field of ACTOR_FIELDS) {
    const actor = data[field];

    if (typeof actor === 'string') {
      Object.assign(clean, { [field]: scrubActor(actor) });
    }
  }

  return clean;
};

/**
 * Data safe to keep in the log: secrets under credential-like keys masked,
 * credentials in URLs removed, strings and lists clipped.
 *
 * @param {Record<string, unknown>} data - The data
 * @returns {Record<string, unknown>} The safe copy
 */
export const safeLogData = data =>
  keepActors(
    /** @type {Record<string, unknown>} */ (bound(redactDeep(data))),
    data
  );

/**
 * Scrubs existing events without truncating lists used for project filtering.
 *
 * @param {Record<string, unknown>} data - Stored or live data
 * @returns {Record<string, unknown>} Safe fields
 */
export const publicEventData = data =>
  keepActors(
    /** @type {Record<string, unknown>} */ (bound(redactDeep(data), 0, false)),
    data
  );

/**
 * Words who sent a request. Older rows still hold the recorded actor, which
 * masking would hide.
 *
 * @param {string} type - Event name
 * @param {Record<string, unknown>} data - Event payload
 * @returns {Record<string, unknown>} The payload with its sender in words
 */
export const nameSender = (type, data) =>
  type === 'request.posted' && typeof data.from === 'string'
    ? { ...data, from: scrubText(senderText(data.from), Infinity) }
    : data;

/**
 * Protects free text on the event bus and when replaying old rows.
 *
 * @param {string} type - Event name
 * @param {Record<string, unknown>} data - Event payload
 * @returns {Record<string, unknown>} The payload for delivery
 */
export const deliveryData = (type, data) =>
  [
    'job.progress',
    'alert',
    'job.failed',
    'job.requeued',
    'job.parked',
  ].includes(type)
    ? publicEventData(data)
    : nameSender(type, data);
