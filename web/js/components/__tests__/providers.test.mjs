import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { LoginBadge } from '../providers.mjs';

/**
 * Every text child of a rendered tree, in order, trimmed and without blanks.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string[]} The text pieces
 */
const texts = node => {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(texts);
  }

  if (typeof node !== 'object') {
    const text = String(node).trim();

    return text ? [text] : [];
  }

  return [node.props?.children].flat().flatMap(texts);
};

/**
 * The text a provider's login cell shows.
 *
 * @param {any} provider - An entry of GET /providers
 * @returns {string} The text, its pieces joined by spaces
 */
const loginCell = provider => texts(LoginBadge({ provider })).join(' ');

describe('LoginBadge', () => {
  it('names the account a login comes from', () => {
    assert.deepEqual(
      loginCell({
        enabled: true,
        detected: { authenticated: true },
        login: { via: 'account', account: { id: 'acc_1', label: 'work' } },
      }),
      'yes account work'
    );
    assert.deepEqual(
      loginCell({
        enabled: true,
        detected: { authenticated: true },
        login: { via: 'default', account: null },
      }),
      'yes'
    );
  });

  it('says why a missing login is fine: the node or the provider', () => {
    const loggedOut = { detected: { authenticated: false } };
    assert.deepEqual(
      loginCell({ ...loggedOut, enabled: true, login: { needed: false } }),
      'no not needed on this node'
    );
    assert.deepEqual(
      loginCell({ ...loggedOut, enabled: false, login: { needed: false } }),
      'no provider disabled'
    );
    assert.deepEqual(
      loginCell({ ...loggedOut, enabled: true, login: { needed: true } }),
      'no'
    );
  });
});
