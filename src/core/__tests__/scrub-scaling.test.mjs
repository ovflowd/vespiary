import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { assertLinear } from '../../__tests__/fixtures/scaling.mjs';
import { scrubText } from '../scrub.mjs';

/**
 * @param {string} atom - What is repeated
 * @param {number} length - About how long the text is
 * @returns {() => void} Masks such a text
 */
const masking = (atom, length) => {
  const text = atom.repeat(Math.ceil(length / atom.length));

  return () => void scrubText(text, Infinity);
};

describe('the time masking takes', () => {
  // Each once took quadratic time, or could again.
  for (const atom of [
    'eyJ',
    'eyJa.b.',
    'eyJ-key',
    'a://',
    'a.a.a://x',
    'a://@',
    'a://x?@',
    'key="\\',
    'a-key-',
    '-----BEGIN A ',
  ]) {
    it(`grows with the length of ${JSON.stringify(atom)} repeated`, () => {
      assertLinear(masking(atom, 4_000), masking(atom, 16_000), atom, 9);
    });
  }

  // The faster patterns mask what the slower ones did.
  for (const [text, masked] of [
    ['eyJa.b.c', '[redacted]'],
    ['xeyJeyJa.b.c.d', 'x[redacted].d'],
    ['eyJa.eyJb.c.d', '[redacted].d'],
    ['eyJa.b eyJc.d.e', 'eyJa.b [redacted]'],
    ['eyJa.ghp_x.c', '[redacted]'],
    ['ghp_eyJa.b.c', '[redacted].b.c'],
    ['eyJghp_a.b', 'eyJ[redacted].b'],
    ['sk-aaaaaaaaaaaaeyJa.b.c', '[redacted].b.c'],
    ['12345678:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa eyJa.b.c', null],
    ['a://h/p?q=1 b://h#f', 'a://h/p b://h'],
    ['a://b://?q c://?q d://h', 'a://b:// c://?q d://h'],
    ['a://a://a://h?q', 'a://a://a://h'],
  ]) {
    it(`masks ${text}`, () => {
      assert.equal(
        scrubText(String(text), Infinity),
        masked ?? '[redacted] [redacted]'
      );
    });
  }
});
