import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  containsSecret,
  scrubError,
  scrubRecord,
  scrubText,
} from '../scrub.mjs';

const unescapePercent = (/** @type {string} */ s) =>
  s.replaceAll(/%([\da-f]{2})/gi, (_, hex) =>
    String.fromCharCode(Number.parseInt(hex, 16))
  );

const recover = (/** @type {string} */ input) => {
  const decoded = input
    .replaceAll(/\r?\n/g, '')
    .replaceAll(/&(?:plus|#43|#x2B);/g, '+');
  return [
    decoded,
    JSON.parse(`"${decoded}"`),
    unescapePercent(unescapePercent(decoded)),
    .../** @type {const} */ (['base64', 'base64url', 'hex']).map(encoding =>
      Buffer.from(decoded, encoding).toString()
    ),
  ];
};

const fake = 'fakeRefresh+abc/def=';
for (const [label, value, secret] of [
  ['LF', 'fakeRef\nresh+abc/def=', fake],
  ['CRLF continuation', 'fakeRef \\\r\n  resh+abc/def=', fake],
  ['mixed hex', Buffer.from(fake).toString('hex').replaceAll('b', 'B'), fake],
  ['JSON slash', 'fake+\\/key', 'fake+/key'],
  ['JSON Unicode', 'fake\\u002B/key', 'fake+/key'],
  ['nested HTML', 'fake&amp;plus;&#x2F;key', 'fake+/key'],
  [
    'JSON controls',
    '\\u0066ake\\t\\"\\\\\\r\\b\\f\\nkey',
    'fake\t"\\\r\b\f\nkey',
  ],
]) {
  it(`maps ${label} back to the original span`, () => {
    const input = `ø "${value}" end`;
    const expected = 'ø "[redacted]" end';
    assert.equal(scrubText(input, Infinity, secret), expected);
    assert.equal(scrubError(new Error(input), Infinity, secret), expected);
    assert.deepEqual(scrubRecord([input], secret), [expected]);
    assert.ok(containsSecret(input, secret));
  });
}

it('preserves line breaks outside a wrapped credential', () => {
  assert.equal(
    scrubText('before\nfakeRef\nresh+abc/def=\n  after', Infinity, fake),
    'before\n[redacted]\n  after'
  );
});

for (const prefix of ['abc', 'git:', 'user:']) {
  it(`detects embedded base64 after ${prefix}`, () => {
    const blob = Buffer.from(`${prefix}${fake}suffix`).toString('base64');
    assert.ok(containsSecret(blob, fake));
    assert.match(scrubText(blob, Infinity, fake), /redacted/);
  });
}

it('limits short credentials to complete assignment and header values', () => {
  assert.equal(
    scrubText('a key idea, k! name=ka id=k X-Test: a', Infinity, 'k', 'a'),
    'a key idea, k! name=ka id=[redacted] X-Test: [redacted]'
  );
});

it('prevents recovery across credential encodings (seed 0xb704)', () => {
  let state = 0xb704;
  const alphabet = 'abcdefABCDEF0123456789+/=_-.~?';
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return alphabet[state % alphabet.length];
  };
  for (let i = 0; i < 64; i++) {
    const secret = `${Array.from({ length: 6 + (i % 25) }, random).join('')}+/`;
    const bytes = Buffer.from(secret);
    const codes = [...bytes].map(b => b.toString(16));
    const percent = codes
      .map((c, j) => `%${j % 2 ? c : c.toUpperCase()}`)
      .join('');
    const variants = [
      secret,
      secret.replace('/', '\\/'),
      secret.replace('+', '\\u002B'),
      secret.replace('+', '&plus;'),
      secret.replace('+', '&#43;'),
      secret.replace('+', '&#x2B;'),
      percent,
      encodeURIComponent(percent),
      codes.map((c, j) => (j % 2 ? c : c.toUpperCase())).join(''),
      ...['\n', '\r\n'].map(
        line => secret.slice(0, 4) + line + secret.slice(4)
      ),
    ];
    variants.push(Buffer.from(`user:${secret}`).toString('base64'));
    for (const prefix of ['abc', 'x', 'yz', 'user:']) {
      const blob = Buffer.from(`${prefix}${secret}tail`);
      variants.push(blob.toString('base64'), blob.toString('base64url'));
    }
    for (const variant of variants) {
      assert.ok(recover(variant).some(value => value.includes(secret)));
      const output = scrubText(variant, Infinity, secret);
      assert.match(output, /redacted/);
      for (const result of recover(output)) {
        assert.ok(!result.includes(secret));
      }
    }
  }
});
