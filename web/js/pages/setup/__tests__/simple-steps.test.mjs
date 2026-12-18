import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/setup/people' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { LinkAdvice } = await import('../simple-steps.mjs');

/**
 * The text and links of a rendered tree.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {{ text: string, links: string[] }} Its text, pieces joined by
 * spaces, and the href of each link
 */
const read = node => {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return { text: '', links: [] };
  }

  if (typeof node !== 'object') {
    return { text: String(node), links: [] };
  }

  const parts = [Array.isArray(node) ? node : node.props?.children]
    .flat()
    .map(read);

  return {
    text: parts
      .map(part => part.text)
      .join(' ')
      .replaceAll(/\s+/g, ' '),
    links: [
      ...(node.type === 'a' ? [node.props.href] : []),
      ...parts.flatMap(part => part.links),
    ],
  };
};

describe('People step', () => {
  it('asks for a link code once a chat channel is set up', () => {
    const { text, links } = read(LinkAdvice({ platforms: ['telegram'] }));
    assert.match(text, /\/link CODE/);
    assert.deepEqual(links, []);
  });

  it('asks for a link code while the channels are unknown', () => {
    assert.match(read(LinkAdvice({ platforms: null })).text, /\/link CODE/);
  });

  it('sends back to the chat channel step when there is none', () => {
    const { text, links } = read(LinkAdvice({ platforms: [] }));
    assert.doesNotMatch(text, /\/link CODE/);
    assert.match(text, /no chat account to link/);
    assert.deepEqual(links, ['#/setup/messaging']);
  });
});
