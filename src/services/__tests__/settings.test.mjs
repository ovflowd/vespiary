import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { z } from 'zod';

import { SECTION_SCHEMAS } from '#config/settings.mjs';
import { createLogger } from '#core/logger.mjs';
import { fromJson } from '#store/columns.mjs';
import { StoreAway } from '#store/errors.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { sectionPatch } from '#web/pages/settings/section-draft.mjs';
/** @import { SettingsEntry } from '../types.d.ts' */

for (const driver of DRIVERS) {
  describe(`settings service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('clears inherited failover when replacing an account in settings', async () => {
      const { settings } = t.services;
      const pin = { account: 'first', accountFailover: true };
      const next = { account: 'second' };
      await settings.update('orchestrator', pin);
      await settings.update('swarm', { ...pin, review: pin });
      await settings.update('orchestrator', next);
      await settings.update('swarm', { ...next, review: next });
      const { swarm, orchestrator } = await settings.getAll();
      for (const target of [swarm, swarm.review, orchestrator]) {
        assert.equal(target.accountFailover, false);
      }
    });

    it('commits as a person only if they say so, or it did before', async () => {
      const { settings, people, git } = t.services;
      const { id } = await people.create({ name: 'Alice', roles: ['owner'] });
      const mine = git.of(id);
      const account = await mine.createAccount({
        label: 'work',
        host: 'github.com',
        hostType: 'github',
        method: 'token',
        secret: 'fake-login',
      });
      await mine.recordAccountCheck(account.id, {
        check: { status: 'ok', at: 1, detail: 'ok' },
        emails: ['alice@example.org'],
      });
      const patch = { gitUser: { email: 'Alice@example.org' } };
      for (const options of [{}, { by: `person:${id}` }, { person: 'p_bob' }]) {
        await assert.rejects(
          settings.update('executor', patch, options),
          /signed in to the dashboard/
        );
      }
      await settings.update('executor', patch, { person: id });
      const kept = await settings.updateMany({
        executor: { ...patch, launcher: 'detached' },
      });
      assert.equal(kept[0].value.launcher, 'detached');
    });

    it('keeps Perplexity opt-in separate from saving a project key', async () => {
      const { accounts, settings } = t.services;
      await accounts.create({
        provider: 'perplexity',
        authKind: 'api_key',
        label: 'research',
        secret: 'synthetic-project-key',
      });
      const defaults = await settings.get('providers');
      assert.equal(defaults.perplexity.enabled, false);
      await settings.update('providers', { perplexity: { enabled: true } });
      settings.invalidate();
      const saved = await settings.get('providers');
      assert.equal(saved.perplexity.enabled, true);
    });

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

    for (const network of [
      'fd00::%2/64',
      'fe80::%eth0.1/128',
      'fe80::%en-1:2/64',
    ]) {
      it(`preserves stored security rules with IPv6 zone identifiers (${network})`, async () => {
        const stored = {
          gitHostAllowList: [network, 'git.example.internal'],
          gate: {
            enabled: true,
            extraAsk: ['confirm'],
            extraDeny: ['example'],
          },
        };
        await t.store.run(
          'INSERT INTO settings (key, value, version, updated_at) VALUES (?, ?, 3, ?)',
          ['security', JSON.stringify(stored), t.clock.now()]
        );
        const entry = await t.services.settings.entry('security');
        assert.deepEqual(entry.value, stored);
      });
    }

    for (const maxTotal of ['80%', '4G']) {
      it(`preserves read-only mode and paused review with a ${maxTotal} memory pool`, async () => {
        const { settings } = t.services;
        await settings.update('swarm', {
          defaultMode: 'ro',
          review: { paused: true },
          memory: { maxTotal },
        });
        await settings.update('executor', { limits: { memoryMax: '2G' } });
        const saved = await settings.get('swarm');
        assert.equal(saved.defaultMode, 'ro');
        assert.equal(saved.review.paused, true);
        assert.equal(saved.memory.maxTotal, maxTotal);
        const executor = await settings.get('executor');
        assert.equal(executor.limits.memoryMax, '2G');
      });
    }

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

    for (const { section, initial, draft, expected } of [
      {
        section: /** @type {const} */ ('providers'),
        initial: { codex: { env: { REMOVE: 'old', KEEP: 'same' } } },
        draft: {
          codex: { env: { KEEP: 'same' }, preferredModels: ['custom'] },
        },
        expected: {
          codex: { env: { KEEP: 'same' }, preferredModels: ['custom'] },
        },
      },
      {
        section: /** @type {const} */ ('swarm'),
        initial: {
          memorySuggestionModels: { remove: 'old', keep: 'same' },
          model: 'custom',
        },
        draft: {
          memorySuggestionModels: { keep: 'same' },
          model: null,
          fallbackEfforts: { codex: null },
        },
        expected: {
          memorySuggestionModels: { keep: 'same' },
          model: null,
          fallbackEfforts: { codex: null },
        },
      },
    ]) {
      it(`removes a map entry when saving a ${section} draft`, async () => {
        const { settings } = t.services;
        const before = await settings.update(section, initial);
        const schema = z.toJSONSchema(SECTION_SCHEMAS[section], {
          io: 'input',
          unrepresentable: 'any',
        });
        const patch = sectionPatch(draft, before.value, schema);
        const saved = await settings.update(section, patch);
        assert.partialDeepStrictEqual(saved.value, expected);
        if (section === 'providers') {
          assert.deepEqual(saved.value.codex.env, { KEEP: 'same' });
        } else {
          assert.deepEqual(saved.value.memorySuggestionModels, {
            keep: 'same',
          });
        }
      });
    }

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

    it('stores no empty checks for jobs, which an older node would refuse', async () => {
      const { settings, projects } = t.services;
      const jobChecks = [['npm', 'run', 'test:changed']];
      const stored = async () => {
        const row = await t.store.get(
          "SELECT value FROM settings WHERE key = 'mergeQueue'"
        );
        return fromJson(row?.value, {}).jobChecks;
      };
      for (const unset of [null, []]) {
        await settings.update('mergeQueue', { jobChecks });
        const set = await stored();
        assert.deepEqual(set, jobChecks);
        await settings.update('mergeQueue', { jobChecks: unset });
        const left = await stored();
        assert.equal(left, undefined);
      }
      const project = await projects.create({
        name: 'listed',
        sourceKind: 'git',
        source: 'https://git.example.com/acme/listed.git',
      });
      // In a project an empty list replaces the one of the instance.
      for (const [mergeQueue, kept] of [
        [{ enabled: true, jobChecks: null }, { enabled: true }],
        [{ jobChecks: [] }, { jobChecks: [] }],
      ]) {
        const saved = await projects.update(project.id, {
          providerOverrides: { mergeQueue, land: mergeQueue },
        });
        assert.deepEqual(saved.providerOverrides, {
          mergeQueue: kept,
          land: kept,
        });
      }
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

    it("refuses a reference to another record's credential, and keeps that credential", async () => {
      const { accounts, fileRemotes, git, secrets, settings } = t.services;
      await git.createAccount({
        label: 'lab',
        host: 'gitlab.com',
        hostType: 'gitlab',
        method: 'token',
        secret: 'glpat-stored',
      });
      await fileRemotes.create({
        name: 'nas',
        kind: 'smb',
        host: 'nas.example',
        user: 'me',
        share: 'docs',
        password: 'stored',
      });
      await accounts.create({
        provider: 'codex',
        label: 'work',
        authKind: 'api_key',
        secret: 'sk-stored',
      });
      await secrets.create({ kind: 'runner-environment', value: 'stored' });
      await secrets.create({ kind: 'git-ssh-key', value: 'stored' });
      const owned = await secrets.list();
      const baseUrl = 'https://stt.example/v1';
      for (const { ref, label, kind } of owned) {
        await assert.rejects(
          settings.update('messaging', {
            voice: { openai: { baseUrl, apiKey: ref } },
          }),
          error => {
            const { code, message } = /** @type {any} */ (error);
            assert.equal(code, 'E_INVALID', kind);
            assert.ok(message.includes(`${ref} belongs to ${label || kind}`));
            return true;
          },
          kind
        );
      }
      await settings.update('messaging', { voice: { openai: {} } });
      const left = await secrets.list();
      assert.deepEqual(left, owned);

      const added = await secrets.create({ kind: 'manual', value: 'sk-voice' });
      const entry = await settings.update('messaging', {
        voice: { openai: { baseUrl, apiKey: added.ref } },
      });
      assert.equal(entry.value.voice.openai.apiKey, added.ref);
    });

    it('keeps the stored voice key with the base URL it was entered for', async () => {
      const { secrets, settings } = t.services;
      /** @param {Record<string, unknown>} openai - Changes
       * @returns {Promise<any>} */
      const save = async openai => {
        const entry = await settings.update('messaging', {
          voice: { openai },
        });
        return entry.value.voice.openai;
      };
      const baseUrl = 'https://stt.example/v1';
      await save({ baseUrl });
      const { apiKey } = await save({ baseUrl: null, apiKey: 'sk-voice' });
      const refused = {
        code: 'E_INVALID',
        message:
          /voice transcription: enter its API key again .*--api-key -.* new base URL.* config set messaging\.voice\.openai\.apiKey null/,
      };
      await assert.rejects(save({ baseUrl }), refused);
      await assert.rejects(save({ baseUrl, apiKey }), refused);
      for (const same of [
        'https://api.openai.com/v1',
        'https://api.openai.com/v1/',
        null,
      ]) {
        const kept = await save({ baseUrl: same });
        assert.equal(kept.apiKey, apiKey);
      }

      const moved = await save({ baseUrl, apiKey: 'sk-other' });
      assert.equal(moved.baseUrl, baseUrl);
      const value = await secrets.resolve(moved.apiKey);
      assert.equal(value, 'sk-other');
      await assert.rejects(save({ baseUrl: null }), refused);
      const cleared = await save({ baseUrl: null, apiKey: null });
      assert.equal(cleared.apiKey, null);
    });

    it('keeps a stored bot token with its platform and apiRoot', async () => {
      const { settings } = t.services;
      /** @param {Record<string, unknown>} channel - The one channel
       * @returns {Promise<SettingsEntry>} */
      const save = channel =>
        settings.update('messaging', {
          channels: [{ id: 'tg', platform: 'telegram', ...channel }],
        });
      const apiRoot = 'https://bots.example';
      const { value } = await save({ secrets: { botToken: '123:abc' } });
      const secrets = value.channels[0]?.secrets;
      const refused = {
        code: 'E_INVALID',
        message:
          /messaging channel tg: enter its botToken again .*config edit messaging.* new platform or apiRoot/,
      };
      await assert.rejects(save({ secrets, options: { apiRoot } }), refused);
      await assert.rejects(save({ secrets, platform: 'discord' }), refused);
      await assert.rejects(
        settings.update('messaging', {
          voice: { openai: { apiKey: secrets?.botToken } },
        }),
        /voice transcription: enter its API key again/
      );

      await save({
        id: 'renamed',
        secrets,
        options: { apiRoot: 'https://api.telegram.org/', issueBase: 'x' },
      });
      await save({ secrets, options: { apiRoot: '' } });
      const moved = await save({
        secrets: { botToken: '456:new' },
        options: { apiRoot },
      });
      assert.equal(moved.value.channels[0]?.options.apiRoot, apiRoot);
      await assert.rejects(
        save({ secrets: moved.value.channels[0]?.secrets }),
        refused
      );
    });

    it('keeps a reference with the same kind of owner, even at the same address', async () => {
      const { settings } = t.services;
      const apiRoot = 'https://stt.example/v1';
      const { value } = await settings.update('messaging', {
        voice: { openai: { baseUrl: apiRoot, apiKey: 'sk-voice' } },
        channels: [
          { id: 'team', platform: 'slack', secrets: { botToken: 'xoxb-1' } },
        ],
      });
      const [slack] = value.channels;
      for (const [botToken, root] of [
        [value.voice.openai.apiKey, apiRoot],
        [slack?.secrets.botToken, 'slack'],
        [slack?.secrets.botToken, ''],
      ]) {
        await assert.rejects(
          settings.update('messaging', {
            channels: [
              slack,
              {
                id: 'tg',
                platform: 'telegram',
                secrets: { botToken },
                options: { apiRoot: root },
              },
            ],
          }),
          { code: 'E_INVALID', message: /channel tg: enter its botToken again/ }
        );
      }
    });

    it("never deletes another record's credential a setting borrowed before", async () => {
      const { git, secrets, settings } = t.services;
      const { secretRef } = await git.createAccount({
        label: 'lab',
        host: 'gitlab.com',
        hostType: 'gitlab',
        method: 'token',
        secret: 'glpat-stored',
      });
      const own = await settings.update('messaging', {
        voice: { openai: { apiKey: 'sk-own' } },
      });
      const borrowed = structuredClone(own.value);
      borrowed.voice.openai.apiKey = String(secretRef);
      await t.store.run('UPDATE settings SET value = ? WHERE key = ?', [
        JSON.stringify(borrowed),
        'messaging',
      ]);
      settings.invalidate();
      await settings.update('messaging', { progress: { level: 'quiet' } });

      const separate = await settings.update('messaging', {
        voice: { openai: { apiKey: 'sk-separate' } },
      });
      const kept = await secrets.resolve(secretRef);
      assert.equal(kept, 'glpat-stored');
      const ref = String(separate.value.voice.openai.apiKey);
      await settings.update('messaging', {
        voice: { openai: { apiKey: null } },
      });
      await assert.rejects(secrets.resolve(ref), { code: 'E_NOT_FOUND' });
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

    for (const reverse of [false, true]) {
      it(`validates the final multi-section update in ${reverse ? 'reverse' : 'forward'} order`, async () => {
        const { settings } = t.services;
        settings.registerValidator((section, _value, all) => {
          if (
            ['providers', 'swarm'].includes(section) &&
            (all.swarm.maxAttempts === 2) !==
              all.providers.grok.extraArgs.length > 0
          ) {
            return 'Update both together';
          }
        });
        const sections = [
          ['swarm', { maxAttempts: 2 }],
          ['providers', { grok: { extraArgs: ['--quiet'] } }],
        ];
        const writes = await settings.updateMany(
          Object.fromEntries(reverse ? sections.toReversed() : sections)
        );
        assert.equal(writes.length, 2);
        await assert.rejects(
          settings.updateMany(
            { swarm: { maxAttempts: 3 } },
            {
              versions: { swarm: 0 },
            }
          ),
          {
            code: 'E_CONFLICT',
            details: {
              version: 1,
              current: {
                value: writes.find(write => write.section === 'swarm')?.value,
                revision: 1,
              },
            },
          }
        );
      });
    }

    it('can pause a swarm with incompatible fallback settings from an older deployment', async () => {
      const { settings } = t.services;
      await settings.update('swarm', {
        fallbacks: ['claude'],
        fallbackEfforts: { claude: 'high' },
      });
      const project = await createProject(t.services);
      // Current validation prevents creating this legacy combination through the API.
      await t.store.run(
        'UPDATE projects SET provider_overrides = ? WHERE id = ?',
        [JSON.stringify({ claude: 'claude-haiku-4-5' }), project.id]
      );
      const paused = await settings.update('swarm', { maxConcurrentJobs: 0 });
      assert.equal(paused.value.maxConcurrentJobs, 0);
      assert.deepEqual(paused.value.fallbacks, ['claude']);
      await assert.rejects(
        settings.update('swarm', { maxConcurrentJobs: 3 }),
        /unsupported fallback effort/i
      );
    });

    it('rejects a stale project patch and allows the pending branch to be retried', async () => {
      const { projects } = t.services;
      const project = await createProject(t.services);
      const changed = await projects.update(
        project.id,
        { setupCommand: 'npm ci' },
        { revision: project.revision }
      );
      await assert.rejects(
        projects.update(
          project.id,
          { defaultBranch: 'trunk' },
          { revision: project.revision }
        ),
        {
          code: 'E_CONFLICT',
          details: { current: changed },
        }
      );
      const retried = await projects.update(
        project.id,
        { defaultBranch: 'trunk' },
        { revision: changed.revision }
      );
      assert.equal(retried.defaultBranch, 'trunk');
      assert.equal(retried.setupCommand, 'npm ci');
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

    for (const where of ['here', 'on another member']) {
      it(`keeps no value that was read between two saves ${where}`, async context => {
        const { settings } = t.services;
        /**
         * @param {number} maxAttempts - The new value
         * @param {number} version - Its version
         * @returns {Promise<void>}
         */
        const save = async (maxAttempts, version) => {
          if (where === 'here') {
            await settings.update('swarm', { maxAttempts });

            return;
          }
          await t.store.run(
            `INSERT INTO settings (key, value, version, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value, version = excluded.version`,
            ['swarm', JSON.stringify({ maxAttempts }), version, 1]
          );
          t.events.emit('settings.changed', {
            id: 999 + version,
            at: 0,
            type: 'settings.changed',
            nodeId: 'other',
            subjectKind: 'settings',
            subjectId: 'swarm',
            data: { section: 'swarm', version },
            remote: true,
          });
        };
        await save(5, 1);
        settings.invalidate();
        const { get } = t.store;
        const read = Promise.withResolvers();
        const saved = Promise.withResolvers();
        context.mock.method(
          t.store,
          'get',
          async (/** @type {Parameters<typeof get>} */ ...args) => {
            const row = await get(...args);
            read.resolve(undefined);
            await saved.promise;

            return row;
          },
          { times: 1 }
        );

        const slow = settings.get('swarm');
        await read.promise;
        await save(7, 2);
        saved.resolve(undefined);
        await slow;

        const { maxAttempts } = await settings.get('swarm');
        assert.equal(maxAttempts, 7);
      });
    }

    it('can be read without the database by whoever hears of a save', async context => {
      const { settings } = t.services;
      const heard = Promise.withResolvers();
      const off = t.events.on('settings.changed', async () => {
        off();
        context.mock.method(t.store, 'get', async () => {
          throw new StoreAway(new Error('connect ECONNREFUSED'));
        });
        const values = await Promise.allSettled([
          settings.get('security'),
          settings.get('messaging'),
        ]);
        heard.resolve(values);
      });

      await settings.updateMany({
        security: { gate: { extraDeny: ['terraform'] } },
        messaging: { approvals: { timeoutSec: 77 } },
      });

      const [security, messaging] = await heard.promise;
      assert.deepEqual(security.value?.gate.extraDeny, ['terraform']);
      assert.equal(messaging.value?.approvals.timeoutSec, 77);
    });

    it('never overwrites messaging settings of a newer version', async () => {
      /** @type {string[]} */
      const lines = [];
      await using newer = await createTestServices({
        driver,
        log: createLogger({
          level: 'warn',
          destination: { write: line => lines.push(line) },
        }),
      });
      const { settings } = newer.services;
      const channels = [
        { id: 'phone', platform: 'carrier-pigeon', options: { loft: 'north' } },
      ];
      await newer.store.run(
        'INSERT INTO settings (key, value, version, updated_at) VALUES (?, ?, 7, 1)',
        [
          'messaging',
          JSON.stringify({ channels, progress: { level: 'quiet' } }),
        ]
      );
      const readRow = () =>
        newer.store.get("SELECT * FROM settings WHERE key = 'messaging'");
      const stored = await readRow();

      const [read] = await Promise.all([
        settings.entry('messaging'),
        settings.get('messaging'),
        settings.getAll(),
      ]);
      settings.invalidate();
      await settings.get('messaging');
      const refused = {
        code: 'E_INVALID',
        message:
          'These settings come from a newer Vespiary. Update this node first',
      };
      const draft = { ...read.value, progress: { level: 'verbose' } };
      await assert.rejects(
        settings.update('messaging', { channels: [] }),
        refused
      );
      await assert.rejects(
        settings.preview('messaging', { channels: [] }),
        refused
      );
      await assert.rejects(
        settings.updateMany({
          instance: { name: 'lab' },
          messaging: { progress: { level: 'verbose' } },
        }),
        refused
      );
      await assert.rejects(
        settings.update('messaging', draft, {
          replace: true,
          expectedVersion: 7,
        }),
        refused
      );
      const kept = await readRow();
      assert.deepEqual(kept, stored);
      const instance = await settings.isWritten('instance');
      assert.equal(instance, false);
      await settings.update('swarm', { maxAttempts: 5 });

      assert.deepEqual(read.value, settings.defaults().messaging);
      assert.equal(read.version, 7);
      assert.equal(read.unreadable, true);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /messaging.*newer Vespiary/);

      const replaced = await settings.update('messaging', draft, {
        replace: true,
      });
      assert.equal(replaced.version, 8);
      assert.equal(replaced.unreadable, undefined);
      const saved = await settings.update('messaging', {
        progress: { level: 'normal' },
      });
      assert.equal(saved.value.progress.level, 'normal');
    });

    it('tells the check of a change that it replaces settings it cannot read', async () => {
      const { settings } = t.services;
      const stored = { enabled: true, brandNew: 'x' };
      await t.store.run("DELETE FROM settings WHERE key = 'mergeQueue'");
      await t.store.run(
        'INSERT INTO settings (key, value, version, updated_at) VALUES (?, ?, 1, 1)',
        ['mergeQueue', JSON.stringify(stored)]
      );
      /** @type {unknown[]} */
      const olds = [];
      const change = await settings.preview(
        'mergeQueue',
        {},
        { replace: true }
      );
      await settings.update(
        'mergeQueue',
        {},
        {
          replace: true,
          check: changes => {
            olds.push(...changes.map(({ before }) => before));
          },
        }
      );
      assert.deepEqual([change.before, ...olds], [stored, stored]);
      const next = await settings.preview('mergeQueue', {}, { replace: true });
      assert.deepEqual(next.before, settings.defaults().mergeQueue);
    });

    it('resets messaging settings of a newer version, checked or not', async () => {
      const { settings } = t.services;
      await t.store.run(
        'INSERT INTO settings (key, value, version, updated_at) VALUES (?, ?, 7, 1)',
        [
          'messaging',
          JSON.stringify({
            channels: [{ id: 'phone', platform: 'carrier-pigeon' }],
          }),
        ]
      );
      const reset = await settings.update(
        'messaging',
        {},
        { replace: true, expectedVersion: 7 }
      );
      assert.equal(reset.version, 8);
      assert.deepEqual(reset.value, settings.defaults().messaging);
    });
  });
}
