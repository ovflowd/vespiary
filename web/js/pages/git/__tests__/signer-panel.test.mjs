import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/integrations/git?tab=signing' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { SignerState, signerDetail } = await import('../signer-panel.mjs');

/**
 * Every element of a rendered tree, depth first.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {any[]} The elements
 */
const elements = node => {
  if (node === null || typeof node !== 'object') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(elements);
  }

  return [node, ...[node.props?.children].flat().flatMap(elements)];
};

describe('signerDetail', () => {
  it('hides the bare "ok" of a reachable signer', () => {
    assert.equal(signerDetail({ reachable: true, detail: 'ok' }), false);
  });

  it('keeps a reachable signer detail that says more', () => {
    assert.equal(
      signerDetail({ reachable: true, detail: 'ok, key ed25519' }),
      true
    );
  });

  it('keeps why the signer is unreachable', () => {
    assert.equal(
      signerDetail({
        reachable: false,
        detail: 'socket missing (signer not running)',
      }),
      true
    );
  });

  it('shows nothing without a detail', () => {
    assert.equal(signerDetail({ reachable: false }), false);
  });
});

/**
 * The rendered card's elements for one signer state.
 *
 * @param {object} data - GET /security/signer
 * @returns {any[]} The elements
 */
const render = data => elements(SignerState({ data }));

describe('SignerState', () => {
  it('links to the executor settings instead of showing the key as a value', () => {
    const link = render({ enabled: true, reachable: true }).find(
      node => node.type === 'a'
    );
    assert.equal(link.props.class, 'setting-link');
    assert.equal(link.props.href, '#/settings/executor');
    assert.match(link.props.title, /executor\.signing/);
  });

  it('drops the detail line when it only repeats the badge', () => {
    const spans = render({
      enabled: true,
      reachable: true,
      detail: 'ok',
    }).filter(node => node.type === 'span');
    assert.deepEqual(spans, []);
  });

  it('shows why the signer is unreachable', () => {
    const span = render({
      enabled: true,
      reachable: false,
      detail: 'socket missing',
    }).find(node => node.type === 'span');
    assert.equal(span.props.children, 'socket missing');
  });
});
