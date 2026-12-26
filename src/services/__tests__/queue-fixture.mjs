/** @import { Job } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { Project } from '../types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */
/** @import {StoreDriver} from '#test/types.d.ts' */

const by = { by: 'tester' };

/**
 * Register the shared queue suite and its per-test setup.
 * @param {(enqueue: (title: string, extra?: Record<string, unknown>) => ReturnType<TestServices["services"]["queue"]["enqueue"]>, expectOrder: (expected: string[]) => Promise<void>, driver: StoreDriver) => void} register - Register tests
 * @param {(t: TestServices, project: Project) => void} ready - Receive the test fixtures
 */
function queueSuite(register, ready) {
  for (const driver of DRIVERS) {
    describe(`queue (${driver})`, () => {
      /** @type {Awaited<ReturnType<typeof createTestServices>>} */
      let t;
      /** @type {Project} */
      let project;

      beforeEach(async () => {
        t = await createTestServices({
          driver,
          queue: { leaseTtlMs: 60_000, backoffMs: () => 30_000 },
        });
        project = await createProject(t.services);
        ready(t, project);
      });
      afterEach(() => t.cleanup());

      /**
       * @param {string} title
       * @param {Record<string, unknown>} [extra]
       * @returns {Promise<Job>}
       */
      const enqueue = (title, extra = {}) =>
        t.services.queue.enqueue(
          { project: project.name, title, prompt: `do ${title}`, ...extra },
          by
        );

      /** @param {string[]} expected titles of queued jobs in scheduling order */
      const expectOrder = async expected => {
        const jobs = await t.services.queue.list({ state: 'queued' });
        assert.deepEqual(
          jobs.map(job => job.title),
          expected
        );
      };
      register(enqueue, expectOrder, driver);
    });
  }
}

export { by, queueSuite };
