import assert from 'node:assert/strict';
import { it } from 'node:test';

import { redactUrl, redactUserinfo } from '../url.mjs';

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

it('scans 1 MiB of repeated schemes and @ signs in under 50 ms', () => {
  const tail = 'https://a'.repeat(2 ** 16);
  const expected = `https://host:bad/${tail}`;
  const input = `https://${'@'.repeat(2 ** 20 - expected.length)}host:bad/${tail}`;
  const start = performance.now();
  const result = redactUrl(input);
  const elapsed = performance.now() - start;
  assert.equal(result, expected);
  assert.ok(elapsed < 50, `redaction took ${elapsed} ms`);
});
