import { MAX_ADVISORIES, SEVERITIES, SUMMARY_CHARS } from './constants.mjs';

/** @import { Advisory, Severity } from './types.d.ts' */

/** Other words databases use for a severity. */
const SYNONYMS = /** @type {Record<string, Severity>} */ ({
  moderate: 'medium',
  important: 'high',
  unimportant: 'negligible',
});

/**
 * A database's severity word as one of ours: GitHub's `MODERATE`, Ubuntu's
 * `medium`, Debian's `low**`.
 *
 * @param {unknown} text - The word
 * @returns {Severity | null} The severity, or null when it names none
 */
export const severityOf = text => {
  if (typeof text !== 'string') {
    return null;
  }

  const word = text.toLowerCase().replaceAll(/[^a-z]/g, '');
  const severity = SYNONYMS[word] ?? word;

  return SEVERITIES.includes(/** @type {Severity} */ (severity))
    ? /** @type {Severity} */ (severity)
    : null;
};

/**
 * A summary to show: one line, no control characters, and short.
 *
 * @param {string | null | undefined} text - The text
 * @returns {string | null} The summary, or null when empty
 */
export const summaryOf = text => {
  const line = (text ?? '')
    .replaceAll(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();

  if (!line) {
    return null;
  }

  return line.length > SUMMARY_CHARS
    ? `${line.slice(0, SUMMARY_CHARS - 1).trimEnd()}…`
    : line;
};

/**
 * A sentence that only says what the product is, as CVE descriptions often
 * start: `Git is a fast, scalable, distributed revision control system…`.
 */
const BLURB = /^[\w.+-]+(?: [\w.+-]+)? is (?:a|an|the) /i;

/**
 * The first telling sentence of a longer description, for advisories with no
 * summary of their own (Debian's and Ubuntu's): a leading sentence that only
 * describes the product is skipped, as every advisory of that product repeats
 * it.
 *
 * @param {string | null | undefined} text - The description
 * @returns {string | null} The sentence
 */
export const firstSentence = text => {
  const head = (text ?? '').split(/\n\s*\n/)[0] ?? '';
  const sentences = head.split(/(?<=\.)\s+/);
  const telling =
    sentences.length > 1 && BLURB.test(sentences[0] ?? '')
      ? sentences[1]
      : sentences[0];

  return summaryOf(telling);
};

/**
 * Where a severity ranks, the most severe first and none last.
 *
 * @param {Advisory} advisory - The advisory
 * @returns {number} The rank
 */
const rank = advisory =>
  advisory.severity ? SEVERITIES.indexOf(advisory.severity) : SEVERITIES.length;

/**
 * Orders advisories: those with a fix first, then the most severe, then by
 * id.
 *
 * @param {Advisory} a - One advisory
 * @param {Advisory} b - The other
 * @returns {number} The order
 */
const byUrgency = (a, b) => {
  const fix = Number(b.fixed !== null) - Number(a.fixed !== null);

  return fix || rank(a) - rank(b) || a.id.localeCompare(b.id);
};

/**
 * Advisories in the order they are shown, at most as many as a report keeps.
 *
 * @param {Advisory[]} advisories - The advisories
 * @returns {Advisory[]} Sorted and cut
 */
export const ranked = advisories =>
  advisories.toSorted(byUrgency).slice(0, MAX_ADVISORIES);
