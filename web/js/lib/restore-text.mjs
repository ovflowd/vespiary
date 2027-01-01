/**
 * Text of a backup that somebody reads before they say yes to it. Whoever could
 * edit the backup wrote it, so nothing in it may read as something else.
 */
import { cutText } from './cut.mjs';
import { visibleText } from './visible-text.mjs';

/** A longer name would push the addresses under it out of the list. */
const NAME_CHARS = 200;

/** What an address may be made of and still be read for what it is. */
const NOT_ASCII = /[^\x20-\x7e]/gu;

/** What makes an address easy to take for another one, and how to say it. */
const DOUBTS = /** @type {[(address: string) => boolean, string][]} */ ([
  [
    address => address.search(NOT_ASCII) >= 0,
    'characters outside plain ASCII, written as \\u{…}',
  ],
  [
    address => /xn--/i.test(address),
    'an internationalized host name, which can look like another one',
  ],
  [
    address => /:\/\/[^/?#\s]*@|^[^\s/=]+@/.test(address),
    'a name before an @, so the host is what comes after it',
  ],
  [
    // A runner pool's scope follows its address in parentheses.
    address =>
      /\\|^[a-z][a-z0-9+.-]*:\/\/.*\s/i.test(
        address.replace(/ \([^()]*\)$/, '')
      ),
    'a blank or a backslash, which programs read differently',
  ],
]);

/**
 * @param {string} text - A name, or a line that holds one
 * @returns {string} It with everything that is not seen, breaks the line or
 * piles up over the lines around it shown as �
 */
export const oneLine = text =>
  visibleText(text.replaceAll(/[\t\n\r]/g, '\ufffd')).replaceAll(
    /(\p{M}{4})\p{M}+/gu,
    '$1\ufffd'
  );

/**
 * @param {string} name - Of a credential or a person
 * @returns {string} It on one line, cut where it is very long
 */
export const shownName = name => cutText(oneLine(name), NAME_CHARS);

/**
 * @param {string} address - Where a credential can go
 * @returns {string} It, whole, with every character outside ASCII spelled out
 */
export const spelledOut = address =>
  address.replaceAll(
    NOT_ASCII,
    character => `\\u{${character.codePointAt(0)?.toString(16)}}`
  );

/**
 * @param {string} address - Where a credential can go
 * @returns {string[]} Why to look at it closely, if there is a reason
 */
export const doubtsOf = address =>
  DOUBTS.filter(([applies]) => applies(address)).map(([, reason]) => reason);
