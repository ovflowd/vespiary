/**
 * The one way Vespiary shortens a message, an error, a reason or a next step,
 * in the daemon (`#core/text.mjs` hands these on) and in the dashboard.
 */

/** How a text ends that `cutText` cut before. */
const CUT_END = / … \(cut, (\d+) more characters[^()]*\)$/;

/** How a text starts of which `cutStart` kept the end. */
const CUT_START = /^\(cut, (\d+) characters before[^()]*\) … /;

/** The longest note on where the whole text is. */
const WHERE_MAX = 80;

/**
 * For a caller that picks the place of the cut itself, such as a line's end.
 *
 * @param {number} hidden - Characters left out
 * @param {string} where - Where the whole text is, or nothing
 * @returns {string} The words that stand for them
 */
export const cutMark = (hidden, where = '') =>
  ` … (cut, ${hidden} more characters${where && `: ${where.slice(0, WHERE_MAX)}`})`;

/**
 * Where to end a text of at most `room` characters: after a whole word or
 * path, since the start of a path is another path. It is cut inside where that
 * would lose more than half of what there is room for.
 *
 * @param {string} text - The text
 * @param {number} room - The most characters to keep
 * @returns {number} How many to keep
 */
const cutPoint = (text, room) => {
  if (room <= 0 || /\s/.test(text[room] ?? ' ')) {
    return Math.max(room, 0);
  }
  const word = text.slice(0, room).search(/\S+$/);
  return word > room / 2 ? word : room;
};

/**
 * Shortens a message, an error, a reason or a next step and says so in fixed
 * words that no message ends in by itself: half an instruction reads like a
 * whole one otherwise. The kept text and the mark have at most `limit`
 * characters, what `wrap` adds comes on top. A limit too small for the mark
 * leaves a single ellipsis.
 *
 * @param {string} text - The text
 * @param {number} limit - The most characters of the result
 * @param {{ where?: string, trim?: (kept: string) => string,
 * wrap?: (kept: string) => string }} [options] - Where the whole text is, such as `job_get has the whole text`,
 * what else to take off the end of the part that stays, such as half a link, and
 * what to do with that part, such as quoting it. The mark counts what `trim`
 * takes and stays outside `wrap`
 * @returns {string} The text, or its start and ` … (cut, N more characters)`
 */
export const cutText = (text, limit, { where = '', trim, wrap } = {}) => {
  const put = wrap ?? (kept => kept);
  if (text.length <= limit) {
    return put(text);
  }
  // A text that was cut before keeps the count of what it lost then.
  const before = CUT_END.exec(text);
  const body = before ? text.slice(0, before.index) : text;
  const lost = before ? Number(before[1]) : 0;
  const room = limit - cutMark(lost + body.length, where).length;
  if (room < 0) {
    return limit >= 1 ? '…' : '';
  }
  // Never half an emoji.
  const whole = body
    .slice(0, cutPoint(body, room))
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd();
  const kept = trim ? trim(whole).trimEnd() : whole;
  return `${put(kept)}${cutMark(lost + body.length - kept.length, where)}`;
};

/**
 * Keeps the end of a text, such as a log, and says in fixed words that its
 * start is left out.
 *
 * @param {string} text - The text
 * @param {number} limit - The most characters of the result
 * @returns {string} The text, or `(cut, N characters before) … ` and its end
 */
export const cutStart = (text, limit) => {
  if (text.length <= limit) {
    return text;
  }
  const before = CUT_START.exec(text);
  const body = before ? text.slice(before[0].length) : text;
  const lost = before ? Number(before[1]) : 0;
  const mark = `(cut, ${lost + body.length} characters before) … `;
  if (mark.length > limit) {
    return limit >= 1 ? '…' : '';
  }
  const room = limit - mark.length;
  const from = Math.max(0, body.length - room);
  const word = /\s/.test(body[from - 1] ?? ' ')
    ? 0
    : body.slice(from).search(/\s/);
  const kept = body
    .slice(from + Math.max(word, 0))
    .replace(/^[\uDC00-\uDFFF]/, '')
    .trimStart();
  return `(cut, ${lost + body.length - kept.length} characters before) … ${kept}`;
};
