import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createGitModule } from '#git/index.mjs';
import { ownerSession, startTestDaemon } from '#test/daemon.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const HOST = 'https://gitlab.example.com';

/** What happens to who started the sign-in, before the code is entered. */
const CHANGES = /** @type {const} */ ({
  'lost the role': (/** @type {TestDaemon} */ d, /** @type {string} */ id) =>
    d.services.people.update(id, { roles: ['member'] }),
  'was removed': (/** @type {TestDaemon} */ d, /** @type {string} */ id) =>
    d.services.people.remove(id),
  'signed out': (/** @type {TestDaemon} */ d) =>
    d.services.webSessions.revokeAll(),
});

for (const driver of DRIVERS) {
  for (const [what, change] of Object.entries(CHANGES)) {
    it(`ends a sign-in of an owner who ${what} meanwhile (${driver})`, async () => {
      await using resources = new AsyncDisposableStack();
      let env;
      if (driver === 'postgres') {
        const schema = await createTestSchema(String(PG_URL));
        resources.use(schema);
        env = { VESPIARY_STORE_URL: schema.url };
      }
      let entered = false;
      let polls = 0;
      const host = createFakeHost({
        [`POST ${HOST}/oauth/authorize_device`]: {
          body: {
            device_code: 'dev',
            user_code: 'ABCD1234',
            verification_uri: `${HOST}/oauth/device`,
            expires_in: 900,
            interval: 0.1,
          },
        },
        [`POST ${HOST}/oauth/token`]: () => {
          polls += 1;
          return entered
            ? { body: { access_token: 'made-up', expires_in: 7200 } }
            : { status: 400, body: { error: 'authorization_pending' } };
        },
      });
      const d = await startTestDaemon({
        env,
        modules: [createGitModule({ fetch: host.fetch })],
      });
      resources.use(d);
      const { people, git, audit } = d.services;
      await people.create({ name: 'Ada', roles: ['owner'] });
      const olive = await people.create({ name: 'Olive', roles: ['owner'] });
      const { post } = await ownerSession(d, olive.id);
      const terms = await post('/integrations/terms/challenge', {
        kind: 'gitlab',
      });
      const { challengeId, termsVersion } = terms.body;
      const started = await post('/git/device', {
        accepted: true,
        challengeId,
        termsVersion,
        clientId: 'app',
        label: 'shared',
        host: 'gitlab.example.com',
        hostType: 'gitlab',
        isDefault: true,
      });
      assert.equal(started.status, 201, JSON.stringify(started.body));
      await waitUntil(() => polls > 1);
      await change(d, olive.id);
      entered = true;
      const seen = polls;
      await waitUntil(() => polls > seen);

      if (what === 'signed out') {
        await waitUntil(async () => {
          const accounts = await git.listAccounts();
          return accounts.length === 1;
        });
        return;
      }

      // It would poll again if it had not ended.
      await waitUntil(async () => {
        const before = polls;
        await sleep(400);
        return polls === before;
      });
      const accounts = await git.listAccounts();
      assert.deepEqual(accounts, []);
      const entries = await audit.list({ action: 'git.account.create' });
      assert.deepEqual(entries, []);
    });
  }
}
