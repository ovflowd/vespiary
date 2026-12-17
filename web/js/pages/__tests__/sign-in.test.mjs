import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { LoginProgress, LoginSteps } from '../accounts/sign-in.mjs';

/**
 * Every text child and the `href`s of a rendered tree, in order.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string[]} The pieces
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

  const own = [node.props?.href, node.props?.text].filter(Boolean);

  return [...own, ...[node.props?.children].flat().flatMap(texts)];
};

/**
 * Component types in a rendered tree, by name.
 *
 * @param {any} node - A node
 * @returns {string[]} The names
 */
const components = node => {
  if (!node || typeof node !== 'object') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(components);
  }

  const name = typeof node.type === 'function' ? [node.type.name] : [];

  return [...name, ...[node.props?.children].flat().flatMap(components)];
};

const URL = 'https://auth.openai.com/codex/device';

/** Takes a sign-in's next state; these renders never call it. */
const update = () => {};

describe('sign-in dialog', () => {
  it('shows the link and the device code with copy buttons', () => {
    const shown = texts(
      LoginSteps({ session: { url: URL, userCode: 'ABCD-12345' } })
    );
    assert.ok(shown.includes(URL));
    assert.ok(shown.includes('ABCD-12345'));
    assert.equal(shown.filter(text => text === URL).length, 3);
  });

  it('asks for the pasted code only while the sign-in waits for it', () => {
    const waiting = LoginProgress({
      session: { state: 'waiting_for_code', url: URL, userCode: null },
      update,
    });
    assert.ok(components(waiting).includes('PasteCode'));
    assert.ok(components(waiting).includes('LoginSteps'));

    const done = LoginProgress({
      session: { state: 'done', url: null, detail: 'logged in' },
      update,
    });
    assert.deepEqual(components(done), ['Badge']);
    assert.ok(texts(done).includes('logged in'));
    assert.ok(texts(done).includes('Signed in.'));
  });
});
