import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mayDismissApprovals } from '#api/routes/approval-batch.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import {
  addOwner,
  addPasskey,
  createUpgradedServices,
} from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import { assertMayDismissLanding } from '../landing-decision.mjs';
import { readLane, saveLane } from '../state.mjs';
import {
  ADA,
  ASKS,
  passes,
  entry,
  main,
  approve,
  moveTarget,
  openRequests,
  choose,
  LAND,
  PARK,
  longWait,
} from './landing-rights-lab.mjs';
import { completeQueuedJob } from './queue-fixture.mjs';

for (const driver of DRIVERS) {
  describe(`A long wait behind a standing approval (${driver})`, () => {
    it('takes a yes on that request only with the right to approve', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await longWait(t);
      await addOwner(t, 'eve');
      const member = await t.services.people.create({
        name: 'Ben',
        roles: ['member'],
      });
      await assert.rejects(choose(repo, member.id, LAND), {
        code: 'E_FORBIDDEN',
      });
      // The answer counted when it was given, and no longer when it is read.
      await choose(repo, 'eve', LAND);
      await t.services.people.update('eve', { roles: ['member'] });
      const before = await main(repo);
      await passes(repo);
      const after = await main(repo);
      assert.equal(after, before);
      const stopped = await entry(repo);
      assert.equal(stopped.approved, undefined);
      const again = await openRequests(repo);
      assert.equal(again.length, 1);
    });

    it('adds the standing approval to that of one person when two are needed', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await longWait(t);
      for (const personId of ['operator', 'ada']) {
        await t.services.webSessions.addCredential({
          id: `key-${personId}`,
          userLabel: 'Desk',
          personId,
          publicKey: Buffer.from('key'),
        });
      }
      await t.services.settings.update('landing', { minApprovals: 2 });
      const grant = { action: 'grant', id: repo.p.id, passkey: 'key-ada' };
      await control(repo.ctx, /** @type {any} */ (grant), ADA, true);
      // The work was reviewed within the window.
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      assert.ok(next.grant);
      next.grant.since = 0;
      await saveLane(repo.ctx, lane, next);
      const before = await main(repo);
      await passes(repo);
      repo.checks.pass = true;
      await passes(repo);
      const alone = await main(repo);
      assert.equal(alone, before, 'the grant is one approval');
      await choose(repo, 'operator', LAND);
      await passes(repo);
      const done = await entry(repo);
      assert.equal(done.state, 'landed', done.reason);
    });

    it('reads the reviews again when an approval of the grant’s giver ends right before the push', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await longWait(t);
      const passkey = await addPasskey(t.services, 'ada');
      const { id, head, candidate, base: expected } = await entry(repo);
      const yes = /** @type {const} */ ({ action: 'approve', id });
      await control(
        repo.ctx,
        { ...yes, expected, candidate, passkey },
        ADA,
        true
      );
      const before = await main(repo);
      const finish = completeQueuedJob(repo.queue, repo.source);
      const input = { project: repo.p.id, title: 'Work', prompt: 'Work' };
      const actor = { by: ADA };
      const other = await repo.queue.enqueue(input, actor);
      await finish('Done', { commit: head, pushed: true });
      repo.hooks.authorize = async () => {
        repo.hooks.authorize = undefined;
        await t.services.webSessions.removeCredential(passkey);
        await repo.queue.enqueue(
          { ...input, kind: 'review', parentId: other.id },
          actor
        );
        await finish('CHANGES REQUESTED\nBLOCKER: Broken save', {
          baseCommit: head,
        });
      };
      repo.checks.pass = true;
      await passes(repo);
      assert.equal(repo.hooks.authorize, undefined);
      const after = await main(repo);
      assert.equal(after, before);
      const stopped = await entry(repo);
      assert.equal(stopped.state, 'needs decision');
    });

    it('lets no author say yes to their own work on that request', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await longWait(t);
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      next.entries[0].people = [ADA];
      await saveLane(repo.ctx, lane, next);
      // Another owner who can approve, so the work is not Ada's to approve.
      await t.services.webSessions.addCredential({
        id: 'key-operator',
        userLabel: 'Desk',
        personId: 'operator',
        publicKey: Buffer.from('key'),
      });
      await assert.rejects(choose(repo, 'ada', LAND), {
        code: 'E_FORBIDDEN',
      });
      await choose(repo, 'operator', LAND);
      await passes(repo);
      const done = await entry(repo);
      assert.equal(done.state, 'landed');
      assert.equal(done.approved, 'person:operator');
    });

    it('does not put a yes on a candidate that was built afterwards', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await longWait(t);
      const first = await entry(repo);
      await choose(repo, 'operator', LAND);
      await moveTarget(repo);
      const rebuilt = await entry(repo);
      assert.match(String(rebuilt.candidate), /^[a-f0-9]{40}$/);
      assert.notEqual(rebuilt.candidate, first.candidate);
      assert.equal(rebuilt.approved, undefined);
      assert.equal(rebuilt.state, 'needs decision');
    });

    for (const approvalMode of ['standing', 'automatic']) {
      describe(`Refused decisions for ${approvalMode}`, () => {
        it('only lands unrelated work on a grant once a person said no', async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await longWait(t, ['one', 'two'], { approvalMode });
          const first = await entry(repo);
          await choose(repo, 'operator', PARK);
          const before = await main(repo);
          repo.checks.pass = true;
          await passes(repo);
          const parked = await entry(repo);
          assert.equal(parked.state, 'needs decision');
          assert.match(String(parked.reason), ASKS);
          // The other job lands, and the one turned down waits as it was.
          const behind = await entry(repo, 'two');
          assert.equal(behind.state, 'landed', behind.reason);
          const after = await main(repo);
          assert.notEqual(after, before);
          const files = await repo.run('diff', '--name-only', before, 'main');
          assert.equal(files, 'two');
          await moveTarget(repo);
          const still = await entry(repo);
          assert.equal(still.candidate, first.candidate);
          assert.equal(still.state, 'needs decision');
          const held = await repo.run('log', '--format=%s', '-1', 'main');
          assert.equal(held, 'moved');
          const none = await openRequests(repo);
          assert.equal(none.length, 0);
          await assert.rejects(approve(repo, ADA), {
            message: /turned this down/,
          });
          const { id } = await entry(repo);
          const withdraw = /** @type {const} */ ('withdraw-rejection');
          await control(repo.ctx, { action: withdraw, id }, ADA, true);
          await approve(repo, ADA);
          await passes(repo);
          const done = await entry(repo);
          assert.equal(done.state, 'landed');
        });

        it('lands nothing on a grant once the request is dismissed', async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await longWait(t, ['one'], { approvalMode });
          const { decisionRef } = await entry(repo);
          await t.services.approvals.dismiss(String(decisionRef), {
            by: 'passkey:Laptop',
            via: 'web',
            principal: 'operator',
            roles: ['owner'],
          });
          const before = await main(repo);
          repo.checks.pass = true;
          await passes(repo, 3);
          const parked = await entry(repo);
          assert.equal(parked.state, 'needs decision');
          assert.equal(parked.decisionRef, decisionRef);
          assert.match(String(parked.reason), ASKS);
          const after = await main(repo);
          assert.equal(after, before);
          const asked = await openRequests(repo);
          assert.equal(asked.length, 0);
        });
      });
    }

    it('refuses to dismiss a request about your own work while another person has to approve it', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await longWait(t);
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      Object.assign(next.entries[0], {
        author: ADA,
        requester: ADA,
        people: [ADA],
      });
      await saveLane(repo.ctx, lane, next);
      await addOwner(t, 'grace');
      await t.services.webSessions.addCredential({
        id: 'grace-key',
        userLabel: 'Phone',
        personId: 'grace',
        publicKey: Buffer.from('key'),
      });
      await passes(repo);
      const [request] = await openRequests(repo);
      await assert.rejects(assertMayDismissLanding(repo.ctx, request, ADA), {
        code: 'E_FORBIDDEN',
      });
      await assertMayDismissLanding(repo.ctx, request, 'person:grace');
      /** @param {string} personId - An owner, signed in
       * @returns {Promise<boolean>} Whether they are offered Dismiss */
      const offered = async personId => {
        const scopes = await t.services.approvals.scopesOf([request]);
        const ids = await mayDismissApprovals(
          repo.ctx,
          {
            role: 'admin',
            actor: 'passkey:Phone',
            via: 'web',
            principal: personId,
            personId,
            personRoles: ['owner'],
          },
          [request],
          scopes
        );
        return ids.has(request.id);
      };
      const own = await offered('ada');
      assert.equal(own, false);
      const other = await offered('grace');
      assert.equal(other, true);
    });

    it('does not land a newer round of work a person said no to', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await longWait(t);
      const { id, head } = await entry(repo);
      await choose(repo, 'operator', PARK);
      await repo.work('switch', '-q', 'one');
      await repo.commit('more', { more: 'more\n' });
      const next = await repo.submit(head, id);
      await repo.review(next);
      repo.checks.pass = true;
      const before = await main(repo);
      await passes(repo, 4);
      t.clock.advance(MINUTE_MS);
      await passes(repo);
      const lane = await readLane(repo.ctx, repo.p);
      const newer = lane.entries.find(e => e.id === next.id);
      assert.equal(newer?.state, 'needs decision');
      assert.match(String(newer?.reason), /answered without approving it/);
      const after = await main(repo);
      assert.equal(after, before);
    });

    it('does not land a yes once the reviewed branch moved', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await longWait(t);
      const { id } = await entry(repo);
      await choose(repo, 'operator', LAND);
      await repo.work('switch', '-q', 'one');
      await repo.commit('unreviewed', { sneaked: 'sneaked\n' });
      await repo.work(
        'push',
        '-qf',
        'origin',
        `HEAD:refs/heads/vespiary/${id}`
      );
      const before = await main(repo);
      await passes(repo);
      const after = await main(repo);
      assert.equal(after, before);
    });

    it('heeds a no that arrives while the checks turn green', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await longWait(t);
      let answered = false;
      repo.hooks.required = async () => {
        if (!answered) {
          answered = true;
          await choose(repo, 'operator', PARK);
        }
        return true;
      };
      const before = await main(repo);
      await passes(repo);
      const after = await main(repo);
      assert.equal(after, before);
      const parked = await entry(repo);
      assert.equal(parked.state, 'needs decision');
    });
  });
}
