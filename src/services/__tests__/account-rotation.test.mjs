/** @import { Account, Job, UsageWindowsRecord } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { HOUR_MS, MINUTE_MS } from '#core/constants.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { reviewedAccount } from '#test/terms.mjs';

import { accountReasons } from '../queue/availability.mjs';

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
beforeEach(async () => {
  t = await createTestServices();
});
afterEach(() => t.cleanup());

/**
 * @param {string} label
 * @param {number} [weight]
 * @param {'claude' | 'codex'} [provider]
 * @returns {Promise<Account>}
 */
const account = (label, weight = 1, provider = 'claude') =>
  reviewedAccount(t.services, {
    provider,
    label,
    authKind: 'api_key',
    secret: `test-${label}`,
    weight,
  });

/**
 * Reports how full an account's 5-hour window is, resetting in an hour.
 * @param {{ id: string, provider: string }} account
 * @param {number} usedPercent
 * @returns {Promise<UsageWindowsRecord>}
 */
const used = ({ id, provider }, usedPercent) =>
  t.services.usageWindows.record({
    provider,
    accountId: id,
    windows: [
      {
        kind: 'session',
        usedPercent,
        resetsAt: t.clock.now() + HOUR_MS,
        windowMinutes: 300,
        observedAt: t.clock.now(),
      },
    ],
  });

/**
 * @param {{ id: string }} account
 * @param {number} ms
 * @returns {Promise<void>}
 */
const limit = ({ id }, ms) =>
  t.services.accounts.setCooldown(id, {
    until: t.clock.now() + ms,
    error: 'usage limit: hit your limit',
  });

/**
 * Shares by label.
 * @returns {Promise<Record<string, number>>}
 */
const shares = async () => {
  const listed = await t.services.accounts.shares();
  return Object.fromEntries(
    listed.map(item => [item.label, Math.round(item.share)])
  );
};

describe('automatic account rotation', () => {
  it('divides runs by weight and usage left', async test => {
    const { accounts } = t.services;
    const light = await account('light');
    const heavy = await account('heavy', 3);
    const limited = await account('limited', 100);
    await limit(limited, 1000 * HOUR_MS);
    let seed = 42;
    test.mock.method(Math, 'random', () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    });
    /**
     * How many of 1000 runs the heavy account gets.
     * @returns {Promise<number>}
     */
    const draw = async () => {
      let count = 0;
      for (let i = 0; i < 1000; i++) {
        const picked = await accounts.resolve('claude');
        assert.notEqual(picked.account?.id, limited.id);
        count += Number(picked.account?.id === heavy.id);
      }
      return count;
    };
    const even = await draw();
    assert.ok(Math.abs(even - 750) < 45, String(even));
    const before = await shares();
    assert.deepEqual(before, { light: 25, heavy: 75, limited: 0 });

    await used(heavy, 80);
    const busy = await draw();
    assert.ok(Math.abs(busy - 375) < 50, String(busy));
    const after = await shares();
    assert.deepEqual(after, { light: 63, heavy: 38, limited: 0 });
    assert.ok(light);
  });

  it('moves work off an account close to its limit while another has room', async () => {
    const { accounts } = t.services;
    const heavy = await account('heavy', 1000);
    const spare = await account('spare');
    await used(heavy, 90);
    const near = await accounts.resolve('claude');
    assert.equal(near.account?.id, spare.id);
    const moved = await shares();
    assert.deepEqual(moved, { heavy: 0, spare: 100 });

    await limit(spare, HOUR_MS);
    const last = await accounts.resolve('claude');
    assert.equal(last.account?.id, heavy.id, 'used to the end when alone');
    const alone = await shares();
    assert.deepEqual(alone, { heavy: 100, spare: 0 });
  });

  it('keeps an account with weight 0 for the runs pinned to it', async () => {
    const { accounts } = t.services;
    const kept = await account('kept', 0);
    const only = await accounts.resolve('claude');
    assert.equal(only.reason, 'every claude account is kept for pinned runs');
    assert.equal(only.until, undefined);
    const other = await account('other');
    const automatic = await accounts.resolve('claude', { prefer: kept.id });
    assert.equal(automatic.account?.id, other.id);
    for (const accountFailover of [false, true]) {
      const pinned = await accounts.resolve('claude', {
        pinned: kept.id,
        accountFailover,
      });
      assert.equal(pinned.account?.id, kept.id);
    }
    const candidates = await accounts.candidates('claude');
    assert.deepEqual(
      candidates.map(item => item.id),
      [other.id]
    );

    await limit(other, HOUR_MS);
    const exhausted = await accounts.exhausted();
    assert.deepEqual(exhausted, [
      { provider: 'claude', until: t.clock.now() + HOUR_MS },
    ]);
    const held = await accounts.resolve('claude');
    assert.equal(held.reason, 'account other is usage limited');
  });

  it('names the account that comes back first and when', async () => {
    const { accounts } = t.services;
    const now = t.clock.now();
    const off = await account('off');
    await accounts.update(off.id, { enabled: false });
    const later = await account('later');
    const sooner = await account('sooner');
    const full = await account('full');
    await limit(later, 5 * HOUR_MS);
    await limit(sooner, 2 * HOUR_MS);
    await used(full, 100);
    const first = await accounts.resolve('claude');
    assert.deepEqual(first, {
      reason: 'account full is out of quota',
      until: now + HOUR_MS,
    });
    await limit(full, 3 * HOUR_MS);
    const next = await accounts.resolve('claude');
    assert.deepEqual(next, {
      reason: 'account sooner is usage limited',
      until: now + 2 * HOUR_MS,
    });
    const soft = await accounts.resolve('claude', {
      pinned: off.id,
      accountFailover: true,
    });
    assert.deepEqual(soft, next, 'a disabled soft pin waits for the others');
    const strict = await accounts.resolve('claude', { pinned: later.id });
    assert.equal(strict.until, now + 5 * HOUR_MS);
  });

  it('waits for a full window that resets after the cooldown', async () => {
    const { accounts } = t.services;
    const only = await account('only');
    await limit(only, 20 * MINUTE_MS);
    await used(only, 100);
    const held = await accounts.resolve('claude');
    assert.deepEqual(held, {
      reason: 'account only is usage limited',
      until: t.clock.now() + HOUR_MS,
    });
  });

  it('forgets a reset limit recorded before errors had a class', async () => {
    const { accounts } = t.services;
    const only = await account('only');
    await limit(only, 5 * MINUTE_MS);
    await t.store.run('UPDATE accounts SET last_error_class = NULL');
    const limited = await accounts.get(only.id);
    assert.equal(limited.lastErrorClass, 'limit');
    t.clock.advance(5 * MINUTE_MS);
    const reset = await accounts.get(only.id);
    assert.equal(reset.lastError, null);
  });

  it('forgets a usage limit at its reset, but not a rate limit after it', async () => {
    const { accounts } = t.services;
    const only = await account('only');
    await limit(only, 5 * MINUTE_MS);
    t.clock.advance(5 * MINUTE_MS);
    const reset = await accounts.get(only.id);
    assert.equal(reset.lastError, null);
    assert.equal(reset.lastErrorClass, null);
    assert.equal(reset.lastErrorAt, null);
    const back = await accounts.resolve('claude');
    assert.equal(back.account?.id, only.id);

    await accounts.setError(only.id, 'rate limited');
    const cooling = await accounts.resolve('claude');
    assert.deepEqual(cooling, {
      reason: 'account only is cooling down',
      until: t.clock.now() + 15 * MINUTE_MS,
    });
  });

  it('keeps a rejected login after an older limit has reset', async () => {
    const { accounts } = t.services;
    const only = await account('only');
    await limit(only, 5 * MINUTE_MS);
    await accounts.setError(only.id, 'Authentication failed');
    t.clock.advance(5 * MINUTE_MS);
    const rejected = await accounts.get(only.id);
    assert.equal(rejected.lastErrorClass, 'auth');
  });
});

describe('queued jobs and account weights', () => {
  for (const fallbacks of [[], ['codex']]) {
    it(`runs a pin on a kept account while the others are limited (${fallbacks.length} fallbacks)`, async () => {
      const { queue, settings } = t.services;
      const project = await createProject(t.services, 'web');
      await settings.update('swarm', { provider: 'claude', fallbacks });
      await account('spare', 1, 'codex');
      const kept = await account('kept', 0);
      const shared = await account('shared');
      await limit(shared, HOUR_MS);
      /**
       * @param {Record<string, unknown>} [input]
       * @returns {Promise<Job>}
       */
      const enqueue = input =>
        queue.enqueue(
          {
            project: project.name,
            title: 'job',
            prompt: 'work',
            provider: 'claude',
            ...input,
          },
          { by: 'user:admin' }
        );
      const pinned = await enqueue({ accountId: kept.id });
      const open = await queue.holds([]);
      assert.deepEqual(open.reasons, {});
      const lease = await queue.lease({ nodeId: 'n1' });
      assert.equal(lease?.id, pinned.id);
      assert.equal(lease?.provider, 'claude');

      const automatic = await enqueue();
      if (fallbacks.length) {
        const moved = await queue.lease({ nodeId: 'n1' });
        assert.equal(moved?.provider, 'codex');
        return;
      }
      const none = await queue.lease({ nodeId: 'n1' });
      assert.equal(none, null);
      const held = await queue.holds([]);
      assert.deepEqual(held, {
        total: 1,
        reasons: { 'usage limit': 1 },
        until: t.clock.now() + HOUR_MS,
      });
      t.clock.advance(HOUR_MS);
      const resumed = await queue.lease({ nodeId: 'n1' });
      assert.equal(resumed?.id, automatic.id);
      assert.equal(resumed?.attempts, 0);
    });
  }

  it('holds pinned jobs while the CLI of a node is signed out', async () => {
    const { queue, settings, jobs } = t.services;
    const project = await createProject(t.services, 'web');
    await settings.update('swarm', { provider: 'claude' });
    const shared = await account('shared');
    const kept = await account('kept', 0);
    for (const { id } of [shared, kept]) {
      await queue.enqueue(
        {
          project: project.name,
          title: 'job',
          prompt: 'work',
          accountId: id,
          maxAttempts: 1,
        },
        { by: 'user:admin' }
      );
    }
    const refused = await queue.lease({
      nodeId: 'n1',
      unavailable: { claude: 'is signed out' },
    });
    assert.equal(refused, null);
    const waiting = await jobs.list({});
    assert.deepEqual(
      waiting.map(job => [job.state, job.attempts]),
      [
        ['queued', 0],
        ['queued', 0],
      ]
    );
    const lease = await queue.lease({ nodeId: 'n1', unavailable: {} });
    assert.equal(lease?.accountId, shared.id);
  });

  it('runs a kept pin beside a signed-out Automatic account', async () => {
    const { accounts, queue, settings } = t.services;
    const project = await createProject(t.services, 'web');
    await settings.update('swarm', { provider: 'claude' });
    const shared = await account('shared');
    /**
     * What this node sends when it asks for work.
     * @returns {Promise<Record<string, string>>}
     */
    const unavailable = async () => {
      /** @type {Map<string, string>} */
      const reasons = new Map();
      await accountReasons(accounts, reasons);
      return Object.fromEntries(reasons);
    };
    await accounts.setError(shared.id, 'Authentication failed');
    const alone = await unavailable();
    assert.deepEqual(alone, { claude: 'is signed out' });

    const kept = await account('kept', 0);
    for (const accountId of [null, shared.id, kept.id]) {
      await queue.enqueue(
        { project: project.name, title: 'job', prompt: 'work', accountId },
        { by: 'user:admin' }
      );
    }
    const beside = await unavailable();
    assert.deepEqual(beside, { claude: 'has no enabled accounts' });
    const lease = await queue.lease({ nodeId: 'n1', unavailable: beside });
    assert.equal(lease?.accountId, kept.id);
    const none = await queue.lease({ nodeId: 'n1', unavailable: beside });
    assert.equal(none, null);
  });

  it('says when every account is kept for pinned runs', async () => {
    const { queue, settings } = t.services;
    const project = await createProject(t.services, 'web');
    await settings.update('swarm', { provider: 'claude' });
    const kept = await account('kept', 0);
    await queue.enqueue(
      { project: project.name, title: 'job', prompt: 'work' },
      { by: 'user:admin' }
    );
    const none = await queue.lease({ nodeId: 'n1' });
    assert.equal(none, null);
    const held = await queue.holds([]);
    assert.deepEqual(held.reasons, {
      'every claude account is kept for pinned runs': 1,
    });
    await t.services.accounts.update(kept.id, { weight: 1 });
    const lease = await queue.lease({ nodeId: 'n1' });
    assert.ok(lease);
  });
});
