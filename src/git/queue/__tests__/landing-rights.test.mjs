import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  answerDecision,
  mayDismissApproval,
} from '#api/routes/approval-batch.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { toJson } from '#store/columns.mjs';
import { appKey } from '#test/app-key.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import {
  addOwner,
  addPasskey,
  createTestServices,
  createUpgradedServices,
} from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { mergeRowTime } from '../../../../web/js/lib/row-times.mjs';
import { requiredCheckReader } from '../../required-reader.mjs';
import { control } from '../control.mjs';
import { eachQueue } from '../each-queue.mjs';
import {
  assertMayDismissLanding,
  fileDecision,
  landingDecision,
} from '../landing-decision.mjs';
import { processProject, tick } from '../processor.mjs';
import { replaced } from '../range-approval.mjs';
import { tidy } from '../retention.mjs';
import { readLane, saveLane } from '../state.mjs';
import { summary } from '../summary.mjs';
import { completeQueuedJob } from './queue-fixture.mjs';
import { activateGrant, entriesOf, lab, submitAll } from './queue-lab.mjs';

/** @import { FakeRoute } from '#test/fake-git-host.mjs' */
/** @import {TestServices} from '#test/types.d.ts' */
/** @import {Lab} from './queue-lab.mjs' */
/** @import {Entry} from '../merge.mjs' */
/** @typedef {Lab & {ids:Record<string,string>}} Queued */

const ADA = 'person:ada';
const WAITS = /^The standing approval waits for the required checks of /;
const ASKS = /^The standing approval does not apply/;
const GRANT_LOST = /gave the standing approval can no longer authorize/;
const APPROVAL_LOST = /^Whoever approved this can no longer authorize/;

/** Checked work under the standing approval of Ada, an owner who is not the
 * only one.
 * @param {TestServices} t - Services
 * @param {string[]} [names] - One entry each
 * @param {object} [policy] - Queue settings
 * @returns {Promise<Queued>} The queue */
const queued = async (t, names = ['one'], policy = {}) => {
  const repo = await lab(t, policy);
  await addOwner(t, 'ada');
  const ids = await submitAll(repo, names);
  const { approvalMode } = /** @type {{approvalMode?:string}} */ (policy);
  if (approvalMode !== 'per-entry') {
    await activateGrant(repo, ADA);
  }
  return { ...repo, ids };
};

/** Run some leader passes and their workers, however far that gets.
 * @param {Lab} repo - Fixture
 * @param {number} [count] - Passes */
const passes = async (repo, count = 8) => {
  for (let i = 0; i < count; i++) {
    await processProject(repo.ctx, repo.p);
    await repo.serve();
  }
};

/** @param {Queued} repo - Fixture
 * @param {string} [name] - Which entry
 * @returns {Promise<Entry>} Its entry */
const entry = async (repo, name = 'one') => {
  const entries = await entriesOf(repo);
  const found = entries.get(repo.ids[name]);
  assert.ok(found);
  return found;
};

/** @param {Lab} repo - Fixture
 * @returns {Promise<string>} The commit the target holds */
const main = repo => repo.run('rev-parse', 'main');

/** @param {Lab} repo - Fixture
 * @returns {Promise<number>} Landing requests that wait for an answer */
const open = async ({ t }) => {
  const pending = await t.services.approvals.pending();
  return pending.length;
};

/** @param {Queued} repo - Fixture
 * @param {string} actor - Who approves in the queue
 * @param {string} [name] - Which entry */
const approve = async (repo, actor, name = 'one') => {
  const { id, base: expected, candidate } = await entry(repo, name);
  const input = /** @type {const} */ ({ action: 'approve', id });
  await control(repo.ctx, { ...input, expected, candidate }, actor, true);
};

/** @param {Queued} repo - Fixture
 * @param {string} why - What the history has to say once
 * @param {RegExp} text - Its words */
const toldOnce = async (repo, why, text) => {
  const { history = [] } = await entry(repo);
  assert.equal(history.filter(line => text.test(line)).length, 1, why);
};

/** Move the target from outside, and let the queue build the work again, which
 * it starts after a short delay.
 * @param {Queued} repo - Fixture */
const moveTarget = async repo => {
  await repo.work('switch', '-qfC', 'other', 'target');
  await repo.commit('moved', { moved: 'moved\n' });
  await repo.publish('HEAD');
  await passes(repo, 2);
  repo.t.clock.advance(MINUTE_MS);
  await passes(repo);
};

/** @param {Lab} repo - Fixture
 * @returns {Promise<any[]>} The requests that wait for an answer */
const openRequests = ({ t }) => t.services.approvals.pending();

/** Answer the one open request as a signed-in person does on the dashboard.
 * @param {Queued} repo - Fixture
 * @param {string} id - Person
 * @param {string} option - Their choice
 * @param {string} [name] - Entry it is about */
const choose = async (repo, id, option, name = 'one') => {
  const { t, ctx } = repo;
  const { decisionRef } = await entry(repo, name);
  const request = await t.services.approvals.get(String(decisionRef));
  const signedIn = `key-${id}-${t.clock.now()}`;
  await t.services.webSessions.addCredential({
    id: signedIn,
    userLabel: 'Laptop',
    personId: id,
    publicKey: Buffer.from('key'),
  });
  t.clock.advance(1);
  const roles = /** @type {['owner']} */ (['owner']);
  await answerDecision(
    /** @type {any} */ (ctx),
    {
      role: 'admin',
      actor: 'passkey:Laptop',
      via: 'web',
      authenticatedAt: t.clock.now(),
      credentialId: signedIn,
      confirmedWith: signedIn,
      personId: id,
      personRoles: roles,
      personPermissions: null,
    },
    request,
    { option }
  );
};

const LAND = 'Land tested commit';
const PARK = 'Keep parked';

/** Checked work whose standing approval has waited long enough to ask.
 * @param {TestServices} t - Services
 * @param {string[]} [names] - One entry each
 * @param {object} [policy] - Queue settings
 * @returns {Promise<Queued & {checks:{pass:boolean}}>} The queue, and its checks */
const longWait = async (t, names = ['one'], policy = {}) => {
  const repo = await queued(t, names, policy);
  const checks = { pass: false };
  repo.hooks.required = async () => checks.pass;
  await passes(repo);
  t.clock.advance(31 * MINUTE_MS);
  await passes(repo, 3);
  return { ...repo, checks };
};

const losses = /** @type {[string,(t:TestServices)=>Promise<unknown>][]} */ ([
  ['demoted', t => t.services.people.update('ada', { roles: ['member'] })],
  ['removed', t => t.services.people.remove('ada')],
]);

/** A GitHub repository whose branch rule and check results a test sets, read by
 * the real reader. The queue's own remote stays a folder.
 * @param {Lab} repo - Fixture
 * @returns {Promise<{ answer: { total: number | undefined; status: number; message: string; rules: unknown[]; build?: boolean; checks: { context: string; app_id: null; }[]; conclusion: string | null | undefined; }; asked: () => string[]; }>}
 */
const github = async repo => {
  const { projects, git } = repo.t.services;
  const project = await projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://github.com/acme/web.git',
  });
  await git.createAccount({
    label: 'app',
    host: 'github.com',
    hostType: 'github',
    method: 'github-app',
    appId: '1',
    secret: appKey(),
    isDefault: true,
  });
  const answer = {
    /** @type {number|undefined} */
    total: undefined,
    status: 200,
    message: 'Branch not protected',
    /** @type {unknown[]} */
    rules: [],
    build: false,
    checks: [{ context: 'test', app_id: null }],
    /** @type {string|null|undefined} */
    conclusion: 'success',
  };
  const api = 'https://api.github.com';
  const base = `GET ${api}/repos/acme/web`;
  /** @type {Record<string,FakeRoute>} */
  const routes = {
    [`${base}/installation`]: () => ({ body: { id: 7 } }),
    [`POST ${api}/app/installations/7/access_tokens`]: () => ({
      status: 201,
      body: { token: 'ghs_checks' },
    }),
    [`${base}/branches/main/protection/required_status_checks`]: () => ({
      status: answer.status,
      body:
        answer.status === 200
          ? { checks: answer.checks }
          : { message: answer.message },
    }),
    [`${base}/rules/branches/main`]: () => ({ body: answer.rules }),
    [`${base}/commits/SHA/check-runs`]: () => ({
      body: {
        total_count: answer.total,
        check_runs:
          answer.conclusion === undefined
            ? []
            : [
                {
                  name: 'test',
                  app: { id: 1 },
                  conclusion: answer.conclusion,
                },
              ],
      },
    }),
    [`${base}/commits/SHA/status`]: () => ({
      body: {
        statuses: answer.build ? [{ context: 'build', state: 'success' }] : [],
      },
    }),
  };
  const host = createFakeHost(
    new Proxy(routes, {
      get: (all, key) => all[String(key).replace(/[a-f0-9]{40}/, 'SHA')],
    })
  );
  repo.ctx.requiredChecks = (ctx, _, branch) =>
    requiredCheckReader(ctx, project, branch, {
      fetch: host.fetch,
      now: repo.t.clock.now,
    });
  /** @returns {string[]} Commits whose check runs were read */
  const asked = () =>
    host.calls.flatMap(
      ({ url }) => /commits\/(\w+)\/check-runs/.exec(url)?.[1] ?? []
    );
  return { answer, asked };
};

for (const driver of DRIVERS) {
  for (const names of [['one'], ['one', 'two']]) {
    it(`respects individual approval while selected checks wait (batch size ${names.length}) on ${driver}`, async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, names, {
        approvalMode: 'per-entry',
        checks: [['npm', 'test']],
        requiredChecks: ['test'],
        batchSize: names.length,
        batchWaitSeconds: 0,
      });
      const before = await main(repo);
      await passes(repo, 12);
      const [request] = await openRequests(repo);
      for (const name of names) {
        await approve(repo, ADA, name);
      }
      await passes(repo, 1);
      const selected = await entry(repo);
      assert.equal(selected.state, 'landing');
      repo.hooks.required = async () => false;
      t.clock.advance(1000);
      const since = t.clock.now();
      await passes(repo, 1);
      t.clock.advance(31 * MINUTE_MS);
      await passes(repo, 2);
      const waiting = await entry(repo);
      assert.equal(waiting.ciWait?.since, since);
      const pending = await open(repo);
      assert.equal(pending, 0);
      const held = await main(repo);
      assert.equal(held, before);

      await assert.rejects(
        fileDecision(
          repo.ctx,
          { ...request.detail, title: request.title },
          {
            by: 'token:orchestrator',
          }
        ),
        /already authorized/
      );

      // Older leaders could leave a second request alongside a direct approval.
      const old = await readLane(repo.ctx, repo.p);
      const lane = structuredClone(old);
      const last = lane.entries.at(-1);
      assert.ok(last?.approved);
      const pendingEntry = { ...last, approved: undefined };
      await landingDecision(repo.ctx, lane, pendingEntry);
      assert.ok(pendingEntry.decisionRef);
      last.decisionRef = pendingEntry.decisionRef;
      await saveLane(repo.ctx, old, lane);
      await choose(repo, 'ada', PARK, names.at(-1));
      repo.hooks.required = async () => true;
      await passes(repo);
      const parked = await entry(repo, names.at(-1));
      assert.equal(parked.approved, undefined);
      assert.equal(parked.state, 'needs decision');
      // What stays approved in a batch lands without the parked member.
      const first = await entry(repo);
      const target = await main(repo);
      assert.equal(target, names.length > 1 ? first.candidate : before);
      await approve(repo, ADA, names.at(-1));
      await passes(repo);
      const done = await entry(repo, names.at(-1));
      assert.equal(done.state, 'landed', done.reason);
      const landed = await main(repo);
      assert.equal(landed, done.candidate);
    });
  }

  it(`lands independent work past an unanswered request on ${driver}`, async () => {
    await using t = await createUpgradedServices({ driver });
    const repo = await queued(t, ['one', 'two', 'three'], {
      approvalMode: 'per-entry',
      checks: [['npm', 'test']],
      preparationConcurrency: 2,
      maxRetries: 0,
    });
    const old = await readLane(repo.ctx, repo.p);
    const lane = structuredClone(old);
    lane.entries[1].depends = [repo.ids.one];
    await saveLane(repo.ctx, old, lane);
    await passes(repo, 12);
    const first = await entry(repo);
    const dependent = await entry(repo, 'two');
    const third = await entry(repo, 'three');
    assert.ok(first.decisionRef);
    assert.equal(dependent.state, 'waiting');
    assert.ok(third.decisionRef);
    assert.equal(third.base, first.base);
    await choose(repo, 'ada', LAND, 'three');
    await passes(repo, 2);
    const landed = await entry(repo, 'three');
    assert.equal(landed.state, 'landed', landed.reason);
    await passes(repo);
    // Its request is about the reviewed change, so it stays open, and the work
    // is only built again once somebody approved it.
    const aside = await entry(repo);
    assert.equal(aside.decisionRef, first.decisionRef);
    assert.equal(aside.candidate, first.candidate);
    await choose(repo, 'ada', LAND);
    await passes(repo);
    const rebuilt = await entry(repo);
    assert.equal(rebuilt.state, 'landed', rebuilt.reason);
    assert.equal(rebuilt.base, landed.candidate);
    const unblocked = await entry(repo, 'two');
    assert.ok(unblocked.decisionRef);
  });

  it(`restarts work in progress when the earlier owner answers on ${driver}`, async () => {
    await using t = await createUpgradedServices({ driver });
    const repo = await queued(t, ['one', 'two'], {
      approvalMode: 'per-entry',
      maxRetries: 0,
    });
    for (let i = 0; i < 8; i++) {
      await passes(repo, 1);
      const requests = await open(repo);
      if (requests) {
        break;
      }
    }
    await passes(repo, 1);
    const started = await entry(repo, 'two');
    assert.equal(started.state, 'rebasing');
    await approve(repo, ADA);
    await passes(repo);
    const first = await entry(repo);
    const rebuilt = await entry(repo, 'two');
    assert.equal(first.state, 'landed');
    assert.equal(rebuilt.state, 'needs decision', rebuilt.reason);
    assert.equal(rebuilt.base, first.candidate);
  });

  it(`requires complete CI results before asking and pushing on ${driver}`, async () => {
    await using t = await createUpgradedServices({ driver });
    const repo = await queued(t, ['one'], {
      approvalMode: 'per-entry',
      waitForRequiredCI: true,
    });
    const { answer } = await github(repo);
    const before = await main(repo);
    answer.total = 101;
    await passes(repo);
    const pending = await open(repo);
    assert.equal(pending, 0);
    const retry = await entry(repo);
    assert.match(String(retry.reason), /incomplete.*retry/i);
    t.clock.advance(MINUTE_MS);
    answer.total = 1;
    await passes(repo);
    await choose(repo, 'ada', LAND);
    await passes(repo, 1);
    answer.conclusion = null;
    await passes(repo);
    const after = await main(repo);
    assert.equal(after, before);
  });

  for (const approvalMode of ['standing', 'automatic']) {
    describe(`Review eligibility for ${approvalMode} (${driver})`, () => {
      for (const [label, by, prior] of /** @type {const} */ ([
        ['delegated review', 'orchestrator', false],
        ['service review', 'token:review', false],
        ['worker review', 'agent:worker', false],
        ['review history', 'person:operator', true],
      ])) {
        it(`requests a candidate decision for ${label}`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await lab(t, { approvalMode, checks: [['true']] });
          const before = await main(repo);
          await repo.commit('one', { one: 'one' });
          const item = await repo.submit(before);
          if (prior) {
            await repo.review(item, 'CHANGES REQUESTED\nBLOCKER: Broken save');
            const previous = await repo.jobs.latestReview(item.id);
            assert.equal(previous?.metadata.verdict, 'CHANGES REQUESTED');
          }
          await repo.queue.enqueue(
            {
              project: repo.p.id,
              title: 'Review',
              prompt: 'Review',
              kind: 'review',
              parentId: item.id,
            },
            { by }
          );
          await completeQueuedJob(repo.queue, repo.source)('APPROVED', {
            baseCommit: item.head,
          });
          await control(
            repo.ctx,
            { action: 'add', id: item.id },
            'owner',
            true
          );
          const work = { ...repo, ids: { one: item.id } };
          await passes(repo);
          const stopped = await entry(work);
          assert.equal(stopped.state, 'needs decision');
          assert.ok(stopped.decisionRef);
          const after = await main(repo);
          assert.equal(after, before);
          await approve(work, 'person:operator');
          await passes(repo);
          const done = await entry(work);
          assert.equal(done.state, 'landed', done.reason);
        });
      }

      for (const legacy of ['report', 'summary']) {
        it(`requires a decision after a legacy rejection from the ${legacy}`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await lab(t, { approvalMode, checks: [['true']] });
          const before = await main(repo);
          await repo.commit('one', { one: 'one' });
          const item = await repo.submit(before);
          await repo.review(item, 'CHANGES REQUESTED\nBLOCKER: Broken save');
          const prior = await repo.jobs.latestReview(item.id);
          assert.ok(prior);
          await t.store.run(
            'UPDATE jobs SET review_attempt=0, metadata=? WHERE id=?',
            [toJson({ baseCommit: item.head }), prior.id]
          );
          if (legacy === 'summary') {
            await t.store.run('DELETE FROM job_results WHERE job_id=?', [
              prior.id,
            ]);
          }
          const recovered = await repo.jobs.latestReview(item.id);
          assert.equal(recovered?.metadata.verdict, 'CHANGES REQUESTED');
          await repo.review(item);
          await passes(repo);
          const stopped = await entry({ ...repo, ids: { one: item.id } });
          assert.equal(stopped.state, 'needs decision');
          assert.ok(stopped.decisionRef);
          const after = await main(repo);
          assert.equal(after, before);
        });
      }

      for (const removal of ['single', 'bulk', 'series']) {
        it(`requires a decision after deleting a rejection (${removal})`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await lab(t, { approvalMode, checks: [['true']] });
          const before = await main(repo);
          await repo.commit('one', { one: 'one' });
          const item = await repo.submit(before);
          await repo.review(item, 'CHANGES REQUESTED\nBLOCKER: Broken save');
          const prior = await repo.jobs.latestReview(item.id);
          assert.ok(prior);
          const admin = { by: 'admin' };
          if (removal !== 'bulk') {
            const result = await repo.jobs.removeOne(prior.id, admin);
            assert.equal(result.deleted, 1);
          } else {
            const result = await repo.jobs.remove(
              { ids: [item.id, prior.id] },
              admin
            );
            assert.equal(result.deleted, 2);
          }
          let next = item;
          if (removal === 'bulk') {
            next = await repo.submit(before);
          } else if (removal === 'series') {
            await repo.commit('two', { two: 'two' });
            next = await repo.submit(item.head, item.id);
            assert.notEqual(next.head, item.head);
          }
          await repo.review(next);
          await passes(repo);
          const stopped = await entry({ ...repo, ids: { one: next.id } });
          assert.equal(stopped.state, 'needs decision');
          assert.ok(stopped.decisionRef);
          const after = await main(repo);
          assert.equal(after, before);
        });
      }

      it('checks the published head again before updating the target', async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t, ['one'], { approvalMode });
        const before = await main(repo);
        const { head } = await entry(repo);
        const finish = completeQueuedJob(repo.queue, repo.source);
        const input = { project: repo.p.id, title: 'Work', prompt: 'Work' };
        const actor = { by: ADA };
        const other = await repo.queue.enqueue(input, actor);
        await finish('Done', { commit: head, pushed: true });
        repo.hooks.authorize = async () => {
          repo.hooks.authorize = undefined;
          await repo.queue.enqueue(
            { ...input, kind: 'review', parentId: other.id },
            actor
          );
          await finish('CHANGES REQUESTED\nBLOCKER: Broken save', {
            baseCommit: head,
          });
        };
        await passes(repo);
        assert.equal(repo.hooks.authorize, undefined);
        const after = await main(repo);
        assert.equal(after, before);
        const stopped = await entry(repo);
        assert.equal(stopped.state, 'needs decision');
        assert.ok(stopped.decisionRef);
      });

      it('warns when a grant has no local checks', async () => {
        await using t = await createUpgradedServices({ driver });
        await lab(t, { approvalMode, checks: [] });
        const alert = t
          .eventsOf('alert')
          .find(e => e.data.kind === 'merge.no-local-checks');
        assert.equal(alert?.data.level, 'warn');
        assert.match(String(alert.data.text), /no local checks/);
      });
    });
  }
  describe(`The right behind a landing (${driver})`, () => {
    for (const [how, lose] of losses) {
      it(`ends the standing approval of a giver who is ${how}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t);
        const before = await main(repo);
        await lose(t);
        await passes(repo);
        const lane = await readLane(repo.ctx, repo.p);
        assert.equal(lane.grant, undefined);
        const stopped = await entry(repo);
        assert.equal(stopped.state, 'needs decision');
        await toldOnce(repo, how, GRANT_LOST);
        const asked = await open(repo);
        assert.equal(asked, 1);
        const after = await main(repo);
        assert.equal(after, before);
      });

      it(`withdraws the approval of someone who is ${how}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t, ['one'], { approvalMode: 'per-entry' });
        await passes(repo);
        await approve(repo, ADA);
        const before = await main(repo);
        await lose(t);
        await passes(repo);
        const stopped = await entry(repo);
        assert.equal(stopped.state, 'needs decision');
        assert.equal(stopped.approved, undefined);
        await toldOnce(repo, how, APPROVAL_LOST);
        const asked = await open(repo);
        assert.equal(asked, 1);
        const after = await main(repo);
        assert.equal(after, before);
      });

      for (const [when, standing] of /** @type {const} */ ([
        ['the standing approval', true],
        ['the approval', false],
      ])) {
        it(`pushes nothing if the giver of ${when} is ${how} during the last reads`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await queued(t, ['one'], {
            approvalMode: standing ? 'standing' : 'per-entry',
          });
          let lost = false;
          const drop = async () => {
            if (!lost) {
              lost = true;
              await lose(t);
            }
          };
          // A person's approval needs no checks: lose it at the last checks.
          if (!standing) {
            repo.hooks.authorize = drop;
          }
          repo.hooks.required = async () => {
            const { state } = await entry(repo);
            if (state === 'landing') {
              await drop();
            }
            return true;
          };
          if (!standing) {
            await passes(repo);
            await approve(repo, ADA);
          }
          const before = await main(repo);
          await passes(repo);
          assert.ok(lost);
          const after = await main(repo);
          assert.equal(after, before);
          const stopped = await entry(repo);
          assert.equal(stopped.state, 'needs decision');
          await toldOnce(repo, how, standing ? GRANT_LOST : APPROVAL_LOST);
          const asked = await open(repo);
          assert.equal(asked, 1);
        });
      }
    }

    it('asks again if who answered the request lost the right before the queue read it', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one'], { approvalMode: 'per-entry' });
      await passes(repo);
      const { decisionRef } = await entry(repo);
      await choose(repo, 'ada', LAND);
      await t.services.people.remove('ada');
      const before = await main(repo);
      await passes(repo);
      const asked = await entry(repo);
      assert.equal(asked.approved, undefined);
      assert.notEqual(asked.decisionRef, decisionRef);
      const requests = await open(repo);
      assert.equal(requests, 1);
      const after = await main(repo);
      assert.equal(after, before);
    });

    for (const [what, standing] of /** @type {const} */ ([
      ['standing approval', true],
      ['approval', false],
    ])) {
      it(`takes back the ${what} of someone moved out of the Owner group`, async () => {
        await using t = await createUpgradedServices({ driver });
        const approvalMode = standing ? 'standing' : 'per-entry';
        const repo = await queued(t, ['one'], { approvalMode });
        const { ctx, p } = repo;
        const { groups, people } = t.services;
        const reviewers = await groups.create({
          name: 'Reviewers',
          permissions: ['ask', 'request', 'approve', 'queue'],
        });
        const gus = await people.create({
          name: 'Gus',
          groups: [{ group: 'owner', projects: null }],
        });
        const actor = `person:${gus.id}`;
        const grant = () =>
          control(ctx, { action: 'grant', id: p.id }, actor, true);
        if (standing) {
          await grant();
        } else {
          await passes(repo);
          await approve(repo, actor);
        }
        await people.update(gus.id, {
          groups: [{ group: reviewers.id, projects: null }],
        });
        const before = await main(repo);
        await passes(repo);
        const stopped = await entry(repo);
        assert.equal(stopped.state, 'needs decision');
        assert.equal(stopped.approved, undefined);
        await toldOnce(repo, what, standing ? GRANT_LOST : APPROVAL_LOST);
        const lane = await readLane(ctx, p);
        assert.equal(lane.grant, undefined);
        const after = await main(repo);
        assert.equal(after, before);
        await assert.rejects(standing ? grant() : approve(repo, actor), {
          code: 'E_FORBIDDEN',
        });
      });
    }

    it('takes no approval of someone without the right', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      const { ctx, p } = repo;
      const member = await t.services.people.create({
        name: 'Ben',
        roles: ['member'],
      });
      for (const actor of [`person:${member.id}`, 'person:nobody', 'cli']) {
        await assert.rejects(
          control(ctx, { action: 'grant', id: p.id }, actor, true),
          { code: 'E_FORBIDDEN' }
        );
      }
      repo.hooks.required = async () => false;
      await passes(repo, 4);
      await assert.rejects(approve(repo, `person:${member.id}`), {
        code: 'E_FORBIDDEN',
      });
    });
  });

  describe(`CI clock upgrade (${driver})`, () => {
    for (const [
      stored,
      sameCandidate,
      stillWaiting,
      waitForRequiredCI,
      names,
    ] of /** @type {const} */ ([
      ['same candidate still waiting', true, true, false, ['one']],
      ['different candidate still waiting', false, true, false, ['one']],
      ['same candidate but no active wait', true, false, false, ['one']],
      ['same candidate held by mandatory CI', true, true, true, ['one']],
      ['same batch tip still waiting', true, true, false, ['one', 'two']],
    ])) {
      it(`restores the CI clock from a legacy row with ${stored}`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await queued(t, [...names], {
          waitForRequiredCI,
          batchSize: names.length,
          batchWaitSeconds: 0,
          checks: [['npm', 'test']],
        });
        repo.hooks.required = async () => false;
        await passes(repo, 12);
        const old = await readLane(repo.ctx, repo.p);
        const lane = structuredClone(old);
        const legacy = new Map();
        for (const row of lane.entries) {
          assert.ok(row.checksWait);
          legacy.set(row.id, { ...row.checksWait });
          delete row.ciWait;
          if (!sameCandidate) {
            row.checksWait.candidate = 'a'.repeat(40);
          }
          if (!stillWaiting) {
            delete row.reason;
          }
        }
        await saveLane(repo.ctx, old, lane);

        t.clock.advance(15 * MINUTE_MS);
        await passes(repo, 1);
        for (const name of names) {
          const waiting = await entry(repo, name);
          const start = legacy.get(waiting.id);
          assert.deepEqual(waiting.ciWait, {
            candidate: start.candidate,
            since: sameCandidate && stillWaiting ? start.since : t.clock.now(),
          });
        }
      });
    }
  });

  describe(`Mandatory host CI clock (${driver})`, () => {
    for (const [mode, names] of /** @type {const} */ ([
      ['single entry', ['one']],
      ['two-entry batch', ['one', 'two']],
    ])) {
      it(`tracks the required-check hold for a per-entry ${mode}`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await queued(t, [...names], {
          approvalMode: 'per-entry',
          waitForRequiredCI: true,
          requiredChecks: [],
          batchSize: names.length,
          batchWaitSeconds: 0,
          checks: [['npm', 'test']],
        });
        let passing = false;
        const queries = new Set();
        repo.hooks.required = async sha => {
          queries.add(sha);
          return passing;
        };
        for (let i = 0; i < 12; i++) {
          await passes(repo, 1);
          const row = await entry(repo);
          if (row.checks?.length) {
            break;
          }
        }
        const local = await entry(repo);
        assert.ok(local.checks?.length);
        assert.equal(queries.size, 0);
        assert.equal(local.state, 'checking');
        assert.equal(local.stateAt, t.clock.now());

        t.clock.advance(15 * MINUTE_MS);
        const since = t.clock.now();
        await passes(repo, 3);
        const first = await readLane(repo.ctx, repo.p);
        const candidate = first.entries.find(
          e => e.id === repo.ids[names.at(-1) ?? '']
        )?.candidate;
        assert.ok(candidate);
        assert.ok(queries.has(candidate));
        for (const row of first.entries) {
          assert.deepEqual(row.hostCiWait, { candidate, since });
        }
        for (const row of summary(first, t.clock.now())) {
          assert.deepEqual(row.ciWait, { candidate, since });
          assert.deepEqual(mergeRowTime(row), {
            at: since,
            event: 'Waiting for required checks since',
            reviewed: false,
          });
        }

        t.clock.advance(5 * MINUTE_MS);
        await passes(repo, 3);
        const waiting = await readLane(repo.ctx, repo.p);
        for (const row of summary(waiting, t.clock.now())) {
          assert.deepEqual(row.ciWait, { candidate, since });
        }

        queries.clear();
        await moveTarget(repo);
        const rebuilt = await readLane(repo.ctx, repo.p);
        const newTip = rebuilt.entries.at(-1)?.candidate;
        assert.ok(newTip);
        assert.notEqual(newTip, candidate);
        assert.ok(queries.has(newTip));
        for (const row of summary(rebuilt, t.clock.now())) {
          assert.deepEqual(row.ciWait, {
            candidate: newTip,
            since: t.clock.now(),
          });
        }

        if (names.length === 2) {
          await control(
            repo.ctx,
            { action: 'remove', id: repo.ids.two },
            ADA,
            true
          );
          const shortened = await readLane(repo.ctx, repo.p);
          assert.ok(
            shortened.entries.every(row => row.hostCiWait === undefined)
          );
          const removed = await entry(repo, 'two');
          assert.equal(removed.state, 'removed');
          await passes(repo, 4);
          const alone = await readLane(repo.ctx, repo.p);
          const leader = summary(alone, t.clock.now()).find(
            row => row.id === repo.ids.one
          );
          assert.ok(leader?.candidate);
          assert.notEqual(leader.candidate, newTip);
          assert.deepEqual(leader.ciWait, {
            candidate: leader.candidate,
            since: t.clock.now(),
          });
        }

        passing = true;
        await passes(repo, 3);
        const released = await readLane(repo.ctx, repo.p);
        assert.ok(released.entries.every(row => row.hostCiWait === undefined));
        for (const row of summary(released, t.clock.now())) {
          assert.equal(row.ciWait, undefined);
          assert.equal(
            row.state,
            row.id === repo.ids.two ? 'removed' : 'needs decision'
          );
        }
      });
    }
  });

  describe(`Checks behind a standing approval (${driver})`, () => {
    for (const requiredChecks of [[], ['test']]) {
      it(`requires a host rule for automatic landing with ${JSON.stringify(requiredChecks)}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t, ['one'], {
          approvalMode: 'automatic',
          requiredChecks,
        });
        const { answer } = await github(repo);
        answer.checks = [];
        const before = await main(repo);
        await passes(repo);
        const stopped = await entry(repo);
        assert.equal(stopped.state, 'needs decision');
        assert.match(String(stopped.reason), /names no required check/);
        const after = await main(repo);
        assert.equal(after, before);
      });
    }
    it('asks a person where the host is not GitHub', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      delete repo.ctx.requiredChecks;
      const before = await main(repo);
      await passes(repo);
      const stopped = await entry(repo);
      assert.equal(stopped.state, 'needs decision');
      assert.match(String(stopped.reason), ASKS);
      assert.match(String(stopped.reason), /GitHub repository/);
      const asked = await open(repo);
      assert.equal(asked, 1);
      const after = await main(repo);
      assert.equal(after, before);
      await approve(repo, ADA);
      await passes(repo);
      const done = await entry(repo);
      assert.equal(done.state, 'landed');
    });

    for (const [what, change, why] of /** @type {const} */ ([
      [
        'the branch is not protected',
        { status: 404 },
        /main.*names no required check.*waitForRequiredCI/,
      ],
      ['the rule names no check', { checks: [] }, /names no required check/],
      ['a check failed', { conclusion: 'failure' }, /Required CI failed/],
    ])) {
      it(`asks a person when ${what}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t);
        const { answer } = await github(repo);
        const passing = { ...answer };
        Object.assign(answer, change);
        const before = await main(repo);
        await passes(repo);
        const stopped = await entry(repo);
        assert.equal(stopped.state, 'needs decision');
        assert.match(String(stopped.reason), ASKS);
        assert.match(String(stopped.reason), why);
        const asked = await open(repo);
        assert.equal(asked, 1);
        // Once a person was asked, the answer is theirs.
        Object.assign(answer, passing);
        await passes(repo);
        const after = await main(repo);
        assert.equal(after, before);
      });
    }

    for (const approvalMode of /** @type {const} */ ([
      'standing',
      'automatic',
      'per-entry',
    ])) {
      for (const required of [true, false]) {
        it(`honors mandatory CI when classic checks are disabled (${approvalMode}, ${required ? 'passing ruleset' : 'no ruleset'})`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await queued(t, ['one'], {
            approvalMode,
            waitForRequiredCI: true,
          });
          const { answer, asked } = await github(repo);
          answer.status = 404;
          answer.message = 'Required status checks not enabled';
          if (required) {
            answer.rules.push({
              type: 'required_status_checks',
              parameters: {
                required_status_checks: [
                  { context: 'test', integration_id: 1 },
                ],
              },
            });
          }
          const before = await main(repo);
          await passes(repo);
          if (!required) {
            const stopped = await entry(repo);
            assert.match(String(stopped.reason), /main.*waitForRequiredCI/);
            const after = await main(repo);
            assert.equal(after, before);
            assert.deepEqual(asked(), []);
            return;
          }
          if (approvalMode === 'per-entry') {
            await approve(repo, ADA);
            await passes(repo);
          }
          const done = await entry(repo);
          assert.equal(done.state, 'landed');
          assert.equal(asked().at(-1), done.candidate);
        });
      }
    }

    it('fails work that stood aside once it is approved and mandatory CI is red', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one', 'two'], {
        approvalMode: 'per-entry',
        waitForRequiredCI: true,
        requiredChecks: ['test'],
      });
      const { answer } = await github(repo);
      const before = await main(repo);
      await passes(repo);
      const waiting = await entry(repo);
      assert.equal(waiting.aside, true);
      assert.equal(waiting.state, 'needs decision');

      answer.conclusion = 'failure';
      await passes(repo, 4);
      const unread = await entry(repo);
      assert.equal(unread.state, 'needs decision');
      await approve(repo, ADA);
      await passes(repo, 4);
      const failed = await entry(repo);
      assert.equal(failed.state, 'failed');
      assert.match(String(failed.reason), /^Required CI failed/);
      const after = await main(repo);
      assert.equal(after, before);
    });

    it('asks after missing protection but keeps mandatory CI even for a person', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one'], { waitForRequiredCI: true });
      const { answer } = await github(repo);
      answer.status = 404;
      const before = await main(repo);
      await passes(repo);
      const stopped = await entry(repo);
      assert.match(String(stopped.reason), /main.*waitForRequiredCI/);
      const requests = await open(repo);
      assert.equal(requests, 1);
      await approve(repo, ADA);
      await passes(repo);
      const after = await main(repo);
      assert.equal(after, before);
    });

    for (const [what, change, reason] of /** @type {const} */ ([
      ['has not reported', { conclusion: undefined }, WAITS],
      ['still runs', { conclusion: null }, WAITS],
      ['cannot be read for now', { status: 502 }, /HTTP 502/],
    ])) {
      for (const waitForRequiredCI of what === 'cannot be read for now'
        ? [false]
        : [false, true]) {
        it(`waits while a required check ${what}${waitForRequiredCI ? ' and every entry waits for them' : ''}`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await queued(t, ['one'], { waitForRequiredCI });
          const { answer, asked } = await github(repo);
          const passing = { ...answer };
          Object.assign(answer, change);
          const before = await main(repo);
          await passes(repo);
          const waiting = await entry(repo);
          assert.match(
            waiting.state,
            waitForRequiredCI ? /^checking$/ : /^needs decision$/
          );
          if (!waitForRequiredCI) {
            assert.match(String(waiting.reason), reason);
          }
          assert.deepEqual(waiting.ciWait, {
            candidate: waiting.candidate,
            since: t.clock.now(),
          });
          const requests = await open(repo);
          assert.equal(requests, 0);
          const held = await main(repo);
          assert.equal(held, before);
          Object.assign(answer, passing);
          if (!waitForRequiredCI) {
            await passes(repo, 1);
            const ready = await entry(repo);
            assert.equal(ready.state, 'landing');
            assert.equal(ready.reason, undefined);
          }
          await passes(repo);
          const done = await entry(repo);
          assert.equal(done.state, 'landed');
          assert.equal(done.ciWait, undefined);
          const landed = await main(repo);
          assert.equal(landed, done.candidate);
          assert.equal(asked().at(-1), landed);
        });
      }
    }

    it('lets a person answer a request while the standing approval waits', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      const { ctx, p } = repo;
      await control(ctx, { action: 'revoke', id: p.id }, ADA, true);
      await passes(repo);
      repo.hooks.required = async () => false;
      await control(ctx, { action: 'grant', id: p.id }, ADA, true);
      await passes(repo);
      const waiting = await entry(repo);
      assert.match(String(waiting.reason), WAITS);
      await choose(repo, 'ada', LAND);
      await passes(repo);
      const done = await entry(repo);
      assert.equal(done.state, 'landed');
    });

    it('stops saying that it waits once the standing approval is revoked', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      repo.hooks.required = async () => false;
      await passes(repo);
      const waiting = await entry(repo);
      assert.match(String(waiting.reason), WAITS);
      await control(repo.ctx, { action: 'revoke', id: repo.p.id }, ADA, true);
      await passes(repo);
      const asked = await entry(repo);
      assert.equal(asked.reason, undefined);
      assert.ok(asked.decisionRef);
    });

    for (const approvalMode of ['standing', 'automatic']) {
      describe(`Final proof for ${approvalMode}`, () => {
        for (const [what, change] of /** @type {const} */ ([
          ['is pending', false],
          ['cannot be given', new Error('no rule')],
        ])) {
          it(`pushes nothing if the proof ${what} right before the push`, async () => {
            await using t = await createUpgradedServices({ driver });
            const repo = await queued(t, ['one'], { approvalMode });
            let atPush = false;
            repo.hooks.required = async () => {
              const { state } = await entry(repo);
              if (state !== 'landing') {
                return true;
              }
              atPush = true;
              if (change) {
                throw change;
              }
              return false;
            };
            const before = await main(repo);
            await passes(repo);
            assert.ok(atPush);
            const stopped = await entry(repo);
            assert.equal(stopped.state, 'needs decision');
            assert.match(String(stopped.reason), change ? ASKS : WAITS);
            const after = await main(repo);
            assert.equal(after, before);
          });
        }

        it('asks for the proof again after a restart before the push', async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await queued(t, ['one'], { approvalMode });
          for (let i = 0; i < 10; i++) {
            const { state } = await entry(repo);
            if (state === 'landing') {
              break;
            }
            await passes(repo, 1);
          }
          // Stop between the pass that decided and the one that pushes.
          const decided = await entry(repo);
          assert.equal(decided.state, 'landing');
          const before = await main(repo);
          repo.hooks.required = async () => false;
          await passes(repo);
          const stopped = await entry(repo);
          assert.equal(stopped.state, 'needs decision');
          const after = await main(repo);
          assert.equal(after, before);
        });

        it('proves the tip of a batch, or asks about each of its members', async () => {
          await using t = await createUpgradedServices({ driver });
          const names = ['one', 'two'];
          const repo = await queued(t, names, { approvalMode, batchSize: 2 });
          const { answer, asked } = await github(repo);
          answer.conclusion = null;
          const before = await main(repo);
          await passes(repo, 12);
          const waiting = await entry(repo, 'two');
          assert.equal(waiting.state, 'needs decision');
          assert.match(String(waiting.reason), WAITS);
          assert.deepEqual([...new Set(asked())], [waiting.candidate]);
          const held = await main(repo);
          assert.equal(held, before);
          answer.status = 404;
          await passes(repo);
          const requests = await open(repo);
          assert.equal(requests, 2);
          for (const name of names) {
            const stopped = await entry(repo, name);
            assert.match(String(stopped.reason), ASKS);
            await approve(repo, ADA, name);
          }
          await passes(repo);
          const landed = await main(repo);
          assert.equal(landed, waiting.candidate);
        });
      });
    }

    for (const renew of [false, true]) {
      it(`reconsiders a selected batch when the grant is ${renew ? 'renewed later' : 'replaced by another owner'}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t, ['one', 'two'], { batchSize: 2 });
        await addOwner(t, 'bea');
        repo.hooks.required = async () => false;
        await passes(repo);
        await approve(repo, ADA, 'one');
        repo.hooks.required = async () => true;
        for (let i = 0; i < 12; i++) {
          const first = await entry(repo);
          if (first.state === 'landing') {
            break;
          }
          await passes(repo, 1);
        }
        const selected = await entry(repo, 'two');
        assert.equal(selected.actor, ADA);
        if (renew) {
          t.clock.advance(1000);
        }
        await control(
          repo.ctx,
          { action: 'grant', id: repo.p.id },
          renew ? ADA : 'person:bea',
          true
        );
        for (const name of ['one', 'two']) {
          const reset = await entry(repo, name);
          assert.equal(reset.state, 'needs decision');
          assert.equal(reset.actor, undefined);
          assert.equal(reset.approved, name === 'one' ? ADA : undefined);
        }
        await passes(repo);
        const last = await entry(repo, 'two');
        assert.equal(last.state, renew ? 'needs decision' : 'landed');
      });
    }

    it('lands a batch once its tip passed', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one', 'two'], { batchSize: 2 });
      const { asked } = await github(repo);
      await passes(repo, 12);
      const first = await entry(repo);
      const last = await entry(repo, 'two');
      assert.deepEqual([first.state, last.state], ['landed', 'landed']);
      assert.deepEqual([...new Set(asked())], [last.candidate]);
    });
  });

  describe(`Required checks behind an approval (${driver})`, () => {
    for (const reason of ['reader failure', 'empty protection']) {
      it(`honors a commit-only decision after ${reason}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t, ['one'], {
          approvalMode: 'per-entry',
          waitForRequiredCI: true,
          checks: [],
        });
        if (reason === 'reader failure') {
          repo.hooks.required = async (_, mode) => {
            if (mode === 'configured') {
              repo.hooks.required = async () => true;
              throw new Error('Unavailable');
            }
            return true;
          };
          await passes(repo);
        } else {
          const { answer } = await github(repo);
          const named = answer.checks;
          answer.checks = [];
          await passes(repo);
          answer.checks = named;
        }
        const [request] = await openRequests(repo);
        assert.equal(
          request.detail.options[0].consequence,
          'Authorize this tested candidate only.'
        );
        const before = await entry(repo);
        await choose(repo, 'ada', LAND);
        await moveTarget(repo);
        const rebuilt = await entry(repo);
        assert.notEqual(rebuilt.candidate, before.candidate);
        assert.equal(
          rebuilt.state,
          'needs decision',
          rebuilt.reason ?? 'rebuilt entry state'
        );
        assert.deepEqual(rebuilt.approvals, []);
        const pending = await open(repo);
        assert.equal(pending, 1);
      });
    }

    for (const names of [['one'], ['one', 'two']]) {
      for (const stage of ['checking', 'landing']) {
        it(`asks again when rebuilt work loses named CI during ${stage} (${names.join(', ')})`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await queued(t, names, {
            approvalMode: 'per-entry',
            waitForRequiredCI: true,
            checks: [],
            batchSize: names.length,
          });
          const { answer } = await github(repo);
          await passes(repo, 12);
          for (const name of names) {
            await approve(repo, ADA, name);
          }
          answer.conclusion = undefined;
          await moveTarget(repo);
          const rebuilt = await entry(repo);
          assert.equal(
            rebuilt.state,
            'checking',
            rebuilt.reason ?? 'rebuilt entry state'
          );
          assert.equal(rebuilt.approvals?.length, 1);
          if (stage === 'landing') {
            answer.conclusion = 'success';
            await passes(repo, 1);
            const approved = await entry(repo);
            assert.ok(approved.ready);
          }
          answer.checks = [];
          await passes(repo, 12);
          const target = await main(repo);
          assert.equal(target, rebuilt.base);
          for (const name of names) {
            const waiting = await entry(repo, name);
            assert.equal(
              waiting.state,
              'needs decision',
              waiting.reason ?? 'waiting entry state'
            );
            assert.deepEqual(waiting.approvals, []);
          }
          const pending = await open(repo);
          assert.equal(pending, names.length);
        });
      }
    }

    it('asks again after rebuilding when required CI names no check', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one'], {
        approvalMode: 'per-entry',
        waitForRequiredCI: true,
        checks: [],
      });
      const { answer } = await github(repo);
      answer.checks = [];
      await passes(repo);
      const before = await entry(repo);
      assert.equal(before.state, 'needs decision', before.reason);
      await approve(repo, ADA);
      await moveTarget(repo);

      const rebuilt = await entry(repo);
      assert.notEqual(rebuilt.candidate, before.candidate);
      assert.equal(
        rebuilt.state,
        'needs decision',
        rebuilt.reason ?? 'rebuilt entry state'
      );
      assert.notEqual(rebuilt.decisionRef, before.decisionRef);
      assert.deepEqual(rebuilt.approvals, []);
      const pending = await open(repo);
      assert.equal(pending, 1);
      await approve(repo, ADA);
      await passes(repo);
      const landed = await main(repo);
      assert.equal(landed, rebuilt.candidate);
    });

    for (const waitForRequiredCI of [false, true]) {
      it(`leaves what a person approved as it was, ${waitForRequiredCI ? 'waiting' : 'not waiting'} for required checks`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t, ['one'], {
          approvalMode: 'per-entry',
          waitForRequiredCI,
        });
        /** @type {(boolean|'configured'|undefined)[]} */
        const read = [];
        repo.hooks.required = async (_, named) => {
          read.push(named);
          return true;
        };
        if (waitForRequiredCI) {
          // A rule that names no check passed for a person before, and does so.
          const { answer } = await github(repo);
          answer.checks = [];
        }
        await passes(repo);
        await approve(repo, ADA);
        await passes(repo);
        const done = await entry(repo);
        assert.equal(done.state, 'landed');
        assert.deepEqual(read, []);
      });
    }
  });

  describe(`A long wait behind a standing approval (${driver})`, () => {
    it('asks a person once after half an hour, and lands if the checks pass first', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one', 'two']);
      let pass = false;
      repo.hooks.required = async () => pass;
      const before = await main(repo);
      await passes(repo);
      t.clock.advance(29 * MINUTE_MS);
      await passes(repo, 3);
      const early = await openRequests(repo);
      assert.equal(early.length, 0);
      t.clock.advance(2 * MINUTE_MS);
      await passes(repo, 3);
      const [first] = await openRequests(repo);
      assert.ok(first);
      assert.match(first.detail.context, /waits for required checks/);
      t.clock.advance(10 * MINUTE_MS);
      await passes(repo, 6);
      const still = await openRequests(repo);
      assert.deepEqual(
        still.map(request => request.ref),
        [first.ref]
      );
      const behind = await entry(repo, 'two');
      assert.equal(behind.state, 'waiting');
      const held = await main(repo);
      assert.equal(held, before);
      pass = true;
      await passes(repo, 16);
      const done = await entry(repo);
      assert.equal(done.state, 'landed');
      const closed = await t.services.approvals.get(first.ref);
      assert.equal(closed.state, 'cancelled');
    });

    it('starts the half hour over for another candidate', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      repo.hooks.required = async () => false;
      await passes(repo);
      const first = await entry(repo);
      t.clock.advance(20 * MINUTE_MS);
      await moveTarget(repo);
      t.clock.advance(20 * MINUTE_MS);
      await passes(repo, 3);
      const rebuilt = await entry(repo);
      assert.match(String(rebuilt.candidate), /^[a-f0-9]{40}$/);
      assert.notEqual(rebuilt.candidate, first.candidate);
      const early = await openRequests(repo);
      assert.equal(early.length, 0);
      t.clock.advance(11 * MINUTE_MS);
      await passes(repo, 3);
      const due = await openRequests(repo);
      assert.equal(due.length, 1);
    });

    it('starts the half hour over when a batch gets another tip', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one', 'two'], { batchSize: 2 });
      repo.hooks.required = async () => false;
      await passes(repo, 12);
      const first = await entry(repo);
      t.clock.advance(20 * MINUTE_MS);
      const id = repo.ids.two;
      await control(repo.ctx, { action: 'remove', id }, ADA, true);
      await passes(repo, 4);
      t.clock.advance(20 * MINUTE_MS);
      await passes(repo, 3);
      // The first member stayed as it was, and the commit to check did not.
      const alone = await entry(repo);
      assert.equal(alone.candidate, first.candidate);
      assert.match(String(alone.reason), WAITS);
      const early = await openRequests(repo);
      assert.equal(early.length, 0);
      t.clock.advance(11 * MINUTE_MS);
      await passes(repo, 3);
      const due = await openRequests(repo);
      assert.equal(due.length, 1);
    });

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
      const offered = personId =>
        mayDismissApproval(
          repo.ctx,
          {
            role: 'admin',
            actor: 'passkey:Phone',
            via: 'web',
            principal: personId,
            personId,
            personRoles: ['owner'],
          },
          request
        );
      const own = await offered('ada');
      assert.equal(own, false);
      const other = await offered('grace');
      assert.equal(other, true);
    });

    for (const scenario of [
      'refusal',
      'history',
      'revoked',
      'retention',
      'cycle',
    ]) {
      it(`follows replacements enrolled out of creation order (${scenario})`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await longWait(t, ['one'], { mergeMethod: 'keep' });
        const { ctx, p, work, commit, submit, review } = repo;
        const first = await entry(repo);
        const target = await main(repo);
        if (scenario === 'refusal') {
          await choose(repo, 'operator', PARK);
        }
        await control(ctx, { action: 'remove', id: first.id }, ADA, true);
        // Create the eventual winner first, but enroll its sibling first.
        await work('switch', '-qC', 'winner', first.head);
        await commit('winner', { winner: 'winner\n' });
        const winner = await submit(first.head, first.id);
        await work('switch', '-qC', 'sibling', first.head);
        await commit('sibling', { sibling: 'sibling\n' });
        const sibling = await submit(first.head, first.id);
        await review(sibling);
        await control(ctx, { action: 'remove', id: sibling.id }, ADA, true);
        await review(winner);
        await work('switch', '-q', 'winner');
        if (scenario === 'refusal') {
          await work('merge', '-q', '--no-edit', target);
        }
        await commit('last', { last: 'last\n' });
        const last = await submit(
          scenario === 'refusal' ? target : winner.head,
          winner.id
        );
        await review(last);
        repo.checks.pass = true;
        if (scenario === 'retention' || scenario === 'cycle') {
          const lane = await readLane(ctx, p);
          const tip = lane.entries.find(row => row.id === last.id);
          assert.ok(tip);
          if (scenario === 'cycle') {
            tip.supersededBy = first.id;
            assert.deepEqual(
              replaced(lane, tip).map(row => row.id),
              [winner.id, sibling.id, first.id]
            );
          } else {
            t.clock.advance(2 * 24 * 60 * MINUTE_MS);
            await tidy(ctx, p, lane, { historyDays: 1, staleDays: 1 });
            assert.deepEqual(
              new Set(lane.entries.map(row => row.id)),
              new Set([first.id, sibling.id, winner.id, last.id])
            );
          }
          return;
        }
        if (scenario === 'refusal') {
          await passes(repo);
          const rows = await entriesOf(repo);
          const parked = rows.get(last.id);
          assert.equal(parked?.state, 'needs decision');
          assert.match(String(parked.reason), /answered without approving it/);
        } else {
          const result = await repo.drain(last.id, {
            async authorize() {
              if (scenario === 'revoked') {
                const approval = await repo.jobs.latestReview(first.id);
                assert.ok(approval);
                await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
                  JSON.stringify({
                    ...approval.metadata,
                    verdict: 'CHANGES REQUESTED',
                  }),
                  approval.id,
                ]);
              }
            },
          });
          if (scenario === 'history') {
            assert.equal(result.entry.state, 'landed', result.entry.reason);
            const parents = await repo.run('show', '-s', '--format=%P', 'main');
            assert.equal(parents, `${target} ${last.head}`);
            return;
          }
          assert.equal(result.entry.state, 'failed');
          assert.match(
            String(result.entry.reason),
            /earlier approval in the reviewed range/
          );
        }
        const after = await main(repo);
        assert.equal(after, target);
      });
    }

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

    it('asks once for each member of a waiting batch', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await longWait(t, ['one', 'two'], { batchSize: 2 });
      await passes(repo);
      const both = await openRequests(repo);
      assert.equal(both.length, 2);
      repo.checks.pass = true;
      await passes(repo);
      const first = await entry(repo);
      const last = await entry(repo, 'two');
      assert.deepEqual([first.state, last.state], ['landed', 'landed']);
      const left = await openRequests(repo);
      assert.equal(left.length, 0);
    });

    it('clears the check wait on every member of a mixed-approval batch', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await lab(t, {
        batchSize: 3,
        batchWaitSeconds: 0,
        waitForRequiredCI: false,
        requiredChecks: [],
      });
      await addOwner(t, 'ada');
      const start = await main(repo);
      await repo.work('switch', '-qC', 'one', start);
      await repo.commit('one', { one: 'one\n' });
      const first = await repo.submit(start);
      await repo.review(first);
      t.clock.advance(1);
      await activateGrant(repo, ADA);
      const covered = await submitAll(repo, ['two', 'three']);
      const batch = { ...repo, ids: { one: first.id, ...covered } };
      const before = await main(repo);

      repo.hooks.required = async () => false;
      await passes(repo);
      t.clock.advance(31 * MINUTE_MS);
      await passes(repo, 3);
      const oldest = await entry(batch);
      assert.ok(oldest.decisionRef);
      const two = await entry(batch, 'two');
      const three = await entry(batch, 'three');
      assert.match(String(two.reason), WAITS);
      assert.match(String(three.reason), WAITS);

      await approve(batch, ADA, 'two');
      const approved = await entry(batch, 'two');
      assert.equal(approved.approved, ADA);
      assert.match(String(approved.reason), WAITS);

      /** @type {string[]} */
      const reads = [];
      repo.hooks.required = async sha => {
        reads.push(sha);
        return true;
      };
      await passes(repo);
      assert.ok(reads.length);
      for (const name of ['one', 'two', 'three']) {
        const member = await entry(batch, name);
        assert.doesNotMatch(String(member.reason), WAITS, name);
      }
      const pending = await entry(batch);
      assert.equal(pending.state, 'needs decision');
      const asked = await openRequests(batch);
      assert.equal(asked.length, 1);
      assert.equal(pending.approved, undefined);
      // The waiting member is set aside, so approved and covered work lands.
      const landedTwo = await entry(batch, 'two');
      assert.equal(landedTwo.state, 'landed');
      const landedThree = await entry(batch, 'three');
      assert.equal(landedThree.state, 'landed');
      await repo.work('fetch', '-q', 'origin');
      const after = await main(repo);
      const landed = await repo.work(
        'log',
        '--format=%s',
        `${before}..${after}`
      );
      assert.deepEqual(String(landed).trim().split('\n'), ['three', 'two']);
    });

    it('shows a check name from the host as plain text', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      const name = 'test\u202e\u001b[31m\n[x](http://evil.test)';
      const { answer: host } = await github(repo);
      host.checks = [{ context: name, app_id: null }];
      host.conclusion = null;
      repo.ctx.requiredChecks = async () => async () => {
        throw conflict(`Required CI failed: ${name}`);
      };
      await passes(repo);
      const stopped = await entry(repo);
      assert.match(String(stopped.reason), /Required CI failed: test /);
      assert.doesNotMatch(String(stopped.reason), /[\p{Cc}\p{Cf}]/u);
      const [request] = await openRequests(repo);
      assert.doesNotMatch(JSON.stringify(request.detail), /evil/);
    });

    it('waits while the host lists fewer results than it has', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      const { answer: host } = await github(repo);
      host.total = 101;
      const before = await main(repo);
      await passes(repo);
      const waiting = await entry(repo);
      assert.match(String(waiting.reason), WAITS);
      const held = await main(repo);
      assert.equal(held, before);
      host.total = 1;
      await passes(repo);
      const done = await entry(repo);
      assert.equal(done.state, 'landed');
    });
  });
}

for (const approvalMode of ['standing', 'automatic']) {
  it(`lets independent work pass an owner-only fix under ${approvalMode} approval`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'], {
      approvalMode,
      checks: [['npm', 'test']],
      preparationConcurrency: 2,
    });
    const old = await readLane(repo.ctx, repo.p);
    const lane = structuredClone(old);
    lane.entries[0].mergeFix = 'unconfirmed';
    await saveLane(repo.ctx, old, lane);
    await passes(repo, 18);
    const second = await entry(repo, 'two');
    const first = await entry(repo);
    assert.equal(second.state, 'landed');
    assert.equal(first.state, 'needs decision');
    // It stepped aside, so it is only built again once somebody approved it.
    assert.equal(first.aside, true);
    assert.ok(first.decisionRef);
    await choose(repo, 'ada', 'Land tested commit');
    await passes(repo, 16);
    const landed = await entry(repo);
    assert.equal(landed.state, 'landed');
  });
}

for (const waitForRequiredCI of [false, true]) {
  it(`names missing checks once and yields until they report (mandatory CI ${waitForRequiredCI})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'], {
      approvalMode: 'automatic',
      waitForRequiredCI,
    });
    const { answer } = await github(repo);
    answer.checks.push({ context: 'build', app_id: null });
    await activateGrant(repo, ADA);
    await passes(repo, 14);
    for (const name of ['one', 'two']) {
      const row = await entry(repo, name);
      assert.match(String(row.reason), /build.*vespiary\/\*\*.*vespiary-\*/);
    }
    const alerts = await t.services.eventsLog.list({ types: ['alert'] });
    for (const kind of ['merge.unseen-check', 'merge.missing-check']) {
      const warnings = alerts.filter(row => row.data.kind === kind);
      assert.equal(warnings.length, 1);
      assert.match(String(warnings[0].data.text), /build/);
    }
    answer.build = true;
    t.clock.advance(2 * MINUTE_MS);
    await passes(repo, 16);
    const done = await entry(repo);
    assert.equal(done.state, 'landed');
    await activateGrant(repo, ADA);
    const after = await t.services.eventsLog.list({ types: ['alert'] });
    assert.equal(
      after.filter(row => row.data.kind === 'merge.unseen-check').length,
      1
    );
  });
}

it('waits five minutes for a silent candidate and never treats owner approval as the missing report', async () => {
  await using t = await createUpgradedServices();
  const repo = await queued(t);
  const { answer } = await github(repo);
  answer.conclusion = undefined;
  await passes(repo);
  const before = await entry(repo);
  assert.match(String(before.reason), WAITS);
  t.clock.advance(5 * MINUTE_MS);
  await passes(repo);
  const missing = await entry(repo);
  assert.match(String(missing.reason), /not reported.*test/);
  await approve(repo, ADA);
  await passes(repo);
  const held = await main(repo);
  assert.equal(held, before.base);
  answer.conclusion = 'success';
  await passes(repo);
  const landed = await entry(repo);
  assert.equal(landed.state, 'landed');
});

it('still pauses for a red base when a candidate check is missing', async () => {
  await using t = await createUpgradedServices();
  const repo = await queued(t, ['one', 'two'], {
    waitForRequiredCI: true,
    pauseOnRedBase: true,
  });
  const base = await main(repo);
  repo.ctx.requiredChecks =
    async () => async (sha, _named, _selected, options) => {
      if (sha === base) {
        throw conflict('Required CI failed: build');
      }
      options?.observe?.({
        missing: [{ context: 'build', app_id: null }],
        reported: [],
        any: true,
      });
      return false;
    };
  await passes(repo);
  const lane = await readLane(repo.ctx, repo.p);
  assert.equal(lane.paused, true);
  const after = await main(repo);
  assert.equal(after, base);
});

for (const batchSize of [1, 2]) {
  const names = ['one', 'two'].slice(0, batchSize);

  it(`lands individually approved work once a pending protected check reports (batch size ${batchSize})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, names, {
      batchSize,
      waitForRequiredCI: false,
    });
    const { answer } = await github(repo);
    answer.conclusion = undefined;
    await passes(repo, 12);
    t.clock.advance(5 * MINUTE_MS);
    await passes(repo);
    const missing = await entry(repo);
    assert.match(String(missing.reason), /not reported.*test/);
    const tip = await entry(repo, names.at(-1));
    for (const name of names) {
      await approve(repo, ADA, name);
    }
    await passes(repo);
    const held = await main(repo);
    assert.equal(held, missing.base);

    answer.conclusion = null;
    await passes(repo);
    const landed = await main(repo);
    assert.equal(landed, tip.candidate);
    for (const name of names) {
      const row = await entry(repo, name);
      assert.equal(row.state, 'landed');
    }
  });

  it(`asks for individual approval when the last protected check is removed (batch size ${batchSize})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, names, {
      batchSize,
      waitForRequiredCI: false,
      requiredChecks: ['build'],
    });
    const { answer } = await github(repo);
    answer.conclusion = undefined;
    await passes(repo, 12);
    t.clock.advance(5 * MINUTE_MS);
    await passes(repo);
    const missing = await entry(repo);
    assert.match(String(missing.reason), /not reported.*test/);

    answer.checks = [];
    t.clock.advance(31 * MINUTE_MS);
    await passes(repo);
    for (const name of names) {
      const row = await entry(repo, name);
      assert.ok(row.decisionRef);
      assert.doesNotMatch(String(row.reason), /not reported.*test/);
      await approve(repo, ADA, name);
    }
    await passes(repo);
    const held = await main(repo);
    assert.equal(held, missing.base);
    answer.build = true;
    await passes(repo);
    for (const name of names) {
      const row = await entry(repo, name);
      assert.equal(row.state, 'landed');
    }
  });
}

for (const change of [
  'switch to per-entry approval',
  'remove the named candidate',
]) {
  it(`reconciles an open missing-check alert when you ${change}`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'], { waitForRequiredCI: false });
    const { answer } = await github(repo);
    answer.checks.push({ context: 'build', app_id: null });
    await passes(repo, 14);
    const first = await entry(repo);
    const second = await entry(repo, 'two');
    const before = await t.services.eventsLog.recent({ alerts: 'open' });
    const original = before.filter(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.equal(original.length, 1);
    assert.ok(String(original[0].data.text).includes(String(first.candidate)));

    if (change === 'switch to per-entry approval') {
      const { providerOverrides } = repo.p;
      await t.services.projects.update(repo.p.id, {
        providerOverrides: {
          ...providerOverrides,
          mergeQueue: { approvalMode: 'per-entry' },
        },
      });
      const project = await t.services.projects.get(repo.p.id);
      await processProject(repo.ctx, project);
    } else {
      await control(repo.ctx, { action: 'remove', id: first.id }, ADA, true);
    }
    const after = await t.services.eventsLog.recent({ alerts: 'open' });
    const missing = after.filter(
      row => row.data.kind === 'merge.missing-check'
    );
    if (change === 'switch to per-entry approval') {
      assert.equal(missing.length, 0);
    } else {
      assert.equal(missing.length, 1);
      assert.ok(
        String(missing[0].data.text).includes(String(second.candidate))
      );
    }
  });
}

for (const gap of [1, 61_000]) {
  it(`gives independent work a turn after a 61-second poll (worker gap ${gap} ms)`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'], { waitForRequiredCI: true });
    const base = await main(repo);
    let completed = 0;
    repo.ctx.requiredChecks =
      async () => async (sha, _named, _selected, options) => {
        const first = await entry(repo);
        if (sha !== first.candidate || sha === base) {
          return true;
        }
        t.clock.advance(61_000);
        completed = t.clock.now();
        options?.observe?.({
          missing: [{ context: 'build', app_id: null }],
          reported: [{ context: 'test', app_id: null }],
          any: true,
        });
        return false;
      };
    for (let pass = 0; pass < 12; pass++) {
      await passes(repo, 1);
      const first = await entry(repo);
      if (first.checksWait?.missingAt !== undefined) {
        assert.equal(first.checksWait.missingAt, completed);
      }
      t.clock.advance(gap);
    }
    const second = await entry(repo, 'two');
    assert.ok(completed);
    assert.equal(second.state, 'landed');
  });
}

for (const { mode, batchSize, missingFirst, selected } of [
  { mode: 'standing', batchSize: 1, missingFirst: false, selected: false },
  { mode: 'standing', batchSize: 1, missingFirst: true, selected: false },
  { mode: 'standing', batchSize: 2, missingFirst: false, selected: false },
  { mode: 'standing', batchSize: 2, missingFirst: true, selected: false },
  { mode: 'per-entry', batchSize: 1, missingFirst: false, selected: true },
]) {
  it(`fails mandatory CI while build is absent (${mode}, batch size ${batchSize}, missing first ${missingFirst}, selected build ${selected})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'].slice(0, batchSize), {
      approvalMode: mode,
      waitForRequiredCI: true,
      batchSize,
      batchWaitSeconds: 0,
      requiredChecks: selected ? ['build'] : [],
    });
    const { answer } = await github(repo);
    if (!selected) {
      const build = { context: 'build', app_id: null };
      answer.checks.splice(missingFirst ? 0 : 1, 0, build);
    }
    answer.conclusion = 'failure';
    await passes(repo, 12);
    const failed = await entry(repo);
    assert.equal(failed.state, 'failed');
    assert.match(String(failed.reason), /Required CI failed: test/);
  });
}

for (const { mode, mandatory, batchSize, legacy } of [
  { mode: 'standing', mandatory: false, batchSize: 1, legacy: false },
  { mode: 'standing', mandatory: true, batchSize: 1, legacy: false },
  { mode: 'standing', mandatory: true, batchSize: 1, legacy: true },
  { mode: 'standing', mandatory: true, batchSize: 2, legacy: false },
  { mode: 'per-entry', mandatory: true, batchSize: 1, legacy: false },
]) {
  it(`keeps the missing build incident through HTTP 503 (${mode}, mandatory CI ${mandatory}, batch size ${batchSize}, legacy observation ${legacy})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'].slice(0, batchSize), {
      approvalMode: mode,
      waitForRequiredCI: mandatory,
      batchSize,
      batchWaitSeconds: 0,
    });
    const { answer } = await github(repo);
    answer.checks.push({ context: 'build', app_id: null });
    await passes(repo, 10);
    if (legacy) {
      const old = await readLane(repo.ctx, repo.p);
      const lane = structuredClone(old);
      assert.ok(lane.entries[0].checksWait);
      delete lane.entries[0].checksWait.missingReason;
      await saveLane(repo.ctx, old, lane);
    }
    const before = await t.services.eventsLog.recent({ alerts: 'open' });
    const original = before.find(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.ok(original);
    assert.match(String(original.data.text), /build/);

    answer.status = 503;
    await passes(repo, 1);
    const after = await t.services.eventsLog.recent({ alerts: 'open' });
    const missing = after.filter(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.deepEqual(
      missing.map(row => [row.id, row.data.text]),
      [[original.id, original.data.text]]
    );
    answer.status = 200;
    await passes(repo, 1);
    const recovered = await t.services.eventsLog.recent({ alerts: 'open' });
    const incident = recovered.find(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.equal(incident?.id, original.id);
  });
}

for (const change of [
  'disable queue',
  'remove target',
  'disable branch pushes',
  'replace repository',
  'keep active target',
]) {
  it(`reconciles missing-check alerts against effective lanes (${change})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t);
    const { answer } = await github(repo);
    answer.checks.push({ context: 'build', app_id: null });
    await passes(repo);
    const before = await t.services.eventsLog.recent({ alerts: 'open' });
    const original = before.find(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.ok(original);
    const override = {
      'disable queue': { enabled: false },
      'remove target': { baseBranches: ['release'] },
      'disable branch pushes': {},
      'replace repository': {},
      'keep active target': {},
    }[change];
    assert.ok(override);
    await t.services.projects.update(repo.p.id, {
      pushBranches: change !== 'disable branch pushes',
      source:
        change === 'replace repository' ? `${repo.p.source}-new` : undefined,
      providerOverrides: { ...repo.p.providerOverrides, mergeQueue: override },
    });
    await tick(repo.ctx);
    await t.services.eventsLog.sweepAlerts();
    const after = await t.services.eventsLog.recent({ alerts: 'open' });
    const missing = after.filter(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.deepEqual(
      missing.map(row => row.id),
      change === 'keep active target' ? [original.id] : []
    );

    /** @type {string[]} */
    const visited = [];
    await eachQueue(repo.ctx, async (_, project, base) => {
      if (project.id === repo.p.id) {
        visited.push(base);
      }
    });
    const expected = {
      'disable queue': [],
      'remove target': ['release'],
      'disable branch pushes': [],
      'replace repository': ['main'],
      'keep active target': ['main'],
    }[change];
    assert.deepEqual(visited, expected);

    if (change !== 'keep active target') {
      await t.services.projects.update(repo.p.id, {
        pushBranches: true,
        source: repo.p.source,
        providerOverrides: { ...repo.p.providerOverrides, mergeQueue: {} },
      });
      t.clock.advance(MINUTE_MS);
      await tick(repo.ctx);
      const restored = await t.services.eventsLog.recent({ alerts: 'open' });
      const incident = restored.find(
        row => row.data.kind === 'merge.missing-check'
      );
      assert.ok(incident);
      assert.notEqual(incident.id, original.id);
      assert.equal(incident.data.text, original.data.text);
    }
  });
}

for (const change of ['bisect a failed batch', 'remove its last member']) {
  it(`closes the missing-check incident when a batch changes tip (${change})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'], {
      waitForRequiredCI: true,
      batchSize: 2,
      batchWaitSeconds: 0,
    });
    const { answer } = await github(repo);
    answer.checks.push({ context: 'build', app_id: null });
    await passes(repo, 10);
    const leader = await entry(repo);
    const tip = await entry(repo, 'two');
    const before = await t.services.eventsLog.recent({ alerts: 'open' });
    const incident = before.find(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.equal(leader.checksWait?.candidate, tip.candidate);
    assert.ok(incident);
    assert.match(String(incident.data.text), /build/);

    if (change === 'bisect a failed batch') {
      answer.conclusion = 'failure';
      await passes(repo, 1);
      const probing = await entry(repo);
      assert.equal(probing.batch?.probe, 1);
    } else {
      await control(repo.ctx, { action: 'remove', id: tip.id }, ADA, true);
    }
    const after = await t.services.eventsLog.recent({ alerts: 'open' });
    assert.ok(!after.some(row => row.id === incident.id));

    answer.conclusion = 'success';
    await passes(repo, 5);
    const current = await entry(repo);
    const reports = await t.services.eventsLog.recent({ alerts: 'open' });
    assert.equal(current.checksWait?.candidate, current.candidate);
    assert.ok(
      reports.some(
        row =>
          row.data.kind === 'merge.missing-check' &&
          String(row.data.text).includes(String(current.candidate))
      )
    );
  });
}

it('holds a legacy cross-branch entry through retry until a person approves the tested candidate', async () => {
  await using t = await createUpgradedServices();
  const repo = await queued(t);
  const before = await main(repo);
  await t.store.run("UPDATE jobs SET base_ref='integration' WHERE id=?", [
    repo.ids.one,
  ]);
  const lane = await readLane(repo.ctx, repo.p);
  const failed = structuredClone(lane);
  failed.entries[0].state = 'failed';
  await saveLane(repo.ctx, lane, failed);
  await control(repo.ctx, { action: 'retry', id: repo.ids.one }, ADA, true);
  await passes(repo);
  const held = await entry(repo);
  assert.equal(held.state, 'needs decision');
  const current = await main(repo);
  assert.equal(current, before);
  const request = await t.services.approvals.get(String(held.decisionRef));
  assert.match(String(request.detail.context), /integration.*main/);
  await approve(repo, ADA);
  await passes(repo);
  const landed = await entry(repo);
  assert.equal(landed.state, 'landed');
});

for (const missingFirst of [false, true]) {
  it(`asks a person when a protected check failed while another never reports (missing first ${missingFirst})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t);
    const { answer } = await github(repo);
    const build = { context: 'build', app_id: null };
    answer.checks.splice(missingFirst ? 0 : 1, 0, build);
    await passes(repo);
    answer.conclusion = 'failure';
    t.clock.advance(6 * MINUTE_MS);
    await passes(repo, 16);
    const stopped = await entry(repo);
    assert.equal(stopped.state, 'needs decision');
    assert.match(String(stopped.reason), /Required CI failed: test/);
    assert.equal(stopped.checksWait?.missingAt, undefined);
    const asked = await open(repo);
    assert.equal(asked, 1);
    const alerts = await t.services.eventsLog.recent({ alerts: 'open' });
    assert.ok(!alerts.some(row => row.data.kind === 'merge.missing-check'));
  });
}
