import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { landingView } from '#api/routes/landing-view.mjs';
import * as migration from '#store/migrations/088_landing_rules.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { addApproval, approvalsOf } from '../entry-approvals.mjs';
import { notePasskey } from '../landing-decision.mjs';
import { readLane, saveLane } from '../state.mjs';
import { ADA, BEA, passkey, set, tested } from './landing-minimum-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Project } from '../../../services/models.d.ts' */
/** @import { RunResult } from '../../../store/types.d.ts' */

/** Choose to land, as the decision stores it once a passkey confirmed.
 * @param {TestServices} t - Services
 * @param {string} ref - Request
 * @param {string} by - Who
 * @returns {Promise<unknown>} The answered request */
const choose = (t, ref, by) =>
  t.services.approvals.decide(ref, {
    approve: true,
    option: 'Land tested commit',
    passkeyConfirmed: true,
    by,
    via: 'web',
    roles: ['owner'],
  });

for (const driver of DRIVERS) {
  describe(`The landing approval rule (${driver})`, () => {
    it('is the strict one unless the installation was empty', async () => {
      await using t = await createTestServices({ driver });
      const fresh = await t.services.settings.get('landing');
      assert.deepEqual(fresh, {
        minApprovals: 1,
        countOwnApprovals: true,
        orchestratorApproves: false,
      });
      const written = await t.services.settings.isWritten('landing');
      assert.equal(written, false);

      await t.store.run("DELETE FROM settings WHERE key = 'landing'");
      await addOwner(t, 'ada');
      await t.store.run(
        driver === 'postgres' ? migration.postgres : migration.sqlite
      );
      const row = await t.store.get(
        "SELECT version FROM settings WHERE key = 'landing'"
      );
      assert.equal(row, undefined);
    });

    it('counts one person once, whatever they approve with', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { policy: { approvalMode: 'standing' } });
      await passkey(t, 'ada', 'key-other');
      await repo.approve(ADA);
      await assert.rejects(repo.approve(ADA, 'one', 'key-other'), {
        message: 'You approved this already.',
      });
      // Such as an answered request that is read again.
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      addApproval(next.entries[0], { by: ADA, at: 2 });
      await saveLane(repo.ctx, lane, next);
      await repo.grant();
      await assert.rejects(repo.approve('token:ada'), { code: 'E_FORBIDDEN' });
      await repo.passes();
      await repo.held();
      const one = await repo.entry();
      assert.equal(approvalsOf(one).length, 1);
      assert.equal(one.approved, undefined);
      assert.equal(one.state, 'needs decision');
    });

    it('lands on two people', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t);
      await repo.approve(ADA);
      await repo.passes();
      await repo.held();
      await repo.approve(BEA);
      await repo.passes();
      const done = await repo.entry();
      assert.equal(done.state, 'landed', done.reason);
    });

    it('needs the full number for every job of a batch', async () => {
      await using t = await createTestServices({ driver });
      // With a check, so approvals stay when the job left behind is rebuilt.
      const repo = await tested(t, {
        policy: { batchSize: 2, checks: [['npm', 'test']] },
        names: ['one', 'two'],
      });
      await repo.approve(ADA);
      await repo.approve(ADA, 'two');
      await repo.approve(BEA);
      await repo.passes();
      // It no longer has company, so the batch waits its time for some.
      t.clock.advance(60000);
      await repo.passes();
      const one = await repo.entry('one');
      assert.equal(one.state, 'landed', one.reason);
      const short = await repo.entry('two');
      assert.equal(short.state, 'needs decision');
      assert.equal(approvalsOf(short).length, 1);
      await repo.approve(BEA, 'two');
      await repo.passes();
      const two = await repo.entry('two');
      assert.equal(two.state, 'landed', two.reason);
    });

    for (const change of /** @type {const} */ ([
      'a raised number',
      'own approvals no longer counting',
      'a removed passkey',
    ])) {
      it(`lands nothing after ${change} between the approval and the push`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await tested(t, {
          rules: { minApprovals: 1, countOwnApprovals: true },
        });
        if (change === 'own approvals no longer counting') {
          const lane = await readLane(repo.ctx, repo.p);
          const next = structuredClone(lane);
          next.entries[0].people = [ADA];
          await saveLane(repo.ctx, lane, next);
        }
        await repo.approve(ADA);
        let done = false;
        repo.hooks.authorize = async () => {
          if (done) {
            return;
          }
          done = true;
          if (change === 'a raised number') {
            await set(t, { minApprovals: 2 });
          } else if (change === 'a removed passkey') {
            await t.services.webSessions.removeCredential('key-ada');
          } else {
            await set(t, { countOwnApprovals: false });
          }
        };
        await repo.passes();
        assert.ok(done, 'a push was about to happen');
        await repo.held();
        const after = await repo.entry();
        assert.equal(after.approved, undefined);
        assert.equal(after.state, 'needs decision', after.reason);
      });
    }

    for (const change of /** @type {const} */ ([
      'nothing',
      'a setting changes',
      'its passkey is removed',
    ])) {
      it(`${change === 'nothing' ? 'keeps' : 'ends'} a standing approval when ${change} changes or happens`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await tested(t, {
          rules: { minApprovals: 1 },
          policy: { approvalMode: 'standing' },
          first: async grant => {
            await grant();
            if (change === 'a setting changes') {
              await set(t, { countOwnApprovals: false });
            } else if (change === 'its passkey is removed') {
              await t.services.webSessions.removeCredential('key-ada');
            }
          },
        });
        const { grant } = await readLane(repo.ctx, repo.p);
        const done = await repo.entry();
        if (change === 'nothing') {
          assert.ok(grant);
          assert.equal(done.state, 'landed', done.reason);
          return;
        }
        assert.equal(grant, undefined);
        assert.equal(done.state, 'needs decision', done.reason);
        await repo.held();
      });
    }

    it('keeps each answer its own passkey when two people answer at once', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t);
      const { decisionRef } = await repo.entry();
      const request = await t.services.approvals.get(String(decisionRef));
      await notePasskey(repo.ctx, request, { by: ADA, passkey: 'key-ada' });
      // The one who loses the race noted theirs first all the same.
      await notePasskey(repo.ctx, request, { by: BEA, passkey: 'key-bea' });
      await choose(t, request.id, ADA);
      await repo.passes();
      const { approvals } = await repo.entry();
      assert.deepEqual(
        approvals?.map(given => [given.by, given.passkey]),
        [[ADA, 'key-ada']]
      );
    });

    it('does not count an answer that no passkey is known for', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      const { decisionRef } = await repo.entry();
      await choose(t, String(decisionRef), ADA);
      await repo.passes();
      await repo.held();
      const asked = await repo.entry();
      assert.deepEqual(approvalsOf(asked), []);
      assert.notEqual(asked.decisionRef, decisionRef);
    });

    it('still lists work it cannot judge', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      await t.store.run(
        "UPDATE settings SET value = '[]' WHERE key = 'landing'"
      );
      const lane = await readLane(repo.ctx, repo.p);
      const entry = await repo.entry();
      const auth = /** @type {const} */ ({
        via: 'web',
        role: 'admin',
        personId: 'ada',
        actor: ADA,
      });
      const view = await landingView(repo.ctx, auth, lane, entry);
      assert.deepEqual(view, {
        landingDenied:
          'Vespiary cannot tell who can approve this. Its log says why.',
      });
    });

    it('reads a rule with settings it does not know, and refuses one it cannot read', async () => {
      await using t = await createTestServices({ driver });
      /**
       * @param {string} value - As the row holds it
       * @returns {Promise<RunResult>} The result of the write.
       */
      const store = value =>
        t.store.run("UPDATE settings SET value = ? WHERE key = 'landing'", [
          value,
        ]);
      await store(
        '{"minApprovals":3,"countOwnApprovals":false,"later":{"on":true}}'
      );
      const read = await t.services.settings.get('landing');
      assert.deepEqual(read, {
        minApprovals: 3,
        countOwnApprovals: false,
        orchestratorApproves: false,
      });
      // PostgreSQL does not store text that is not JSON.
      const cut = driver === 'sqlite' ? ['{"minApprovals":3'] : [];
      for (const broken of [...cut, '{"minApprovals":9}', '[]']) {
        await store(broken);
        // Each write empties the cache; this one went around it.
        await assert.rejects(
          t.services.settings.update('landing', {}, { replace: true }),
          { message: 'Cannot determine the landing approval rule' },
          broken
        );
      }
    });

    it('refuses a number that cannot be reached, or that an older member would ignore', async () => {
      await using t = await createTestServices({ driver });
      await addOwner(t, 'ada');
      await passkey(t, 'ada');
      await assert.rejects(set(t, { minApprovals: 2 }), {
        code: 'E_INVALID',
        message: /^Only 1 person can approve landings/,
      });
      await addOwner(t, 'bea');
      await passkey(t, 'bea');
      await t.services.nodes.register({
        id: 'old',
        name: 'old',
        role: 'standalone',
        version: '0.0.1',
      });
      await assert.rejects(set(t, { minApprovals: 2 }), {
        code: 'E_INVALID',
        message: /^old runs Vespiary 0\.0\.1/,
      });
      // Numbered before the numbering started again.
      await t.services.nodes.register({
        id: 'old',
        name: 'old',
        role: 'standalone',
        version: '0.3.0-rc.12',
      });
      await assert.rejects(set(t, { minApprovals: 2 }), {
        code: 'E_INVALID',
        message: /^old runs Vespiary 0\.3\.0-rc\.12/,
      });
      await t.services.nodes.register({
        id: 'old',
        name: 'old',
        role: 'standalone',
        version: '0.3.0-rc.13',
      });
      await set(t, { minApprovals: 2 });
    });

    it('lets only a confirmed write loosen it, on the settings and on a project', async () => {
      await using t = await createTestServices({ driver });
      const { settings, projects } = t.services;
      const forbidden = { code: 'E_FORBIDDEN' };
      const strict = { countOwnApprovals: false };
      await settings.update('landing', strict);
      await assert.rejects(
        settings.update('landing', { countOwnApprovals: true }),
        forbidden
      );
      const source = {
        name: 'demo',
        sourceKind: /** @type {const} */ ('path'),
        source: '/srv/demo',
      };
      await assert.rejects(
        projects.create({
          ...source,
          providerOverrides: { rules: { countOwnApprovals: true } },
        }),
        forbidden
      );
      const project = await projects.create(source);
      /**
       * @param {object|undefined} rules - The project's own
       * @returns {Promise<Project>} The updated project.
       */
      const write = rules =>
        projects.update(project.id, {
          providerOverrides: /** @type {any} */ (rules ? { rules } : {}),
        });
      await assert.rejects(write({ countOwnApprovals: true }), forbidden);
      // Its own value would outlive a stricter default.
      await assert.rejects(write({ minApprovals: 1 }), forbidden);
      await assert.rejects(write({ minApprovals: 5 }), { code: 'E_INVALID' });
      await write({ countOwnApprovals: false });
      // Like the default today, and it would stay when that gets looser.
      await assert.rejects(write(undefined), forbidden);
      // Stricter than the default today, and it would stay when that goes up.
      for (const id of ['ada', 'bea']) {
        await addOwner(t, id);
        await passkey(t, id);
      }
      await assert.rejects(write({ minApprovals: 2 }), forbidden);
      /** @type {string[]} */
      const asked = [];
      await projects.update(
        project.id,
        { providerOverrides: { rules: { countOwnApprovals: true } } },
        {
          confirmLoosening: async ({ sentence }) => {
            asked.push(sentence);
          },
        }
      );
      assert.deepEqual(asked, [
        'Set the landing approval rule of the project demo: 1 approval needed, approvals of people who had a part count',
      ]);
      await write({ countOwnApprovals: false });
      await set(t, { countOwnApprovals: true });
      // Dropping a stricter value of its own loosens it too.
      await assert.rejects(write(undefined), forbidden);
    });
  });
}
