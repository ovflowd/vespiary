import assert from 'node:assert/strict';
import { it } from 'node:test';

import { assertLinear } from '#test/scaling.mjs';

import {
  containsSecret,
  maskDiagnosticBlocks,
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
  ['HTML named', 'fake&UnderBar;key', 'fake_key'],
  ['HTML numeric', 'fake&#43key', 'fake+key'],
  ['JSON with literal percent', 'fake%2B\\"key', 'fake%2B"key'],
  ['percent with literal slash', 'fake%2B\\"key', 'fake+\\"key'],
  ['JSON and percent', 'fake%2B\\"key', 'fake+"key'],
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

it('masks short credentials only as whole values', () => {
  assert.equal(
    scrubText('a key idea, k! name=ka id=k X-Test: a', Infinity, 'k', 'a'),
    '[redacted] key idea, [redacted]! name=ka id=[redacted] X-Test: [redacted]'
  );
  assert.equal(
    scrubText(
      'abc123 id=abc123 {"id":"abc123"} xabc123 abc123x',
      Infinity,
      'abc123'
    ),
    '[redacted] id=[redacted] {"id":"[redacted]"} xabc123 abc123x'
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

it('uses Unicode boundaries for short credentials', () => {
  for (const input of ['“abc123”', 'id=abc123\u00a0denied']) {
    const expected = input.replace('abc123', '[redacted]');
    assert.equal(scrubText(input, Infinity, 'abc123'), expected);
    assert.equal(scrubError(new Error(input), Infinity, 'abc123'), expected);
    assert.deepEqual(scrubRecord([input], 'abc123'), [expected]);
    assert.ok(containsSecret(input, 'abc123'));
  }
  assert.ok(!containsSecret('éabc123 abc123२', 'abc123'));
});

it('decodes mixed escapes while preserving literal escape sequences', () => {
  for (const [value, secret] of [
    ['fake%2B\\"key&#43;end', 'fake%2B"key+end'],
    ['fake%2B\\"key&plus;end', 'fake+\\"key+end'],
    ['fake%252B\\u0022key&#43;end', 'fake+"key&#43;end'],
  ]) {
    assert.equal(scrubText(value, Infinity, secret), '[redacted]');
  }
});

it('keeps literal line breaks between decoding layers', () => {
  const value = 'fake%2B\\nkey\\u0026#43;end';
  const secret = 'fake%2B\nkey+end';
  assert.equal(scrubText(value, Infinity, secret), '[redacted]');
  assert.ok(containsSecret(value, secret));
});

it('maps every order of up to three escape layers to the original span', () => {
  const secret = 'fake+key/end';
  let variants = [secret, Buffer.from(secret).toString('hex')];
  for (let depth = 1; depth <= 3; depth++) {
    // Hide the leading escape marker so only the outer layer can decode first.
    variants = variants.flatMap(value => {
      const hex = value.charCodeAt(0).toString(16);
      const rest = value.slice(1);
      return [`%${hex}${rest}`, `\\u00${hex}${rest}`, `&#x${hex};${rest}`];
    });
    for (const value of variants) {
      const input = `ø ${value} done`;
      assert.equal(
        scrubText(input, Infinity, secret),
        'ø [redacted] done',
        value
      );
      assert.ok(containsSecret(input, secret), value);
    }
  }
});

it('leaves unrelated mixed escapes and near matches untouched', () => {
  const secret = 'fake%2B"key+end';
  for (const input of [
    'fake%2B\\"key&#43;else',
    'price %24%35 &amp; tax\\nnext line',
    'read %5Cu0026#43; as a plus sign',
  ]) {
    assert.equal(scrubText(input, Infinity, secret), input);
    assert.ok(!containsSecret(input, secret));
  }
});

const later = 'password="Pa55phraseQwertyuiop"';
for (const [name, input] of [
  [
    'after a quote that never closes',
    `api_key: "cut\n${'ok\n'.repeat(9)}${later}`,
  ],
  [
    'after a single quote that never closes',
    `SECRET='cut\nok\n${later.replaceAll('"', "'")}`,
  ],
  ['below another name without a value', 'secret:\n  password: Pa55phrase'],
  [
    'with lines of its own after a quote that never closes',
    'key = "see\npassword="\nPa55phrase\n"',
  ],
  [
    'in the last line of a quoted value',
    'secret="first\nPa55phrase token=end"',
  ],
]) {
  it(`masks a value ${name}`, () => {
    const clean = scrubText(input, Infinity);
    assert.doesNotMatch(clean, /Pa55phrase/);
    assert.equal(scrubText(clean, Infinity), clean);
  });
}

it('scales linearly on names inside one value', () => {
  const small = 'key='.repeat(6000);
  const large = small.repeat(3);
  assert.equal(scrubText(large, Infinity), 'key=[redacted]');
  assertLinear(
    () => scrubText(small, Infinity),
    () => scrubText(large, Infinity),
    'names in one value',
    8
  );
});

it('scales linearly on repeated header prefixes', () => {
  const small = 'a-'.repeat(175_000);
  const large = small.repeat(3);
  assert.equal(maskDiagnosticBlocks(large).length, 256 * 1024);
  /**
   * @param {string} input - Unclipped header prefixes
   * @returns {string}
   */
  const scan = input => maskDiagnosticBlocks(input, large.length);
  assert.equal(scan(small), small);
  assert.equal(scan(large), large);
  assertLinear(
    () => scan(small),
    () => scan(large),
    'header prefixes',
    8
  );
});

it('rejects a quadratic scan of repeated prefixes', t => {
  // Charge one CPU tick per character so this negative control is deterministic.
  let ticks = 0;
  /** @type {typeof process.threadCpuUsage} */
  const clock = previous => ({
    user: ticks - (previous?.user ?? 0),
    system: 0,
  });
  t.mock.method(process, 'threadCpuUsage', clock);
  /** @param {number} size - Number of prefixes */
  const quadratic = size => {
    for (let start = 0; start < size; start++) {
      for (let i = start; i < size; i++) {
        ticks++;
      }
    }
  };
  assert.throws(
    () =>
      assertLinear(
        () => quadratic(128),
        () => quadratic(384),
        'quadratic',
        8
      ),
    /quadratic: larger input cost/
  );
});

it('preserves token placeholders in prose while masking assigned credentials', () => {
  const title = 'Native CI assertion diffs _(token=...)_';
  assert.equal(scrubText(title), title);
  assert.equal(scrubText('token=ghp_example123'), 'token=[redacted]');
  assert.equal(scrubText('token=...abc'), 'token=[redacted]');
});

it('masks a Telegram bot token on its own', () => {
  const token = `8123456789:AAH${'dq3-_'.repeat(6)}ab`;
  assert.equal(scrubText(`It is ${token}.`), 'It is [redacted].');
  for (const text of [
    '12345678: built',
    `1766448000:${'ab12'.repeat(10)}`,
    '2026-12-23T01:44:43 job 12345678:ready',
  ]) {
    assert.equal(scrubText(text), text);
  }
});
