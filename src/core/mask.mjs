import { KNOWN_TOKENS } from './known-tokens.mjs';

/** Shorter stored values, such as `admin`, are in any code. */
const MIN_STORED = 8;

/** So are shorter lines of a stored key or JSON file, such as `}`. */
const MIN_STORED_LINE = 16;

const MIN_TOKEN = 20;

/** Names in code have neither, only a token's prefix. */
const RANDOM = /[A-Z\d]|[a-z]{16}/;

/**
 * What can come right before a token: a diff's sign, no part of a word, or an
 * escape or terminal colour that ends in a letter or digit.
 */
const START = String.raw`^[-+ ]?|[^\w-]|\\[a-z]|\\x[\da-fA-F]{2}|\\u[\da-fA-F]{4}|%(?:25){0,3}[\da-fA-F]{2}|(?:\u001B\[|\[\d)[\d;]{0,20}m`;

/**
 * `sk-` ends many words (`task-list`), so it must start one, unless what
 * follows is a key's for sure. `hf_` is in names such as `load_hf_checkpoint`.
 * Trying `eyJ` at each of its repeats in one long word takes quadratic time.
 */
const TOKENS = new RegExp(
  String.raw`(?!hf_(?![A-Za-z\d]{20}))(?:(?!sk-|eyJ)|(?<=${START})|(?<![A-Za-z\d])(?=sk-(?:ant-|proj-|svcacct-|admin-|or-v1-|[A-Za-z\d]{20})))${KNOWN_TOKENS.source}`,
  'gm'
);

/**
 * A JWT inside a longer word, found from the dot before its second part, which
 * starts like its first.
 */
const JOINED_JWT = /\.(?=eyJ)(?<=(eyJ[\w-]+)\.)eyJ[\w-]+\.[\w-]+/g;

/**
 * A pattern for stored values. One of several lines is looked for line by line,
 * since a diff puts a sign before each.
 *
 * @param {string[]} secrets - The stored values
 * @returns {RegExp | null} The pattern, or null for none
 */
const storedPattern = secrets => {
  const values = secrets.flatMap(secret => {
    const lines = secret
      .trim()
      .split('\n')
      .map(line => line.trim());

    return lines.length === 1
      ? lines
      : lines.filter(
          line => line.length >= MIN_STORED_LINE && !line.startsWith('-----')
        );
  });
  const patterns = [...new Set(values)]
    .filter(value => value.length >= MIN_STORED)
    .toSorted((a, b) => b.length - a.length)
    .map(value => RegExp.escape(value));

  return patterns.length > 0 ? new RegExp(patterns.join('|'), 'g') : null;
};

/**
 * Where a text holds known tokens.
 *
 * @param {string} text - The text
 * @returns {{ start: number, end: number }[]} The places
 */
const tokensIn = text => {
  const places = [];

  for (const { 0: token, index } of text.matchAll(TOKENS)) {
    if (token.length >= MIN_TOKEN && RANDOM.test(token)) {
      places.push({ start: index, end: index + token.length });
    }
  }

  for (const { 0: rest, 1: header = '', index } of text.matchAll(JOINED_JWT)) {
    places.push({ start: index - header.length, end: index + rest.length });
  }

  return places;
};

/**
 * Masks stored values and known tokens in source code. Unlike `scrubText`, it
 * leaves everything else as it is, however long, and puts one `*` for each
 * character, so no line of a diff moves or changes its length.
 *
 * @param {string[]} secrets - The stored values
 * @returns {(text: string) => string} Masks one text
 */
export const createMask = secrets => {
  const stored = storedPattern(secrets);

  return text => {
    const places = tokensIn(text);

    for (const { 0: value, index } of stored ? text.matchAll(stored) : []) {
      places.push({ start: index, end: index + value.length });
    }

    let masked = '';
    let done = 0;

    for (const { start, end } of places.toSorted((a, b) => a.start - b.start)) {
      if (end > done) {
        const from = Math.max(start, done);

        masked += text.slice(done, from) + '*'.repeat(end - from);
        done = end;
      }
    }

    return masked + text.slice(done);
  };
};
