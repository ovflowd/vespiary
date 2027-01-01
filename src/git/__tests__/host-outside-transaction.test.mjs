import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { startTestDaemon } from '#test/daemon.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { issueProvider } from '#test/issue-provider.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { acknowledge } from '#test/terms.mjs';

import { hostDeps } from '../host-deps.mjs';
import { createGitModule } from '../index.mjs';

const API = 'https://gitlab.com/api/v4';

it('answers other writes while the host of a new account is slow', async () => {
  const fake = createFakeHost({
    [`GET ${API}/user`]: { body: { username: 'developer' } },
    [`GET ${API}/personal_access_tokens/self`]: {
      body: { scopes: ['api'] },
    },
    [`GET ${API}/projects`]: {
      body: [{ path_with_namespace: 'team/repo', visibility: 'private' }],
    },
    [`GET ${API}/groups`]: { body: [] },
  });
  const asked = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const d = await startTestDaemon({
    modules: [
      createGitModule({
        fetch: async (url, init) => {
          asked.resolve(undefined);
          await answer.promise;
          const response = await fake.fetch(url, init);
          return response;
        },
      }),
    ],
  });
  try {
    const review = await acknowledge(d, 'gitlab');
    const adding = d.adminFetch('/api/v1/git/accounts', {
      method: 'POST',
      body: {
        ...review,
        label: 'slow',
        host: 'gitlab.com',
        hostType: 'gitlab',
        method: 'token',
        secret: 'glpat-test',
        permissions: {
          baseUrl: 'https://gitlab.com',
          auth: 'pat',
          selection: { code: 'read' },
        },
      },
    });
    const reached = async () => {
      await asked.promise;
      return 'asked';
    };
    const refused = async () => {
      const early = await adding;
      return early.status;
    };
    const started = await Promise.race([reached(), refused()]);
    assert.equal(started, 'asked');

    const write = async () => {
      await d.services.kv.set('test', 'meanwhile', 1);
      return 'written';
    };
    const first = await Promise.race([write(), sleep(2000, 'waited')]);
    answer.resolve(undefined);
    const response = await adding;
    const sent = await response.text();

    assert.equal(first, 'written');
    assert.equal(response.status, 201, sent);
  } finally {
    answer.resolve(undefined);
    await d.stop();
  }
});

for (const driver of DRIVERS) {
  describe(`Git hosts and transactions (${driver})`, () => {
    it('refuses to ask a host inside a transaction', async () => {
      await using t = await createTestServices({ driver });
      const fake = createFakeHost({});
      const { fetch } = hostDeps(t, { fetch: fake.fetch });
      const url = 'https://git.example.com/api';

      await assert.rejects(
        t.services.kv.transaction(() => fetch(url)),
        /inside a store transaction/
      );
      await fetch(url);

      assert.equal(fake.calls.length, 1);
    });

    it('looks up the issues of a held job before its transaction', async () => {
      /** @type {boolean[]} */
      const asked = [];
      await using t = await createTestServices({
        driver,
        issueProvider: async project => {
          const adapter = issueProvider(project);
          return {
            ...adapter,
            read: async (kind, key, comments) => {
              asked.push(t.store.inTx());
              return adapter.read(kind, key, comments);
            },
          };
        },
      });
      const { services } = t;
      await services.projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: 'https://github.com/acme/test.git',
      });
      const hold = { requestIds: [], timeoutSec: 600 };
      const actor = { by: 'orchestrator' };

      const held = await services.runners.holdJob(
        {
          project: 'demo',
          title: 'job',
          prompt: 'do',
          links: { issues: ['#12'] },
        },
        actor,
        hold
      );
      await services.queue.cancel(held.job.id, actor);
      const copy = await services.queue.rerunInput(held.job.id, {
        release: true,
      });
      const again = await services.runners.holdJob(copy, actor, hold);

      assert.deepEqual(asked, [false, false]);
      assert.equal(held.job.state, 'parked');
      assert.equal(again.job.links?.issues.length, 1);
    });
  });
}
