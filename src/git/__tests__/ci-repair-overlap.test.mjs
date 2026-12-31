/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Job, Services } from '#services/types.d.ts' */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { VERSION } from '#core/version.mjs';
import { LIMITS } from '#services/ci-repair-limits.mjs';
import { ciLab, green } from '#test/ci-lab.mjs';
import { meet } from '#test/meet.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { poll } from '../ci/observer.mjs';
import { repairAll } from '../ci/repair.mjs';

const MINUTE = 60_000;
const JOB = 'SELECT * FROM jobs WHERE id = ?';
const PROJECT = /** @type {const} */ ([
  'FROM projects WHERE id = ? FOR',
  'FROM projects WHERE id = ?',
]);
const by = { by: 'tester' };
const autopilot = { by: 'review-autopilot' };

for (const driver of DRIVERS) {
  describe(`CI repairs beside other changes (${driver})`, () => {
    /** @type {TestServices} */
    let t;
    /** @type {Services} */
    let s;
    /** @type {Awaited<ReturnType<typeof ciLab>>} */
    let lab;
    /** @type {Job} */
    let repair;

    const locked = PROJECT[driver === 'postgres' ? 0 : 1];

    /** The next read of CI and decision. */
    const look = async () => {
      t.clock.advance(5 * MINUTE);
      await poll(lab.ctx, true);
      await repairAll(lab.ctx);
    };

    beforeEach(async () => {
      lab = await ciLab(driver, { ciRepair: { enabled: true } });
      ({ t } = lab);
      s = t.services;
      await s.nodes.register({
        id: 'node',
        name: 'Runner',
        role: 'standalone',
        version: VERSION,
        platform: 'linux',
      });
      lab.push(1, [{ name: 'Tests', conclusion: 'failure', log: 'broke' }]);
      await look();
      const cause = await s.queue.lease({ nodeId: 'node' });
      assert.ok(cause);
      await s.queue.complete(cause.id, cause.leaseToken, {
        resultText: 'Step 1: code',
      });
      await look();
      const [job] = await s.jobs.list({ state: 'queued' });
      assert.equal(job.mode, 'rw');
      repair = job;
    });
    afterEach(() => t.cleanup());

    /** @type {[string, () => Promise<unknown>][]} */
    const endings = [
      [
        'somebody leaves the step',
        async () => {
          const [record] = await s.ci.red([lab.project]);
          await s.ci.leave(lab.project, record.steps ?? []);
        },
      ],
      [
        'the step passed',
        async () => {
          lab.push(2, [green('Tests')]);
          await look();
        },
      ],
    ];

    for (const [when, end] of endings) {
      it(`takes a repair back that is resumed as ${when}`, async context => {
        await s.queue.park(repair.id, by);

        meet(context, t.store, [
          [locked, lab.project],
          [JOB, repair.id],
        ]);
        const both = await Promise.allSettled([
          end(),
          s.queue.resume(repair.id, by),
        ]);
        const { state } = await s.jobs.get(repair.id);

        assert.deepEqual(
          both.map(one => one.status),
          ['fulfilled', 'fulfilled']
        );
        // Queued only when somebody asked for that after it was taken back.
        assert.ok(['cancelled', 'queued'].includes(state), state);
      });
    }

    for (const [when, end] of endings) {
      it(`takes back a job that came just before ${when}`, async context => {
        const inside = Promise.withResolvers();
        const { ciRepair } = repair.metadata;
        const queueing = s.queue.enqueue(
          {
            project: lab.project,
            title: 'More',
            prompt: 'More',
            metadata: { ciRepair },
          },
          { by: 'ci-repair' },
          async id => {
            inside.resolve(id);
            // The other one has the jobs it knows and waits for the project.
            await sleep(500);
          }
        );
        const id = await Promise.race([inside.promise, queueing]);
        // It has the project by then, and would lock the job next.
        meet(context, t.store, [
          ['SELECT * FROM ci_repair_steps', lab.project],
          ['FROM jobs WHERE id=?', id],
        ]);
        const review = async () => {
          await queueing;
          await s.queue.enqueue(
            {
              project: lab.project,
              title: 'Review',
              prompt: 'Review',
              kind: 'review',
              parentId: id,
            },
            autopilot
          );
        };
        const both = await Promise.allSettled([end(), review()]);
        const { state } = await s.jobs.get(id);

        assert.deepEqual(
          both.map(one => one.status),
          ['fulfilled', 'fulfilled']
        );
        assert.equal(state, 'cancelled');
      });
    }

    it('starts one repair of a step when two servers find it', async context => {
      lab.push(2, [
        { name: 'Tests', conclusion: 'failure', log: 'broke' },
        { name: 'Lint', conclusion: 'failure', log: 'broke' },
      ]);
      t.clock.advance(5 * MINUTE);
      await poll(lab.ctx, true);

      meet(context, t.store, [
        ['SELECT * FROM ci_repair_steps', lab.project],
        ['SELECT * FROM ci_repair_steps', lab.project],
      ]);
      await Promise.all([repairAll(lab.ctx), repairAll(lab.ctx)]);
      const found = await t.store.all(
        "SELECT id FROM ci_repair_steps WHERE job = 'Lint'"
      );

      assert.equal(found.length, 1);
    });

    it('counts every job of a repair that starts at the same moment', async () => {
      const more = Array.from({ length: LIMITS.jobs }, (_, index) =>
        s.queue.enqueue(
          {
            project: lab.project,
            title: `Review ${index}`,
            prompt: 'Review',
            kind: 'review',
            parentId: repair.id,
          },
          autopilot
        )
      );
      const ended = await Promise.allSettled(more);
      const jobs = await s.jobs.list({ limit: 100 });

      assert.equal(jobs.length, LIMITS.jobs);
      assert.ok(
        ended.every(
          one => one.status === 'fulfilled' || one.reason.code === 'E_FORBIDDEN'
        )
      );
    });

    it('starts a review of a repair while another one is resumed', async context => {
      const review = {
        project: lab.project,
        title: 'Review',
        prompt: 'Review',
        kind: /** @type {const} */ ('review'),
        parentId: repair.id,
      };
      const first = await s.queue.enqueue(review, autopilot);
      await s.queue.cancel(first.id, by);

      meet(context, t.store, [
        [locked, lab.project],
        ['FROM jobs WHERE id=?', repair.id],
      ]);
      const ended = await Promise.allSettled([
        s.queue.enqueue(review, autopilot),
        s.queue.resume(first.id, by),
      ]);

      assert.deepEqual(
        ended.map(one => one.status),
        ['fulfilled', 'fulfilled']
      );
    });
  });
}
