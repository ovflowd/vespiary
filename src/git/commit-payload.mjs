import { hash } from 'node:crypto';

import { invalid } from '#core/errors.mjs';

/**
 * Every text here holds one character for each byte of the object, so that
 * two of them are equal only if the bytes are.
 *
 * @typedef {object} Ident
 * @property {string} name - As Git wrote it
 * @property {string} email - Without the angle brackets
 * @property {string} line - Name, email, time and zone
 */

/**
 * @typedef {object} CommitPayload
 * @property {string} tree - Content
 * @property {string[]} parents - Commits below it, in order
 * @property {Ident} author - Who wrote the change
 * @property {Ident} committer - Who made the commit
 * @property {string} message - Everything after the headers
 */

const OBJECT_ID = '[0-9a-f]{40}';
// A time without leading zeros and a zone that exists, as Git's own checks
// want them.
const IDENT =
  /^([^<>\n]*) <([^<>\n]*)> (?:0|[1-9]\d{0,11}) [+-](?:0\d|1[0-4])[0-5]\d$/;
const HEADERS = new RegExp(
  `^tree (${OBJECT_ID})\\n((?:parent ${OBJECT_ID}\\n)*)author ([^\\n]+)\\ncommitter ([^\\n]+)\\n\\n`
);

/**
 * @param {string} line - What follows `author ` or `committer `
 * @returns {Ident} Its parts
 */
const ident = line => {
  const parts = IDENT.exec(line);
  if (!parts) {
    throw invalid('the payload names nobody Git would accept');
  }

  return { name: parts[1], email: parts[2], line };
};

/**
 * Reads what Git asks to sign as one commit and nothing else: a tree, its
 * parents, one author, one committer and the message. A tag, a header that
 * changes what the commit means (an encoding, a merged tag, a signature that
 * is already there) and bytes Git cannot store in a message are refused.
 *
 * @param {Buffer} data - The payload
 * @returns {CommitPayload} The commit
 */
export const parseCommit = data => {
  const text = data.toString('latin1');
  const headers = HEADERS.exec(text);
  if (!headers || text.includes('\0')) {
    const [top] = text.split('\n\n', 1);
    const [, more] = /\ncommitter [^\n]+\n([a-z-]{1,20}) /.exec(top) ?? [];
    throw invalid(
      `the payload is not one plain commit${more ? `: it has the header ${more}` : ''}`
    );
  }

  return {
    tree: headers[1],
    parents: headers[2].split('\n').flatMap(line => line.split(' ').slice(1)),
    author: ident(headers[3]),
    committer: ident(headers[4]),
    message: text.slice(headers[0].length),
  };
};

/**
 * @param {string} text - Any text
 * @returns {string} One character for each byte Git stores of it
 */
export const asBytes = text => Buffer.from(text).toString('latin1');

/**
 * A name or email the way Git writes it into a commit: without the characters
 * it strips from both ends and the ones it never stores.
 *
 * @param {string} value - A configured name or email
 * @returns {string} The bytes a commit holds of it
 */
export const storedIdent = value =>
  asBytes(
    value
      .replaceAll(/[<>\n]/g, '')
      .replace(/^[\0-\x20.,:;"\\']+/, '')
      .replace(/[\0-\x20.,:;"\\']+$/, '')
  );

/**
 * The bytes `git commit` stores of a message it copies: no space, tab or
 * carriage return at the end of a line, no blank lines around the text, never
 * two in a row, and one line end after the last line.
 *
 * @param {string} message - The bytes of any message
 * @returns {string} The bytes of the stored form
 */
export const storedMessage = message => {
  const text = message
    .split('\n')
    .map(line => line.replace(/[ \t\r]+$/, ''))
    .join('\n')
    .replaceAll(/\n{3,}/g, '\n\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '');

  return text && `${text}\n`;
};

/**
 * The id of the commit Git makes of a payload and its signature: it adds the
 * signature as the last header.
 *
 * @param {Buffer} data - The signed payload
 * @param {string} signature - The armored signature
 * @returns {string} The commit
 */
export const signedCommitId = (data, signature) => {
  const end = data.indexOf('\n\n') + 1;
  const lines = signature.replaceAll('\r', '').replace(/\n$/, '').split('\n');
  const header = Buffer.from(`gpgsig ${lines.join('\n ')}\n`);
  const body = Buffer.concat([
    data.subarray(0, end),
    header,
    data.subarray(end),
  ]);

  return hash(
    'sha1',
    Buffer.concat([Buffer.from(`commit ${body.length}\0`), body])
  );
};
