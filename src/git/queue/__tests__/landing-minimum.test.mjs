import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { landingView } from '#api/routes/landing-view.mjs';
import { VERSION } from '#core/version.mjs';
import * as migration from '#store/migrations/084_landing_rules.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { turnedDownBy } from '../approvals.mjs';
import { control } from '../control.mjs';
import { addApproval, approvalsOf } from '../entry-approvals.mjs';
import { notePasskey } from '../landing-decision.mjs';
import { processProject } from '../processor.mjs';
import { readLane, saveLane } from '../state.mjs';
import { entriesOf, lab, submitAll } from './queue-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry } from '../merge.mjs' */
/** @import { Approval, Job, Project } from '../../../services/models.d.ts' */
/** @import { RunResult } from '../../../store/types.d.ts' */
/** @import { ModuleContext } from '../../../types.d.ts' */
/** @import { QueueHooks } from './types.d.ts' */
/** @import { JobsService, QueueService, WebAuthnCredential } from '../../../services/types.d.ts' */
/** @import { SettingsEntry } from '../../../services/settings-types.d.ts' */

const ADA = 'person:ada';
const BEA = 'person:bea';

/** @param {TestServices} t - Services
 * @param {string} id - Owner
 * @param {string} [key] - Passkey
 * @returns {Promise<WebAuthnCredential>} The stored passkey.
 */
const passkey = (t, id, key = `key-${id}`) =>
  t.services.webSessions.addCredential({
    id: key,
    userLabel: 'Laptop',
    personId: id,
    publicKey: Buffer.from('key'),
  });

/** Change the rule as the dashboard does once an owner confirmed.
 * @param {TestServices} t - Services
 * @param {object} rules - New values
 * @returns {Promise<SettingsEntry>} The saved setting.
 */
const set = (t, rules) =>
  t.services.settings.update('landing', rules, {
    confirmLoosening: async () => {},
  });

/** Tested work that two owners with a passkey can approve.
 * @param {TestServices} t - Services
 * @param {object} [options] - The rule, queue settings and entries
 * @param {object} [options.rules] - Landing approval rule
 * @param {object} [options.policy] - Queue settings
 * @param {string[]} [options.names] - One entry each
 * @param {(grant:()=>Promise<unknown>)=>Promise<unknown>} [options.first] - What happens before the work is reviewed
 * @returns {Promise<{ t: TestServices; p: Project; ctx: ModuleContext; run: (...args: string[]) => Promise<string>; work: (...args: string[]) => Promise<string>; commit: (name: string, files: Record<string, string>) => Promise<string>; submit: (baseCommit: string, parentId?: string) => Promise<{ id: string; head: string; }>; review: ({ id, head }: { id: string; head: string; }, verdict?: string) => Promise<void>; publish: (name: string) => Promise<string>; drain: (id: string, replies?: { answers?: string[][]; verdict?: string; authorize?: () => Promise<void>; }) => Promise<{ entry: Entry; reviews: number; }>; serve: (reply?: (job: Job) => Promise<string | undefined>, hold?: (job: Job) => boolean) => Promise<void>; release: () => Promise<void>; hooks: QueueHooks; queue: QueueService; source: string; root: string; history: () => Promise<string>; jobs: JobsService; ids: Record<string, string>; passes: (count?: number) => Promise<void>; entry: (name?: string) => Promise<Entry>; approve: (actor: string, name?: string, key?: string) => Promise<void>; grant: () => Promise<void | { tip: string; outcome: string; explanation: string; }>; held: () => Promise<void>; }>} The services, project, queue context and runner.
 */
const tested = async (
  t,
  { rules = { minApprovals: 2 }, policy = {}, names = ['one'], first } = {}
) => {
  const repo = await lab(t, { approvalMode: 'per-entry', ...policy });
  // The lab gives a standing approval of its own.
  await control(repo.ctx, { action: 'revoke', id: repo.p.id }, ADA, true);
  for (const id of ['ada', 'bea']) {
    await addOwner(t, id);
    await passkey(t, id);
  }
  await set(t, rules);
  const grant = () =>
    control(
      repo.ctx,
      { action: 'grant', id: repo.p.id, passkey: 'key-ada' },
      ADA,
      true
    );
  await first?.(grant);
  const ids = await submitAll(repo, names);

  /** @param {number} [count] - Leader passes and their workers */
  const passes = async (count = 8) => {
    for (let i = 0; i < count; i++) {
      await processProject(repo.ctx, repo.p);
      await repo.serve();
    }
  };
  /** @param {string} [name] - Which entry
   * @returns {Promise<Entry>} It */
  const entry = async (name = 'one') => {
    const entries = await entriesOf(repo);
    return /** @type {Entry} */ (entries.get(ids[name]));
  };
  /** @param {string} actor - Who presses the button
   * @param {string} [name] - Which entry
   * @param {string} [key] - With which passkey */
  const approve = async (actor, name = 'one', key = undefined) => {
    const { id, base: expected, candidate } = await entry(name);
    const input = /** @type {const} */ ({ action: 'approve', id });
    await control(
      repo.ctx,
      {
        ...input,
        expected,
        candidate,
        passkey: key ?? `key-${actor.slice(7)}`,
      },
      actor,
      true
    );
  };
  const main = () => repo.run('rev-parse', 'main');
  const base = await main();
  /** Nothing has landed. */
  const held = async () => {
    const tip = await main();
    assert.equal(tip, base, 'nothing landed');
  };
  await passes();

  return { ...repo, ids, passes, entry, approve, grant, held };
};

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

/** Answer the open request with Keep parked.
 * @param {TestServices} t - Services
 * @param {Awaited<ReturnType<typeof tested>>} repo - Its work
 * @param {string} by - Who
 * @param {string} [name] - Which entry */
const park = async (t, repo, by, name = 'one') => {
  const { decisionRef } = await repo.entry(name);
  await t.services.approvals.decide(String(decisionRef), {
    approve: true,
    option: 'Keep parked',
    by,
    via: 'web',
    roles: ['owner'],
  });
  t.clock.advance(1);
};

/** Queue another round of the work as `two`.
 * @param {Awaited<ReturnType<typeof tested>>} repo - Its work
 * @param {string} parent - The round before */
const nextRound = async (repo, parent) => {
  await repo.work('switch', '-qC', 'two', 'one');
  await repo.commit('round two', { two: '2\n' });
  const reviewedFrom = await repo.run('rev-parse', 'main~1');
  const next = await repo.submit(reviewedFrom, parent);
  await repo.review(next);
  repo.ids.two = next.id;
};

/** @param {Awaited<ReturnType<typeof tested>>} repo - Its work
 * @param {string} name - Entry whose rejection an owner withdraws
 * @param {string} [actor] - Who
 * @returns {Promise<void | { tip: string; outcome: string; explanation: string; }>} The outcome of the command.
 */
const withdrawOn = (repo, name, actor = ADA) =>
  control(
    repo.ctx,
    { action: 'withdraw-rejection', id: repo.ids[name] },
    actor,
    true
  );

/** Make two open entries rounds of the same work, which the queue itself does
 * not leave behind.
 * @param {Awaited<ReturnType<typeof tested>>} repo - Its work */
const sameSeries = async repo => {
  const lane = await readLane(repo.ctx, repo.p);
  const next = structuredClone(lane);
  const [one, two] = next.entries;
  two.series = one.series;
  await saveLane(repo.ctx, lane, next);
};

/** A request as a job may file one, with whatever detail it likes.
 * @param {TestServices} t - Services
 * @param {string} jobId - Its job
 * @returns {Promise<Approval>} The filed request.
 */
const ask = (t, jobId) =>
  t.services.approvals.create({
    kind: 'merge',
    summary: 'Something else',
    requestedBy: 'agent',
    jobId,
    detail: { landing: { base: 'main' }, options: 5 },
    timeoutSec: 5,
  });

/** @param {TestServices} t - Services
 * @param {string} id - Request
 * @param {boolean} approve - The answer
 * @param {string} by - Who
 * @returns {Promise<Approval & { selfDecision: boolean; }>} The answered request.
 */
const answer = (t, id, approve, by) =>
  t.services.approvals.decide(id, {
    approve,
    by,
    via: 'web',
    roles: ['owner'],
    personId: by.slice(7),
  });

for (const driver of DRIVERS) {
  describe(`The landing approval rule (${driver})`, () => {
    it('is the strict one unless the installation was empty', async () => {
      await using t = await createTestServices({ driver });
      const fresh = await t.services.settings.get('landing');
      assert.deepEqual(fresh, { minApprovals: 1, countOwnApprovals: true });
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

    it('lets a rejection hold work against every approval until it is withdrawn', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      const { decisionRef, id } = await repo.entry();
      await t.services.approvals.decide(String(decisionRef), {
        approve: true,
        option: 'Keep parked',
        by: BEA,
        via: 'web',
        roles: ['owner'],
      });
      await assert.rejects(repo.approve(ADA), {
        message: 'bea turned this down. Withdraw that before you approve.',
      });
      const withdraw = /** @type {const} */ ({
        action: 'withdraw-rejection',
        id,
      });
      await assert.rejects(control(repo.ctx, withdraw, 'token:agent', true), {
        code: 'E_FORBIDDEN',
      });
      await assert.rejects(control(repo.ctx, withdraw, ADA, false), {
        code: 'E_FORBIDDEN',
      });
      // An approval that was there before the rejection counts for nothing.
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      addApproval(next.entries[0], { by: ADA, at: 1 });
      await saveLane(repo.ctx, lane, next);
      await repo.passes();
      await repo.held();
      await control(repo.ctx, withdraw, ADA, true);
      await repo.passes();
      const done = await repo.entry();
      assert.equal(done.state, 'landed', done.reason);
    });

    it('keeps a rejection for the next round when the rejected one was removed', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      const { id } = await repo.entry();
      await park(t, repo, BEA);
      const removal = /** @type {const} */ ({ action: 'remove', id });
      await control(repo.ctx, removal, 'token:agent', false);
      await nextRound(repo, id);
      await repo.passes();
      await assert.rejects(repo.approve(ADA, 'two'), {
        message: 'bea turned this down. Withdraw that before you approve.',
      });
      await repo.passes();
      await repo.held();
    });

    it('keeps a rejected entry past the history, so no standing approval lands the next round', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, {
        rules: { minApprovals: 1 },
        policy: { approvalMode: 'standing', historyDays: 1, staleDays: 1 },
      });
      const { id } = await repo.entry();
      await park(t, repo, BEA);
      const removal = /** @type {const} */ ({ action: 'remove', id });
      await control(repo.ctx, removal, 'token:agent', false);
      t.clock.advance(2 * 86_400_000);
      await repo.passes();
      await repo.grant();
      t.clock.advance(1);
      await nextRound(repo, id);
      await repo.passes();
      await repo.held();
    });

    it('does not bring a withdrawn rejection back with the next round', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      const { id } = await repo.entry();
      await park(t, repo, BEA);
      const withdraw = /** @type {const} */ ({
        action: 'withdraw-rejection',
        id,
      });
      await control(repo.ctx, withdraw, ADA, true);
      t.clock.advance(1);
      await nextRound(repo, id);
      await repo.passes();
      await repo.approve(ADA, 'two');
      await repo.passes();
      const done = await repo.entry('two');
      assert.equal(done.state, 'landed', done.reason);
    });

    it('takes no withdrawal on a replaced round, so what was approved before a later no stays void', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t);
      await nextRound(repo, repo.ids.one);
      await repo.passes();
      await repo.approve(BEA, 'two');
      await repo.passes();
      t.clock.advance(1);
      await park(t, repo, BEA, 'two');
      await assert.rejects(withdrawOn(repo, 'one'), { code: 'E_CONFLICT' });
      await assert.rejects(repo.approve(ADA, 'two'), /bea turned this down/);
      await withdrawOn(repo, 'two');
      t.clock.advance(1);
      await repo.approve(ADA, 'two');
      await repo.passes();
      await repo.held();
      const entry = await repo.entry('two');
      assert.deepEqual(
        approvalsOf(entry).map(({ by }) => by),
        [ADA]
      );
    });

    it('takes no withdrawal on a replaced round, so a later no still ends the standing approval', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, {
        rules: { minApprovals: 1 },
        policy: { approvalMode: 'standing' },
      });
      await park(t, repo, ADA);
      const input = /** @type {const} */ ({ action: 'grant', id: repo.p.id });
      await control(repo.ctx, { ...input, passkey: 'key-bea' }, BEA, true);
      t.clock.advance(1);
      await nextRound(repo, repo.ids.one);
      await repo.passes();
      await park(t, repo, BEA, 'two');
      await assert.rejects(withdrawOn(repo, 'one'), { code: 'E_CONFLICT' });
      await withdrawOn(repo, 'two');
      const { grant } = await readLane(repo.ctx, repo.p);
      assert.equal(grant, undefined);
      await repo.passes();
      await repo.held();
    });

    it('takes no withdrawal of another rejection from the author while somebody else can approve', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, {
        rules: { minApprovals: 1, countOwnApprovals: false },
        policy: { approvalMode: 'standing' },
      });
      await addOwner(t, 'cy');
      await passkey(t, 'cy');
      await park(t, repo, BEA);
      await repo.grant();
      t.clock.advance(1);
      await nextRound(repo, repo.ids.one);
      await repo.passes(2);
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      for (const e of next.entries) {
        e.people = ['person:cy'];
      }
      await saveLane(repo.ctx, lane, next);
      await repo.passes(3);
      await assert.rejects(withdrawOn(repo, 'two', 'person:cy'), {
        code: 'E_FORBIDDEN',
        message:
          'bea turned this down. This continues work you queued or wrote, so another person has to approve it.',
      });
      await repo.passes();
      await repo.held();
      await withdrawOn(repo, 'two');
    });

    for (const how of /** @type {const} */ ([
      'nobody else can approve',
      'own approvals count',
    ])) {
      it(`lets the author withdraw another rejection when ${how}`, async () => {
        await using t = await createTestServices({ driver });
        const countOwnApprovals = how === 'own approvals count';
        const repo = await tested(t, {
          rules: { minApprovals: 1, countOwnApprovals },
        });
        const lane = await readLane(repo.ctx, repo.p);
        const next = structuredClone(lane);
        next.entries[0].people = [ADA];
        await saveLane(repo.ctx, lane, next);
        await park(t, repo, BEA);
        if (!countOwnApprovals) {
          await t.services.people.update('bea', { roles: ['member'] });
          // For a day Bea still counts as somebody who could.
          await assert.rejects(withdrawOn(repo, 'one'), {
            code: 'E_FORBIDDEN',
          });
          t.clock.advance(25 * 3_600_000);
        }
        await withdrawOn(repo, 'one');
        await repo.approve(ADA);
        await repo.passes();
        const done = await repo.entry();
        assert.equal(done.state, 'landed', done.reason);
      });
    }

    it('takes back nothing said about a newer round on an older one', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, {
        rules: { minApprovals: 1 },
        names: ['one', 'two'],
      });
      await sameSeries(repo);
      const request = await ask(t, repo.ids.two);
      await answer(t, request.id, false, BEA);
      t.clock.advance(1);
      const vetoes = async () => {
        const lane = await readLane(repo.ctx, repo.p);
        const two = await repo.entry('two');
        const turned = await turnedDownBy(repo.ctx, lane, two);
        return turned.vetoes;
      };
      await withdrawOn(repo, 'one');
      const withdrawn = await vetoes();
      assert.deepEqual(withdrawn, [BEA]);
      // Nor does their own approval of the older one.
      await repo.approve(BEA);
      const approved = await vetoes();
      assert.deepEqual(approved, [BEA]);
    });

    it('drops what those it takes back had approved on every open round', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { names: ['one', 'two'] });
      await sameSeries(repo);
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      addApproval(next.entries[1], { by: BEA, at: 1 });
      await saveLane(repo.ctx, lane, next);
      await park(t, repo, BEA);
      await withdrawOn(repo, 'one');
      const entry = await repo.entry('two');
      assert.deepEqual(approvalsOf(entry), []);
    });

    it('does not count again what somebody approved before they said no', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t);
      const { id } = await repo.entry();
      await repo.approve(ADA);
      await repo.passes();
      t.clock.advance(1);
      await park(t, repo, ADA);
      const withdraw = /** @type {const} */ ({
        action: 'withdraw-rejection',
        id,
      });
      await control(repo.ctx, withdraw, BEA, true);
      t.clock.advance(1);
      await repo.approve(BEA);
      await repo.passes();
      await repo.held();
      const entry = await repo.entry();
      assert.deepEqual(
        approvalsOf(entry).map(({ by }) => by),
        [BEA]
      );
    });

    it('ends the standing approval of whoever said no, when another takes it back', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, {
        policy: { approvalMode: 'standing' },
        first: grant => grant(),
      });
      const { id } = await repo.entry();
      await park(t, repo, ADA);
      const withdraw = /** @type {const} */ ({
        action: 'withdraw-rejection',
        id,
      });
      await control(repo.ctx, withdraw, BEA, true);
      t.clock.advance(1);
      await repo.approve(BEA);
      await repo.passes();
      await repo.held();
      const { grant } = await readLane(repo.ctx, repo.p);
      assert.equal(grant, undefined);
    });

    it('takes no veto from a request a job filed, whatever it says', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      const { id } = await repo.entry();
      const dropped = await ask(t, id);
      await t.services.approvals.cancel(dropped.id, { by: 'agent' });
      await ask(t, id);
      t.clock.advance(10_000);
      await t.services.approvals.expireDue();
      const other = await ask(t, id);
      await answer(t, other.id, true, BEA);
      await repo.approve(ADA);
      await repo.passes();
      const done = await repo.entry();
      assert.equal(done.state, 'landed', done.reason);
    });

    it('stops a standing approval for any answered request, and vetoes a denied one', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, {
        policy: { approvalMode: 'standing' },
        first: grant => grant(),
      });
      const { id } = await repo.entry();
      const other = await ask(t, id);
      await answer(t, other.id, true, ADA);
      await repo.approve(BEA);
      await repo.passes();
      await repo.held();
      t.clock.advance(1);
      const refused = await ask(t, id);
      await answer(t, refused.id, false, BEA);
      await assert.rejects(repo.approve(ADA), {
        message: 'bea turned this down. Withdraw that before you approve.',
      });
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

    it('keeps a rejection however many answers came after it', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      const { decisionRef, id } = await repo.entry();
      await t.services.approvals.decide(String(decisionRef), {
        approve: true,
        option: 'Keep parked',
        by: BEA,
        via: 'web',
        roles: ['owner'],
      });
      for (let i = 0; i < 201; i++) {
        t.clock.advance(1);
        const later = await t.services.approvals.create(
          {
            kind: 'land',
            summary: 'Later',
            requestedBy: 'agent',
            detail: { queue: 'demo' },
            jobId: id,
          },
          { system: true }
        );
        await t.services.approvals.cancel(later.id, { by: 'merge-queue' });
      }
      await assert.rejects(repo.approve(ADA), {
        message: 'bea turned this down. Withdraw that before you approve.',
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
      assert.deepEqual(read, { minApprovals: 3, countOwnApprovals: false });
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

    it('takes back a rejection when the same person approves', async () => {
      await using t = await createTestServices({ driver });
      const repo = await tested(t, { rules: { minApprovals: 1 } });
      const { decisionRef } = await repo.entry();
      await t.services.approvals.decide(String(decisionRef), {
        approve: true,
        option: 'Keep parked',
        by: BEA,
        via: 'web',
        roles: ['owner'],
      });
      repo.t.clock.advance(1);
      await repo.approve(BEA);
      await repo.passes();
      const done = await repo.entry();
      assert.equal(done.state, 'landed', done.reason);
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
        version: '0.3.0-rc.11',
      });
      await assert.rejects(set(t, { minApprovals: 2 }), {
        code: 'E_INVALID',
        message: /^old runs Vespiary 0\.3\.0-rc\.11/,
      });
      await t.services.nodes.register({
        id: 'old',
        name: 'old',
        role: 'standalone',
        version: VERSION,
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
