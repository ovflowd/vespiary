import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { addOwner, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { MessageCheckFailure } from '../../required-ci.mjs';
import { stepOut, takeNext } from '../aside.mjs';
import { control } from '../control.mjs';
import { edit, waitingEntry } from '../edit-entry.mjs';
import { approvalsOf, givenOn, ofThisVersion } from '../entry-approvals.mjs';
import { retire } from '../hygiene.mjs';
import { withdrawEnded } from '../landing-approval.mjs';
import { notePasskey } from '../landing-decision.mjs';
import { processProject } from '../processor.mjs';
import { readLane, saveLane } from '../state.mjs';
import { summary } from '../summary.mjs';
import {
  activateGrant,
  entriesOf,
  filesAt,
  lab,
  settle,
  subjects,
  submitAll,
} from './queue-lab.mjs';
import { workers } from './repair-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry, Lane } from '../types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

const ADA = 'person:ada';
const BEA = 'person:bea';
const OPERATOR = 'person:operator';
const checks = [['npm', 'test']];
/** One writes a repair, and only another one may review it. */
const repairModels = ['claude', 'codex'];

/** @param {Lab['p']} project - As stored
 * @returns {object} Its own queue settings */
const landOf = ({ providerOverrides }) =>
  /** @type {{land:object}} */ (providerOverrides).land;

/** @typedef {Lab & {
 *  ids: Record<string,string>,
 *  entry: (name?:string) => Promise<Entry>,
 *  approve: (name?:string, actor?:string) => Promise<void>,
 *  passes: (count?:number) => Promise<void>,
 *  asked: (...names:string[]) => Promise<void>,
 *  lands: (...names:string[]) => Promise<void>,
 *  jobsFor: (name:string) => Promise<string[]>,
 *  move: (name:string, content?:string) => Promise<string>,
 *  pending: () => Promise<{id:string,ref:string}[]>,
 * }} Queued */

/** @typedef {{
 *  files?: Record<string,Record<string,string>>,
 *  seed?: Record<string,string>,
 * }} Content Other content of the work, and what the target holds before */

/** Reviewed work whose landing a person has to approve.
 * @param {TestServices} t - Services
 * @param {string[]} [names] - One entry each
 * @param {object} [policy] - Queue settings
 * @param {Content} [other] - More content
 * @returns {Promise<Queued>} The queue and helpers for its entries */
const queued = async (t, names = ['one'], policy = {}, other = {}) => {
  const { files = {}, seed } = /** @type {Content} */ (other);
  const repo = await lab(t, {
    approvalMode: 'per-entry',
    checks,
    batchWaitSeconds: 0,
    ...policy,
  });
  // The lab gives a standing approval of its own.
  await control(repo.ctx, { action: 'revoke', id: repo.p.id }, OPERATOR, true);
  if (seed) {
    await repo.work('switch', '-qC', 'seed', 'origin/main');
    await repo.commit('seed', seed);
    await repo.publish('HEAD');
  }
  const ids = await submitAll(repo, names, files);

  /** @param {string} [name] - Which entry
   * @returns {Promise<Entry>} It */
  const entry = async (name = 'one') => {
    const entries = await entriesOf(repo);
    return /** @type {Entry} */ (entries.get(ids[name]));
  };
  /** @param {string} [name] - Which entry
   * @param {string} [actor] - Who presses the button */
  const approve = async (name = 'one', actor = OPERATOR) => {
    const { id, base: expected, candidate } = await entry(name);
    const input = /** @type {const} */ ({ action: 'approve', id });
    // The operator of the lab has no passkey.
    const passkey =
      actor === OPERATOR ? undefined : `key-${actor.slice('person:'.length)}`;
    await control(
      repo.ctx,
      { ...input, expected, candidate, passkey },
      actor,
      true
    );
  };
  /** @param {number} [count] - Leader passes and their workers */
  const passes = async (count = 8) => {
    for (let i = 0; i < count; i++) {
      await processProject(repo.ctx, repo.p);
      await repo.serve();
    }
  };
  /** @param {...string} waited - Names that must wait for a person
   * @returns {Promise<void>} Once their requests are filed */
  const asked = (...waited) =>
    settle(repo, async () => {
      for (const name of waited) {
        const { state, decisionRef } = await entry(name);
        if (state !== 'needs decision' || !decisionRef) {
          return false;
        }
      }
      return true;
    });
  /** @param {...string} landing - Entries that must land
   * @returns {Promise<void>} Once they did */
  const lands = (...landing) =>
    settle(repo, async () => {
      for (const name of landing) {
        const { state } = await entry(name);
        if (state !== 'landed') {
          return false;
        }
      }
      return true;
    });
  /** @param {string} name - Entry
   * @returns {Promise<string[]>} Jobs the queue started for it */
  const jobsFor = async name => {
    const all = await workers(repo);
    return all.filter(job => job.parentId === ids[name]).map(job => job.id);
  };
  /** Somebody else puts a commit on the target.
   * @param {string} name - Subject and file
   * @param {string} [content] - Of that file
   * @returns {Promise<string>} The new tip */
  const move = async (name, content = `${name}\n`) => {
    await repo.work('fetch', '-q', 'origin');
    await repo.work('switch', '-qC', 'moved', 'origin/main');
    const tip = await repo.commit(name, { [name]: content });
    await repo.publish('HEAD');
    return tip;
  };
  const pending = () => t.services.approvals.pending();

  return {
    ...repo,
    ids,
    entry,
    approve,
    passes,
    asked,
    lands,
    jobsFor,
    move,
    pending,
  };
};

/** @param {Queued} repo - Its work
 * @param {string} name - Landed entry
 * @returns {Promise<string>} Commit it landed on */
const landedOn = async (repo, name) => {
  const { candidate } = await repo.entry(name);
  return repo.run('rev-parse', `${candidate}^`);
};

/** Two owners with a passkey, both of whom a landing needs.
 * @param {TestServices} t - Services */
const twoOwners = async t => {
  for (const id of ['ada', 'bea']) {
    await addOwner(t, id);
    await t.services.webSessions.addCredential({
      id: `key-${id}`,
      userLabel: 'Laptop',
      personId: id,
      publicKey: Buffer.from('key'),
    });
  }
  await t.services.settings.update(
    'landing',
    { minApprovals: 2 },
    { confirmLoosening: async () => {} }
  );
};

/** @param {TestServices} t - Services
 * @param {number} minApprovals - How many a landing needs now
 * @returns {Promise<unknown>} The stored rule */
const needs = (t, minApprovals) =>
  t.services.settings.update(
    'landing',
    { minApprovals },
    { confirmLoosening: async () => {} }
  );

/** Turn down the landing of a job, as an answer to a request does.
 * @param {TestServices} t - Services
 * @param {Queued} repo - Its work
 * @param {string} by - Who
 * @returns {Promise<void>} Once the answer is stored */
const turnDown = async (t, repo, by) => {
  const { key } = await readLane(repo.ctx, repo.p);
  const detail = { queue: key, landing: { base: 'main' }, options: 5 };
  const jobId = repo.ids.one;
  const request = await t.services.approvals.create(
    {
      kind: 'land',
      summary: 'Land it',
      requestedBy: 'merge-queue',
      jobId,
      detail,
    },
    { system: true }
  );
  await t.services.approvals.decide(request.id, {
    approve: false,
    by,
    via: 'web',
    roles: ['owner'],
    personId: by.slice('person:'.length),
  });
};

/** Land the work of a request, as its answer on the dashboard does.
 * @param {TestServices} t - Services
 * @param {Queued} repo - Its work
 * @param {string} id - Open request
 * @returns {Promise<void>} Once the answer is stored */
const sayYes = async (t, repo, id) => {
  const passkey = 'key-operator';
  await t.services.webSessions.addCredential({
    id: passkey,
    userLabel: 'Desk',
    personId: 'operator',
    publicKey: Buffer.from('key'),
  });
  const request = await t.services.approvals.get(id);
  await notePasskey(repo.ctx, request, { by: OPERATOR, passkey });
  await t.services.approvals.decide(id, {
    approve: true,
    option: 'Land tested commit',
    by: OPERATOR,
    via: 'web',
    roles: ['owner'],
    passkeyConfirmed: true,
  });
};

/** @param {Queued} repo - Its approved work
 * @returns {Promise<void>} Once it was rebuilt and only waits for its push */
const untilRebuilt = repo =>
  settle(repo, async () => {
    const { ready } = await repo.entry();
    return Boolean(ready);
  });

/** @typedef {(t:TestServices, repo:Queued)=>Promise<unknown>} Stop */

/** Each takes away what allowed rebuilt work to land, in the pass before its
 * push. Somebody else can then still approve it, except after a rejection.
 * @type {[string,Stop,boolean][]} */
const stops = [
  ['the minimum is raised', t => needs(t, 2), true],
  [
    'the passkey is removed',
    t => t.services.webSessions.removeCredential('key-ada'),
    true,
  ],
  ['somebody turns it down', (t, repo) => turnDown(t, repo, BEA), false],
];

/** An approval that was given, and then something other than a moved target.
 * @param {TestServices} t - Services
 * @param {(repo:Queued)=>Promise<unknown>} change - What happens before it lands
 * @param {object} [policy] - Queue settings
 * @returns {Promise<{repo:Queued,given:Entry}>} The work, and its entry as it
 * was approved */
const approvedThen = async (t, change, policy) => {
  await twoOwners(t);
  const repo = await queued(t, ['one'], policy);
  await repo.asked('one');
  await repo.approve('one', ADA);
  await repo.passes(2);
  const given = await repo.entry();
  assert.equal(approvalsOf(given).length, 1);
  await change(repo);
  return { repo, given };
};

/** @param {Job} job - Worker
 * @returns {boolean} Whether an agent resolves a conflict in it */
const isResolution = job => Boolean(job.metadata.hunkOnly);

/** Approve work that conflicts with the target, so an agent repairs it.
 * @param {Queued} repo - Its work, one entry
 * @returns {Promise<Entry>} It, repaired and asked about */
const repairedWork = async repo => {
  await repo.asked('one');
  await repo.move('one', 'somebody else\n');
  await repo.approve();
  for (let i = 0; i < 20; i++) {
    await processProject(repo.ctx, repo.p);
    await repo.serve(async job => {
      if (job.title.startsWith('Lightweight review')) {
        return 'APPROVED';
      }
      return job.metadata.hunkOnly
        ? JSON.stringify(['somebody else\none\n'])
        : undefined;
    });
  }
  const repaired = await repo.entry();
  assert.ok(repaired.repair, 'an agent wrote part of it');
  return repaired;
};

/** @param {Queued} repo - Its work
 * @param {(e:Entry)=>void} change - What an earlier release had stored */
const rewrite = async (repo, change) => {
  const lane = await readLane(repo.ctx, repo.p);
  const next = structuredClone(lane);
  change(next.entries[0]);
  await saveLane(repo.ctx, lane, next);
};

/** As 0.2.0 stored an approval before it could outlive a rebuild.
 * @param {Entry} e - Work */
const asBefore = e => {
  e.approvals = e.approvals?.map(a => ({
    by: a.by,
    at: a.at,
    passkey: a.passkey,
    base: a.base,
    candidate: a.candidate,
    review: a.review,
    head: a.head,
  }));
};

it('counts only approvals of the reviewed change as it is', () => {
  const entry = /** @type {Entry} */ (
    /** @type {unknown} */ ({
      base: 'moved',
      candidate: 'rebuilt',
      review: 'review',
      head: 'head',
      reviewedBase: 'fork',
    })
  );
  const given = {
    by: ADA,
    at: 0,
    base: 'base',
    candidate: 'candidate',
    terms: 'terms',
    review: 'review',
    head: 'head',
    fork: 'fork',
  };
  /** @param {object} change - Where it differs
   * @returns {number} How many approvals count then */
  const counted = change =>
    ofThisVersion({ ...entry, approvals: [{ ...given, ...change }] }).length;
  assert.equal(counted({}), 1);
  for (const change of [
    { terms: undefined },
    { review: 'other' },
    { head: 'other' },
    { fork: 'other' },
  ]) {
    assert.equal(counted(change), 0, JSON.stringify(change));
  }
  const repair = /** @type {Entry['repair']} */ ({});
  const written = { ...entry, repair, approvals: [given] };
  assert.deepEqual(ofThisVersion(written), []);
});

it('drops the approvals of failed work that is retried', () => {
  const failed = /** @type {Entry} */ (
    /** @type {unknown} */ ({
      id: 'j',
      state: 'failed',
      depends: [],
      priority: 0,
      approvals: [{ by: ADA, at: 0 }],
    })
  );
  const entries = [failed];
  edit(entries, { action: 'retry', id: 'j' }, { by: ADA, at: 0 });
  assert.equal(entries[0].state, 'waiting');
  assert.deepEqual(approvalsOf(entries[0]), []);
});

it('finishes an unfinished push before anything approved', async () => {
  const lane = /** @type {Lane} */ (
    /** @type {unknown} */ ({
      entries: [
        { id: 'a', state: 'approved', aside: true, depends: [] },
        { id: 'b', state: 'landing', inFlight: 'lease', depends: [] },
      ],
    })
  );
  // Nothing is asked and no remote is read, so no context is needed.
  const none = /** @type {any} */ ({});
  const next = await takeNext(none, none, lane, none);
  assert.equal(next?.id, 'b');
});

it('takes what waits out of a batch without its checks or request', () => {
  const units = /** @type {Entry[]} */ (
    /** @type {unknown} */ (
      ['a', 'b'].map(id => ({
        id,
        state: 'needs decision',
        depends: [],
        priority: 0,
        leader: 'a',
        stackedOn: 'x',
        batch: {},
        checkedHead: id,
        checkedBase: 'x',
        decisionRef: id,
      }))
    )
  );
  const lane = /** @type {Lane} */ (
    /** @type {unknown} */ ({ entries: [...units] })
  );
  stepOut(lane, units, [ADA, undefined]);
  const [approved, waits] = lane.entries;
  assert.equal(approved.state, 'waiting');
  assert.deepEqual(waits, {
    id: 'b',
    state: 'needs decision',
    depends: [],
    priority: 0,
    solo: true,
    aside: true,
  });
});

/** @param {Awaited<ReturnType<typeof createTestServices>>} t - Services
 * @returns {Promise<number>} How often the queue built work */
async function builds({ services }) {
  const jobs = await services.jobs.list();
  return jobs.filter(job => job.title.startsWith('Integrate ')).length;
}

it('rebuilds approved work once when only its commit messages fail while it is aside', async () => {
  await using t = await createTestServices();
  const repo = await queued(t, ['one'], { requiredChecks: ['commitlint'] });
  repo.hooks.required = async () => false;
  await repo.asked('one');
  await repo.passes(2);
  const first = await repo.entry();
  assert.equal(first.aside, true);

  // The same work built again within a second is the same commit.
  const built = await builds(t);
  repo.hooks.required = async () => {
    const now = await builds(t);
    if (now === built) {
      throw new MessageCheckFailure(
        'E_CONFLICT',
        'Required CI failed: commitlint'
      );
    }
    return true;
  };
  await repo.approve('one');
  t.clock.advance(60_000);
  await repo.lands('one');
  const rebuilt = await repo.entry();
  assert.equal(rebuilt.messageRetry, true);
  const again = await builds(t);
  assert.equal(again, built + 1);
});

it('rebuilds a job that left a batch although nothing reports on its old commit', async () => {
  await using t = await createTestServices();
  const names = ['one', 'two'];
  const policy = { requiredChecks: ['ci'], batchSize: 2 };
  const repo = await queued(t, names, policy);
  await repo.asked(...names);
  await repo.passes(1);
  const { candidate } = await repo.entry('one');
  await repo.approve('two');
  repo.hooks.required = async sha => sha !== candidate;
  await repo.lands('two');
  await repo.passes(2);
  const left = await repo.entry('one');
  assert.equal(left.candidate, candidate);
  const request = await t.services.approvals.get(String(left.decisionRef));
  await sayYes(t, repo, request.id);
  await repo.lands('one');
});

it('polls work in line past work aside that a person has to approve', async () => {
  await using t = await createTestServices();
  const names = ['person', 'granted', 'busy'];
  const policy = { approvalMode: 'standing', requiredChecks: ['ci'] };
  const repo = await queued(t, names, policy);
  await rewrite(repo, e => {
    e.mergeFix = 'unconfirmed';
  });
  await activateGrant(repo);
  const old = await readLane(repo.ctx, repo.p);
  await saveLane(repo.ctx, old, {
    ...old,
    grant: old.grant && { ...old.grant, since: 0 },
  });
  const reported = new Set();
  repo.ctx.requiredChecks = async () => async (sha, _named, _selected, how) => {
    const ci = [{ context: 'ci', app_id: null }];
    const any = reported.has(sha);
    how?.observe?.({ missing: any ? [] : ci, reported: any ? ci : [], any });
    return any;
  };
  for (let i = 0; i < 24; i++) {
    await processProject(repo.ctx, repo.p);
    const { candidate } = await repo.entry('busy');
    // Its own checks run for the rest of the test.
    await repo.serve(
      undefined,
      job => Boolean(candidate) && job.baseRef === candidate
    );
    t.clock.advance(61000);
  }
  const waiting = await repo.entry('person');
  assert.equal(waiting.aside, true);
  // Nobody approved it, so the host is not asked about it again.
  assert.equal(waiting.checksWait?.missingAt, undefined);
  const granted = await repo.entry('granted');
  assert.ok(granted.checksWait?.missingAt);

  reported.add(granted.candidate);
  for (let i = 0; i < 6; i++) {
    await processProject(repo.ctx, repo.p);
    t.clock.advance(61000);
  }
  const done = await repo.entry('granted');
  assert.equal(done.state, 'landed', done.reason);
});

/** Count what the queue reads from the host.
 * @param {Queued} repo - Its work
 * @returns {{reads:number,passed:boolean}} The count, and what each check says */
const hostReads = repo => {
  const host = { reads: 0, passed: false };
  repo.ctx.requiredChecks = async () => async () => {
    host.reads++;
    return host.passed;
  };
  return host;
};

/** @type {[string,object,boolean][]} */
const waits = [
  ['a grant one short of enough', { approvalMode: 'standing' }, true],
  ['selected checks', { requiredChecks: ['build'] }, false],
];

for (const [label, policy, granted] of waits) {
  it(`does not read the host for work waiting on people with ${label}`, async () => {
    await using t = await createTestServices();
    await twoOwners(t);
    if (!granted) {
      await needs(t, 1);
    }
    const repo = await queued(t, ['one', 'two'], policy);
    const host = hostReads(repo);
    if (granted) {
      // Without a person, the grant is one of two.
      await activateGrant(repo, ADA);
    }
    await repo.asked('one', 'two');
    await repo.passes(2);
    host.reads = 0;
    await repo.passes(4);
    assert.equal(host.reads, 0);

    host.passed = true;
    await repo.approve('one', BEA);
    await repo.lands('one');
  });
}

it('reads the host once a minute for approved work that stood aside', async () => {
  await using t = await createTestServices();
  await twoOwners(t);
  const repo = await queued(t, ['one'], { approvalMode: 'standing' });
  const host = hostReads(repo);
  await activateGrant(repo, ADA);
  await repo.asked('one');
  await repo.passes(2);
  host.reads = 0;
  // With the grant that is enough, and its checks have not passed.
  await repo.approve('one', BEA);
  await repo.passes(4);
  assert.equal(host.reads, 1);
  t.clock.advance(60_000);
  await repo.passes(4);
  assert.equal(host.reads, 2);

  host.passed = true;
  t.clock.advance(60_000);
  await repo.lands('one');
});

for (const driver of DRIVERS) {
  describe(`Work that waits for a person (${driver})`, () => {
    it('is asked for once, and checks run again before it lands', async () => {
      await using t = await createTestServices({ driver });
      const repo = await queued(t);
      const { approvals } = t.services;
      await repo.asked('one');
      const first = await repo.entry();
      const started = await repo.jobsFor('one');
      for (const name of ['x', 'y', 'z']) {
        await repo.move(name);
        await repo.passes(2);
      }
      let open = await repo.pending();
      assert.deepEqual(
        open.map(({ ref }) => ref),
        [first.decisionRef]
      );

      t.clock.advance(25 * 3600000);
      await approvals.expireDue();
      await repo.passes(3);
      const tip = await repo.move('later');
      await repo.passes(3);
      open = await repo.pending();
      assert.equal(open.length, 1);
      assert.notEqual(open[0].ref, first.decisionRef);
      const idle = await repo.jobsFor('one');
      assert.deepEqual(idle, started, 'not rebuilt or checked while it waited');

      await sayYes(t, repo, open[0].id);
      await repo.lands('one');
      const done = await repo.entry();
      assert.notEqual(done.candidate, first.candidate);
      const on = await landedOn(repo, 'one');
      assert.equal(on, tip);
      const all = await repo.jobsFor('one');
      assert.ok(all.length > started.length, 'checked again');
      open = await repo.pending();
      assert.deepEqual(open, []);
    });

    it('counts one approval before the target moved and one after', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const repo = await queued(t);
      await repo.asked('one');
      const first = await repo.entry();
      await repo.approve('one', ADA);
      await repo.passes(3);
      const tip = await repo.move('x');
      await repo.passes(3);
      const short = await repo.entry();
      assert.equal(short.state, 'needs decision');
      assert.equal(approvalsOf(short).length, 1);
      await repo.approve('one', BEA);
      await repo.lands('one');
      const done = await repo.entry();
      assert.notEqual(done.candidate, first.candidate);
      const on = await landedOn(repo, 'one');
      assert.equal(on, tip);
    });

    it('reads as undecided to an earlier release until it lands', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const repo = await queued(t);
      await repo.asked('one');
      await repo.approve('one', ADA);
      await repo.approve('one', BEA);
      await repo.move('x');
      /** What 0.1.0 would push or take for an approval of this candidate */
      const seen = new Set();
      const inspect = async () => {
        const e = await repo.entry();
        if (e.state === 'landing' && !e.inFlight) {
          seen.add('a push still to make');
        }
        if (e.approved && !approvalsOf(e).every(a => givenOn(e, a))) {
          seen.add('a mark for a commit nobody saw');
        }
        if (e.ready) {
          seen.add(`ready as ${e.state}, marked ${e.approved}`);
        }
      };
      repo.hooks.authorize = inspect;
      for (let i = 0; i < 20; i++) {
        await processProject(repo.ctx, repo.p);
        await inspect();
        await repo.serve();
      }
      const done = await repo.entry();
      assert.equal(done.state, 'landed', done.reason);
      assert.deepEqual(
        [...seen],
        ['ready as needs decision, marked undefined']
      );
    });

    it('lands once although two leaders race for it', async () => {
      await using t = await createTestServices({ driver });
      const repo = await queued(t);
      await repo.asked('one');
      await repo.approve();
      await repo.move('x');
      const other = { ...repo.ctx, nodeId: 'other' };
      for (let i = 0; i < 20; i++) {
        await Promise.all([
          processProject(repo.ctx, repo.p),
          processProject(other, repo.p),
        ]);
        await repo.serve();
      }
      const done = await repo.entry();
      assert.equal(done.state, 'landed', done.reason);
      const main = await subjects(repo);
      assert.equal(main.filter(subject => subject === 'one').length, 1);
    });

    for (const batchSize of [1, 4]) {
      it(`lands ten others past a job that waits (batches of ${batchSize})`, async () => {
        await using t = await createTestServices({ driver });
        const others = [...'abcdefghij'];
        const repo = await queued(t, ['waits', ...others], { batchSize });
        const { ctx, p, work, commit, submit, review, run, ids } = repo;
        await work('switch', '-qC', 'dependent', 'target');
        await commit('dependent', { dependent: 'dependent\n' });
        const tip = await run('rev-parse', 'main');
        const dependent = await submit(tip);
        await review(dependent);
        ids.dependent = dependent.id;
        const lane = await readLane(ctx, p);
        const depending = structuredClone(lane);
        for (const row of depending.entries) {
          if (row.id === dependent.id) {
            row.depends = [ids.waits];
          }
        }
        await saveLane(ctx, lane, depending);

        await repo.asked('waits', ...others);
        const before = await repo.entry('waits');
        const started = await repo.jobsFor('waits');
        for (const name of others) {
          await repo.approve(name);
        }
        await repo.lands(...others);
        await repo.passes(3);

        const after = await repo.entry('waits');
        assert.equal(after.state, 'needs decision');
        assert.equal(after.candidate, before.candidate);
        const open = await repo.pending();
        assert.deepEqual(
          open.map(({ ref }) => ref),
          [after.decisionRef]
        );
        if (batchSize === 1) {
          assert.equal(after.decisionRef, before.decisionRef);
        }
        const since = await repo.jobsFor('waits');
        assert.deepEqual(since, started, 'nothing ran for the waiting job');
        const held = await repo.entry('dependent');
        assert.equal(held.state, 'waiting');
        assert.equal(held.candidate, undefined);
        const main = await subjects(repo);
        assert.deepEqual(main.slice(-10).toSorted(), others);
        assert.ok(!main.includes('waits'));
      });
    }

    for (const [change, stop, other] of stops) {
      it(`takes rebuilt work back when ${change} before its push`, async () => {
        await using t = await createTestServices({ driver });
        await twoOwners(t);
        await needs(t, 1);
        const repo = await queued(t);
        await repo.asked('one');
        await repo.approve('one', ADA);
        await repo.move('x');
        await untilRebuilt(repo);
        await stop(t, repo);
        await repo.passes(6);

        const held = await repo.entry();
        assert.equal(held.state, 'needs decision', held.reason);
        assert.equal(held.ready, undefined);
        const main = await subjects(repo);
        assert.equal(main.at(-1), 'x');
        if (other) {
          await repo.approve('one', BEA);
          if (change === 'the minimum is raised') {
            const both = await repo.entry();
            assert.equal(approvalsOf(both).length, 2);
          }
          await repo.lands('one');
          const landed = await repo.entry();
          assert.equal(landed.state, 'landed', landed.reason);
        }
      });
    }

    it('takes a rebuilt batch back when one of its people loses the passkey', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      await needs(t, 1);
      const repo = await queued(t, ['one', 'two'], { batchSize: 2 });
      await repo.asked('one', 'two');
      await repo.approve('one', ADA);
      await repo.approve('two', BEA);
      await repo.move('x');
      await untilRebuilt(repo);
      // Stored as undecided for this one pass, and read as approved.
      const lane = await readLane(repo.ctx, repo.p);
      const shown = summary(lane, t.clock.now()).map(e => e.status);
      assert.deepEqual(shown, [
        'In progress · approved · batch 1 of 2',
        'In progress · approved · batch 2 of 2',
      ]);
      await t.services.webSessions.removeCredential('key-bea');
      await repo.lands('one');
      await repo.passes(3);

      const first = await repo.entry('one');
      const second = await repo.entry('two');
      assert.equal(first.state, 'landed', first.reason);
      assert.equal(second.state, 'needs decision', second.reason);
      const open = await repo.pending();
      assert.deepEqual(
        open.map(({ ref }) => ref),
        [second.decisionRef]
      );
    });

    it('holds the branch with repaired work, so its approval counts', async () => {
      await using t = await createTestServices({ driver });
      const repo = await queued(t, ['one'], { repairModels, checks });
      await repo.asked('one');
      await repo.move('one', 'somebody else\n');
      // Approving it has it built on the target, where it conflicts.
      await repo.approve('one');
      for (let i = 0; i < 20; i++) {
        await processProject(repo.ctx, repo.p);
        await repo.serve(async job => {
          if (job.title.startsWith('Lightweight review')) {
            return 'APPROVED';
          }
          return job.metadata.hunkOnly
            ? JSON.stringify(['somebody else\none\n'])
            : undefined;
        });
      }
      const repaired = await repo.entry();
      assert.ok(repaired.repair, 'an agent wrote part of it');
      assert.equal(repaired.aside, undefined);
      // More reviewed work, without moving the target.
      await repo.work('switch', '-qC', 'two', 'origin/main');
      await repo.commit('two\n\nVespiary-Job: two', { two: 'two\n' });
      const start = await repo.run('rev-parse', 'main');
      const item = await repo.submit(start);
      await repo.review(item);
      repo.ids.two = item.id;
      await repo.passes(3);
      const behind = await repo.entry('two');
      assert.equal(behind.state, 'waiting', behind.reason);

      await repo.approve('one');
      await repo.lands('one');
      const landed = await repo.entry();
      assert.equal(landed.state, 'landed', landed.reason);
    });

    it('lands nothing from aside past repaired work that holds the branch', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const repo = await queued(t, ['one'], { repairModels, checks });
      await repo.work('fetch', '-q', 'origin');
      const start = await repo.run('rev-parse', 'main');
      await repo.move('two', 'somebody else\n');
      await repo.asked('one');
      // Work from the old target, which conflicts with what arrived.
      await repo.work('switch', '-qC', 'two', start);
      await repo.commit('two\n\nVespiary-Job: two', { two: 'two\n' });
      const item = await repo.submit(start);
      await repo.review(item);
      repo.ids.two = item.id;
      for (let i = 0; i < 20; i++) {
        await processProject(repo.ctx, repo.p);
        await repo.serve(async job => {
          if (job.title.startsWith('Lightweight review')) {
            return 'APPROVED';
          }
          return job.metadata.hunkOnly
            ? JSON.stringify(['somebody else\ntwo\n'])
            : undefined;
        });
      }
      await repo.approve('two', ADA);
      await repo.passes(2);
      const held = await repo.entry('two');
      assert.ok(held.repair, 'an agent wrote part of it');
      await repo.approve('one', ADA);
      await repo.approve('one', BEA);
      await repo.passes(3);
      t.clock.advance(120_000);
      await repo.passes(2);

      const before = await subjects(repo);
      assert.equal(before.at(-1), 'two');
      const still = await repo.entry('two');
      assert.equal(still.candidate, held.candidate);
      assert.equal(approvalsOf(still).length, 1);
      await repo.approve('two', BEA);
      await repo.lands('two', 'one');
    });

    for (const answer of ['parked', 'dismissed']) {
      it(`sets repaired work aside once its request is ${answer}`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await queued(t, ['one'], { repairModels, checks });
        const repaired = await repairedWork(repo);
        const { approvals } = t.services;
        const [request] = await repo.pending();
        const by = {
          by: OPERATOR,
          via: 'web',
          roles: ['owner'],
          personId: 'operator',
          principal: 'operator',
        };
        if (answer === 'parked') {
          await approvals.decide(request.id, {
            ...by,
            approve: true,
            option: 'Keep parked',
            landingChecked: true,
          });
        } else {
          await approvals.dismiss(request.id, by);
        }
        // More reviewed work, without moving the target.
        await repo.work('switch', '-qC', 'two', 'origin/main');
        await repo.commit('two\n\nVespiary-Job: two', { two: 'two\n' });
        const start = await repo.run('rev-parse', 'main');
        const item = await repo.submit(start);
        await repo.review(item);
        repo.ids.two = item.id;
        await repo.passes(4);
        const parked = await repo.entry();
        assert.equal(parked.aside, true);
        assert.equal(parked.candidate, repaired.candidate);
        await repo.asked('two');
        await repo.approve('two');
        await repo.lands('two');

        // A later approval brings it back, built on the target of that moment.
        await repo.approve('one');
        await repo.passes(3);
        const rebuilt = await repo.entry();
        assert.notEqual(rebuilt.candidate, repaired.candidate);
        assert.deepEqual(approvalsOf(rebuilt), []);
      });
    }

    it('lands repaired work that was set aside, on the same target', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      await needs(t, 1);
      const repo = await queued(t, ['one'], { repairModels, checks });
      await repairedWork(repo);
      await turnDown(t, repo, BEA);
      await repo.passes(2);
      const parked = await repo.entry();
      assert.equal(parked.aside, true);

      await repo.approve('one', BEA);
      await repo.lands('one');
    });

    for (const checked of [false, true]) {
      it(`${checked ? 'keeps' : 'drops'} an approval on a moved target ${checked ? 'when required CI is waited for' : 'that nothing checks'}`, async () => {
        await using t = await createTestServices({ driver });
        const policy = { checks: [], waitForRequiredCI: checked };
        const repo = await queued(t, ['one'], policy);
        await repo.asked('one');
        const [first] = await repo.pending();
        const { detail } = await t.services.approvals.get(first.id);
        assert.match(
          String(detail?.context),
          checked
            ? /builds it again and runs the checks again/
            : /Nothing checks this work again once it is rebuilt, so the approval is for this commit only/
        );
        await repo.approve();
        await repo.move('x');
        await repo.passes();

        const now = await repo.entry();
        if (checked) {
          assert.equal(now.state, 'landed', now.reason);
          return;
        }
        assert.equal(now.state, 'needs decision', now.reason);
        assert.deepEqual(approvalsOf(now), []);
        const main = await subjects(repo);
        assert.equal(main.at(-1), 'x');
        await repo.approve();
        await repo.lands('one');
      });
    }

    it('drops an approval of work in line once its giver loses the right', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const repo = await queued(t);
      await repo.asked('one');
      await repo.approve('one', ADA);
      await t.services.people.update('ada', { roles: ['member'] });
      for (const state of ['waiting', 'rebasing', 'repairing']) {
        const lane = await readLane(repo.ctx, repo.p);
        const next = structuredClone(lane);
        Object.assign(next.entries[0], { state });
        delete next.entries[0].candidate;
        await withdrawEnded(repo.ctx, next);
        assert.deepEqual(approvalsOf(next.entries[0]), [], state);
        assert.equal(next.entries[0].state, state);
      }
      // And for good, although the right returns before it is built again.
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      next.entries[0] = {
        ...waitingEntry(next.entries[0]),
        retryAt: t.clock.now() + 60_000,
      };
      await saveLane(repo.ctx, lane, next);
      await repo.passes(2);
      await t.services.people.update('ada', { roles: ['owner'] });
      t.clock.advance(120_000);
      await repo.passes(6);

      const now = await repo.entry();
      assert.equal(now.state, 'needs decision', now.reason);
      assert.deepEqual(approvalsOf(now), []);
    });

    for (const gone of /** @type {const} */ (['removed', 'retired'])) {
      it(`does not read rebuilt work that was ${gone} as approved`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await queued(t);
        await repo.asked('one');
        await repo.approve();
        await repo.move('x');
        await untilRebuilt(repo);
        if (gone === 'removed') {
          const removal = /** @type {const} */ ({ action: 'remove' });
          const input = { ...removal, id: repo.ids.one };
          await control(repo.ctx, input, OPERATOR, true);
        } else {
          const lane = await readLane(repo.ctx, repo.p);
          const next = structuredClone(lane);
          retire(next.entries[0], 'Gone');
          await saveLane(repo.ctx, lane, next);
        }

        const lane = await readLane(repo.ctx, repo.p);
        const [shown] = summary(lane, t.clock.now());
        assert.equal(shown.state, gone);
        assert.equal(shown.category, 'Retired');
        assert.equal(lane.entries[0].ready, undefined);
      });
    }

    it('asks again when a rewritten target drops what promoted work was built on', async () => {
      await using t = await createTestServices({ driver });
      const repo = await queued(t, ['one'], { preparationConcurrency: 2 });
      await repo.asked('one');
      await repo.approve();
      await repo.move('x');
      // Queued while the first is rebuilt, so it is built on top of it.
      await repo.work('switch', '-qC', 'two', 'origin/main');
      await repo.commit('two', { two: 'two\n' });
      const reviewedFrom = await repo.run('rev-parse', 'HEAD~1');
      const item = await repo.submit(reviewedFrom);
      await repo.review(item);
      repo.ids.two = item.id;
      /** @type {string[]} */
      const stacked = [];
      await settle(repo, async () => {
        const two = await repo.entry('two');
        if (two.stackedOn) {
          stacked.push(two.stackedOn);
        }
        return two.state === 'needs decision';
      });
      assert.ok(stacked.length, 'built on the first');
      const first = await repo.entry('one');
      assert.equal(first.state, 'landed', first.reason);
      const promoted = await repo.entry('two');
      assert.equal(promoted.under, first.candidate);

      await repo.approve('two');
      // What it was built on is gone from the branch.
      await repo.work('fetch', '-q', 'origin');
      await repo.work('switch', '-qC', 'rewritten', `${first.candidate}~1`);
      await repo.commit('rewritten', { rewritten: 'rewritten\n' });
      await repo.publish('HEAD');
      await repo.passes();

      const now = await repo.entry('two');
      assert.equal(now.state, 'needs decision', now.reason);
      assert.deepEqual(approvalsOf(now), []);
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'rewritten');
    });

    it('asks for a job that left a batch although only the tip passed CI', async () => {
      await using t = await createTestServices({ driver });
      const policy = { batchSize: 2, waitForRequiredCI: true };
      const repo = await queued(t, ['one', 'two'], policy);
      const inside = { sha: '' };
      repo.hooks.required = async sha => sha !== inside.sha;
      await repo.asked('one', 'two');
      const first = await repo.entry('one');
      // The host runs nothing for a commit inside a batch.
      inside.sha = String(first.candidate);
      await repo.approve('two');
      await repo.lands('two');
      await repo.passes(3);

      const left = await repo.entry('one');
      assert.equal(left.state, 'needs decision', left.reason);
      const open = await repo.pending();
      assert.deepEqual(
        open.map(({ ref }) => ref),
        [left.decisionRef]
      );
    });

    for (const [name, file, kept] of [
      ['other lines', 'other', true],
      ['the same line', 'shared', false],
    ]) {
      it(`${kept ? 'keeps' : 'drops'} an approval when a union merge driver meets ${name}`, async () => {
        await using t = await createTestServices({ driver });
        const files = { one: { shared: 'a\nreviewed\nc\n' } };
        const seed = { shared: 'a\nb\nc\n' };
        const repo = await queued(t, ['one'], {}, { files, seed });
        await repo.asked('one');
        await repo.approve('one');
        await repo.work('fetch', '-q', 'origin');
        await repo.work('switch', '-qC', 'moved', 'origin/main');
        await repo.commit('driver', {
          '.gitattributes': '* merge=union\n',
          [String(file)]: 'a\ntarget\nc\n',
        });
        await repo.publish('HEAD');
        for (let i = 0; i < 14; i++) {
          await processProject(repo.ctx, repo.p);
          await repo.serve(async job =>
            job.title.startsWith('Lightweight review') ? 'APPROVED' : undefined
          );
        }

        const now = await repo.entry();
        const main = await subjects(repo);
        if (kept) {
          assert.equal(now.state, 'landed', now.reason);
        } else {
          assert.equal(now.state, 'needs decision', now.reason);
          assert.deepEqual(approvalsOf(now), []);
          assert.equal(main.at(-1), 'driver');
        }
      });
    }

    it('asks again after other settings', async () => {
      await using t = await createTestServices({ driver });
      const { repo, given } = await approvedThen(t, async queue => {
        const { providerOverrides } = queue.p;
        const land = {
          ...landOf(queue.p),
          approvalHours: 12,
        };
        const changed = await t.services.projects.update(queue.p.id, {
          providerOverrides: { ...providerOverrides, land },
        });
        Object.assign(queue.p, changed);
      });
      await repo.passes(1);
      await repo.asked('one');
      const now = await repo.entry();
      assert.deepEqual(approvalsOf(now), []);
      assert.notEqual(now.decisionRef, given.decisionRef);
    });

    it('asks again after other settings reached work that waits in line', async () => {
      await using t = await createTestServices({ driver });
      const { repo } = await approvedThen(t, async () => {});
      // As an earlier release leaves it: built again, its approvals kept.
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      const [e] = next.entries;
      e.state = 'waiting';
      e.approvals = e.approvals?.map(a => ({ ...a, terms: 'other settings' }));
      delete e.decisionRef;
      delete e.candidate;
      delete e.aside;
      await saveLane(repo.ctx, lane, next);
      await repo.asked('one');
      const now = await repo.entry();
      assert.deepEqual(approvalsOf(now), []);
    });

    it('asks again after a rewritten target', async () => {
      await using t = await createTestServices({ driver });
      const { repo } = await approvedThen(t, async queue => {
        // The commit the approval was given on is gone from the branch.
        await queue.work('switch', '-qC', 'rewritten', 'target~1');
        await queue.commit('rewritten', { rewritten: 'rewritten\n' });
        await queue.publish('HEAD');
      });
      await repo.approve('one', BEA);
      await repo.passes();
      const now = await repo.entry();
      assert.equal(now.state, 'needs decision', now.reason);
      assert.deepEqual(approvalsOf(now), []);
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'rewritten');
    });

    it('asks again after an agent resolved a conflict', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const repo = await queued(t, ['one'], { repairModels, checks });
      await repo.asked('one');
      await repo.approve('one', ADA);
      await repo.move('one', 'somebody else\n');
      await repo.approve('one', BEA);
      for (let i = 0; i < 20; i++) {
        await processProject(repo.ctx, repo.p);
        await repo.serve(async job => {
          if (job.title.startsWith('Lightweight review')) {
            return 'APPROVED';
          }
          return job.metadata.hunkOnly
            ? JSON.stringify(['somebody else\none\n'])
            : undefined;
        });
      }
      const now = await repo.entry();
      assert.equal(now.state, 'needs decision', now.reason);
      assert.ok(now.repair, 'an agent wrote part of it');
      assert.deepEqual(approvalsOf(now), []);
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'one');
      const content = await repo.run('show', 'main:one');
      assert.equal(content, 'somebody else');
      const open = await repo.pending();
      assert.equal(open.length, 1);
      // What is approved now is that commit and no other, even once the target
      // no longer conflicts and the queue can build without an agent.
      await repo.approve('one', ADA);
      await repo.work('fetch', '-q', 'origin');
      await repo.work('switch', '-qC', 'moved', 'origin/main');
      await repo.work('rm', '-q', 'one');
      await repo.commit('revert', {});
      await repo.publish('HEAD');
      await repo.approve('one', BEA);
      // Repaired work holds the branch, so it starts over at the cost of a try.
      await repo.passes(2);
      t.clock.advance(60000);
      await repo.passes();
      const rebuilt = await repo.entry();
      assert.equal(rebuilt.state, 'needs decision', rebuilt.reason);
      assert.equal(rebuilt.repair, undefined);
      const tip = await subjects(repo);
      assert.equal(tip.at(-1), 'revert');
    });

    it('asks again although the conflict an agent worked on is gone', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const repo = await queued(t, ['one'], { repairModels, checks });
      await repo.asked('one');
      await repo.approve('one', ADA);
      await repo.move('one', 'somebody else\n');
      await repo.approve('one', BEA);
      for (let i = 0; i < 8; i++) {
        await processProject(repo.ctx, repo.p);
        await repo.serve(undefined, isResolution);
      }
      const started = await repo.entry();
      assert.ok(started.repair, 'an agent is at work');
      await repo.work('fetch', '-q', 'origin');
      await repo.work('switch', '-qC', 'moved', 'origin/main');
      await repo.work('rm', '-q', 'one');
      await repo.commit('revert', {});
      await repo.publish('HEAD');
      await repo.release();
      // A target that moved under a repair costs a retry, after a pause.
      await repo.passes(2);
      t.clock.advance(60000);
      await repo.asked('one');
      const now = await repo.entry();
      assert.equal(now.repair, undefined);
      assert.deepEqual(approvalsOf(now), []);
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'revert');
    });

    it('asks again after an agent repaired a failed check', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const repo = await queued(t, ['one'], { gateRepairAttempts: 1 });
      repo.hooks.check = async ref => {
        const files = await filesAt(repo, ref);
        // It breaks only together with what arrived on the target.
        const broken =
          files.includes('x') &&
          files.includes('one') &&
          !files.includes('fix');
        return broken ? `1-${'b'.repeat(64)}` : 'ok';
      };
      repo.hooks.repair = async () => {
        await writeFile(join(repo.root, 'fix'), 'repaired\n');
      };
      await repo.asked('one');
      await repo.approve('one', ADA);
      await repo.move('x');
      await repo.approve('one', BEA);
      await repo.passes(30);
      const lane = await readLane(repo.ctx, repo.p);
      const repaired = lane.entries.find(e => e.gate);
      assert.ok(repaired, 'an agent repaired it');
      assert.deepEqual(approvalsOf(repaired), []);
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'x');
    });

    it('asks again after a new review', async () => {
      await using t = await createTestServices({ driver });
      const { repo, given } = await approvedThen(t, async queue => {
        const { head } = await queue.entry();
        await queue.review({ id: queue.ids.one, head });
      });
      await repo.asked('one');
      const now = await repo.entry();
      assert.notEqual(now.review, given.review);
      assert.deepEqual(approvalsOf(now), []);
    });

    it('lands nothing after a new commit', async () => {
      await using t = await createTestServices({ driver });
      const { repo } = await approvedThen(t, async queue => {
        const { sourceBranch, id } = await queue.entry();
        await queue.work('fetch', '-q', 'origin');
        await queue.work('switch', '-qC', 'more', 'target');
        await queue.commit('more', { more: 'more\n' });
        const branch = sourceBranch ?? `vespiary/${id}`;
        await queue.work('push', '-qf', 'origin', `HEAD:refs/heads/${branch}`);
      });
      await repo.approve('one', BEA);
      await repo.move('x');
      await repo.passes();
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'x');
    });

    it('asks again after a push that an owner found not to have landed', async () => {
      await using t = await createTestServices({ driver });
      const { repo } = await approvedThen(t, async () => {});
      const lane = await readLane(repo.ctx, repo.p);
      const unknown = structuredClone(lane);
      const [e] = unknown.entries;
      e.state = 'needs verification';
      await saveLane(repo.ctx, lane, unknown);
      const { id, candidate } = e;
      const outcome = /** @type {const} */ ('not-landed');
      const input = { action: 'reconcile', id, candidate, outcome };
      await control(repo.ctx, /** @type {any} */ (input), OPERATOR, true);
      const now = await repo.entry();
      assert.deepEqual(approvalsOf(now), []);
    });

    it('keeps an approval of an earlier release to its own commit', async () => {
      await using t = await createTestServices({ driver });
      const { repo } = await approvedThen(t, async queue => {
        await rewrite(queue, asBefore);
        await queue.move('x');
      });
      await repo.approve('one', BEA);
      await repo.passes();
      const now = await repo.entry();
      assert.equal(now.state, 'needs decision', now.reason);
      const main = await subjects(repo);
      assert.equal(main.at(-1), 'x');
    });

    it('drops an approval of an earlier release with the settings', async () => {
      await using t = await createTestServices({ driver });
      const { repo } = await approvedThen(t, async queue => {
        await rewrite(queue, asBefore);
        const { providerOverrides } = queue.p;
        const land = { ...landOf(queue.p), approvalHours: 12 };
        const changed = await t.services.projects.update(queue.p.id, {
          providerOverrides: { ...providerOverrides, land },
        });
        Object.assign(queue.p, changed);
      });
      await repo.passes(1);
      await repo.asked('one');
      const now = await repo.entry();
      assert.deepEqual(approvalsOf(now), []);
    });

    it('checks a member that left a batch before it lands', async () => {
      await using t = await createTestServices({ driver });
      const repo = await queued(t, ['a', 'b', 'c'], { batchSize: 3 });
      /** @type {string[]} */
      const checked = [];
      repo.hooks.check = async ref => {
        checked.push(ref);
        return 'ok';
      };
      await repo.asked('a', 'b', 'c');
      const tested = await repo.entry('b');
      assert.ok(!checked.includes(String(tested.candidate)));
      await repo.approve('a');
      await repo.lands('a');
      // Rebuilt alone, the job before it can give the very commit that `b` was
      // built on. That is up to the time Git stamps, so it is forced here.
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      const left = next.entries.find(e => e.id === repo.ids.b);
      const tip = await repo.run('rev-parse', 'main');
      Object.assign(left ?? {}, { base: tip });
      await saveLane(repo.ctx, lane, next);
      await repo.approve('b');
      await processProject(repo.ctx, repo.p);
      const { reason } = await repo.entry('b');
      assert.match(String(reason), /^Approved\. The checks run again/);
      await repo.lands('b');
      const done = await repo.entry('b');
      assert.ok(checked.includes(String(done.candidate)), 'b was checked');
    });

    it('marks nothing for an earlier release on approvals from two builds', async () => {
      await using t = await createTestServices({ driver });
      await twoOwners(t);
      const rules = t.services.settings;
      const confirm = { confirmLoosening: async () => {} };
      await rules.update('landing', { minApprovals: 1 }, confirm);
      const repo = await queued(t);
      await repo.asked('one');
      await repo.approve('one', ADA);
      const first = await repo.entry();
      await repo.move('x');
      // It goes back in line, and the rule gets stricter before it lands.
      await processProject(repo.ctx, repo.p);
      await rules.update('landing', { minApprovals: 2 }, confirm);
      await repo.passes();
      const rebuilt = await repo.entry();
      assert.notEqual(rebuilt.candidate, first.candidate);
      assert.equal(rebuilt.state, 'needs decision', rebuilt.reason);
      await repo.approve('one', BEA);
      const now = await repo.entry();
      assert.equal(now.state, 'approved', now.reason);
      assert.equal(now.approved, undefined);
      await repo.lands('one');
    });
  });
}
