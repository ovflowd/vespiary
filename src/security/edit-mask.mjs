import { scrubText } from '#core/scrub.mjs';

import { maskSecrets } from './gate-rules.mjs';

/**
 * The masking of commands, for the text of a file edit. It takes the value of
 * every name that sounds like a secret, also where that value only says where
 * the secret is, as settings files do all the time. So such lines are held back
 * while the rest is masked. Whatever is not clearly one of them is masked.
 */

const VARIABLE = '[A-Z_][A-Z0-9_]{0,99}';

/** Values that name a secret, or are none, and hold nothing else. */
const REFERENCE = [
  String.raw`\$\{\{[ \t]*(?:(?:secrets|env)\.${VARIABLE}|github\.token)[ \t]*\}\}`,
  String.raw`\$\{${VARIABLE}\}`,
  String.raw`\$${VARIABLE}`,
  String.raw`\{env:${VARIABLE}\}`,
  // The name of a variable. No part is only digits, as in SUMMER_2026.
  '[A-Z][A-Z0-9]{0,30}(?:_[A-Z][A-Z0-9]{0,30}){1,6}',
  String.raw`~/[\w./-]{1,200}`,
  'true|false|read|write|none',
  // How many tokens, never which one.
  String.raw`(?<=(?:[Tt]okens|TOKENS|token_limit|TOKEN_LIMIT)["']?[ \t]*[:=][ \t]*["']?)\d{1,9}`,
].join('|');

/**
 * What may come next: another name with its value, or a section. Any other line
 * could go on with the value, and hold a secret that no name tells.
 */
const NEXT = String.raw`(?:- )?(?:export )?(?:(?:"[^"\n]{1,80}"|'[^'\n]{1,80}')[ \t]*:|[\w.-]{1,80}[ \t]*(?::(?=\s|$)|=(?=[ \t]*[^\s=]))|\[[A-Za-z][^\]\n]{0,80}\][ \t]*(?:[\r\n]|$))`;

/** The end of a value: nothing else on its line, and `NEXT` after it. */
const END = String.raw`(?=[ \t]*(?:$|(?:[\r\n}\]]|,(?=[\s"']))[\s,}\]]*(?:$|${NEXT})))`;

/**
 * `name: value` and `name = value` where a line, or an entry of a list in
 * braces, starts. The groups are what stands before, the assignment, a quote,
 * the name, a quote and the value.
 */
const HARMLESS = new RegExp(
  String.raw`(^|[\n{,])([ \t]*(?:- )?(?:export )?(["']?)([\w.-]{1,80})\3[ \t]*[:=][ \t]*(["']?)(${REFERENCE})\5)${END}`,
  'g'
);

/**
 * A line of plain words. No real credential of `Basic` is one: it is the Base64
 * of a name, a colon and a password, which has capitals or digits inside.
 */
const PROSE =
  /^[ \t]*(#{1,6} |[*>-] )?((?:\(?(?:[A-Z][a-z]{0,20}|[a-z]{1,20})[.,;!?)]{0,2}(?:[ \t]+|$))+)$/gm;

/** Words of a line that may be about a login after all. */
const LOGIN = /auth|bearer|cred|header|key|login|pass|pwd|secret|token|user/i;

/** The name of a variable or a file, which could be a password as well. */
const PLACE = /^(?:~|[A-Z][A-Z0-9]*_)/;

/**
 * @param {string} name - The name of a setting
 * @returns {boolean} True when its value says where a secret is, not which
 */
const tellsPlace = name =>
  /env|file|path/i.test(name) ||
  (/key|helper/i.test(name) && !/pass|pwd|secret|cred|token/i.test(name));

/** Fewer words than this say too little, unless they are a heading. */
const PROSE_WORDS = 4;

/**
 * @param {string} text - Any text
 * @returns {string} It without what looks like a secret, as for commands
 */
const mask = text => scrubText(maskSecrets(text), Infinity);

/**
 * Masks one text of a file edit.
 *
 * @param {string} text - The text
 * @returns {string} It without what looks like a secret
 */
export const maskEditText = text => {
  /** @type {string[]} */
  const held = [];
  /**
   * @param {string} part - What masking must not see
   * @returns {string} What stands for it meanwhile
   */
  const hold = part => `\ue000${held.push(part) - 1}\ue000`;
  /** @type {(all: string, ...groups: string[]) => string} */
  const holdAssignment = (all, ...groups) => {
    const [before, whole = '', , name = '', , value = ''] = groups;

    if (PLACE.test(value) && !tellsPlace(name)) {
      return all;
    }

    // A comma, so that a secret's name before it finds no value in it.
    return mask(name) === name && mask(value) === value
      ? `${before},${hold(whole)}`
      : all;
  };

  const rest = text
    .replaceAll(HARMLESS, holdAssignment)
    .replaceAll(PROSE, (line, heading, words) =>
      LOGIN.test(line) ||
      (!heading?.startsWith('#') &&
        words.trim().split(/\s+/).length < PROSE_WORDS)
        ? line
        : line.replaceAll(/\bbasic\b/gi, hold)
    );

  // Marks that the text held itself do not come back as they were, so that an
  // edit with them is refused.
  return mask(rest).replaceAll(
    /,?\ue000(\d+)\ue000/g,
    (mark, index) => held[index] ?? mark
  );
};
