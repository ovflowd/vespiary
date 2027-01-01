/** A red required check gets a fix of the merge queue only for broken code. */

/** @import { FakeJob } from '#test/fake-actions.mjs' */
/** @import { Job } from '#services/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry } from '../merge.mjs' */
/** @import { Lab } from './queue-lab.mjs' */

import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { repairUsage } from '#services/ci-repair-limits.mjs';
import { fromJson } from '#store/columns.mjs';
import { BILLING, fakeActions, LOST_RUNNER } from '#test/fake-actions.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { github } from '../../ci/github.mjs';
import { hostDeps } from '../../host-deps.mjs';
import { RequiredCIFailed } from '../../required-ci.mjs';
import { WHY } from '../ci-cause.mjs';
import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { entriesOf, lab } from './queue-lab.mjs';

/** @typedef {{repo:Lab,state:ReturnType<typeof fakeActions>['state'],failed:string[],work:()=>Promise<void>,passes:(count?:number)=>Promise<void>,entry:()=>Promise<Entry>,looks:()=>Promise<Job[]>,alerts:()=>Promise<string[]>,move:()=>Promise<void>,turn:(on:boolean)=>Promise<void>,untilLooked:()=>Promise<Job>}} Scene */

const MINUTE = 60_000;
const LOG = 'ECONNRESET while the registry was asked';

/** A queue whose required check `test` is red on every candidate.
 * @param {TestServices} t - Scratch services
 * @param {{job?:Partial<FakeJob>,answer?:string,run?:{event?:string,status?:string},once?:boolean,direct?:boolean,drops?:boolean,also?:string}} scene -
 * What GitHub says about the job, what the job that looks answers, whether a
 * second run of the checks passes, whether the reviewed commit is the candidate,
 * whether the connection drops once while the candidate is built again, and the
 * status of another workflow of the candidate
 * @returns {Promise<Scene>} The queue and how to move it on */
async function red(t, scene) {
  const { job = {}, answer = '', run = {}, once = false } = scene;
  const repo = await lab(t, {
    queueFixOnFailure: true,
    waitForRequiredCI: true,
  });
  const { git, projects } = t.services;
  await git.createAccount({
    label: 'ci',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'test-account-credential',
    isDefault: true,
  });
  const hosted = await projects.create({
    name: 'hosted',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
  });
  const { fetch, state } = fakeActions();
  const host = hostDeps(t, { fetch });
  repo.ctx.ciHost = () => github({ services: t.services, host }, hosted);
  const start = await repo.run('rev-parse', 'main');
  const green = new Set([start]);
  let moves = 0;
  /** Somebody else lands on main, so a candidate has to be built. */
  const move = async () => {
    const name = `other-${++moves}`;
    await repo.work('switch', '-qC', name, [...green].at(-1) ?? start);
    const sha = await repo.commit(name, { [name]: name });
    green.add(sha);
    await repo.publish(name);
  };
  let advanced = false;
  /** @type {string[]} One for every time the check turned out red */
  const failed = [];
  if (scene.drops) {
    const { queue } = t.services;
    const enqueue = queue.enqueue.bind(queue);
    let dropped = false;
    mock.method(
      queue,
      'enqueue',
      /** @type {typeof queue.enqueue} */
      async (...args) => {
        // The first build after a red check is the repeated one.
        if (!dropped && failed.length && args[0].metadata?.mergeHead) {
          dropped = true;
          throw new Error('Connection reset by peer');
        }
        return enqueue(...args);
      }
    );
  }
  repo.hooks.required = async (sha, named) => {
    if (named === 'configured' || green.has(sha)) {
      return true;
    }
    const entries = await entriesOf(repo);
    const repeated = [...entries.values()].some(item => item.ciRepeated);
    if (once && repeated) {
      return true;
    }
    if (!state.runs.some(item => item.sha === sha)) {
      state.runs.push({
        id: state.runs.length + 1,
        name: 'Build',
        sha,
        conclusion: 'failure',
        jobs: [{ name: 'test', conclusion: 'failure', log: LOG, ...job }],
        ...run,
      });
      if (scene.also) {
        const id = state.runs.length + 1;
        state.runs.push({ id, name: 'Deploy', sha, status: scene.also });
      }
    }
    // Commits of one second can be the same, so build the next on another base.
    if (!scene.direct && !advanced) {
      advanced = true;
      await move();
    }
    failed.push(sha);
    throw new RequiredCIFailed('test');
  };
  await repo.work('switch', '-qC', 'one', start);
  await repo.commit('one', { one: 'one\n' });
  const item = await repo.submit(start);
  await repo.review(item);
  if (!scene.direct) {
    await move();
  }
  /** @returns {Promise<Job[]>} Jobs that looked for a cause */
  const looks = async () => {
    const rows = await t.store.all(
      "SELECT id FROM jobs WHERE created_by = 'ci-repair' ORDER BY id"
    );
    return Promise.all(rows.map(row => repo.jobs.get(String(row.id))));
  };
  /** Run what is queued. The job that looks answers as `answer` says. */
  const work = async () => {
    /** @type {(Job & {leaseToken:string})[]} */
    const looking = [];
    await repo.serve(undefined, leased => {
      const look = Boolean(leased.metadata.ciEntry);
      if (look) {
        looking.push(/** @type {Job & {leaseToken:string}} */ (leased));
      }
      return look;
    });
    for (const { id, leaseToken } of looking) {
      await t.services.queue.complete(id, leaseToken, { resultText: answer });
    }
  };
  /** Passes of the queue, a minute apart, with its workers. */
  const passes = async (count = 14) => {
    for (let i = 0; i < count; i++) {
      await processProject(repo.ctx, repo.p);
      await work();
      t.clock.advance(MINUTE);
    }
  };
  const entry = async () => {
    const entries = await entriesOf(repo);
    const found = entries.get(item.id);
    assert.ok(found);
    return found;
  };
  /** @returns {Promise<string[]>} What people were told about the entry */
  const alerts = async () => {
    const rows = await t.store.all(
      "SELECT data FROM events WHERE type = 'alert' ORDER BY id"
    );
    return rows
      .map(row => fromJson(row.data, {}))
      .filter(data => data.kind === 'merge.failure')
      .map(data => String(data.text));
  };
  /** @param {boolean} queueFixOnFailure - Setting */
  const turn = async queueFixOnFailure => {
    const { providerOverrides } = await t.services.projects.get(repo.p.id);
    const mergeQueue = {
      .../** @type {object} */ (providerOverrides.mergeQueue),
      queueFixOnFailure,
    };
    repo.p = await t.services.projects.update(repo.p.id, {
      providerOverrides: { ...providerOverrides, mergeQueue },
    });
  };
  /** Pass until the job that looks is queued, and leave it there.
   * @returns {Promise<Job>} It */
  const untilLooked = async () => {
    for (let i = 0; i < 6; i++) {
      await processProject(repo.ctx, repo.p);
      const [found] = await looks();
      if (found) {
        return found;
      }
      await work();
    }
    assert.fail('No job looked');
  };
  const scenes = { repo, state, failed, work, passes, entry, looks, alerts };
  return { ...scenes, move, turn, untilLooked };
}

for (const driver of DRIVERS) {
  describe(`Cause of a red required check before a fix (${driver})`, () => {
    it('tells a person about a bill, without any job', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, { job: { ran: false, notes: [BILLING] } });
      await scene.passes();
      const entry = await scene.entry();
      assert.equal(entry.state, 'failed');
      assert.equal(entry.fix, undefined);
      assert.equal(entry.needsPerson, true);
      assert.ok(entry.reason?.endsWith(WHY.account), entry.reason);
      const looks = await scene.looks();
      assert.equal(looks.length, 0);
      const alerts = await scene.alerts();
      assert.equal(alerts.filter(a => a.includes(WHY.account)).length, 1);
    });

    it('runs the checks once more after a lost runner, then tells', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, { job: { notes: [LOST_RUNNER] } });
      await scene.passes();
      const entry = await scene.entry();
      assert.ok(entry.ciRepeated);
      assert.equal(entry.fix, undefined);
      assert.ok(entry.reason?.endsWith(WHY.again), entry.reason);
      assert.equal(scene.state.runs.length, 2);
      const looks = await scene.looks();
      assert.equal(looks.length, 0);
    });

    it('repeats only once when a rebuild meets a lost connection', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, {
        job: { notes: [LOST_RUNNER] },
        drops: true,
      });
      await scene.passes(20);
      const entry = await scene.entry();
      assert.ok(entry.reason?.endsWith(WHY.again), entry.reason);
      assert.equal(scene.failed.length, 2);
    });

    it('repeats only once when the target moves meanwhile', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, { job: { notes: [LOST_RUNNER] } });
      let moved = false;
      for (let i = 0; i < 20; i++) {
        await scene.passes(1);
        const found = await scene.entry();
        if (!moved && found.ciRepeated && found.state !== 'failed') {
          await scene.move();
          moved = true;
        }
      }
      assert.ok(moved);
      const entry = await scene.entry();
      assert.ok(entry.reason?.endsWith(WHY.again), entry.reason);
      assert.equal(scene.failed.length, 2);
      await control(
        scene.repo.ctx,
        { action: 'retry', id: entry.id },
        'person:operator',
        true
      );
      const retried = await scene.entry();
      assert.equal(retried.ciRepeated, undefined);
    });

    it('says that GitHub did not run the reviewed commit again', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, {
        job: { notes: [LOST_RUNNER] },
        direct: true,
      });
      await scene.passes();
      const entry = await scene.entry();
      assert.equal(entry.direct, true);
      assert.equal(entry.ciRepeated, undefined);
      assert.ok(entry.reason?.endsWith(WHY.same), entry.reason);
    });

    it('asks once a minute and finds its job by id', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, {});
      const look = await scene.untilLooked();
      const { ciCause } = await scene.entry();
      assert.equal(ciCause?.job, look.id);
      const { ci } = t.services;
      const asked = mock.method(ci, 'cause');
      for (let i = 0; i < 4; i++) {
        await processProject(scene.repo.ctx, scene.repo.p);
      }
      assert.equal(asked.mock.callCount(), 0);
      t.clock.advance(MINUTE);
      await processProject(scene.repo.ctx, scene.repo.p);
      assert.equal(asked.mock.callCount(), 1);
      assert.equal(asked.mock.calls[0].arguments[1].job, look.id);
    });

    it('does not wait without end for a parked job', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, {});
      const look = await scene.untilLooked();
      await t.store.run("UPDATE jobs SET state = 'parked' WHERE id = ?", [
        look.id,
      ]);
      t.clock.advance(6 * 60 * MINUTE);
      await scene.passes(2);
      const entry = await scene.entry();
      assert.ok(entry.reason?.endsWith(WHY.late), entry.reason);
      const ended = await scene.repo.jobs.get(look.id);
      assert.equal(ended.state, 'cancelled');
    });

    it('counts no time while the setting was off', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, {});
      scene.state.broken.runs = 503;
      await scene.passes();
      await scene.turn(false);
      await scene.passes(1);
      t.clock.advance(7 * 60 * MINUTE);
      await scene.turn(true);
      await scene.passes(2);
      const entry = await scene.entry();
      assert.equal(entry.needsPerson, undefined, entry.reason);
    });

    it('says why it waits for a node of another release, then tells', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, {});
      await t.store.run(
        `INSERT INTO nodes (id, name, role, version, started_at, last_seen_at)
         VALUES ('old', 'attic', 'member', '0.0.1', 1, 1)`
      );
      await scene.passes();
      const waiting = await scene.entry();
      assert.match(String(waiting.reason), /attic runs Vespiary 0\.0\.1/);
      assert.equal(waiting.needsPerson, undefined);
      t.clock.advance(6 * 60 * MINUTE);
      await scene.passes(3);
      const entry = await scene.entry();
      assert.ok(entry.reason?.endsWith(WHY.release), entry.reason);
      const alerts = await scene.alerts();
      assert.equal(alerts.filter(a => a.includes(WHY.release)).length, 1);
    });

    it('lands work whose checks pass the second time', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, {
        job: { notes: [LOST_RUNNER] },
        once: true,
      });
      await scene.passes();
      const entry = await scene.entry();
      assert.equal(entry.state, 'landed', entry.reason);
    });

    it('looks for nothing while reviews are paused', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, { answer: 'Step 1: machine' });
      const { settings } = t.services;
      await settings.update('swarm', { review: { paused: true } });
      await scene.passes();
      t.clock.advance(7 * 60 * MINUTE);
      await scene.passes(2);
      const waiting = await scene.entry();
      assert.equal(waiting.needsPerson, undefined);
      const none = await scene.looks();
      assert.equal(none.length, 0);
      await settings.update('swarm', { review: { paused: false } });
      await scene.passes();
      const entry = await scene.entry();
      assert.ok(entry.reason?.endsWith(WHY.machine), entry.reason);
    });

    it('starts the fix only after a job saw broken code', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, { answer: 'Found it.\nStep 1: code' });
      await scene.untilLooked();
      const waiting = await scene.entry();
      assert.equal(waiting.fix, undefined);
      assert.match(String(waiting.reason), /finding out why/);
      const [look] = await scene.looks();
      assert.equal(look.mode, 'ro');
      assert.equal(look.baseRef, waiting.candidate);
      assert.match(look.prompt, /ECONNRESET/);
      await scene.passes(4);
      const entry = await scene.entry();
      assert.ok(entry.fix, entry.reason);
      const fix = await scene.repo.jobs.get(entry.fix);
      assert.match(fix.prompt, /Required CI failed: test/);
      assert.doesNotMatch(fix.prompt, /ECONNRESET|finding out/);
      const looks = await scene.looks();
      assert.equal(looks.length, 1);
    });

    for (const [answer, told] of /** @type {const} */ ([
      ['Step 1: machine', WHY.machine],
      ['Step 1: account', WHY.account],
      ['I do not know.', WHY.unsure],
      ['Step 1: flaky', WHY.again],
    ])) {
      it(`starts no fix after the answer "${answer}"`, async () => {
        await using t = await createTestServices({ driver });
        const scene = await red(t, { answer });
        await scene.passes(24);
        const entry = await scene.entry();
        assert.equal(entry.fix, undefined);
        assert.ok(entry.reason?.endsWith(told), entry.reason);
        const looks = await scene.looks();
        assert.equal(looks.length, told === WHY.again ? 2 : 1);
      });
    }

    it('stops looking once a person queued a fix', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, {});
      await scene.untilLooked();
      const { id, reason } = await scene.entry();
      assert.match(String(reason), /finding out why/);
      const command = { action: /** @type {const} */ ('fix'), id };
      await control(scene.repo.ctx, command, 'person:operator', true);
      await processProject(scene.repo.ctx, scene.repo.p);
      const entry = await scene.entry();
      assert.ok(entry.fix);
      assert.doesNotMatch(String(entry.reason), /finding out why/);
      const [look] = await scene.looks();
      assert.equal(look.state, 'cancelled');
    });

    for (const action of /** @type {const} */ ([
      'remove',
      'retry',
      'remove-failed',
      'retry-failed',
    ])) {
      it(`drops the queued look on ${action}, which then counts for nothing`, async () => {
        await using t = await createTestServices({ driver });
        const scene = await red(t, {});
        const look = await scene.untilLooked();
        const { id } = await scene.entry();
        const target = action.endsWith('-failed') ? scene.repo.p.id : id;
        await control(
          scene.repo.ctx,
          { action, id: target },
          'person:operator',
          true
        );
        const dropped = await scene.repo.jobs.get(look.id);
        assert.equal(dropped.state, 'cancelled');
        const used = await repairUsage(
          { store: t.store, clock: t.clock },
          scene.repo.p.id,
          ''
        );
        assert.equal(used.looks, 0);
        assert.equal(used.day, 1);
      });
    }

    it('keeps the queued look when a person pauses the queue', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, {});
      const look = await scene.untilLooked();
      const command = { action: /** @type {const} */ ('pause') };
      await control(
        scene.repo.ctx,
        { ...command, id: scene.repo.p.id },
        'person:operator',
        true
      );
      const kept = await scene.repo.jobs.get(look.id);
      assert.equal(kept.state, 'queued');
    });

    it('does not wait for another run that still goes', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, { also: 'waiting' });
      await scene.untilLooked();
      const looks = await scene.looks();
      assert.equal(looks.length, 1);
    });

    it('waits while the run of the check still goes', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, { run: { status: 'in_progress' } });
      await scene.passes(3);
      const entry = await scene.entry();
      assert.equal(entry.needsPerson, undefined, entry.reason);
    });

    it('leaves what failed before the setting was on', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, { job: { notes: [BILLING], ran: false } });
      await scene.turn(false);
      await scene.passes();
      t.clock.advance(7 * 60 * MINUTE);
      await scene.turn(true);
      await scene.passes(3);
      const entry = await scene.entry();
      assert.equal(entry.state, 'failed');
      assert.equal(entry.needsPerson, undefined);
      assert.equal(entry.reason, 'Required CI failed: test');
    });

    it('takes no run that a push did not start', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, { run: { event: 'pull_request' } });
      await scene.passes();
      const entry = await scene.entry();
      assert.equal(entry.fix, undefined);
      assert.ok(entry.reason?.endsWith(WHY.unsure), entry.reason);
      const looks = await scene.looks();
      assert.equal(looks.length, 0);
    });

    it('leaves the looks after a landing out of its three', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, {});
      for (let i = 0; i < 3; i++) {
        await t.services.queue.enqueue(
          {
            project: scene.repo.p.id,
            title: 'look after a landing',
            prompt: 'look',
            mode: 'ro',
            metadata: { ciRepair: `repair-${i}` },
          },
          { by: 'ci-repair' }
        );
      }
      await scene.passes(6);
      const { ciCause, reason } = await scene.entry();
      assert.ok(ciCause?.job, reason);
    });

    it('starts no job beyond the causes of a day', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, {});
      for (let i = 0; i < 3; i++) {
        await t.services.queue.enqueue(
          {
            project: scene.repo.p.id,
            title: 'earlier look',
            prompt: 'look',
            mode: 'ro',
            metadata: { ciEntry: `earlier-${i}` },
          },
          { by: 'ci-repair' }
        );
      }
      await scene.passes();
      const entry = await scene.entry();
      assert.equal(entry.fix, undefined);
      assert.ok(entry.reason?.endsWith(WHY.causes), entry.reason);
    });

    it('gives up after six hours without an answer of GitHub', async () => {
      await using t = await createTestServices({ driver });
      const scene = await red(t, {});
      scene.state.broken.runs = 503;
      await scene.passes();
      const waiting = await scene.entry();
      assert.equal(waiting.needsPerson, undefined);
      t.clock.advance(6 * 60 * MINUTE);
      await scene.passes(2);
      const entry = await scene.entry();
      assert.equal(entry.fix, undefined);
      assert.ok(entry.reason?.endsWith(WHY.late), entry.reason);
    });
  });
}
