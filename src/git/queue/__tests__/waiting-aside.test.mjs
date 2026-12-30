import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { MessageCheckFailure } from '../../required-ci.mjs';
import { stepOut, takeNext } from '../aside.mjs';
import { edit } from '../edit-entry.mjs';
import { approvalsOf, givenOn, ofThisVersion } from '../entry-approvals.mjs';
import { notePasskey } from '../landing-decision.mjs';
import { processProject } from '../processor.mjs';
import { readLane, saveLane } from '../state.mjs';
import { summary } from '../summary.mjs';
import { activateGrant, subjects } from './queue-lab.mjs';
import {
  ADA,
  BEA,
  OPERATOR,
  queued,
  twoOwners,
  needs,
  turnDown,
  untilRebuilt,
  rewrite,
} from './waiting-aside-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry, Lane } from '../types.d.ts' */
/** @import { Queued, Stop } from './waiting-aside-lab.mjs' */

/** @param {Queued} repo - Its work
 * @param {string} name - Landed entry
 * @returns {Promise<string>} Commit it landed on */
const landedOn = async (repo, name) => {
  const { candidate } = await repo.entry(name);
  return repo.run('rev-parse', `${candidate}^`);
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
  });
}
