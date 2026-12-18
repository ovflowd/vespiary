import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { lookUpIdentityNames } from '../identity-lookup.mjs';

/** @import { ChannelRuntime } from '../types.d.ts' */

/**
 * A running channel whose adapter looks users up in `users`.
 *
 * @param {string} platform - Its platform
 * @param {string} status - Its status
 * @param {Record<string, any>} users - Names by user id
 * @param {string[]} asked - Collects the ids it was asked for
 * @returns {ChannelRuntime} The runtime
 */
const runtime = (platform, status, users, asked) =>
  /** @type {any} */ ({
    config: { platform },
    platform: {
      status: () => ({ status }),
      describeUser: async (/** @type {string} */ id) => {
        asked.push(`${platform}:${id}`);
        if (id === 'boom') {
          throw new Error('chat not found');
        }

        return users[id] ?? null;
      },
    },
  });

describe('identity lookup', () => {
  /** @type {Awaited<ReturnType<typeof createTestServices>>} */
  let t;
  beforeEach(async () => {
    t = await createTestServices();
  });
  afterEach(() => t.cleanup());

  it('asks connected bots only, for names not looked up in the last day', async () => {
    /** @type {string[]} */
    const asked = [];
    const ana = await t.services.people.create({
      name: 'Ana',
      identities: {
        telegram: ['42', 'boom'],
        discord: ['7'],
        slack: ['U1'],
      },
    });
    const runtimes = [
      runtime(
        'telegram',
        'connected',
        { 42: { displayName: 'Ana Clara', username: 'anaclara' } },
        asked
      ),
      runtime(
        'discord',
        'connected',
        { 7: { displayName: null, username: 'ana' } },
        asked
      ),
      runtime('slack', 'disconnected', {}, asked),
    ];
    const deps = { services: t.services, runtimes, now: t.clock.now() };

    const first = await lookUpIdentityNames(deps, [ana]);
    assert.deepEqual(first, { looked: 3, learned: 2 });
    assert.deepEqual(asked, ['telegram:42', 'telegram:boom', 'discord:7']);

    const read = await t.services.people.get(ana.id);
    assert.equal(read.identityNames['telegram:42']?.username, 'anaclara');
    assert.deepEqual(read.identityNames['telegram:boom'], {
      displayName: null,
      username: null,
      at: t.clock.now(),
    });
    asked.length = 0;
    const cached = await lookUpIdentityNames(deps, [read]);
    assert.deepEqual(
      cached,
      { looked: 0, learned: 0 },
      'a failed lookup waits a day too'
    );
    assert.deepEqual(asked, []);

    asked.length = 0;
    const forced = await lookUpIdentityNames(deps, [read], { force: true });
    assert.equal(forced.looked, 3);
  });
});
