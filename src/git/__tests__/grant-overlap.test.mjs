import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { MINTED_NAMESPACE } from '#git/constants.mjs';
import { buildGrant, releaseGrants } from '#git/grant.mjs';
import { appKey } from '#test/app-key.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

const api = 'https://api.github.com';

for (const driver of DRIVERS) {
  it(`revokes both tokens that were minted for a job at once (${driver})`, async context => {
    await using t = await createTestServices({ driver });
    const { git, kv, projects } = t.services;
    const project = await projects.create({
      name: 'web',
      sourceKind: 'git',
      source: 'git@github.com:acme/web.git',
    });
    const now = Date.parse('2026-12-17T12:00:00Z');
    let minted = 0;
    const { fetch, calls } = createFakeHost({
      [`GET ${api}/repos/acme/web/installation`]: {
        body: { id: 7, permissions: { workflows: 'write' } },
      },
      [`POST ${api}/app/installations/7/access_tokens`]: () => ({
        status: 201,
        body: {
          token: `ghs_minted${(minted += 1)}`,
          expires_at: '2026-12-17T13:00:00Z',
        },
      }),
      [`DELETE ${api}/installation/token`]: { status: 204 },
    });
    const app = await git.createAccount({
      label: 'app',
      host: 'github.com',
      hostType: 'github',
      method: 'github-app',
      appId: '12345',
      secret: appKey(),
    });
    await git.setMapping(project.id, { accountId: app.id });
    const deps = {
      services: t.services,
      host: { fetch, now: () => now },
      log: { warn() {} },
    };
    const job = /** @type {const} */ ({
      jobId: 'j_1',
      projectId: project.id,
      mode: 'rw',
    });

    const { get } = kv;
    const both = Promise.withResolvers();
    let read = 0;
    context.mock.method(
      kv,
      'get',
      async (/** @type {Parameters<typeof get>} */ ...args) => {
        const value = await get(...args);

        if (args[0] === MINTED_NAMESPACE) {
          read += 1;
          if (read === 2) {
            both.resolve(undefined);
          }
          // In vain where the second one waits for the first.
          await Promise.race([both.promise, sleep(400)]);
        }

        return value;
      }
    );
    await Promise.all([
      buildGrant(deps, { ...job, purpose: 'job' }),
      buildGrant(deps, { ...job, purpose: 'push' }),
    ]);
    context.mock.restoreAll();
    await releaseGrants(deps, 'j_1');

    const revoked = calls
      .filter(call => call.method === 'DELETE')
      .map(call => call.headers.authorization);
    assert.deepEqual(revoked.toSorted(), [
      'Bearer ghs_minted1',
      'Bearer ghs_minted2',
    ]);
  });
}
