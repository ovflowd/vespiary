/**
 * Finds known keys in text and puts `[redacted]` in their place. For the output
 * of a job, which can be long and must stay as it is otherwise: a text without
 * a key comes back unchanged, and the time grows only with its length.
 *
 * A key is found as it is, in base64 and in hexadecimal. Each of these may also
 * be wrapped over lines, hold terminal colors, or have characters escaped for
 * JSON, URLs or HTML. Nothing else counts, so a key with other characters in
 * between stays.
 */

/** @typedef {[start: number, end: number]} Span */
/** @typedef {{ flat: number, start: number, end: number, exact: boolean }} Part */

const MARK = '[redacted]';

/** Characters in a row that show a key, or one line of a wrapped one. */
const RUN = 7;

/** Characters that are looked up at once, and how far apart. Any `RUN` of them
 * holds one such group. */
const GROUP = 4;
const STEP = RUN - GROUP + 1;

/** How much of a key's start is looked for: a whole key holds it. */
const HEAD = 96;

const TABLE_BITS = 18;

/** More than any run has. A job can write new logins without an end. */
const MAX_KEYS = 200;

/** The longest escape or color code, and what fewer than `RUN` characters of a
 * key take at most. */
const MAX_ESCAPE = 64;
const SHORT_TAIL = 512;

/** Several escaped characters, with at most one other between them. */
const ESCAPED =
  /(?:[2-7][\da-f];?.?(?:\\+u00|%(?:25)*|&(?:amp;)*#x?)){4}[2-7][\da-f]|(?:&(?:amp;)*#\d{2,3};.?){5}/i;

/** A color code, without its escape character. */
const COLOR = String.raw`\[[\d;]*[mK]`;

/** A line break that a wrapped text goes on after: no empty line follows. */
const BREAK = String.raw`(?:\r\n?|\n)[ \t]{0,64}(?![ \t\r\n])`;
const JSON_BREAK = String.raw`(?:r\\+)?n(?:[ \t]|\\+t){0,64}(?![ \t]|\\+[rnt])`;

/**
 * What can stand in or between the characters of a key. Its groups are the
 * characters: by their code, which is decimal in the fifth and hexadecimal in
 * the others, or, in the second, as they are behind a backslash. A break and a
 * color stand for nothing.
 */
const JOINT = new RegExp(
  [
    String.raw`(?<!\\)\\+(?:u00([2-7][\da-f])|(["'/])|u001b${COLOR}|${JSON_BREAK}|${BREAK})`,
    String.raw`%(?:25)*([2-7][\da-f])`,
    String.raw`&(?:amp;)*#(?:x([2-7][\da-f])|(\d{2,3}));`,
    String.raw`\u001b${COLOR}`,
    BREAK,
  ].join('|'),
  'gi'
);

/** The start of an escape, of a color or of a break at the end of a text. */
const UNFINISHED =
  // oxlint-disable-next-line no-control-regex
  /(?:\\+(?:r\\*|u[\da-f]{0,4}(?:\[[\d;]*)?)?|%(?:25)*[2-7]?|&(?:amp;)*(?:a|am|amp|#x?[\da-f]{0,3})?|\u001b(?:\[[\d;]*)?)$/i;

/**
 * Whether a value can be told from ordinary words. Local models and proxies
 * take a placeholder for a key, such as `none` or `not-needed`.
 *
 * @param {string} value - A configured key
 * @returns {boolean} False for a short value, or a short one without a digit
 */
const isKey = value =>
  value.length >= 16 || (value.length >= 8 && /\d/.test(value));

/**
 * @param {string} key - A key
 * @returns {string[]} Itself, and as base64 and hexadecimal
 */
const spellings = key => {
  const bytes = Buffer.from(key);
  const hex = bytes.toString('hex');
  const found = [
    key,
    // As bytes, and as it stands in JSON.
    bytes.toString('latin1'),
    JSON.stringify(key).slice(1, -1),
    hex,
    hex.toUpperCase(),
  ];
  // In base64 a key looks different after one or two other bytes. The first
  // and the last character can depend on what is next to it.
  for (const shift of [0, 1, 2]) {
    const text = Buffer.concat([Buffer.alloc(shift), bytes]);
    const from = Math.ceil((shift * 8) / 6);
    const to = Math.floor((text.length * 8) / 6);
    for (const alphabet of /** @type {const} */ (['base64', 'base64url'])) {
      found.push(text.toString(alphabet).slice(from, to));
    }
  }
  return found;
};

/**
 * @param {string} text - Some text
 * @param {number} at - Where a group of characters starts
 * @returns {number} Its place in the table
 */
const slot = (text, at) =>
  Math.imul(
    text.charCodeAt(at) |
      (text.charCodeAt(at + 1) << 8) |
      (text.charCodeAt(at + 2) << 16) |
      (text.charCodeAt(at + 3) << 24),
    0x9e3779b1
  ) >>>
  (32 - TABLE_BITS);

/**
 * A text with its escapes resolved, and without its breaks and colors.
 *
 * @param {string} text - The text
 * @param {boolean} [trackOrigins] - Keep offsets for translating matches
 * @returns {{ flat: string, parts: Part[] }} It, and where its parts come from
 */
const flatten = (text, trackOrigins = true) => {
  /** @type {Part[]} */
  const parts = [];
  let flat = '';
  let read = 0;
  /**
   * @param {string} piece - What to add
   * @param {number} start - Where it comes from
   * @param {number} end - Up to where
   * @param {boolean} exact - Whether it is copied, character by character
   */
  const add = (piece, start, end, exact) => {
    if (piece) {
      if (trackOrigins) {
        parts.push({ flat: flat.length, start, end, exact });
      }
      flat += piece;
    }
  };
  // Much faster on short texts than `matchAll`, which copies the pattern.
  JOINT.lastIndex = 0;
  for (let match = JOINT.exec(text); match; match = JOINT.exec(text)) {
    const { index } = match;
    const code = match[1] ?? match[3] ?? match[4];
    const number = code ? Number.parseInt(code, 16) : Number(match[5]);
    add(text.slice(read, index), read, index, true);
    read = JOINT.lastIndex;
    add(
      match[2] ?? (number ? String.fromCharCode(number) : ''),
      index,
      read,
      false
    );
  }
  add(text.slice(read), read, text.length, true);
  return { flat, parts };
};

/**
 * @param {Part[]} parts - Where the parts of a flat text come from
 * @param {number} at - A character of the flat text
 * @returns {Span} Where that character is written in the original
 */
const origin = (parts, at) => {
  let low = 0;
  let high = parts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (parts[middle].flat <= at) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  const { flat, start, end, exact } = parts[low];
  return exact ? [start + at - flat, start + at - flat + 1] : [start, end];
};

/**
 * @param {Span[]} spans - Matches in any order
 * @returns {Span[]} The same in order, with overlapping ones as one
 */
const merged = spans => {
  /** @type {Span[]} */
  const result = [];
  for (const [start, end] of spans.toSorted((a, b) => a[0] - b[0])) {
    const last = result.at(-1);
    if (last && start < last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      result.push([start, end]);
    }
  }
  return result;
};

/**
 * Cuts matches out of texts that were searched as one. The mark goes into the
 * text a match starts in.
 *
 * @param {string[]} texts - The texts, in order
 * @param {Span[]} spans - Matches in all of them together, in order
 * @returns {string[]} The texts without them
 */
const cutSpans = (texts, spans) => {
  let from = 0;
  let next = 0;
  return texts.map(text => {
    const to = from + text.length;
    let result = '';
    let read = from;
    for (; next < spans.length && spans[next][0] < to; next++) {
      const [start, end] = spans[next];
      if (start >= from) {
        result += text.slice(read - from, start - from) + MARK;
      }
      read = Math.min(end, to);
      if (end > to) {
        break;
      }
    }
    result += text.slice(read - from);
    from = to;
    return result;
  });
};

/** Hides a set of keys that can grow, such as when a login is renewed. */
export class KeyMask {
  /** @type {Set<string>} */
  #keys = new Set();

  /** @type {Set<string>} */
  #needles = new Set();

  /** @type {Set<string>} */
  #runs = new Set();

  #table = new Uint8Array(1 << TABLE_BITS);

  #longest = 0;

  /** The first characters of the needles, from one to a run of them. */
  /** @type {Set<string>} */
  #starts = new Set();

  /** Characters that often end a text or a record and are in no key. */
  #closers = new Set('.,:!?)}]>"');

  /** @param {Iterable<string | null | undefined>} [keys] - What to hide */
  constructor(keys = []) {
    this.add(keys);
  }

  /** @param {Iterable<string | null | undefined>} keys - More keys to hide */
  add(keys) {
    for (const key of keys) {
      if (
        !key ||
        !isKey(key) ||
        this.#keys.has(key) ||
        this.#keys.size >= MAX_KEYS
      ) {
        continue;
      }
      this.#keys.add(key);
      for (const needle of spellings(key)) {
        this.#needles.add(needle);
        this.#longest = Math.max(this.#longest, needle.length);
        for (const character of needle) {
          this.#closers.delete(character);
        }
        for (let length = 1; length <= RUN; length++) {
          this.#starts.add(needle.slice(0, length));
        }
        const end = Math.min(needle.length, HEAD) - RUN;
        for (let at = 0; at <= end; at++) {
          this.#runs.add(needle.slice(at, at + RUN));
        }
        for (let at = 0; at <= end + RUN - GROUP; at++) {
          this.#table[slot(needle, at)] = 1;
        }
      }
    }
  }

  /**
   * A quick look that rules out nearly every text without a key.
   *
   * @param {string} text - Any text
   * @returns {boolean} Whether it can hold a key
   */
  #suspicious(text) {
    const table = this.#table;
    const last = text.length - GROUP;
    for (let at = 0; at <= last; at += STEP) {
      if (table[slot(text, at)] && this.#hasRun(text, at)) {
        return true;
      }
    }
    return ESCAPED.test(text);
  }

  /**
   * @param {string} text - Any text
   * @param {number} at - A group of characters in it
   * @returns {boolean} Whether a run of a key's characters is around it
   */
  #hasRun(text, at) {
    for (let from = Math.max(0, at - STEP + 1); from <= at; from++) {
      if (this.#runs.has(text.slice(from, from + RUN))) {
        return true;
      }
    }
    return false;
  }

  /**
   * @param {string} text - Any text
   * @returns {Span[]} Where keys are, in order
   */
  find(text) {
    if (!this.#keys.size || !this.#suspicious(text)) {
      return [];
    }
    /** @type {Span[]} */
    const spans = [];
    // Repeated near misses can contain thousands of joins. Keep their source
    // offsets only when a normalized match needs them.
    const { flat } = flatten(text, false);
    const views = flat === text ? [text] : [text, flat];
    /** @type {Part[] | undefined} */
    let parts;
    for (const needle of this.#needles) {
      // A key can hold what looks like an escape, so the text as it is counts
      // too.
      for (const view of views) {
        let at = view.indexOf(needle);
        while (at !== -1) {
          const end = at + needle.length;
          if (view === text) {
            spans.push([at, end]);
          } else {
            parts ??= flatten(text).parts;
            spans.push([origin(parts, at)[0], origin(parts, end - 1)[1]]);
          }
          at = view.indexOf(needle, end);
        }
      }
    }
    return merged(spans);
  }

  /**
   * @param {string} text - Any text
   * @returns {string} The text without keys, the same one if it has none
   */
  mask(text) {
    return this.maskAcross([text])[0];
  }

  /**
   * Masks texts in which a key can be split, such as the pieces of an answer.
   *
   * @param {string[]} texts - The texts, in order
   * @returns {string[]} The texts without keys, the same ones if they have none
   */
  maskAcross(texts) {
    const spans = this.find(texts.join(''));
    return spans.length ? cutSpans(texts, spans) : texts;
  }

  /**
   * @template T
   * @param {T} value - A record as JSON has it
   * @returns {T} The record with every text in it masked
   */
  maskRecord(value) {
    return JSON.parse(JSON.stringify(value), (_, field) =>
      typeof field === 'string' ? this.mask(field) : field
    );
  }

  /**
   * Where a key may begin that the text ends in the middle of.
   *
   * @param {string} text - Text that goes on
   * @returns {number} Its place, or the length of the text without one
   */
  openAt(text) {
    if (!this.#keys.size || this.#closers.has(text.trimEnd().at(-1) ?? '')) {
      return text.length;
    }
    // A character escaped in JSON, in JSON again, takes up to 13.
    const longest = this.#longest * 16;
    const long = this.#suspicious(text.slice(-longest));
    const tail = text.slice(long ? -longest : -SHORT_TAIL);
    const from = text.length - tail.length;
    const open = this.#openIn(tail);
    const start = tail.slice(-MAX_ESCAPE).search(UNFINISHED);
    if (start === -1) {
      return from + open;
    }
    const escape = Math.max(0, tail.length - MAX_ESCAPE) + start;
    return from + Math.min(open, this.#openIn(tail.slice(0, escape)));
  }

  /**
   * @param {string} text - The end of a text
   * @returns {number} Where the first characters of a key begin, or its length
   */
  #openIn(text) {
    const { flat, parts } = flatten(text);
    const most = this.#suspicious(flat) ? this.#longest : RUN - 1;
    for (let at = Math.max(0, flat.length - most); at < flat.length; at++) {
      const rest = flat.slice(at);
      if (
        this.#starts.has(rest.slice(0, RUN)) &&
        (rest.length <= RUN || this.#startsNeedle(rest))
      ) {
        return origin(parts, at)[0];
      }
    }
    return text.length;
  }

  /**
   * @param {string} text - More than a run of characters
   * @returns {boolean} Whether a key begins with it and goes on
   */
  #startsNeedle(text) {
    return this.#needles
      .values()
      .some(needle => needle.length > text.length && needle.startsWith(text));
  }
}
