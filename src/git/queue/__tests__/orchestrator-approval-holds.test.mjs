import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { landingView } from '#api/routes/landing-view.mjs';
import { addPasskey, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import { commitKey } from '../declined.mjs';
import { restsOnGrant } from '../grant-cover.mjs';
import { endGrant } from '../landing-approval.mjs';
import { lanes } from '../merge.mjs';
import { grantScope } from '../standing-grant.mjs';
import { readLane } from '../state.mjs';
import { underTerms } from '../terms.mjs';
import { choose, github, main, PARK } from './landing-rights-lab.mjs';
import {
  allow,
  asked,
  BEA,
  entryOf,
  kept,
  lands,
  offer,
  orchestrated,
  person,
  requests,
  work,
} from './orchestrator-approval-lab.mjs';
import { lab } from './queue-lab.mjs';

/** @import { Entry } from '../types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

/** @param {Lab} repo - Fixture
 * @returns {Promise<unknown>} Once an owner revoked the standing approval */
const revoke = repo =>
  control(
    repo.ctx,
    { action: 'revoke', id: repo.p.id },
    'person:operator',
    true
  );

/** @param {Lab} repo - Fixture
 * @returns {Promise<unknown>} Once an owner gave a standing approval without
 * any of the waiting work */
const grantNothing = async repo => {
  const lane = await readLane(repo.ctx, repo.p);
  return control(
    repo.ctx,
    {
      action: 'grant',
      id: repo.p.id,
      scope: grantScope(lane, true),
      includeWaiting: true,
      reviewKeys: [],
    },
    'person:operator',
    true
  );
};

/** Change the stored queue, as a release before this one could have left it.
 * @param {Lab} repo - Fixture
 * @param {(lane:any)=>void} change - What differs */
const stored = async (repo, change) => {
  const { key } = await readLane(repo.ctx, repo.p);
  const lane = await repo.t.services.kv.get('merge.queue', key);
  change(lane);
  await repo.t.services.kv.set('merge.queue', key, lane);
};

/** A grant from before the queue noted what was left out.
 * @param {Lab} repo - Fixture
 * @returns {Promise<void>} Once forgotten */
const forgetNote = repo =>
  stored(repo, lane => {
    delete lane.declined;
  });

/** @param {Lab} repo - Fixture
 * @param {string} id - Job whose commit an owner left unticked */
const stillDeclined = async (repo, id) => {
  const lane = await readLane(repo.ctx, repo.p);
  const entry = /** @type {Entry} */ (lane.entries.find(e => e.id === id));
  assert.ok(lane.declined?.includes(commitKey(entry)));
};

/** @param {Lab} repo - Fixture
 * @param {string} id - Job
 * @returns {Promise<boolean>} Whether it waits for its checks */
const waits = async (repo, id) => {
  const { reason } = await entryOf(repo, id);
  return Boolean(reason?.includes('waits for the required checks'));
};

for (const driver of DRIVERS) {
  describe(`What holds against the orchestrator (${driver})`, () => {
    it('holds what an owner answered without a yes', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      await allow(repo, false);
      const { id } = await offer(repo);
      await asked(repo, id);
      await choose({ ...repo, ids: { one: id } }, 'operator', PARK);
      await allow(repo);
      const tip = await main(repo);

      await work(repo, 4);

      await kept(repo, id, tip);
    });

    for (const older of [false, true]) {
      it(`holds what an owner left out of a standing approval, also once it is revoked (older grant: ${older})`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await lab(t, { batchWaitSeconds: 0 });
        await revoke(repo);
        const { id } = await offer(repo);
        await grantNothing(repo);
        if (older) {
          await forgetNote(repo);
        }
        await allow(repo);
        const tip = await main(repo);
        const why = 'Needs you: an owner left it out of a standing approval.';
        const context = await asked(repo, id);
        assert.ok(context.includes(why), context);
        await kept(repo, id, tip);

        await revoke(repo);
        await stillDeclined(repo, id);
        const off = await t.services.projects.orchestratorApprovals([
          repo.p.id,
        ]);
        assert.deepEqual(off.get(repo.p.id), { own: false, allowed: false });
        await allow(repo);
        await work(repo, 4);
        await kept(repo, id, tip);
      });
    }

    it('keeps what was left out when an older grant ends by itself', async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, { batchWaitSeconds: 0 });
      await revoke(repo);
      const { id } = await offer(repo);
      await grantNothing(repo);
      await forgetNote(repo);
      const lane = await readLane(repo.ctx, repo.p);
      const entry = /** @type {Entry} */ (lane.entries.find(e => e.id === id));

      // The settings changed.
      const after = underTerms(lane, 'other');
      assert.equal(after.grant, undefined);
      assert.ok(after.declined?.includes(commitKey(entry)));

      // The rule it was given under changed.
      /** @type {any} */ (lane.grant).rules = 'other';
      const ended = await endGrant(repo.ctx, lane);
      assert.ok(ended);
      assert.equal(lane.grant, undefined);
      assert.ok(lane.declined?.includes(commitKey(entry)));
    });

    it('keeps what was left out when the giver of a grant turns the work down and back', async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, { batchWaitSeconds: 0 });
      await revoke(repo);
      const { id } = await offer(repo);
      await grantNothing(repo);
      await forgetNote(repo);
      await allow(repo);
      await asked(repo, id);
      await choose({ ...repo, ids: { one: id } }, 'operator', PARK);
      await work(repo, 2);

      await control(
        repo.ctx,
        { action: 'withdraw-rejection', id },
        'person:operator',
        true
      );

      const lane = await readLane(repo.ctx, repo.p);
      assert.equal(lane.grant, undefined);
      await stillDeclined(repo, id);
    });

    it('drops its reason once an owner takes the no back', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      await allow(repo, false);
      const { id } = await offer(repo);
      await asked(repo, id);
      await choose({ ...repo, ids: { one: id } }, 'operator', PARK);
      await work(repo, 2);
      await stored(repo, lane => {
        lane.entries[0].reason =
          'The orchestrator may not approve this: a request to land this work was answered without approving it';
      });

      await control(
        repo.ctx,
        { action: 'withdraw-rejection', id },
        'person:operator',
        true
      );

      const { reason } = await entryOf(repo, id);
      assert.equal(reason, undefined);
    });

    for (const action of /** @type {const} */ (['grant', 'revoke'])) {
      it(`takes back what it had selected on ${action}`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await lab(t, { batchWaitSeconds: 0 });
        await revoke(repo);
        const { id } = await offer(repo);
        await work(repo, 3);
        await stored(repo, lane => {
          const [entry] = lane.entries;
          assert.ok(entry.candidate);
          Object.assign(entry, { state: 'landing', actor: 'orchestrator' });
        });

        if (action === 'grant') {
          await grantNothing(repo);
        } else {
          await revoke(repo);
        }

        const entry = await entryOf(repo, id);
        assert.notEqual(entry.state, 'landing');
        assert.equal(entry.actor, undefined);
      });
    }

    for (const [title, change] of /** @type {const} */ ([
      ['turned off', (/** @type {Lab} */ repo) => allow(repo, false)],
      ['revoked', revoke],
    ])) {
      it(`pushes nothing when it is ${title} during the last review read`, async t => {
        await using services = await createTestServices({ driver });
        const repo = await orchestrated(services);
        const { id } = await offer(repo);
        const tip = await main(repo);
        const { jobs } = services.services;
        const read = jobs.independentReview;
        let pushing = false;
        let reads = 0;
        repo.hooks.authorize = async () => {
          pushing = true;
        };
        t.mock.method(
          jobs,
          'independentReview',
          async (/** @type {Parameters<typeof read>} */ ...args) => {
            const review = await read(...args);
            // The second read while pushing is the last one of all.
            if (pushing && ++reads === 2) {
              await change(repo);
            }
            return review;
          }
        );

        await work(repo, 20, () => reads >= 2);

        assert.ok(reads >= 2, 'the queue reached the push');
        await kept(repo, id, tip);
      });
    }

    it('is not shown as a standing approval, and asks for no grant', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t, { approvalMode: 'standing' });
      await revoke(repo);
      await allow(repo);
      const host = await github(repo);
      host.answer.status = 200;
      host.answer.conclusion = null;
      const { id } = await offer(repo);
      await work(repo, 20, () => waits(repo, id));
      const lane = await readLane(repo.ctx, repo.p);
      const entry = /** @type {Entry} */ (lane.entries.find(e => e.id === id));
      const view = await landingView(
        repo.ctx,
        /** @type {any} */ ({ via: 'socket' }),
        lane,
        entry
      );
      assert.equal(view.counted, undefined);
      assert.equal(view.needed, undefined);

      await stored(repo, saved => {
        saved.entries[0].state = 'needs decision';
      });
      for (const on of [true, false]) {
        await allow(repo, on);
        const [listed] = await lanes(repo.ctx);
        assert.equal(listed.orchestratorApproves, on);
        assert.equal(listed.entries[0].grantReason === undefined, on);
      }
    });

    it('turns its switch off when a standing approval is revoked', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      await revoke(repo);
      const { id } = await offer(repo);
      const context = await asked(repo, id);
      assert.doesNotMatch(context, /Needs you/);
    });

    it('has no effect where two approvals are needed', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      await person(repo, 'ada', ['owner']);
      await addPasskey(t.services, 'ada');
      await addPasskey(t.services, 'operator');
      await t.services.settings.update('landing', { minApprovals: 2 });
      const { id } = await offer(repo);
      const tip = await main(repo);
      const context = await asked(repo, id);
      assert.doesNotMatch(context, /Needs you|orchestrator/);
      await kept(repo, id, tip);
    });

    it('waits for the required checks and lands once they pass', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      const host = await github(repo);
      host.answer.status = 200;
      host.answer.conclusion = null;
      const { id } = await offer(repo);
      const tip = await main(repo);
      await work(repo, 20, () => waits(repo, id));
      const waiting = await entryOf(repo, id);
      assert.match(
        String(waiting.reason),
        /^The orchestrator's approval waits for the required checks of /
      );
      await kept(repo, id, tip);

      host.answer.conclusion = 'success';
      await lands(repo, id);
      const filed = await requests(repo);
      assert.equal(filed, 0);
    });

    for (const [title, set] of /** @type {const} */ ([
      [
        'the branch requires no check',
        /** @param {any} answer - Host */ answer => {
          answer.status = 404;
        },
      ],
      [
        'a required check failed',
        /** @param {any} answer - Host */ answer => {
          answer.status = 200;
          answer.conclusion = 'failure';
        },
      ],
    ])) {
      it(`asks a person where ${title}`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await orchestrated(t);
        const host = await github(repo);
        set(host.answer);
        const { id } = await offer(repo);
        const tip = await main(repo);
        await asked(repo, id);
        const { reason } = await entryOf(repo, id);
        assert.match(
          String(reason),
          /^The orchestrator may not approve this, so a person has to\. /
        );
        await kept(repo, id, tip);
      });
    }

    it('asks a person where the host has no required checks to give', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      // The queue reads the real host, which a folder remote is not.
      delete (/** @type {any} */ (repo.ctx).requiredChecks);
      const { id } = await offer(repo);
      const tip = await main(repo);
      await asked(repo, id);
      await kept(repo, id, tip);
    });

    for (const [title, change] of /** @type {const} */ ([
      [
        'the switch was turned off',
        (/** @type {Lab} */ repo) => allow(repo, false),
      ],
      [
        'who asked for it lost the right',
        (/** @type {Lab} */ repo) =>
          repo.t.store.run(
            `UPDATE people SET roles = '["member"]' WHERE id = 'bea'`
          ),
      ],
      [
        'a second approval became necessary',
        async (/** @type {Lab} */ repo) => {
          await addPasskey(repo.t.services, 'bea');
          await addPasskey(repo.t.services, 'operator');
          await repo.t.services.settings.update('landing', { minApprovals: 2 });
        },
      ],
      [
        'a newer review asked for changes',
        (
          /** @type {Lab} */ repo,
          /** @type {{id:string,head:string}} */ item
        ) => repo.review(item, 'CHANGES REQUESTED'),
      ],
      [
        'the reviewed branch moved',
        async (
          /** @type {Lab} */ repo,
          /** @type {{id:string,head:string}} */ item
        ) => {
          await repo.work('switch', '-qfC', 'late', item.head);
          await repo.commit('late', { late: 'late\n' });
          await repo.work('push', '-qf', 'origin', `HEAD:vespiary/${item.id}`);
        },
      ],
    ])) {
      it(`pushes nothing when ${title} between the decision and the push`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await orchestrated(t);
        await person(repo, 'bea', ['owner']);
        const item = await offer(repo, { by: BEA });
        const tip = await main(repo);
        let changed = false;
        repo.hooks.authorize = async () => {
          const lane = await readLane(repo.ctx, repo.p);
          if (!changed && lane.entries.some(e => e.inFlight)) {
            changed = true;
            await change(repo, item);
          }
        };

        await work(repo, 20, () => changed);

        assert.ok(changed, 'the queue reached the push');
        await kept(repo, item.id, tip);
      });
    }

    it('pushes nothing when a required check turns red before the push', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      const { id } = await offer(repo);
      const tip = await main(repo);
      let red = false;
      repo.hooks.required = async () => {
        const lane = await readLane(repo.ctx, repo.p);
        if (lane.entries.some(e => e.inFlight)) {
          red = true;
          throw new Error('Required CI failed: test');
        }
        return true;
      };

      await work(repo, 20, () => red);

      assert.ok(red, 'the queue reached the push');
      await kept(repo, id, tip);
    });
  });
}

describe('an entry the orchestrator approved', () => {
  it('rests on no grant that could be revoked', () => {
    const entry = /** @type {Entry} */ (
      /** @type {unknown} */ ({ actor: 'orchestrator' })
    );
    assert.equal(restsOnGrant(entry), false);
  });
});
