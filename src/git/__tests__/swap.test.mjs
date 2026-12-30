import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { gitConfigEnv } from '#executor/git.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';

import { repository } from '../queue/__tests__/merge-repo.mjs';
import { reconcile, UnknownSwap } from '../queue/land.mjs';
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
/**
 * @param {string} host - Fake API origin
 * @returns {{ source: string; base: string; expected: string; head: string; transport: { kind: 'https'; host: string; username: string; password: string; expiresAt: null; }; }}
 */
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

/** A host that cannot be reached. */
const offline = async () => {
  throw new Error('offline');
};

it('sends only the pinned SHA and a non-forcing GitHub update', async () => {
  const host = createFakeHost({
    ...protection,
    'PATCH https://api.github.com/repos/org/repo/git/refs/heads/main': {
      body: { object: { sha: head } },
    },
  });
  const result = await swap({ env: {} }, target('github.com'), host.fetch);
  assert.equal(result.confirmed, false);
  const observed = await reconcile(
    async () => head,
    { head, expected },
    result
  );
  assert.equal(observed, head);
  assert.deepEqual(host.calls[1].body, { sha: head, force: false });
});
it('keeps the exact lease when only rulesets forbid rewinds and deletion', async () => {
  await using t = await createTestServices();
  const repo = await repository(t.paths.home);
  const pair = {
    ...target('github.com'),
    expected: repo.base,
    head: repo.head,
  };
  const host = createFakeHost({
    'GET https://api.github.com/repos/org/repo/branches/main/protection': {
      status: 404,
      body: { message: 'Branch not protected' },
    },
    'GET https://api.github.com/repos/org/repo/rules/branches/main': {
      body: [{ type: 'non_fast_forward' }, { type: 'deletion' }],
    },
  });
  await repo.run('branch', '-f', 'main', repo.moved);
  const result = await swap(
    {
      cwd: fileURLToPath(repo.source),
      env: {
        PATH: process.env.PATH ?? '',
        ...gitConfigEnv([[`url.${repo.source}.insteadOf`, pair.source]]),
      },
    },
    pair,
    host.fetch
  );
  assert.equal(result.refused, true, result.status);
  assert.ok(host.calls.every(call => call.method === 'GET'));
});

for (const name of ['github.com', 'gitlab.com']) {
  it(`leaves the decision to the exact lease if ${name} does not answer`, async () => {
    await using t = await createTestServices();
    const {
      source,
      run,
      base,
      head: next,
      moved,
    } = await repository(t.paths.home);
    const pair = { ...target(name), expected: base, head: next };
    const options = {
      cwd: fileURLToPath(source),
      env: {
        PATH: process.env.PATH ?? '',
        ...gitConfigEnv([[`url.${source}.insteadOf`, pair.source]]),
      },
    };
    await run('branch', '-f', 'main', moved);
    const late = await swap(options, pair, offline);
    assert.equal(late.refused, true, late.status);
    await run('branch', '-f', 'main', base);
    const landed = await swap(options, pair, offline);
    assert.equal(landed.confirmed, true, landed.status);
    const unchanged = await swap(options, pair, offline);
    assert.equal(unchanged.confirmed, false);
    const tip = await run('rev-parse', 'main');
    assert.equal(tip, next);
  });
}

it('shows a masked GitHub refusal without treating it as a safe retry', async () => {
  const host = createFakeHost({
    ...protection,
    'PATCH https://api.github.com/repos/org/repo/git/refs/heads/main': {
      status: 422,
      body: {
        message: 'GH013: verified signatures required\nghp_examplecredential',
      },
    },
  });
  const pair = target('github.com');
  pair.transport.password = 'example-transport-password';
  const result = await swap({ env: {} }, pair, host.fetch);
  assert.match(result.status, /GH013: verified signatures required/);
  assert.doesNotMatch(result.status, /example|\n/);
  assert.equal(result.refused, false);
  assert.equal(result.confirmed, false);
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
