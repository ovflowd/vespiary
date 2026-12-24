import assert from 'node:assert/strict';
import { it } from 'node:test';

import { assertLinear } from '#test/scaling.mjs';

import { createMask } from '../mask.mjs';

const KEY = '-----BEGIN KEY-----\nc3RvcmVkLWtleS1saW5l\n}\n-----END KEY-----\n';
const JWT = `eyJ${'a1'.repeat(9)}.eyJ${'b2'.repeat(9)}.${'c3'.repeat(9)}`;
const ANTHROPIC = `sk-ant-api03-${'Ab1-_'.repeat(8)}`;
const OPENAI = `sk-proj-${'Ab1-_'.repeat(8)}`;
const OTHERS = ['svcacct-', 'admin-', 'or-v1-'].map(
  kind => `sk-${kind}${'Ab1-_'.repeat(8)}`
);
const LEGACY = `sk-${'aB3d'.repeat(12)}`;

/**
 * Asserts that a mask hides a secret, and only it, after some text.
 *
 * @param {(text: string) => string} mask - The mask
 * @param {string} before - What comes before the secret
 * @param {string} secret - The secret
 * @returns {void}
 */
const assertHides = (mask, before, secret) => {
  const hidden = '*'.repeat(secret.length);

  assert.equal(mask(`${before}${secret}\n+x`), `${before}${hidden}\n+x`);
};

it('masks tokens and stored values in place', () => {
  const mask = createMask(['stored-value', KEY]);

  for (const secret of [
    `ghp_${'a'.repeat(36)}`,
    `hf_${'aBcD'.repeat(8)}`,
    ANTHROPIC,
    OPENAI,
    LEGACY,
    JWT,
    `8123456789:AAH${'dq3-_'.repeat(6)}ab`,
    'stored-value',
    'c3RvcmVkLWtleS1saW5l',
  ]) {
    for (const before of ['', '-', '+x = "', '+one\n-']) {
      assertHides(mask, before, secret);
    }
  }
});

it('masks a token after an escape, a colour code or a joined name', () => {
  const mask = createMask([]);

  for (const secret of [ANTHROPIC, OPENAI, ...OTHERS, LEGACY, JWT]) {
    for (const before of [
      '+"a\\n',
      '+access_token%3D',
      '+Bearer%20',
      '+url=x%253D',
      '+\\u003d',
      '+\\x20',
      '+\u001B[31m',
      '+\u001B[m',
      '+\\x1b[1;31m',
      '+\u001B[1;38;2;255;128;100m',
      '+OPENAI_',
      '+prod-',
      '+session_',
    ]) {
      assertHides(mask, before, secret);
    }
  }
});

it('hides all of a stored value that contains a token', () => {
  const stored = `https://bot:ghp_${'a1B2'.repeat(9)}@git.example/x`;
  assertHides(createMask([stored]), 'url = ', stored);
});

it('leaves names in code that only look like a secret', () => {
  const code = [
    'import { hf_hub_download } from "hub";',
    'load_hf_checkpoint_shard_0(hf_checkpoint_shard_10_of_20);',
    '.task-list-item-checkbox { margin: 0 }',
    'disk-550e8400-e29b-41d4-a716-446655440000',
    '.sk-folding-cube-wrapper { color: red }',
    'topic = "[msk-cluster-2-events-raw]";',
    'keyJsonConfigurationLoader2.get.value',
    'const secret = `${name}`; // stored-valu 1234 admin',
    '-----BEGIN KEY-----',
    '}',
  ].join('\n');
  assert.equal(createMask(['stored-value', '1234', 'admin', KEY])(code), code);
});

it('reads long lines in linear time', () => {
  const mask = createMask(['stored-value']);

  for (const part of [
    'eyJ',
    '-eyJ',
    '%3DeyJ',
    'eyJa.eyJ',
    'a.eyJ',
    'sk-',
    '_sk-ant-',
    '%25',
    '25',
    '[1;',
    'hf_a',
    'vsp_a',
  ]) {
    const small = part.repeat(100_000 / part.length);
    const large = part.repeat(300_000 / part.length);
    assertLinear(
      () => mask(small),
      () => mask(large),
      part,
      8
    );
  }
});
