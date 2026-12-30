import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { assertLinear } from '#test/scaling.mjs';

import { KeyMask } from '../key-mask.mjs';

const KEY = 'sk-ant-api03-Zq7vK2mWx9LpRt4YbN8cHd5FgJ1sAeUo3TiQw6E';
const ODD_KEY = 'aB3+/cD5eF7gH9==iJ1kL2/mN4';
const mask = new KeyMask([KEY, ODD_KEY]);

/**
 * @param {string} text - Characters to escape
 * @param {(code: string) => string} write - Writes one from its hexadecimal code
 * @returns {string}
 */
const escapeAll = (text, write) =>
  [...text]
    .map(character => write(character.charCodeAt(0).toString(16)))
    .join('');

/**
 * @param {number} width - Characters in a line
 * @param {string} end - What stands between two lines
 * @returns {(key: string) => string} Wraps a key
 */
const wrap = (width, end) => key =>
  key.match(new RegExp(`.{1,${width}}`, 'g'))?.join(end) ?? key;

/** @type {Record<string, (key: string) => string>} */
const SPELLINGS = {
  'as it is': key => key,
  'in quoted JSON': key =>
    JSON.stringify(JSON.stringify({ key })).slice(12, -4),
  'in base64': key => Buffer.from(key).toString('base64'),
  'in base64 after one character': key =>
    Buffer.from(`:${key}`).toString('base64').slice(2),
  'in base64 after two characters': key =>
    Buffer.from(`u:${key}`).toString('base64').slice(3),
  'in base64 for URLs': key => Buffer.from(key).toString('base64url'),
  'in hexadecimal': key => Buffer.from(key).toString('hex'),
  'in capital hexadecimal': key =>
    Buffer.from(key).toString('hex').toUpperCase(),
  'in a URL': encodeURIComponent,
  'in a URL in a URL': key => encodeURIComponent(encodeURIComponent(key)),
  'with escaped slashes and signs': key =>
    key.replaceAll('/', '\\/').replaceAll('+', '\\u002B'),
  'escaped for a URL throughout': key => escapeAll(key, code => `%${code}`),
  'escaped for JSON throughout': key => escapeAll(key, code => `\\u00${code}`),
  'escaped for JSON in JSON': key => escapeAll(key, code => `\\\\u00${code}`),
  'escaped for HTML': key => escapeAll(key, code => `&#x${code};`),
  'escaped for HTML with decimal codes': key =>
    escapeAll(key, code => `&#${Number.parseInt(code, 16)};`),
  'escaped for HTML twice': key => escapeAll(key, code => `&amp;#x${code};`),
  'over lines': wrap(20, '\n'),
  'over lines with indentation': wrap(20, '\r\n    '),
  'over lines with a backslash': wrap(20, '\\\n  '),
  'over lines in JSON': wrap(20, '\\n'),
  'over lines in JSON in JSON': wrap(20, '\\\\r\\\\n\\\\t'),
  'base64 over lines': key =>
    wrap(20, '\n')(Buffer.from(key).toString('base64')),
  'with a color': key =>
    `${key.slice(0, 9)}\u001B[01;31m${key.slice(9)}\u001B[0m`,
  'with a color in JSON': key =>
    `${key.slice(0, 9)}\\u001b[31m\\u001b[K${key.slice(9)}`,
};

describe('KeyMask', () => {
  for (const [name, spell] of Object.entries(SPELLINGS)) {
    it(`hides a key ${name}, and nothing next to it`, () => {
      for (const key of [KEY, ODD_KEY]) {
        const text = `é a=${spell(key)} & "${spell(key)}"\nend`;
        assert.match(
          mask.mask(text),
          /^é a=\W?\w{0,2}\[redacted\]\S{0,8} & "\w{0,2}\[redacted\]\S{0,8}"\nend$/
        );
      }
    });
  }

  it('leaves a text without a key as it is', () => {
    const texts = [
      '',
      '\\\\u0041 %41%42%43%44%45%46%47 &#65;&#66;&#67;&#68;&#69;&#70; \u0000\uD800',
      'https%3A%2F%2Fexample.com%2F%3Fa%3D1 &amp;amp; C:\\new\\table\\u0073',
      KEY.slice(0, -1),
      KEY.slice(1),
      `sk-ant-api03- ${[...KEY].join(' ')}`,
      Buffer.from(KEY.slice(0, 30)).toString('base64'),
    ];
    for (const text of texts) {
      assert.equal(mask.mask(text), text);
      assert.equal(new KeyMask().mask(text), text);
    }
  });

  it('takes no placeholder and no short word for a key', () => {
    const words = ['1', 'x', 'none', 'test', 'not-needed', 'placeholder'];
    const text = `{"a":1,"text":"${words.join(' ')}"}`;
    assert.equal(new KeyMask([...words, '', undefined, null]).mask(text), text);
    assert.equal(new KeyMask(['gateway-7']).mask('gateway-7'), '[redacted]');
  });

  it('hides a key with quotes and backslashes, also in JSON', () => {
    const key = 'pass"word\\with%41&#65;signs';
    const own = new KeyMask([key]);
    assert.equal(own.mask(`a ${key} b`), 'a [redacted] b');
    assert.equal(own.mask(JSON.stringify({ key })), '{"key":"[redacted]"}');
  });

  it('hides a key outside ASCII in a text of bytes', () => {
    const bytes = Buffer.from('a schlüssel-für-alles b').toString('latin1');
    assert.equal(
      new KeyMask(['schlüssel-für-alles']).mask(bytes),
      'a [redacted] b'
    );
  });

  it('hides keys it learns later, and those it knew before', () => {
    const own = new KeyMask([KEY]);
    own.add([ODD_KEY]);
    assert.equal(own.mask(`${KEY} ${ODD_KEY}`), '[redacted] [redacted]');
  });

  it('hides a key that is split over texts, and keeps the texts apart', () => {
    const whole = ['one', `a ${KEY} b`, ''];
    assert.deepEqual(mask.maskAcross(whole), ['one', 'a [redacted] b', '']);
    for (let cut = 1; cut < KEY.length; cut++) {
      assert.deepEqual(
        mask.maskAcross([
          `a ${KEY.slice(0, cut)}`,
          '',
          `${KEY.slice(cut)} b ${KEY}`,
          'c',
        ]),
        ['a [redacted]', '', ' b [redacted]', 'c']
      );
    }
    const parts = [...KEY];
    assert.deepEqual(
      mask.maskAcross(parts),
      parts.map((_, index) => (index ? '' : '[redacted]'))
    );
    assert.equal(mask.maskAcross(whole.slice(0, 1))[0], 'one');
  });

  it('masks every text of a record and keeps its other values', () => {
    const record = { a: [KEY, null, 1], b: { c: `x ${KEY}`, d: true } };
    assert.deepEqual(mask.maskRecord(record), {
      a: ['[redacted]', null, 1],
      b: { c: 'x [redacted]', d: true },
    });
  });

  for (const [name, spell] of Object.entries(SPELLINGS)) {
    it(`says where a key ${name} may begin, wherever the text ends`, () => {
      const key = spell(KEY);
      const start = mask.find(` ${key}`)[0][0] - 1;
      for (let end = start + 1; end < key.length - 4; end++) {
        const at = mask.openAt(`some words ${key.slice(0, end)}`);
        assert.ok(at <= 11 + start, `${end}: ${at}`);
      }
    });
  }

  it('says that nothing is open after other text', () => {
    for (const text of ['', 'All done.', '{"type":"text"}\n', `${KEY}. `]) {
      assert.equal(mask.openAt(text), text.length);
    }
  });

  for (const piece of [
    '\n',
    'ab\n',
    ' ',
    '\\',
    '\\n',
    '\\u005c',
    'u005c',
    '%25',
    '&amp;',
    '&#38;',
    '\u001B[',
    'sk-ant-api03-',
    'sk-ant-api03\n',
    '%2525&amp;amp;\\u005cu0025',
  ]) {
    it(`reads ${JSON.stringify(piece)} over and over in a time that grows with its length`, () => {
      // The same amount of text in 32 parts and in one. Slower memory makes the
      // one up to twice as dear, reading it again from each place 32 times.
      const whole = 2 ** 19;
      const [parts, one] = [whole / 32, whole].map(size => {
        const text = piece.repeat(size / piece.length);
        return () => {
          for (let read = 0; read < whole; read += size) {
            assert.equal(mask.mask(text), text);
            mask.openAt(text);
          }
        };
      });
      assertLinear(parts, one, 'one long text', 3);
    });
  }
});
