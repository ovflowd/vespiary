/** @import { WebAuthnCredential, QueueService, JobsService } from '#services/types.d.ts' */
/** @import { Entry as EntryType } from '../types.d.ts' */
/** @import { Project, Job } from '#services/models.d.ts' */
/** @import { QueueHooks } from './types.d.ts' */
/** @import { RunResult } from '#store/types.d.ts' */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { answerDecision } from '#api/routes/approval-batch.mjs';
import { viewLanding } from '#api/routes/approval-view.mjs';
import { landingView } from '#api/routes/landing-view.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { createProject, createUpgradedServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { landingRight, NEEDS_OWNER } from '../approvals.mjs';
import { control } from '../control.mjs';
import { landingDecision } from '../landing-decision.mjs';
import { lanes } from '../merge.mjs';
import { digest } from '../policy.mjs';
import { processProject } from '../processor.mjs';
import { readLane, saveLane } from '../state.mjs';
import { activateGrant, lab } from './queue-lab.mjs';

/** @import {Auth} from '#api/types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Entry} from '../merge.mjs' */

const LAND = 'Land tested commit';
const queuedIt = 'You queued this work, so another person has to approve it.';
const wroteIt = 'You wrote this work, so another person has to approve it.';

/** @param {TestServices} t - Services
 * @param {string} name - Person
 * @param {{roles?:any[],passkey?:boolean,permissions?:any}} [options] - What they have
 * @returns {Promise<string>} Their id */
const person = async (
  t,
  name,
  { roles = ['owner'], passkey = true, permissions = null } = {}
) => {
  const { id } = await t.services.people.create({ name, roles, permissions });
  if (passkey) {
    await addPasskey(t, id);
  }
  return id;
};

/** @param {TestServices} t - Services
 * @param {string} personId - Whose passkey
 * @returns {Promise<WebAuthnCredential>}
 */
const addPasskey = (t, personId) =>
  t.services.webSessions.addCredential({
    id: `key-${personId}`,
    userLabel: 'Laptop',
    personId,
    publicKey: Buffer.from('key'),
  });

/** @param {TestServices} t - Services
 * @param {string} id - Signed-in owner
 * @returns {Auth} Their fresh passkey session */
const session = (t, id) => ({
  role: 'admin',
  actor: 'passkey:Laptop',
  via: 'web',
  authenticatedAt: t.clock.now(),
  confirmedUntil: t.clock.now() + 600000,
  credentialId: `key-${id}`,
  confirmedWith: `key-${id}`,
  personId: id,
  personRoles: ['owner'],
  personPermissions: null,
});

/** @param {TestServices} t - Services
 * @param {{author:string,requester:string}} people - Who made the work
 * @returns {Promise<{ctx:ModuleContext,project:any,lane:any,entry:Entry,approval:()=>Promise<any>}>} A tested entry that waits for its decision */
const asking = async (t, people) => {
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
  const { projects, queue, approvals } = t.services;
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.test/owner/demo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });
  const job = await queue.enqueue(
    { project: project.id, title: 'Reviewed work', prompt: 'Implement it.' },
    { by: people.author }
  );
  const before = await readLane(ctx, project);
  /** @type {Entry} */
  const entry = {
    id: job.id,
    head: 'a'.repeat(40),
    candidate: 'b'.repeat(40),
    checkedHead: 'b'.repeat(40),
    checkedBase: 'c'.repeat(40),
    base: 'c'.repeat(40),
    reviewedAt: t.clock.now(),
    review: 'review',
    priority: 0,
    depends: [],
    state: 'needs decision',
    ...people,
  };
  const lane = { ...before, entries: [entry] };
  await landingDecision(ctx, lane, entry);
  await saveLane(ctx, before, lane);
  return {
    ctx,
    project,
    lane,
    entry,
    approval: () => approvals.get(String(entry.decisionRef)),
  };
};

for (const driver of DRIVERS) {
  describe(`Approving one's own work (${driver})`, () => {
    it('needs another person who holds the right and a passkey', async () => {
      await using t = await createUpgradedServices({ driver });
      const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
      const lane = { project: 'p_demo', name: 'demo', entries: [] };
      await createProject(t.services, 'other');
      const me = await person(t, 'Ada');
      const own = { id: 'j_1', author: `person:${me}` };
      const queued = { id: 'j_1', requester: `person:${me}` };
      /** @param {string} why - Who is or is not there
       * @param {boolean} alone - Whether nobody else counts
       * @param {string} [hint] - What the person can do about it */
      const expect = async (why, alone, hint = '') => {
        for (const [entry, text] of /** @type {const} */ ([
          [own, wroteIt],
          [queued, queuedIt],
        ])) {
          const right = await landingRight(ctx, lane, entry, `person:${me}`);
          assert.deepEqual(
            right,
            alone ? { own: true } : { own: true, denied: text + hint },
            why
          );
        }
      };
      await expect('nobody else', true);
      const other = await person(t, 'Ben', { passkey: false });
      await expect('an owner without a passkey', true);
      await person(t, 'Cleo', { roles: ['approver'] });
      await expect('an approver, who cannot authorize landings', true);
      await person(t, 'Dan', {
        roles: ['member'],
        permissions: { actions: ['ask', 'approve'], projects: ['other'] },
      });
      await expect('someone of another project', true);
      await addPasskey(t, other);
      await expect('a second owner with a passkey', false);
      await t.services.webSessions.removeCredential(`key-${me}`);
      await expect('no passkey of my own', false);
    });

    for (const [
      how,
      lose,
    ] of /** @type {[string,(t:TestServices,ben:string,ada:string)=>Promise<unknown>][]} */ ([
      [
        'demoted',
        (t, ben) => t.services.people.update(ben, { roles: ['member'] }),
      ],
      ['removed', (t, ben) => t.services.people.remove(ben)],
      [
        'without their passkey',
        (t, ben) => t.services.webSessions.removeCredential(`key-${ben}`),
      ],
      [
        'whose passkey went to someone else',
        (t, ben, ada) =>
          t.services.webSessions.updateCredential(`key-${ben}`, {
            personId: ada,
          }),
      ],
    ])) {
      it(`counts another approver who is ${how} for one more day`, async () => {
        await using t = await createUpgradedServices({ driver });
        const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
        const lane = { project: 'p_demo', name: 'demo', entries: [] };
        const ada = await person(t, 'Ada');
        const ben = await person(t, 'Ben');
        const entry = { id: 'j_1', author: `person:${ada}` };
        const ask = () => landingRight(ctx, lane, entry, `person:${ada}`);
        await lose(t, ben, ada);
        const first = await ask();
        assert.deepEqual(first, {
          own: true,
          denied: `${wroteIt} Ben could until recently, so you can approve it yourself in 24 hours.`,
        });
        t.clock.advance(DAY_MS - 1);
        const later = await ask();
        assert.match(String(later.denied), /yourself in 1 hour\.$/);
        t.clock.advance(1);
        const over = await ask();
        assert.deepEqual(over, { own: true });
      });
    }

    it('counts whoever may become an approver any moment', async () => {
      await using t = await createUpgradedServices({ driver });
      const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
      const lane = { project: 'p_demo', name: 'demo', entries: [] };
      const { webSessions } = t.services;
      const ada = await person(t, 'Ada');
      const entry = { id: 'j_1', author: `person:${ada}` };
      const ask = () => landingRight(ctx, lane, entry, `person:${ada}`);
      const member = await person(t, 'Mia', {
        roles: ['member'],
        passkey: false,
      });
      await webSessions.createInvite({ personId: member, label: 'Phone' });
      const invitedMember = await ask();
      assert.deepEqual(invitedMember, { own: true });
      const ben = await person(t, 'Ben', { passkey: false });
      const { idHash } = await webSessions.createInvite({
        personId: ben,
        label: 'Phone',
      });
      const invited = await ask();
      assert.equal(
        invited.denied,
        `${wroteIt} Ben has an open invite as an owner. Withdraw it to approve this yourself.`
      );
      await webSessions.revokeInvite(idHash);
      const alone = await ask();
      assert.deepEqual(alone, { own: true });
      await addPasskey(t, member);
      await t.store.run(
        'UPDATE webauthn_credentials SET person_id = NULL WHERE person_id = ?',
        [member]
      );
      const nobody = await ask();
      assert.match(String(nobody.denied), /A passkey belongs to nobody/);
    });

    it('refuses every caller that is not a person', async () => {
      await using t = await createUpgradedServices({ driver });
      const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
      const me = await person(t, 'Ada');
      const lane = { project: 'p_demo', name: 'demo', entries: [] };
      for (const actor of [
        'cli',
        'orchestrator',
        'token:orchestrator',
        'job:j_1',
        'chat:Ada',
        'passkey:Laptop',
        'merge-queue',
        me,
      ]) {
        for (const entry of [
          { id: 'j_1', author: actor, requester: actor },
          { id: 'j_1', author: 'token:agent', requester: 'merge-queue' },
        ]) {
          const right = await landingRight(ctx, lane, entry, actor);
          assert.deepEqual(right, { denied: NEEDS_OWNER }, actor);
        }
      }
    });

    for (const role of /** @type {const} */ (['author', 'requester'])) {
      it(`lets the only owner land work as its ${role} and says so in the audit log`, async () => {
        await using t = await createUpgradedServices({ driver });
        const me = await person(t, 'Ada');
        const actor = `person:${me}`;
        const { ctx, lane, entry, approval } = await asking(t, {
          author: 'token:agent',
          requester: 'merge-queue',
          [role]: actor,
        });
        const auth = session(t, me);
        const pending = await approval();
        const viewed = await viewLanding(ctx, auth, pending);
        assert.equal(viewed.landingDenied, undefined);
        const stale = { ...auth, confirmedUntil: t.clock.now() - 1 };
        const answer = { option: LAND };
        await assert.rejects(
          answerDecision(/** @type {any} */ (ctx), stale, pending, answer),
          { code: 'E_CONFIRM' }
        );
        await answerDecision(/** @type {any} */ (ctx), auth, pending, answer);
        await landingDecision(ctx, lane, entry);
        assert.equal(entry.approved, actor);
        const entries = await t.services.audit.list({
          action: 'decision.answer',
        });
        assert.equal(entries[0]?.actor, actor);
        assert.equal(entries[0]?.data.selfApproved, true);
      });
    }

    it('asks again when a second owner can approve after the answer', async () => {
      await using t = await createUpgradedServices({ driver });
      const me = await person(t, 'Ada');
      const { ctx, lane, entry, approval } = await asking(t, {
        author: `person:${me}`,
        requester: 'merge-queue',
      });
      const first = await approval();
      const api = /** @type {any} */ (ctx);
      await answerDecision(api, session(t, me), first, { option: LAND });
      const other = await person(t, 'Ben');
      await landingDecision(ctx, lane, entry);
      assert.equal(entry.approved, undefined);
      const second = await approval();
      assert.notEqual(second.ref, first.ref);
      assert.equal(second.state, 'pending');
      await landingDecision(ctx, lane, entry);
      assert.equal(entry.decisionRef, second.ref, 'one request at a time');

      const mine = await viewLanding(ctx, session(t, me), second);
      assert.equal(mine.landingDenied, wroteIt);
      t.clock.advance(1000);
      await assert.rejects(
        answerDecision(api, session(t, me), second, { option: LAND }),
        { code: 'E_FORBIDDEN', message: wroteIt }
      );
      const theirs = await viewLanding(ctx, session(t, other), second);
      assert.equal(theirs.landingDenied, undefined);
      await answerDecision(api, session(t, other), second, { option: LAND });
      await landingDecision(ctx, lane, entry);
      assert.equal(entry.approved, `person:${other}`);
      const entries = await t.services.audit.list({
        action: 'decision.answer',
      });
      assert.equal(entries[0]?.data.onlyApprover, undefined);
    });

    for (const role of /** @type {const} */ (['author', 'requester'])) {
      it(`keeps the request open for the others if the ${role} wants to park it`, async () => {
        await using t = await createUpgradedServices({ driver });
        const me = await person(t, 'Ada');
        const ben = await person(t, 'Ben');
        const { ctx, approval } = await asking(t, {
          author: 'token:agent',
          requester: 'merge-queue',
          [role]: `person:${me}`,
        });
        const api = /** @type {any} */ (ctx);
        const answer = { option: 'Keep parked' };
        const pending = await approval();
        const denied = role === 'author' ? wroteIt : queuedIt;
        const viewed = await viewLanding(ctx, session(t, me), pending);
        assert.equal(viewed.landingDenied, denied);
        await assert.rejects(
          answerDecision(api, session(t, me), pending, answer),
          { code: 'E_FORBIDDEN', message: denied }
        );
        await answerDecision(api, session(t, ben), pending, answer);
        const parked = await approval();
        assert.equal(parked.detail.choice, 'Keep parked');
      });

      it(`lets the only owner park their own work as its ${role}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const me = await person(t, 'Ada');
        const { ctx, approval } = await asking(t, {
          author: 'token:agent',
          requester: 'merge-queue',
          [role]: `person:${me}`,
        });
        const pending = await approval();
        await answerDecision(
          /** @type {any} */ (ctx),
          session(t, me),
          pending,
          {
            option: 'Keep parked',
          }
        );
        const [entry] = await t.services.audit.list({
          action: 'decision.answer',
        });
        assert.equal(entry.data.option, 'Keep parked');
        assert.equal(entry.data.selfApproved, undefined);
      });
    }

    it('never approves a landing request with its default answer', async () => {
      await using t = await createUpgradedServices({ driver });
      const me = await person(t, 'Ada');
      const { approval } = await asking(t, {
        author: 'token:agent',
        requester: 'merge-queue',
      });
      const pending = await approval();
      await assert.rejects(
        t.services.approvals.approveSelected(pending.id, 'batch', {
          roles: ['owner'],
          by: `person:${me}`,
          principal: me,
          via: 'web',
        }),
        /Choose Land tested commit/
      );
      const after = await approval();
      assert.equal(after.state, 'pending');
    });

    for (const [what, change] of /** @type {[string,(e:Entry)=>object][]} */ ([
      [
        'was approved in the queue',
        () => ({ approved: 'person:x', state: 'approved' }),
      ],
      [
        'has a new candidate',
        () => ({ state: 'checking', decisionRef: undefined }),
      ],
      ['was removed', () => ({ state: 'removed' })],
    ])) {
      it(`closes the request of work that ${what}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const { ctx, project, entry, approval } = await asking(t, {
          author: 'token:agent',
          requester: 'merge-queue',
        });
        const first = await approval();
        const old = await readLane(ctx, project);
        const next = structuredClone(old);
        Object.assign(next.entries[0], change(entry));
        await saveLane(ctx, old, next);
        const closed = await t.services.approvals.get(first.ref);
        assert.equal(closed.state, 'cancelled');
        assert.equal(closed.decidedBy, 'merge-queue');
      });
    }

    it('says so if a request outlived its work', async () => {
      await using t = await createUpgradedServices({ driver });
      const me = await person(t, 'Ada');
      const { ctx, project, approval } = await asking(t, {
        author: 'token:agent',
        requester: 'merge-queue',
      });
      const { key } = await readLane(ctx, project);
      await t.services.kv.delete('merge.queue', key);
      const pending = await approval();
      const viewed = await viewLanding(ctx, session(t, me), pending);
      assert.match(String(viewed.landingDenied), /changed or landed/);
    });

    it('names the protected file a waiting change touches', async () => {
      await using t = await createUpgradedServices({ driver });
      const me = await person(t, 'Ada');
      const { ctx, project, approval } = await asking(t, {
        author: 'token:agent',
        requester: 'merge-queue',
      });
      const pending = await approval();
      const changes = async () => {
        const viewed = await viewLanding(ctx, session(t, me), pending);
        return viewed.changesProtected;
      };
      const note = async (/** @type {object} */ fields) => {
        const before = await readLane(ctx, project);
        const lane = structuredClone(before);
        const [waiting] = lane.entries;
        assert.ok(waiting?.candidate);
        const { head, candidate } = waiting;
        const base = 'c'.repeat(40);
        waiting.reviewedBase = base;
        waiting.protectedChange = {
          head,
          base,
          path: '',
          candidate,
          ...fields,
        };
        await saveLane(ctx, before, lane);
      };

      const unnoted = await changes();
      assert.deepEqual(unnoted, { path: null });
      await note({});
      const untouched = await changes();
      assert.equal(untouched, undefined);
      await note({ path: '.github/workflows/ci.yml' });
      const touched = await changes();
      assert.deepEqual(touched, { path: '.github/workflows/ci.yml' });
      await note({ path: null });
      const unread = await changes();
      assert.deepEqual(unread, { path: null });
      await note({ head: '0'.repeat(40) });
      const stale = await changes();
      assert.deepEqual(stale, { path: null });
    });

    it('tells callers without a passkey session where to approve', async () => {
      await using t = await createUpgradedServices({ driver });
      const { ctx, lane, entry, approval } = await asking(t, {
        author: 'token:agent',
        requester: 'merge-queue',
      });
      const pending = await approval();
      /** @type {Auth[]} */
      const callers = [
        { role: 'admin', actor: 'cli', via: 'socket' },
        { role: 'orchestrator', actor: 'token:orchestrator', via: 'token' },
        { ...session(t, 'pe_x'), role: 'observer', personRoles: ['approver'] },
      ];
      for (const auth of callers) {
        const viewed = await viewLanding(ctx, auth, pending);
        assert.equal(viewed.landingDenied, NEEDS_OWNER);
        const row = await landingView(ctx, auth, lane, entry);
        assert.equal(row.landingDenied, NEEDS_OWNER);
      }
    });
  });
}

const policy = { approvalMode: 'per-entry', checks: [] };

/** Queue one job that this person wrote, up to its landing decision.
 * @param {TestServices} t - Services
 * @param {string} actor - Author
 * @param {object} [settings] - Queue settings
 * @returns {Promise<{ base: string; entry: () => Promise<EntryType>; settle: () => Promise<void>; approve: () => Promise<void>; tip: () => Promise<string>; t: TestServices; p: Project; ctx: ModuleContext; run: (...args: string[]) => Promise<string>; work: (...args: string[]) => Promise<string>; commit: (name: string, files: Record<string, string>) => Promise<string>; submit: (baseCommit: string, parentId?: string) => Promise<{ id: string; head: string; }>; review: ({ id, head }: { id: string; head: string; }, verdict?: string) => Promise<void>; publish: (name: string) => Promise<string>; drain: (id: string, replies?: { answers?: string[][]; verdict?: string; authorize?: () => Promise<void>; }) => Promise<{ entry: EntryType; reviews: number; }>; serve: (reply?: (job: Job) => Promise<string | undefined>, hold?: (job: Job) => boolean) => Promise<void>; release: () => Promise<void>; hooks: QueueHooks; queue: QueueService; source: string; root: string; history: () => Promise<string>; jobs: JobsService; }>}
 */
const ownWork = async (t, actor, settings = policy) => {
  const repo = await lab(t, settings);
  const { ctx, p } = repo;
  await repo.work('switch', '-qfC', 'mine', 'origin/main');
  await repo.commit('mine', { mine: 'mine\n' });
  const base = await repo.run('rev-parse', 'main');
  const item = await repo.submit(base);
  await t.store.run('UPDATE jobs SET created_by = ? WHERE id = ?', [
    actor,
    item.id,
  ]);
  await repo.review(item);
  const entry = async () => {
    const { entries } = await readLane(ctx, p);
    const found = entries.find(e => e.id === item.id);
    assert.ok(found);
    return found;
  };
  /** Run the queue and its workers until nothing changes. */
  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      await processProject(ctx, p);
      await repo.serve();
    }
  };
  /** Approve it as the merge queue table does. */
  const approve = async () => {
    const { base: expected, candidate } = await entry();
    const input = /** @type {const} */ ({ action: 'approve', id: item.id });
    await control(ctx, { ...input, expected, candidate }, actor, true);
  };
  const tip = () => repo.run('rev-parse', 'main');
  return { ...repo, base, entry, settle, approve, tip };
};

it('lands the own work of the only owner', async () => {
  await using t = await createUpgradedServices();
  const me = await person(t, 'Ada');
  const work = await ownWork(t, `person:${me}`);
  await work.settle();
  const waiting = await work.entry();
  assert.equal(waiting.state, 'needs decision', waiting.reason);
  await work.approve();
  await work.settle();
  const landed = await work.entry();
  assert.equal(landed.state, 'landed', landed.reason);
  const entries = await t.services.audit.list({ action: 'merge.approve' });
  assert.equal(entries[0]?.data.selfApproved, true);
});

for (const moment of [
  'before the next pass',
  'right before the push',
  'after the last look at the remote branches',
]) {
  it(`fails closed and asks again for an owner added ${moment}`, async () => {
    await using t = await createUpgradedServices();
    const me = await person(t, 'Ada');
    const work = await ownWork(t, `person:${me}`);
    await work.settle();
    await work.approve();
    let other = '';
    if (moment === 'right before the push') {
      work.hooks.authorize = async () => {
        if (!other) {
          other = await person(t, 'Ben');
        }
      };
    } else if (moment === 'before the next pass') {
      other = await person(t, 'Ben');
    } else {
      let last = false;
      work.hooks.authorize = async () => {
        last = true;
      };
      const { projects } = work.ctx.services;
      work.ctx.services = {
        ...work.ctx.services,
        projects: {
          ...projects,
          get: async (...args) => {
            if (last && !other) {
              other = await person(t, 'Ben');
            }
            return projects.get(...args);
          },
        },
      };
    }
    await work.settle();
    assert.ok(other, 'the push was authorized');
    const tip = await work.tip();
    assert.equal(tip, work.base, 'nothing landed');
    const again = await work.entry();
    assert.equal(again.state, 'needs decision', again.reason);
    assert.equal(again.approved, undefined);
    assert.match(String(again.history?.at(-1)), /Another person can approve/);
    const pending = await t.services.approvals.pending();
    assert.deepEqual(
      pending.map(({ ref }) => ref),
      [again.decisionRef]
    );
    await assert.rejects(work.approve(), {
      code: 'E_FORBIDDEN',
      message: wroteIt,
    });
    const { ctx, p } = work;
    const { base: expected, candidate, id } = again;
    await control(
      ctx,
      { action: 'approve', id, expected, candidate },
      `person:${other}`,
      true
    );
    await work.settle();
    const landed = await work.entry();
    assert.equal(landed.state, 'landed', landed.reason);
    const [lane] = await lanes(ctx);
    assert.equal(lane.project, p.id);
  });
}

for (const approvalMode of ['standing', 'automatic']) {
  it(`never covers the owner's own work with ${approvalMode} approval`, async () => {
    await using t = await createUpgradedServices();
    const me = await person(t, 'Ada');
    const work = await ownWork(t, `person:${me}`, {
      ...policy,
      approvalMode,
    });
    await activateGrant(work, `person:${me}`);
    await work.settle();
    const waiting = await work.entry();
    assert.equal(waiting.state, 'needs decision', waiting.reason);
  });
}
/** Work fails, Ada selects Queue fix, and the queue takes the reviewed fix.
 * @param {TestServices} t - Services
 * @param {{mode:string,ada:string,by:{by:string,personId?:string},requester?:string,round?:string}} options - Approval mode, who made the work and queued it, and who fixed it before it failed
 * @returns {Promise<{ base: string; entry: () => Promise<EntryType>; settle: () => Promise<void>; t: TestServices; p: Project; ctx: ModuleContext; run: (...args: string[]) => Promise<string>; work: (...args: string[]) => Promise<string>; commit: (name: string, files: Record<string, string>) => Promise<string>; submit: (baseCommit: string, parentId?: string) => Promise<{ id: string; head: string; }>; review: ({ id, head }: { id: string; head: string; }, verdict?: string) => Promise<void>; publish: (name: string) => Promise<string>; drain: (id: string, replies?: { answers?: string[][]; verdict?: string; authorize?: () => Promise<void>; }) => Promise<{ entry: EntryType; reviews: number; }>; serve: (reply?: (job: Job) => Promise<string | undefined>, hold?: (job: Job) => boolean) => Promise<void>; release: () => Promise<void>; hooks: QueueHooks; queue: QueueService; source: string; root: string; history: () => Promise<string>; jobs: JobsService; }>}
 */
const queueFix = async (t, { mode, ada, by, requester, round }) => {
  const repo = await lab(t, { approvalMode: mode, checks: [] });
  const { ctx, p, queue } = repo;
  if (mode !== 'per-entry') {
    await activateGrant(repo, `person:${ada}`);
  }
  await repo.work('switch', '-qfC', 'mine', 'origin/main');
  await repo.commit('mine', { mine: 'mine\n' });
  const base = await repo.run('rev-parse', 'main');
  /** @param {string} id - Work
   * @param {{by:string,personId?:string}} actor - Who asked for it
   * @returns {Promise<RunResult>}
   */
  const made = (id, { by: name, personId }) =>
    t.store.run(
      'UPDATE jobs SET created_by = ?, requester_id = ? WHERE id = ?',
      [name, personId ?? null, id]
    );
  const first = await repo.submit(base);
  await made(first.id, by);
  let item = first;
  if (round) {
    item = await repo.submit(base, first.id);
    await made(item.id, { by: round });
  }
  await repo.review(item, 'APPROVED\n');
  await control(
    ctx,
    { action: 'add', id: item.id },
    requester ?? 'merge-queue',
    true
  );
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  Object.assign(lane.entries[0], { state: 'failed', reason: 'New failures' });
  await saveLane(ctx, old, lane);
  await control(ctx, { action: 'fix', id: item.id }, `person:${ada}`, true);
  const failed = await readLane(ctx, p);
  const job = await t.services.jobs.get(String(failed.entries[0].fix));
  assert.equal(job.createdBy, `person:${ada}`);
  await repo.work('push', '-q', 'origin', `HEAD:refs/heads/${job.branch}`);
  const leased = await queue.lease({ nodeId: 'node' });
  assert.equal(leased?.id, job.id);
  await queue.complete(job.id, leased.leaseToken, {
    resultSummary: 'Done',
    metadata: {
      mergeSource: digest(repo.source),
      commit: item.head,
      baseCommit: base,
      pushed: true,
      mergeBranch: job.branch,
    },
  });
  await repo.review({ id: job.id, head: item.head }, 'APPROVED\n');
  await control(ctx, { action: 'add', id: job.id }, 'merge-queue', false);
  const entry = async () => {
    const { entries } = await readLane(ctx, p);
    const found = entries.find(e => e.id === job.id);
    assert.ok(found);
    return found;
  };
  const settle = async () => {
    for (let i = 0; i < 8; i++) {
      await processProject(ctx, p);
      await repo.serve();
    }
  };
  return { ...repo, base, entry, settle };
};

it('does not take whoever asks for a fix for its author', async () => {
  await using t = await createUpgradedServices();
  const ada = await person(t, 'Ada');
  await person(t, 'Ben');
  const work = await queueFix(t, {
    mode: 'per-entry',
    ada,
    by: { by: 'token:agent' },
  });
  const { author, people } = await work.entry();
  assert.equal(author, 'token:agent');
  assert.deepEqual(people, []);
  await work.settle();
  const { id, base: expected, candidate } = await work.entry();
  const input = /** @type {const} */ ({ action: 'approve', id });
  await control(
    work.ctx,
    { ...input, expected, candidate },
    `person:${ada}`,
    true
  );
  await work.settle();
  const landed = await work.entry();
  assert.equal(landed.state, 'landed', landed.reason);
});

for (const [
  what,
  made,
] of /** @type {[string,(ada:string)=>{by:{by:string,personId?:string},requester?:string,round?:string}][]} */ ([
  [
    'queued',
    ada => ({ by: { by: 'token:agent' }, requester: `person:${ada}` }),
  ],
  ['ran again', ada => ({ by: { by: 'passkey:Laptop', personId: ada } })],
  [
    'ran again before the record named people',
    () => ({ by: { by: 'passkey:Old' } }),
  ],
  [
    'wrote before an automatic round',
    ada => ({ by: { by: `person:${ada}` }, round: 'review-autopilot' }),
  ],
])) {
  for (const mode of ['standing', 'automatic', 'per-entry']) {
    it(`never lets the fix of work that someone ${what} land on their word (${mode})`, async () => {
      await using t = await createUpgradedServices();
      const ada = await person(t, 'Ada');
      await person(t, 'Ben');
      const work = await queueFix(t, { mode, ada, ...made(ada) });
      await work.settle();
      const {
        state,
        reason,
        id,
        base: expected,
        candidate,
      } = await work.entry();
      assert.equal(state, 'needs decision', reason);
      await assert.rejects(
        control(
          work.ctx,
          { action: 'approve', id, expected, candidate },
          `person:${ada}`,
          true
        ),
        { code: 'E_FORBIDDEN', message: /another person has to approve it/ }
      );
      const tip = await work.run('rev-parse', 'main');
      assert.equal(tip, work.base);
    });
  }
}

it('names the people behind a rerun, also for entries from before', async () => {
  await using t = await createUpgradedServices();
  const ada = await person(t, 'Ada');
  const ben = await person(t, 'Ben');
  const { ctx, project, entry } = await asking(t, {
    author: `person:${ada}`,
    requester: 'merge-queue',
  });
  const rerun = await t.services.queue.enqueue(
    {
      project: project.id,
      title: 'Again',
      prompt: 'Implement it.',
      metadata: { rerunOf: entry.id },
    },
    { by: 'passkey:Laptop', personId: ben }
  );
  const old = await readLane(ctx, project);
  const next = structuredClone(old);
  Object.assign(next.entries[0], { id: rerun.id, author: rerun.createdBy });
  await saveLane(ctx, old, next);
  const [again] = next.entries;
  assert.equal(again.people, undefined);
  for (const id of [ada, ben]) {
    const right = await landingRight(ctx, next, again, `person:${id}`);
    assert.match(
      String(right.denied),
      /This continues work you queued or wrote/
    );
  }
  const cleo = await person(t, 'Cleo');
  const right = await landingRight(ctx, next, again, `person:${cleo}`);
  assert.deepEqual(right, {});
});
