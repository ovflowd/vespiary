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

const refusal = 'Update is not a fast forward';
const moved = 'c'.repeat(40);
for (const [status, message] of [
  [422, refusal],
  [422, 'Validation Failed'],
  [403, refusal],
  [200, ''],
]) {
  it(`requires a verified move and explicit GitHub refusal (${status} ${message})`, async () => {
    const host = createFakeHost({
      ...protection,
      'PATCH https://api.github.com/repos/org/repo/git/refs/heads/main': {
        status: Number(status),
        body: { message },
      },
    });
    const pair = target('github.com');
    const result = await swap({ env: {} }, pair, host.fetch);
    const landed = await reconcile(async () => head, pair, result);
    assert.equal(landed, head);
    await assert.rejects(
      reconcile(async () => expected, pair, result),
      UnknownSwap
    );
    await assert.rejects(
      reconcile(
        async () => {
          throw new Error('offline');
        },
        pair,
        result
      ),
      UnknownSwap
    );
    const check = reconcile(async () => moved, pair, result);
    if (status === 422 && message === refusal) {
      const tip = await check;
      assert.equal(tip, moved);
    } else {
      await assert.rejects(check, UnknownSwap);
    }
    assert.equal(host.calls.length, 2);
  });
}

it('classifies Git read-backs consistently over 100 runs', async () => {
  for (let i = 0; i < 100; i++) {
    for (const code of [0, 1, 128, 255, null]) {
      const result = {
        status: `git exit ${code}`,
        confirmed: code === 0,
        refused: false,
      };
      const pair = { head, expected };
      const landed = await reconcile(async () => head, pair, result);
      assert.equal(landed, head);
      for (const tip of [expected, moved]) {
        await assert.rejects(
          reconcile(async () => tip, pair, result),
          UnknownSwap
        );
      }
    }
  }
});
