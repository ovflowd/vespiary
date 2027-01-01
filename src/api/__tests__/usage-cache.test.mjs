import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { expectJson, signIn, startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';

import { PAGE_CACHE_FRESH_MS, PAGE_CACHE_SLOW_MS } from '../constants.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { TestDaemon } from '#test/types.d.ts' */

for (const driver of DRIVERS) {
  describe(`GET /usage from memory (${driver})`, () => {
    /** @type {TestDaemon} */
    let d;
    const resources = new AsyncDisposableStack();
    /** @type {Record<string, string>} */
    const jobs = {};

    /**
     * Records what a job of a project used.
     *
     * @param {string} project - The project
     * @param {number} inputTokens - How much
     * @returns {Promise<void>}
     */
    const used = async (project, inputTokens) => {
      await d.services.usage.record({
        jobId: jobs[project],
        provider: 'claude',
        role: 'swarm',
        inputTokens,
      });
    };

    before(async () => {
      let env = {};

      if (driver === 'postgres') {
        const schema = await createTestSchema(String(PG_URL));
        resources.use(schema);
        env = { VESPIARY_STORE_URL: schema.url };
      }

      d = await startTestDaemon({ modules: routeModules(), env });

      for (const name of ['alpha', 'bravo']) {
        await d.services.projects.create({
          name,
          sourceKind: 'path',
          source: `/srv/${name}`,
        });
        const job = await d.services.queue.enqueue(
          { project: name, title: name, prompt: 'p' },
          { by: 'cli' }
        );
        jobs[name] = job.id;
      }
    });

    after(async () => {
      await d.stop();
      await resources.disposeAsync();
    });

    /**
     * Stops the clock, so that reading the usage takes exactly as long as
     * given: a small test database is never slow by itself.
     *
     * @param {TestContext} t - The test
     * @param {number} takes - How long a report takes to compute
     * @returns {void}
     */
    const slow = (t, takes) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const { summary } = d.services.usage;
      t.mock.method(
        d.services.usage,
        'summary',
        /** @type {typeof summary} */ (
          async query => {
            t.mock.timers.tick(takes);
            const rows = await summary(query);
            // The answer it was computed behind is sent in the meantime.
            await setTimeout(20);
            return rows;
          }
        )
      );
    };

    /**
     * Adds a person who is signed in.
     *
     * @param {string} name - Their name
     * @param {string[] | null} projects - Their projects, null for an owner
     * @returns {Promise<{ id: string,
     * sees: (query?: string) => Promise<number>,
     * shows: (expected: number, message?: string) => Promise<void> }>}
     * They, what their report adds up, and a check of it
     */
    const person = async (name, projects) => {
      const { id } = await d.services.people.create({
        name,
        ...(projects
          ? { permissions: { actions: ['ask'], projects } }
          : { roles: ['owner'] }),
      });
      const { headers } = await signIn(d, id);

      /**
       * Reads their report.
       *
       * @param {string} [query] - The query
       * @returns {Promise<number>} The input tokens
       */
      const sees = async (query = '') => {
        const response = await d.httpFetch(`/api/v1/usage${query}`, {
          headers,
        });
        assert.match(
          String(response.headers.get('content-type')),
          /^application\/json/
        );
        const body = await expectJson(response, 200);
        assert.equal(typeof body.asOf, 'number');

        return body.totals.inputTokens;
      };

      /**
       * Checks what their report adds up.
       *
       * @param {number} expected - The input tokens
       * @param {string} [message] - What a difference would mean
       * @returns {Promise<void>}
       */
      const shows = async (expected, message) => {
        const tokens = await sees();

        assert.equal(tokens, expected, message);
      };

      return { id, sees, shows };
    };

    it('never gives one person the numbers of another, also after access is taken away', async t => {
      slow(t, PAGE_CACHE_SLOW_MS);
      await used('alpha', 1);
      await used('bravo', 20);
      const owner = await person('Olga', null);
      const both = await person('Bo', ['alpha', 'bravo']);
      const ann = await person('Ann', ['alpha']);
      const ben = await person('Ben', ['bravo']);
      const nobody = await person('Nan', []);

      await owner.shows(21);
      await nobody.shows(0, 'no project is not every project');
      await both.shows(21);
      await ann.shows(1);
      await ben.shows(20);

      // Kept: else the rest would show nothing.
      await used('alpha', 100);
      await used('bravo', 2000);
      await owner.shows(21);
      await ann.shows(1);
      await ben.shows(20);

      await d.services.people.update(both.id, {
        permissions: { actions: ['ask'], projects: ['alpha'] },
      });
      await both.shows(1, "Ann's page, of the same projects");
      await d.services.people.update(both.id, {
        permissions: { actions: ['ask'], projects: [] },
      });
      await both.shows(0);
      await d.services.people.update(ann.id, {
        permissions: { actions: ['ask'], projects: ['bravo'] },
      });
      await ann.shows(20);
      await person('Oz', null);
      await d.services.people.update(owner.id, {
        roles: ['member'],
        permissions: { actions: ['ask'], projects: [] },
      });
      await owner.shows(0);
    });

    it('computes an older page again behind, beside the writes', async t => {
      slow(t, PAGE_CACHE_SLOW_MS);
      const ann = await person('Amy', ['alpha']);
      const ben = await person('Bea', ['bravo']);
      const query = '?by=model&since=1d';
      const first = await ann.sees(query);
      const other = await ben.sees(query);
      await used('alpha', 5);
      t.mock.timers.tick(PAGE_CACHE_FRESH_MS);
      /** @type {PromiseWithResolvers<void>} */
      const wrote = Promise.withResolvers();
      /** @type {PromiseWithResolvers<void>} */
      const release = Promise.withResolvers();
      const held = d.services.kv.transaction(async () => {
        await d.services.kv.set('test', 'held', 1);
        wrote.resolve();
        await release.promise;
      });
      await wrote.promise;

      try {
        const older = await ann.sees(query);
        assert.equal(older, first);
        let now = first;
        for (let i = 0; i < 100 && now === first; i += 1) {
          await setTimeout(50);
          now = await ann.sees(query);
        }

        assert.equal(now, first + 5);
        const unchanged = await ben.sees(query);
        assert.equal(unchanged, other);
      } finally {
        release.resolve();
        await held;
      }
    });

    it('keeps no page that was quick to compute', async t => {
      slow(t, PAGE_CACHE_SLOW_MS - 1);
      const ann = await person('Ada', ['alpha']);
      const first = await ann.sees('?by=job');
      await used('alpha', 7);

      const later = await ann.sees('?by=job');
      assert.equal(later, first + 7);
    });
  });
}
