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
const { JobHeader } = await import('../../job/job-header.mjs');
const { savedText } = await import('../../../lib/push-outcome.mjs');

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
    const job = { pushError: 'GH013: unverified signature' };
    const found = nodes(PushBadge({ job })).find(node => node?.type === Badge);
    assert.equal(found?.props.tone, 'warn');
    assert.equal(found?.props.icon, 'alert');
    assert.equal(
      found?.props.detail,
      'Not pushed: push refused. GH013: unverified signature'
    );
    assert.equal(found?.props.children, 'Not pushed');
    assert.ok(
      nodes(PushBadge({ job })).includes(' '),
      'a space keeps it off the state badge'
    );
  });

  it('says in its tooltip which node has the work and why', () => {
    const pushError = savedText({
      node: 'n1',
      reason: 'git transport failed: network error',
    });
    const found = nodes(PushBadge({ job: { pushError } })).find(
      node => node?.type === Badge
    );
    assert.equal(
      found?.props.detail,
      'Not pushed: Git host not reached. Work saved on node n1. git transport failed: network error.'
    );
  });

  it('shows nothing when the branch is fine', () => {
    assert.equal(PushBadge({ job: { pushError: null } }), null);
  });

  it('is on the row and in the header of the job page', () => {
    assert.equal(
      badge(row({ pushError: 'GH013' }))?.props.job.pushError,
      'GH013'
    );
    const local = badge(row({ pushSkipped: 'project-disabled' }));
    // Once: the line names the setting, and there is no other reason.
    assert.equal(
      nodes(PushBadge(local.props)).find(node => node?.type === Badge)?.props
        .detail,
      'Not pushed: project keeps branches local'
    );
    assert.equal(PushBadge(badge(row({})).props), null);
    const header = JobHeader({ job: { id: 'j_1', pushError: 'GH013' } });
    assert.equal(badge(header)?.props.job.pushError, 'GH013');
  });
});
