import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createOAuthStore } from '#api/auth/oauth/store.mjs';
import { asServer } from '#services/people-basics.mjs';
import { signIn, startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const DAY_MS = 86_400_000;

/** How an owner's access ends. */
const ENDS = /** @type {const} */ ({
  'the session ended': (/** @type {TestDaemon} */ d) =>
    d.services.webSessions.revokeAll(),
  'the role was lost': (/** @type {TestDaemon} */ d, /** @type {any} */ eve) =>
    d.services.people.update(eve.id, { roles: ['member'] }),
});

for (const driver of DRIVERS) {
  describe(`access that ends meanwhile (${driver})`, () => {
    /** @type {TestDaemon} */
    let d;
    const resources = new AsyncDisposableStack();

    before(async () => {
      let env;
      if (driver === 'postgres') {
        const schema = await createTestSchema(String(PG_URL));
        resources.use(schema);
        env = { VESPIARY_STORE_URL: schema.url };
      }
      d = await startTestDaemon({ modules: routeModules(), env });
      resources.defer(() => d.stop());
      await d.services.people.create({ name: 'Olga', roles: ['owner'] });
    });

    after(() => resources.disposeAsync());

    for (const [what, end] of Object.entries(ENDS)) {
      for (const [path, body, method] of /** @type {const} */ ([
        ['bulk-approve', {}, 'approveSelected'],
        ['bulk-decide', { action: 'cancel' }, 'cancel'],
      ])) {
        it(`stops ${path} once ${what}`, async context => {
          const { people, approvals } = d.services;
          const eve = await people.create({
            name: `Eve ${path} ${what}`,
            roles: ['owner'],
          });
          const { headers } = await signIn(d, eve.id);
          /** @type {string[]} */
          const ids = [];
          for (let i = 0; i < 5; i++) {
            const { id } = await approvals.create({
              kind: 'shell',
              summary: `Run ${i}`,
              requestedBy: 'worker',
            });
            ids.push(id);
          }
          const real = /** @type {any} */ (approvals[method]);
          let calls = 0;
          context.mock.method(
            approvals,
            method,
            async (/** @type {any[]} */ ...args) => {
              calls += 1;
              if (calls === 3) {
                await asServer(() => end(d, eve));
              }
              return real(...args);
            }
          );
          const response = await d.httpFetch(`/api/v1/approvals/${path}`, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({ ...body, ids }),
          });
          assert.equal(response.status, 200);
          const answer = await response.json();
          assert.equal((answer.approved ?? answer.decided).length, 2);
          assert.equal(answer.skipped.length, 3);
          const pending = await approvals.pending();
          assert.equal(pending.filter(({ id }) => ids.includes(id)).length, 3);
        });
      }
    }

    it('keeps an application that gets its first token during the clean-up', async context => {
      const oauth = createOAuthStore(d.daemon.ctx);
      const client = /** @type {any} */ ({
        id: 'c_old',
        name: 'made up',
        redirectUris: [],
        authMethod: 'none',
        secretHash: null,
        createdAt: Date.now() - 3 * DAY_MS,
        lastUsedAt: null,
      });
      await oauth.saveClient(client);
      const { get } = d.services.kv;
      let used = false;
      context.mock.method(
        d.services.kv,
        'get',
        async (/** @type {Parameters<typeof get>} */ ...args) => {
          const value = await get(...args);
          if (args[1] === client.id && !used) {
            used = true;
            await oauth.touchClient(client);
          }
          return value;
        }
      );
      await oauth.pruneClients();
      assert.ok(used);
      const left = await oauth.getClient(client.id);
      assert.ok(left);
    });

    it('does not undo a change of the orchestrators when an account is removed by force', async context => {
      const { settings, accounts } = d.services;
      const { id } = await accounts.create({
        provider: 'claude',
        label: 'pinned',
        authKind: 'api_key',
        secret: 'made-up',
      });
      const one = {
        id: 'one',
        provider: /** @type {const} */ ('claude'),
        account: id,
        enabled: true,
      };
      const two = { ...one, id: 'two', account: null };
      await settings.update('orchestrator', { instances: [one, two] });
      const real = settings.update;
      let saved = false;
      context.mock.method(
        settings,
        'update',
        async (/** @type {Parameters<typeof real>} */ ...args) => {
          if (!saved) {
            saved = true;
            await real('orchestrator', {
              instances: [one, { ...two, enabled: false }],
            });
          }
          return real(...args);
        }
      );
      const removed = await d.adminFetch(
        `/api/v1/integrations/agent:${id}?force=1`,
        { method: 'DELETE' }
      );
      assert.ok(saved);
      assert.equal(removed.status, 409);
      context.mock.restoreAll();
      const again = await d.adminFetch(
        `/api/v1/integrations/agent:${id}?force=1`,
        { method: 'DELETE' }
      );
      assert.equal(again.status, 200);
      const { instances } = await settings.get('orchestrator');
      assert.deepEqual(
        instances.map(item => [item.account, item.enabled]),
        [
          [null, true],
          [null, true],
        ],
        'the change in one transaction with the refused removal went with it'
      );
    });
  });
}
