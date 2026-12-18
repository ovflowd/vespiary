import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/queue' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { JobRow } = await import('../job-row.mjs');
const { PushBadge } = await import('../push-badge.mjs');
const { Badge } = await import('../../../components/ui.mjs');

/**
 * Every node of a tree, depth first, without calling components.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {any[]} The nodes
 */
const nodes = node => {
  if (node === null || typeof node !== 'object') {
    return [node];
  }

  if (Array.isArray(node)) {
    return node.flatMap(nodes);
  }

  return [node, ...nodes(node.props?.children)];
};

/**
 * A history row for a succeeded job.
 *
 * @param {Record<string, unknown>} extra - What differs from a clean job
 * @returns {any} The row
 */
const row = extra =>
  JobRow({
    job: {
      id: 'j_1',
      title: 'Move CI to Node 26',
      kind: 'task',
      state: 'succeeded',
      attempts: 1,
      maxAttempts: 1,
      priority: 0,
      provider: 'claude',
      finishedAt: 1,
      pushError: null,
      ...extra,
    },
    active: false,
    project: 'api',
    reload() {},
  });

/**
 * The push badge a row renders.
 *
 * @param {any} tree - The row
 * @returns {any} The PushBadge node, if any
 */
const badge = tree => nodes(tree).find(node => node?.type === PushBadge);

describe('queue push badge', () => {
  it('flags a branch that was not pushed, with the reason, apart from the state badge', () => {
    const found = nodes(
      PushBadge({ reason: 'GH013: unverified signature' })
    ).find(node => node?.type === Badge);
    assert.equal(found?.props.tone, 'warn');
    assert.equal(found?.props.plain, true);
    assert.match(found?.props.detail ?? '', /GH013: unverified signature/);
    assert.equal(found?.props.children, 'not pushed');
    assert.ok(
      nodes(PushBadge({ reason: 'x' })).includes(' '),
      'a space keeps it off the state badge'
    );
  });

  it('shows nothing when the branch is fine', () => {
    assert.equal(PushBadge({ reason: null }), null);
  });

  it("is passed the row's push error", () => {
    assert.equal(badge(row({ pushError: 'GH013' }))?.props.reason, 'GH013');
    assert.match(
      badge(row({ pushSkipped: 'project-disabled' }))?.props.reason,
      /local/
    );
    assert.equal(badge(row({}))?.props.reason, null);
  });
});
