import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createFakeHost } from '#test/fake-git-host.mjs';

import { reconcile, UnknownSwap } from '../land.mjs';
import { swap } from '../swap.mjs';

const protection = {
  'GET https://api.github.com/repos/org/repo/branches/main/protection': {
    body: {
      allow_force_pushes: { enabled: false },
      allow_deletions: { enabled: false },
      enforce_admins: { enabled: true },
    },
  },
};
const head = 'a'.repeat(40);
const expected = 'b'.repeat(40);
/** @param {string} host - Fake API origin */
const target = host => ({
  source: `https://${host}/org/repo.git`,
  base: 'main',
  expected,
  head,
  transport: {
    kind: /** @type {const} */ ('https'),
    host,
    username: 'test',
    password: 'fake',
    expiresAt: null,
  },
});

it('sends only the pinned SHA and a non-forcing GitHub update', async () => {
  const host = createFakeHost({
    ...protection,
    'PATCH https://api.github.com/repos/org/repo/git/refs/heads/main': {
      body: { object: { sha: head } },
    },
  });
  await swap({ env: {} }, target('github.com'), host.fetch);
  assert.deepEqual(host.calls[1].body, { sha: head, force: false });
});
it('refuses a changed GitLab target before receive-pack', async () => {
  const host = createFakeHost({
    'GET https://gitlab.com/api/v4/projects/org%2Frepo/repository/branches/main':
      { body: { commit: { id: 'c'.repeat(40) } } },
  });
  await assert.rejects(
    swap({ env: {} }, target('gitlab.com'), host.fetch),
    /base changed/
  );
  assert.equal(host.calls.length, 1);
});

it('requeues a host refusal even when the base is unchanged', async () => {
  const host = createFakeHost({
    ...protection,
    'PATCH https://api.github.com/repos/org/repo/git/refs/heads/main': {
      status: 422,
    },
  });
  const error = await swap({ env: {} }, target('github.com'), host.fetch).catch(
    cause => cause
  );
  const tip = await reconcile(async () => expected, head, error);
  assert.equal(tip, expected);
  const landed = await reconcile(async () => head, head, error);
  assert.equal(landed, head);
  await assert.rejects(
    reconcile(
      async () => {
        throw new Error('offline');
      },
      head,
      error
    ),
    UnknownSwap
  );
});

it('reads back a lost reply and never resends an ambiguous update', async () => {
  const host = createFakeHost({
    ...protection,
    'PATCH https://api.github.com/repos/org/repo/git/refs/heads/main': () => {
      throw new Error('timeout');
    },
  });
  await assert.rejects(swap({ env: {} }, target('github.com'), host.fetch));
  const landed = await reconcile(async () => head, head);
  assert.equal(landed, head);
  await assert.rejects(
    reconcile(async () => expected, head),
    UnknownSwap
  );
  await assert.rejects(
    reconcile(async () => {
      throw new Error('offline');
    }, head),
    UnknownSwap
  );
  assert.equal(host.calls.length, 2);
});
