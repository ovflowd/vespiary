import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { credentialsAsker } from '#cli/store/keep.mjs';

/**
 * @param {string} name - Of the credential and of a person
 * @param {string} address - Where the credential goes
 * @returns {Promise<string>} What `vespiary restore --keep-credentials` prints
 */
const printed = async (name, address) => {
  /** @type {string[]} */
  const lines = [];
  const ask = credentialsAsker(
    /** @type {any} */ ({
      opts: { keepCredentials: true },
      out: { line: (/** @type {string} */ line) => lines.push(line) },
    })
  );
  await ask([{ key: 'k', what: 'Git account', name, to: [address] }], {
    back: [{ name, roles: [] }],
    gone: [name],
  });

  return lines.join('\n');
};

describe('the credentials a restore from the command line could keep', () => {
  it('spells out what would make an address read as another', async () => {
    // A Cyrillic letter, a reversal and a name before the host.
    const address = 'https://github.com@g\u0456t\u202ehub.example';
    const text = await printed('work', address);

    assert.match(text, /g\\u\{456\}t\\u\{202e\}hub\.example/);
    assert.match(text, /Look closely: it has characters outside plain ASCII/);
    assert.match(text, /Look closely: it has a name before an @/);
    assert.doesNotMatch(text, /[\u0456\u202e]/);
  });

  it('lets no name add a line or hide in one', async () => {
    const text = await printed(
      'a\n  Git account b: https://x\u200b',
      'https://y'
    );

    assert.doesNotMatch(text, /^ {2}Git account b/m);
    assert.doesNotMatch(text, /\u200b/);
    assert.doesNotMatch(text, /Look closely/);
  });
});
