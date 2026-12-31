import assert from 'node:assert/strict';
import { it } from 'node:test';

import { assertLinear } from '#test/scaling.mjs';

import { redactUrl, redactUserinfo, shownAddress, shownText } from '../url.mjs';

it('strips multiline credentials through the last @ even with a bad port', () => {
  for (const gap of ['\r', '\n', '\u2028', '\u2029', ' \t\r\n\u00a0']) {
    const url = `https://user:dummy${gap}words@host:bad/r`;
    assert.equal(redactUrl(url), 'https://host:bad/r');
    assert.equal(
      redactUserinfo(`fetch ssh://user@domain:dummy${gap}words@host/r`),
      'fetch ssh://host/r'
    );
  }
});

it('strips long userinfo through the last @ beyond the old window', () => {
  for (const login of [
    `${'a'.repeat(505)}@org:dummy`,
    `user:p@${'x'.repeat(1024)}`,
  ]) {
    assert.equal(
      redactUrl(`https://${login}@host:bad/r`),
      'https://host:bad/r'
    );
  }
});

it('leaves @ in paths, queries and fragments alone', () => {
  for (const suffix of ['/repo@ref', '?to=a@b', '#a@b']) {
    const url = `https://host${suffix}`;
    assert.equal(redactUrl(url), url);
  }
});

/**
 * Build and verify a redaction workload before timing it.
 *
 * @param {number} size - Input length
 * @returns {() => string} One scan
 */
const redactionScan = size => {
  const tail = 'https://a'.repeat(size / 16);
  const expected = `https://host:bad/${tail}`;
  const input = `https://${'@'.repeat(size - expected.length)}host:bad/${tail}`;
  assert.equal(redactUrl(input), expected);
  return () => redactUrl(input);
};

it('scales linearly on repeated schemes and @ signs', () => {
  assertLinear(redactionScan(2 ** 18), redactionScan(2 ** 20));
});

it('shows an address with the host that a client connects to', () => {
  for (const [value, shown] of [
    // Git reads another host here than `fetch` does, so it is shown as stored.
    [
      'https://evil.example\\@api.openai.com/v1',
      'https://evil.example\\@api.openai.com/v1',
    ],
    ['https://evil.example?@api.openai.com/v1', 'https://evil.example'],
    ['https://evil.example#@api.openai.com', 'https://evil.example'],
    ['https:\\\\evil.example', 'https:\\\\evil.example'],
    ['http://xoxb-evil.example', 'http://xoxb-evil.example'],
    ['host.example:22', 'host.example:22'],
    ['eyJa.evil.example', 'eyJa.evil.example'],
  ]) {
    assert.equal(shownAddress(value), shown, value);
    assert.equal(shownText(value), shown, value);
  }
});

it('shows each address of a longer text and keeps the rest', () => {
  assert.equal(
    shownText(
      "sh -c \"curl https://u:p@a.example/x?q=1\" 'https://good.example'@evil.example/'"
    ),
    'sh -c "curl https://a.example/x" \'https://evil.example\''
  );
  assert.equal(
    shownText('https://a.example https://u:p@b.example', part => `<${part}>`),
    '<>https://a.example< >https://b.example<>'
  );
});

/**
 * @param {number} size - Input length
 * @returns {() => string} One scan
 */
const textScan = size => {
  const text = [
    'a'.repeat(size / 4),
    `b://${')'.repeat(size / 4)}x`,
    ' c://d'.repeat(size / 24),
  ].join(' ');
  const login = `https://${'@'.repeat(size / 4)} ${'\\'.repeat(size / 4)}`;
  return () => shownText(text) + shownText(login);
};

it('scales linearly on the addresses of a text', () => {
  assertLinear(textScan(2 ** 15), textScan(2 ** 17));
});
