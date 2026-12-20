import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { applySeed } from '../seed.mjs';

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
beforeEach(async () => {
  t = await createTestServices();
});
afterEach(() => t.cleanup());

const seed = {
  settings: {
    swarm: { maxConcurrentJobs: 7 },
    messaging: {
      channels: [
        {
          id: 'tg',
          platform: 'telegram',
          secrets: { botToken: 'env:TG_TOKEN' },
        },
      ],
    },
  },
  projects: [
    {
      name: 'site',
      sourceKind: 'git',
      source: 'https://example.com/site.git',
      defaultBranch: 'main',
    },
  ],
  people: [
    { name: 'Alice', roles: ['owner'], identities: { telegram: ['42'] } },
  ],
  accounts: [
    {
      provider: 'codex',
      label: 'main',
      authKind: 'api_key',
      secret: 'env:OPENAI_KEY',
    },
  ],
};
const env = { TG_TOKEN: 'tg-secret', OPENAI_KEY: 'sk-test' };

describe('applySeed', () => {
  for (const scope of ['swarm', 'project']) {
    it(`restores a twelve-round ${scope} export without changing the limit`, async () => {
      const review = { enabled: false, maxRounds: 12 };
      const services = t.services;
      const project = {
        ...seed.projects[0],
        providerOverrides: { review },
      };
      const input = {
        settings: scope === 'swarm' ? { swarm: { review } } : {},
        projects: scope === 'project' ? [project] : [],
        people: [],
        accounts: [],
      };
      for (const force of [false, true]) {
        await applySeed({ services, seed: input, force });
        if (scope === 'swarm') {
          const swarm = await services.settings.get('swarm');
          assert.equal(swarm.review.maxRounds, 12);
          assert.equal(swarm.review.enabled, false);
        } else {
          const restored = await services.projects.get(project.name);
          assert.deepEqual(restored.providerOverrides.review, {
            enabled: false,
            maxRounds: 12,
          });
        }
      }
      assert.equal(review.maxRounds, 12);
    });
  }

  it('fills empty sections and creates missing entities, resolving env: secrets', async () => {
    const report = await applySeed({ services: t.services, seed, env });
    assert.deepEqual(report, {
      settings: ['swarm', 'messaging'],
      projects: ['site'],
      people: ['Alice'],
      accounts: ['codex/main'],
    });
    const swarm = await t.services.settings.get('swarm');
    assert.equal(swarm.maxConcurrentJobs, 7);
    const messaging = await t.services.settings.get('messaging');
    const ref = messaging.channels[0]?.secrets.botToken;
    assert.match(String(ref), /^secret:s_/);
    const token = await t.services.secrets.resolve(ref);
    assert.equal(token, 'tg-secret');
    const [account] = await t.services.accounts.list();
    const credential = await t.services.accounts.credential(
      String(account?.id)
    );
    assert.equal(credential, 'sk-test');
  });

  it('leaves existing state alone unless forced', async () => {
    await applySeed({ services: t.services, seed, env });
    await t.services.settings.update(
      'swarm',
      { maxConcurrentJobs: 1 },
      { by: 'admin' }
    );
    const again = await applySeed({ services: t.services, seed, env });
    assert.deepEqual(again, {
      settings: [],
      projects: [],
      people: [],
      accounts: [],
    });
    const kept = await t.services.settings.get('swarm');
    assert.equal(kept.maxConcurrentJobs, 1);

    const forced = await applySeed({
      services: t.services,
      seed,
      env,
      force: true,
    });
    assert.deepEqual(forced.settings, ['swarm', 'messaging']);
    const swarm = await t.services.settings.get('swarm');
    assert.equal(swarm.maxConcurrentJobs, 7);
    const people = await t.services.people.list();
    assert.equal(people.length, 1);
  });

  it('rejects unknown sections', async () => {
    await assert.rejects(
      applySeed({
        services: t.services,
        seed: {
          settings: { nope: {} },
          projects: [],
          people: [],
          accounts: [],
        },
      }),
      /unknown settings section/
    );
  });
});
