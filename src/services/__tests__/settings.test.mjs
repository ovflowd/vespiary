import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  describe(`settings service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('returns defaults at version 0 until written', async () => {
      const entry = await t.services.settings.entry('swarm');
      assert.equal(entry.version, 0);
      assert.equal(entry.value.maxConcurrentJobs, 3);
      const written = await t.services.settings.isWritten('swarm');
      assert.equal(written, false);
      await assert.rejects(t.services.settings.entry('nope'), {
        code: 'E_INVALID',
      });
    });

    it('preserves saved swarm concurrency and review pause', async () => {
      const { settings } = t.services;
      await settings.update('swarm', {
        maxConcurrentJobs: 1,
        review: { paused: true },
      });
      const { value } = await settings.entry('swarm');
      assert.equal(value.maxConcurrentJobs, 1);
      assert.equal(value.review.paused, true);
    });

    it('preserves stored capacity and review settings from the previous primary', async () => {
      for (const [section, stored] of /** @type {const} */ ([
        [
          'swarm',
          {
            maxConcurrentJobs: 0,
            maxAttempts: 8,
            review: { paused: true, maxRounds: 4 },
          },
        ],
        [
          'executor',
          { launcher: 'detached', limits: { memoryMax: null, tasksMax: 512 } },
        ],
      ])) {
        await t.store.run(
          'INSERT INTO settings (key, value, version, updated_at) VALUES (?, ?, 3, ?)',
          [section, JSON.stringify(stored), t.clock.now()]
        );
        const entry = await t.services.settings.entry(section);
        assert.equal(entry.version, 3);
        assert.partialDeepStrictEqual(entry.value, stored);
      }
    });

    it('merge-patches, validates and bumps the version', async () => {
      const first = await t.services.settings.update(
        'swarm',
        { maxConcurrentJobs: 6, review: { maxRounds: 2 } },
        { by: 'a' }
      );
      assert.equal(first.version, 1);
      assert.equal(first.updatedBy, 'a');
      assert.equal(first.value.review.enabled, true);
      assert.equal(first.value.review.maxRounds, 2);
      const second = await t.services.settings.update('swarm', {
        review: { enabled: false },
      });
      assert.equal(second.version, 2);
      assert.equal(second.value.review.maxRounds, 2);
      assert.equal(second.value.maxConcurrentJobs, 6);
      await assert.rejects(
        t.services.settings.update('swarm', { maxConcurrentJobs: -1 }),
        { code: 'E_INVALID' }
      );
      await assert.rejects(
        t.services.settings.update('swarm', { unknown: true }),
        { code: 'E_INVALID' }
      );
      const after = await t.services.settings.get('swarm');
      assert.equal(after.review.enabled, false);
      const events = t.eventsOf('settings.changed');
      assert.deepEqual(
        events.map(event => event.data.version),
        [1, 2]
      );
    });

    for (const [section, stored] of /** @type {const} */ ([
      [
        'swarm',
        {
          maxConcurrentJobs: 13,
          memory: { maxTotal: '50%' },
          review: { enabled: false },
        },
      ],
      [
        'executor',
        {
          launcher: 'detached',
          limits: { memoryMax: null },
          gitUser: { name: 'Local Agent' },
        },
      ],
    ])) {
      it(`preserves stored ${section} preferences from the previous daemon`, async () => {
        await t.store.run(
          'INSERT INTO settings (key, value, version, updated_at) VALUES (?, ?, 1, 1)',
          [section, JSON.stringify(stored)]
        );
        const settings = await t.services.settings.get(section);
        if ('review' in settings) {
          assert.equal(settings.maxConcurrentJobs, 13);
          assert.equal(settings.memory.maxTotal, '50%');
          assert.equal(settings.review.enabled, false);
        } else {
          assert.equal(settings.launcher, 'detached');
          assert.equal(settings.limits.memoryMax, null);
          assert.equal(settings.gitUser.name, 'Local Agent');
        }
      });
    }

    it('rejects stale writes with E_CONFLICT (optimistic concurrency)', async () => {
      await t.services.settings.update(
        'instance',
        { name: 'one' },
        { expectedVersion: 0 }
      );
      await assert.rejects(
        t.services.settings.update(
          'instance',
          { name: 'two' },
          { expectedVersion: 0 }
        ),
        {
          code: 'E_CONFLICT',
        }
      );
      const ok = await t.services.settings.update(
        'instance',
        { name: 'two' },
        { expectedVersion: 1 }
      );
      assert.equal(ok.version, 2);
    });

    it('turns a race between two first writes into E_CONFLICT', async () => {
      const results = await Promise.allSettled([
        t.services.settings.update('instance', { name: 'one' }),
        t.services.settings.update('instance', { name: 'two' }),
      ]);
      const rejected = results.filter(result => result.status === 'rejected');
      for (const result of rejected) {
        assert.equal(result.reason.code, 'E_CONFLICT');
      }
      const entry = await t.services.settings.entry('instance');
      assert.equal(entry.version, results.length - rejected.length);
    });

    it('replaces a whole section when asked', async () => {
      await t.services.settings.update('janitor', {
        logRetentionDays: 3,
        docker: { enabled: true },
      });
      const replaced = await t.services.settings.update(
        'janitor',
        { eventRetentionDays: 9 },
        { replace: true }
      );
      assert.equal(replaced.value.logRetentionDays, 21);
      assert.equal(replaced.value.docker.enabled, false);
      assert.equal(replaced.value.eventRetentionDays, 9);
    });

    it('moves plaintext secrets into the secrets table and deletes orphans', async () => {
      const entry = await t.services.settings.update('messaging', {
        channels: [
          { id: 'tg', platform: 'telegram', secrets: { botToken: '123:abc' } },
        ],
        voice: { transcriber: 'openai', openai: { apiKey: 'sk-voice' } },
      });
      const ref = entry.value.channels[0]?.secrets.botToken;
      assert.match(String(ref), /^secret:s_/);
      assert.match(String(entry.value.voice.openai.apiKey), /^secret:s_/);
      assert.equal(JSON.stringify(entry).includes('123:abc'), false);
      const plaintext = await t.services.secrets.resolve(ref);
      assert.equal(plaintext, '123:abc');

      const kept = await t.services.settings.update('messaging', {
        progress: { level: 'verbose' },
      });
      assert.equal(kept.value.channels[0]?.secrets.botToken, ref);

      const replaced = await t.services.settings.update('messaging', {
        channels: [
          {
            id: 'tg',
            platform: 'telegram',
            secrets: { botToken: 'new-token' },
          },
        ],
        voice: { openai: { apiKey: null } },
      });
      assert.notEqual(replaced.value.channels[0]?.secrets.botToken, ref);
      const remaining = await t.services.secrets.list();
      assert.equal(remaining.length, 1);
      await assert.rejects(t.services.secrets.resolve(String(ref)), {
        code: 'E_NOT_FOUND',
      });

      await assert.rejects(
        t.services.settings.update('messaging', {
          channels: [
            {
              id: 'tg',
              platform: 'telegram',
              secrets: { botToken: 'secret:s_doesnotexist' },
            },
          ],
        }),
        { code: 'E_NOT_FOUND' }
      );
    });

    it('rolls back secrets created by a write that fails validation', async () => {
      await assert.rejects(
        t.services.settings.update('messaging', {
          channels: [
            { id: 'BAD ID', platform: 'telegram', secrets: { botToken: 'x' } },
          ],
        }),
        { code: 'E_INVALID' }
      );
      const secrets = await t.services.secrets.list();
      assert.equal(secrets.length, 0);
    });

    it('runs registered validators', async () => {
      const unregister = t.services.settings.registerValidator(
        (section, value) => {
          if (section === 'orchestrator' && value.provider === 'perplexity') {
            return 'perplexity cannot orchestrate';
          }
        }
      );
      await assert.rejects(
        t.services.settings.update('orchestrator', { provider: 'perplexity' }),
        /cannot orchestrate/
      );
      unregister();
      const ok = await t.services.settings.update('orchestrator', {
        provider: 'perplexity',
      });
      assert.equal(ok.value.provider, 'perplexity');
    });

    it('updates several sections atomically', async () => {
      await assert.rejects(
        t.services.settings.updateMany({
          swarm: { maxAttempts: 2 },
          instance: { timezone: 'Nowhere/City' },
        }),
        { code: 'E_INVALID' }
      );
      const swarm = await t.services.settings.entry('swarm');
      assert.equal(swarm.version, 0);
      const entries = await t.services.settings.updateMany({
        swarm: { maxAttempts: 2 },
        instance: { name: 'hive' },
      });
      assert.deepEqual(
        entries.map(entry => [entry.section, entry.version]),
        [
          ['swarm', 1],
          ['instance', 1],
        ]
      );
    });

    it('hands out copies and drops cache entries on remote changes', async () => {
      const value = await t.services.settings.get('swarm');
      value.maxAttempts = 99;
      const fresh = await t.services.settings.get('swarm');
      assert.equal(fresh.maxAttempts, 3);
      await t.store.run(
        'INSERT INTO settings (key, value, version, updated_at) VALUES (?, ?, ?, ?)',
        ['swarm', JSON.stringify({ maxAttempts: 5 }), 1, 1]
      );
      const cached = await t.services.settings.get('swarm');
      assert.equal(cached.maxAttempts, 3);
      t.events.emit('settings.changed', {
        id: 999,
        at: 0,
        type: 'settings.changed',
        nodeId: 'other',
        subjectKind: 'settings',
        subjectId: 'swarm',
        data: { section: 'swarm', version: 1 },
        remote: true,
      });
      const reloaded = await t.services.settings.get('swarm');
      assert.equal(reloaded.maxAttempts, 5);
      assert.equal(reloaded.maxConcurrentJobs, 3);
    });
  });
}
