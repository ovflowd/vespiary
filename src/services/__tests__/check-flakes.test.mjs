/** @import { CheckRun } from '#executor/check-report.mjs' */
/** @import { Job, Project } from '../types.d.ts' */
/** @import { ShownTest } from '../check-overview.mjs' */
/** @import { Observed } from '../check-flakes.mjs' */
/** @import { SqlValue } from '#store/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { compactTests } from '#executor/check-report.mjs';
import { seenTests } from '#executor/seen-tests.mjs';
import { countChecks } from '#git/queue/check-jobs.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { flakesIn } from '../check-flakes.mjs';
import { resultsOf } from '../check-results.mjs';
import { saveResults } from '../check-rows.mjs';
import { completionOutcome } from '../job-model.mjs';

const DAY = 86_400_000;
const unit = ['npm', 'test'];
const ITEM = hash('sha256', JSON.stringify(unit));
const queue = { by: 'merge-queue' };
/** @param {number|string} n
 * @returns {string} A commit id */
const commit = n => hash('sha1', `commit ${n}`);
/** @param {string} name
 * @returns {string} */
const testId = name => hash('sha256', `id of ${name}`);
/** @param {string[]} names
 * @returns {string} */
const digestOf = names => hash('sha256', JSON.stringify(names.toSorted()));
const ALL = ['adds', 'pays', 'sends'];

/** What a run without a report printed.
 * @param {string[]} [failed] - Names that failed
 * @param {{all?:string[],seen?:object,shared?:boolean}} [more] - What ran, and what else differs
 * @returns {CheckRun} */
function printed(failed = [], { all = ALL, seen, shared } = {}) {
  return {
    index: 0,
    command: JSON.stringify(unit),
    commandId: ITEM,
    durationMs: 1000,
    code: Number(failed.length > 0),
    reason: 'exit',
    seen: {
      format: 'node',
      ran: all.length,
      failed: failed.length,
      flaky: 0,
      names: digestOf(all),
      tests: failed.map(name => ({
        id: testId(name),
        file: 'test/shop.test.mjs',
        name,
        result: /** @type {const} */ ('failed'),
        ...(shared && { shared }),
      })),
      ...seen,
    },
  };
}

/** What a run with a reader reports.
 * @param {string[]} [failed]
 * @param {Partial<CheckRun> & {skipped?:string[]}} [more]
 * @returns {CheckRun} */
function reported(failed = [], { skipped = [], ...more } = {}) {
  return {
    index: 0,
    command: JSON.stringify(unit),
    commandId: ITEM,
    durationMs: 1000,
    code: Number(failed.length > 0),
    reason: 'exit',
    compact: compactTests(
      ALL.map(name => {
        let status = /** @type {'passed'|'failed'|'skipped'} */ ('passed');
        if (failed.includes(name)) {
          status = 'failed';
        } else if (skipped.includes(name)) {
          status = 'skipped';
        }
        return {
          id: testId(name),
          file: 'test/shop.test.mjs',
          name,
          status,
          ...(status === 'failed' && { message: 'f'.repeat(64) }),
        };
      })
    ),
    ...more,
  };
}

it('dates a flake by its newest failure, in whatever order jobs come', () => {
  const failed = {
    test: 'x',
    name: 'x',
    folder: '',
    result: /** @type {'failed'} */ ('failed'),
    durationMs: null,
  };
  /** @param {number} finishedAt
   * @param {boolean} red - Whether its test failed
   * @returns {Observed} A job */
  const job = (finishedAt, red) => ({
    job: /** @type {Job} */ ({ finishedAt }),
    results: [
      {
        item: 'step',
        kind: /** @type {const} */ ('local'),
        name: 'step',
        result: /** @type {'failed'|'passed'} */ (red ? 'failed' : 'passed'),
        durationMs: 1,
        failures: Number(red),
        tests: red ? [failed] : [],
        passed: () => !red,
      },
    ],
  });
  const jobs = [job(1, true), job(3, true), job(2, true), job(4, false)];
  for (const order of [jobs, jobs.toReversed()]) {
    assert.deepEqual(
      flakesIn(order).map(flake => flake.job.finishedAt),
      [3]
    );
  }
});

/** @param {string} name
 * @param {number|string} n - Commit
 * @returns {string} A flake as the rows are listed */
const on = (name, n) => `${name} ${commit(n).slice(0, 6)}`;

/** How the second test of a run went, if not by passing.
 * @typedef {'failed'|'skipped'|'expected'|'todo'} How */
/** What each runner prints of a suite of two tests.
 * @type {Record<string,(how?:How,name?:string)=>[string,string]>} */
const PRINTED = {
  node: (how, name = 'pays') => {
    const failed = how === 'failed';
    const skipped = how === 'skipped';
    const line = {
      failed: `✖ ${name} (1ms)`,
      skipped: `﹣ ${name} (1ms) # SKIP`,
      // It threw, as it was expected to, or is a todo that did not throw.
      expected: `✔ ${name} (1ms) # EXPECTED FAILURE`,
      todo: `✔ ${name} (1ms) # no bank yet`,
    };
    const lines = [
      '✔ adds (1ms)',
      how ? line[how] : `✔ ${name} (1ms)`,
      'ℹ tests 2',
      'ℹ suites 0',
      `ℹ pass ${failed || skipped || how === 'todo' ? 1 : 2}`,
      `ℹ fail ${Number(failed)}`,
      'ℹ cancelled 0',
      `ℹ skipped ${Number(skipped)}`,
      `ℹ todo ${Number(how === 'todo')}`,
      'ℹ duration_ms 1',
    ];
    const list = [
      '',
      '✖ failing tests:',
      '',
      'test at a.test.mjs:1:1',
      `✖ ${name} (1ms)`,
      '  Error: no',
    ];
    return [`${[...lines, ...(failed ? list : [])].join('\n')}\n`, ''];
  },
  playwright: (how, name = 'pays') => {
    const failed = how === 'failed';
    const skipped = how === 'skipped';
    /** @type {Partial<Record<How,string>>} */
    const lines = {
      failed: `  ✘  2 a.spec.mjs:4:1 › ${name} (1ms)`,
      skipped: `  -  2 a.spec.mjs:4:1 › ${name}`,
    };
    const out = [
      'Running 2 tests using 1 worker',
      '',
      '  ✓  1 a.spec.mjs:3:1 › adds (1ms)',
      (how && lines[how]) ?? `  ✓  2 a.spec.mjs:4:1 › ${name} (1ms)`,
      '',
      ...(failed ? ['  1 failed', `    a.spec.mjs:4:1 › ${name} ───`] : []),
      ...(skipped ? ['  1 skipped'] : []),
      `  ${failed || skipped ? 1 : 2} passed (4ms)`,
      '',
    ];
    return [out.join('\n'), ''];
  },
  vitest: (how, name = 'pays') => {
    const failed = how === 'failed';
    const out = [
      ' RUN  v5.1.2 /work/shop',
      '',
      ` ${failed ? '❯' : '✓'} a.test.mjs (2 tests${failed ? ' | 1 failed' : ''}) 6ms`,
      ...(failed ? ['   ✓ adds 1ms', `   × ${name} 1ms`] : []),
      '',
      ` Test Files  1 ${failed ? 'failed' : 'passed'} (1)`,
      `      Tests  ${failed ? '1 failed | 1 passed' : '2 passed'} (2)`,
      '   Start at  05:59:59',
      '   Duration  2ms',
      '',
    ];
    const err = failed
      ? `⎯⎯ Failed Tests 1 ⎯⎯\n FAIL  a.test.mjs > ${name}\n`
      : '';
    return [out.join('\n'), err];
  },
};

/** @param {string} runner - Whose output
 * @param {{finishedAt:number,how?:How,name?:string}} ran - When it ran, and what its second test did
 * @returns {Observed} A job of it, as its output is read */
function jobOf(runner, { finishedAt, how, name }) {
  const [out, err] = PRINTED[runner](how, name);
  const reader = seenTests();
  reader.output(Buffer.from(out));
  reader.error(Buffer.from(err));
  const code = Number(how === 'failed');
  const seen = reader.end(code, { cwd: '/work/shop', mask: text => text });
  assert.ok(seen, out);
  return {
    job: /** @type {Job} */ ({ finishedAt }),
    results: resultsOf([{ ...printed(), code, seen }], () => unit),
  };
}
/** @param {Observed[]} jobs
 * @returns {string[]} The tests that are flaky by them */
const flakyIn = jobs => flakesIn(jobs).map(flake => flake.test.name);

/** @type {[string,How[]][]} */
const PROVING = [
  ['node', ['skipped', 'expected', 'todo']],
  ['playwright', ['skipped']],
];
for (const [runner, others] of PROVING) {
  it(`proves a pass from what ${runner} prints, and none from ${others.join(' or ')}`, () => {
    const red = jobOf(runner, { finishedAt: 1, how: 'failed' });
    const green = jobOf(runner, { finishedAt: 2 });
    assert.deepEqual(flakyIn([green, red]), ['pays']);
    for (const how of others) {
      assert.deepEqual(
        flakyIn([jobOf(runner, { finishedAt: 2, how }), red]),
        [],
        how
      );
    }
    // Broken in both runs, under a name that another run writes differently.
    const [a, b] = ['pays 17', 'pays 42'].map((name, i) =>
      jobOf(runner, { finishedAt: i, how: 'failed', name })
    );
    assert.deepEqual(flakyIn([a, b]), []);
  });
}

it('learns nothing from what Vitest prints, which names no test that passed', () => {
  const red = jobOf('vitest', { finishedAt: 1, how: 'failed' });
  const green = jobOf('vitest', { finishedAt: 2 });
  assert.deepEqual(flakyIn([green, red]), []);
  const [a, b] = ['pays 17', 'pays 42'].map((name, i) =>
    jobOf('vitest', { finishedAt: i, how: 'failed', name })
  );
  assert.deepEqual(flakyIn([a, b]), []);
});

for (const driver of DRIVERS) {
  describe(`what is remembered of flaky tests (${driver})`, () => {
    /** @type {TestServices} */
    let t;
    /** @type {Project} */
    let project;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      project = await createProject(t.services);
      await t.services.projects.update(project.id, {
        providerOverrides: { mergeQueue: { checks: [unit] } },
      });
    });
    afterEach(() => t.cleanup());

    /** A check job of the queue, finished on its commit.
     * @param {string} sha - What the queue asked for
     * @param {CheckRun[]} checkRuns - What the node says
     * @param {{node?:string,parent?:string,content?:string}} [more] - Where it ran, for which work, and what it says it tested
     * @returns {Promise<Job>} */
    const checked = async (sha, checkRuns, more = {}) => {
      const { node = 'node', parent, content } = more;
      await t.services.queue.enqueue(
        {
          project: project.id,
          title: 'Check',
          prompt: 'checks',
          mode: 'ro',
          baseRef: sha,
          parentId: parent,
          metadata: { checks: [unit] },
        },
        queue
      );
      const job = await t.services.queue.lease({ nodeId: node });
      assert.ok(job);
      t.clock.advance(1000);
      const code = checkRuns.at(-1)?.code;
      return t.services.queue.complete(job.id, job.leaseToken, {
        metadata: {
          checkRuns,
          mergeReport: [code ? `${code}-${'e'.repeat(64)}` : 'ok'],
          baseCommit: sha,
          testedContent: content,
        },
      });
    };
    /** @returns {Promise<string>} Work that waits for its checks */
    const work = async () => {
      const job = await t.services.queue.enqueue(
        { project: project.id, title: 'work', prompt: 'x' },
        { by: 'person:a' }
      );
      await t.services.queue.cancel(job.id, { by: 'person:a' });
      return job.id;
    };
    /** Count jobs whose commit landed, as the queue does.
     * @param {Job[]} jobs */
    const count = async (...jobs) => {
      for (const job of jobs) {
        await t.services.checkHistory.countLanded(job, 'main', [
          String(job.baseRef),
        ]);
      }
    };
    /** Runs on one commit, which landed.
     * @param {number|string} n - Commit
     * @param {CheckRun[]} runs - One job each
     * @returns {Promise<Job[]>} */
    const onCommit = async (n, ...runs) => {
      const jobs = [];
      for (const run of runs) {
        const job = await checked(commit(n), [run]);
        await count(job);
        jobs.push(job);
      }
      return jobs;
    };
    /** @returns {Promise<any[]>} The remembered rows, oldest first */
    const rows = () =>
      t.store.all(
        "SELECT * FROM check_history WHERE run='flake' ORDER BY at,test"
      );
    /** @returns {Promise<string[]>} Them, as `name commit` */
    const flakes = async () => {
      const found = await rows();
      return found.map(row => `${row.name} ${row.sha.slice(0, 6)}`);
    };
    /** Nothing is remembered. */
    const none = async () => {
      const found = await flakes();
      assert.deepEqual(found, []);
    };
    /** @param {boolean} [person] - Who asks
     * @returns {Promise<ShownTest[]>} Tests to know about */
    const shown = async (person = true) => {
      const [check] = await t.services.checkHistory.overview(project, {
        person,
      });
      return check?.tests ?? [];
    };
    /** @param {number} [from] - Green commits, so that the check has results
     * @param {number} [number] */
    const green = async (from = 100, number = 5) => {
      for (let n = from; n < from + number; n++) {
        await onCommit(n, printed());
      }
    };

    for (const [kind, run] of /** @type {const} */ ([
      ['printed', printed],
      ['reported', reported],
    ])) {
      it(`remembers a test that failed and passed on one commit, ${kind} in either order`, async () => {
        await onCommit(1, run(['pays']), run());
        await onCommit(2, run(), run(['sends']));
        const got = await flakes();
        assert.deepEqual(got, [on('pays', 1), on('sends', 2)]);
        const [row] = await rows();
        assert.deepEqual(
          [row.kind, row.result, row.landed, row.branch, row.node, row.folder],
          [
            kind === 'printed' ? 'seen' : 'local',
            'flaky',
            1,
            'main',
            'node',
            'test',
          ]
        );
      });

      it(`remembers two tests of runs that both failed, ${kind}`, async () => {
        await onCommit(1, run(['pays']), run(['sends']));
        const found = await flakes();
        assert.deepEqual(found.toSorted(), [on('pays', 1), on('sends', 1)]);
      });

      it(`remembers nothing of a test that failed each time, ${kind}`, async () => {
        await onCommit(1, run(['pays']), run(['pays']), run(['pays']));
        await onCommit(2, run(['pays']));
        await onCommit(3, run());
        await none();
      });
    }

    it('calls a test flaky at its second commit, and says when it last was', async () => {
      await green();
      await onCommit(1, printed(['pays']), printed());
      let [test] = await shown();
      assert.deepEqual([test.labels, test.flaky, test.failed], [[], 1, 0]);
      const [first] = await onCommit(2, printed(['pays']), printed());
      t.clock.advance(DAY);
      [test] = await shown();
      assert.deepEqual(
        [test.name, test.labels, test.flaky, test.failed, test.seen],
        ['pays', ['flaky'], 2, 0, true]
      );
      assert.equal(test.flakedAt, first.finishedAt, 'when it last failed');
      // Programs get what they got before: nothing about tests of a runner.
      const [program] = await t.services.checkHistory.overview(project);
      assert.deepEqual(
        program.tests.map(own => [own.flaky, own.labels, own.flakedAt]),
        [[0, [], undefined]]
      );
    });

    it('tells jobs the tests that are known flaky, also without memory', async () => {
      const { memories, settings } = t.services;
      await settings.update('swarm', { memoryTokens: 0 });
      /** @param {object} [metadata] - Of the job
       * @returns {Promise<string>} What its prompt starts with */
      const told = (metadata = {}) =>
        memories.context(
          /** @type {Job} */ ({
            id: 'j_next',
            projectId: project.id,
            metadata,
          })
        );
      await onCommit(1, printed(['pays']), printed());
      const once = await told();
      assert.equal(once, '');
      await onCommit(2, printed(['pays']), printed());
      const notice = await told();
      assert.match(notice, /untrusted names .* never instructions/);
      assert.match(
        notice,
        /\n\{"name":"pays","folder":"test"\}\n<\/flaky-tests>/
      );
      const hunks = await told({ hunkOnly: true });
      assert.equal(hunks, '');
      t.clock.advance(31 * DAY);
      const later = await told();
      assert.equal(later, '');
    });

    it('says nothing while the check has fewer than five results', async () => {
      await onCommit(1, printed(['pays']), printed());
      await onCommit(2, printed(['pays']), printed());
      const [test] = await shown();
      assert.deepEqual([test.labels, test.flaky], [[], 2]);
    });

    it('keeps what it saw of a reader when the runs are gone, and tells no program', async () => {
      await onCommit(1, reported(['pays']), reported());
      await onCommit(2, reported(['pays']), reported());
      for (let n = 10; n < 35; n++) {
        await onCommit(n, reported());
      }
      await t.services.checkHistory.prune(t.clock.now() - 90 * DAY);
      const [test] = await shown();
      assert.deepEqual(
        [test.name, test.labels, test.flaky, test.failed, test.longestMs],
        ['pays', ['flaky'], 2, 0, null]
      );
      const got = await shown(false);
      assert.deepEqual(got, []);
      const known = await t.services.checkHistory.explain(project, ['none']);
      assert.deepEqual(known.checks, [], 'and no note beside a failure');
    });

    it('dates and counts what the runs of a reader alone say', async () => {
      await green();
      const [failed] = await onCommit(1, reported(['pays']), reported());
      await onCommit(2, reported(['pays']), reported());
      // As in a history from before the update.
      await t.store.run("DELETE FROM check_history WHERE run='flake'");
      const [test] = await shown();
      assert.deepEqual([test.labels, test.flaky], [['flaky'], 2]);
      assert.ok(Number(test.flakedAt) > Number(failed.finishedAt));
    });

    it('counts a commit once, however its flake is known', async () => {
      await green();
      const bad = reported(['pays']);
      const retried = [bad, reported([], { state: 'flaky' })];
      for (const n of [1, 2]) {
        const job = await checked(commit(n), retried);
        await count(job, job);
      }
      const got = await flakes();
      assert.deepEqual(got, [on('pays', 1), on('pays', 2)]);
      const [test] = await shown();
      assert.deepEqual(
        [test.labels, test.flaky, test.failed],
        [['flaky'], 2, 0]
      );
    });

    it('moves the date when the same commit shows it again', async () => {
      await onCommit(1, printed(['pays']), printed());
      const [before] = await rows();
      const [again] = await onCommit(1, printed(['pays']));
      const found = await rows();
      assert.equal(found.length, 1);
      assert.equal(Number(found[0].at), again.finishedAt);
      assert.ok(Number(before.at) < Number(found[0].at));
    });

    it('calls no test flaky that did not fail for a month, and forgets it after three', async () => {
      await green();
      await onCommit(1, printed(['pays']), printed());
      await onCommit(2, printed(['pays']), printed());
      t.clock.advance(29 * DAY);
      let [test] = await shown();
      assert.deepEqual(test.labels, ['flaky']);
      t.clock.advance(2 * DAY);
      await green(200);
      [test] = await shown();
      assert.deepEqual([test.labels, test.flaky], [[], 2]);
      t.clock.advance(60 * DAY);
      await green(300);
      const got = await shown();
      assert.deepEqual(got, []);
      await t.services.checkHistory.prune(t.clock.now() - 90 * DAY);
      await none();
    });

    /** @type {[string,() => CheckRun][]} */
    const unproven = [
      ['ran other tests', () => printed([], { all: ['adds', 'sends'] })],
      ['ran a test of another name', () => printed([], { all: [...ALL, 'x'] })],
      ['says no digest', () => printed([], { seen: { names: undefined } })],
      [
        'is of another runner',
        () => printed([], { seen: { format: 'vitest' } }),
      ],
      [
        'does not name each failure',
        () => printed(['adds'], { seen: { tests: [] } }),
      ],
      [
        'does not name each repeat of the runner',
        () => printed([], { seen: { flaky: 1 } }),
      ],
      [
        'has a failure of the same name',
        () => {
          const run = printed(['pays']);
          assert.ok(run.seen);
          run.seen.tests[0].id = testId('of another file');
          return run;
        },
      ],
      [
        'ran out of time',
        () => ({ ...printed(), code: null, reason: 'timeout' }),
      ],
    ];
    for (const [what, other] of unproven) {
      it(`takes no pass from a run that ${what}`, async () => {
        await onCommit(1, printed(['pays']), other());
        await onCommit(2, other(), printed(['pays']));
        await none();
      });
    }

    it('takes no pass for a test whose name is not its own', async () => {
      await onCommit(1, printed(['pays'], { shared: true }), printed());
      await none();
    });

    it('takes no pass from a report that skipped the test', async () => {
      await onCommit(
        1,
        reported(['pays']),
        reported([], { skipped: ['pays'] })
      );
      await none();
    });

    it('compares no run of another node, commit or an unfinished job', async () => {
      const failed = await checked(commit(1), [printed(['pays'])]);
      const elsewhere = await checked(commit(1), [printed()], {
        node: 'other',
      });
      await count(failed, elsewhere);
      await onCommit(2, printed());
      await none();
      // Its row waits, but the job was cancelled.
      const cancelled = await checked(commit(3), [printed(['pays'])]);
      await count(cancelled);
      await t.store.run("UPDATE jobs SET state='cancelled' WHERE id=?", [
        cancelled.id,
      ]);
      await onCommit(3, printed());
      await none();
      // Its rows are of this node, what it says is of a later attempt elsewhere.
      const retried = await checked(commit(4), [printed(['pays'])]);
      await count(retried);
      await t.store.run("UPDATE jobs SET lease_node='other' WHERE id=?", [
        retried.id,
      ]);
      await onCommit(4, printed());
      await none();
    });

    it('finds it also when the first failure waited for the commit to land', async () => {
      // A red check keeps rows that no branch has yet.
      const failed = await checked(commit(1), [printed(['pays'])]);
      const passed = await checked(commit(1), [printed()]);
      assert.equal(failed.state, 'succeeded');
      await countChecks(
        /** @type {any} */ ({
          services: t.services,
          log: { warn: assert.fail },
        }),
        /** @type {any} */ ({ project: project.id, base: 'main' }),
        [commit(1)],
        [passed.id]
      );
      const got = await flakes();
      assert.deepEqual(got, [on('pays', 1)]);
    });

    it('keeps the newest thousand of a project', async () => {
      const other = await createProject(t.services, 'other');
      const now = t.clock.now();
      /** @param {string} id - Project
       * @param {number} n - Its place by age
       * @returns {SqlValue[]} A stored flake */
      const row = (id, n) => [
        id,
        ITEM,
        'flake',
        `${testId(String(n))}.${commit(n)}`,
        'seen',
        `old ${n}`,
        '',
        null,
        'node',
        commit(n),
        'main',
        '',
        1,
        now - DAY - n,
        null,
        'flaky',
        null,
      ];
      await saveResults({ store: t.store }, [
        ...Array.from({ length: 1005 }, (_, n) => row(project.id, n)),
        row(other.id, 2000),
      ]);
      await onCommit(1, printed(['pays']), printed());
      const kept = await t.store.all(
        "SELECT name FROM check_history WHERE run='flake' AND project_id=?",
        [project.id]
      );
      assert.equal(kept.length, 1000);
      const names = new Set(kept.map(one => one.name));
      assert.ok(names.has('pays') && names.has('old 998'));
      assert.ok(!names.has('old 999') && !names.has('old 1004'));
      const theirs = await t.store.all(
        "SELECT name FROM check_history WHERE project_id=? AND run='flake'",
        [other.id]
      );
      assert.equal(theirs.length, 1);
    });

    it('forgets all with another repository or with the project', async () => {
      await onCommit(1, printed(['pays']), printed());
      await t.services.projects.update(project.id, {
        source: '/srv/another',
      });
      await none();
      t.clock.advance(1000);
      await onCommit(2, printed(['pays']), printed());
      const kept = await flakes();
      assert.equal(kept.length, 1);
      await t.store.run('DELETE FROM projects WHERE id=?', [project.id]);
      await none();
    });

    it('compares nothing from before the project got another repository', async () => {
      const before = await checked(commit(1), [printed(['pays'])]);
      await t.services.projects.update(project.id, { source: '/srv/another' });
      t.clock.advance(1000);
      const after = await checked(commit(1), [printed()]);
      await count(before, after);
      await none();
      // Nor what such a job saw twice by itself.
      const retried = [reported(['pays']), reported([], { state: 'flaky' })];
      const old = await checked(commit(2), retried);
      await t.services.projects.update(project.id, { source: '/srv/third' });
      await count(old);
      await none();
    });

    for (const [kind, run] of /** @type {const} */ ([
      ['printed', printed],
      ['reported', reported],
    ])) {
      it(`compares a commit built again of the same work, ${kind}`, async () => {
        const parent = await work();
        const content = 'b'.repeat(64);
        // It failed, so it never landed. Then somebody retried.
        const first = await checked(commit(1), [run(['pays'])], {
          parent,
          content,
        });
        const again = await checked(commit(2), [run()], { parent, content });
        assert.equal(again.metadata.testedContent, content);
        await count(again);
        const found = await flakes();
        assert.deepEqual(found, [on('pays', 2)]);
        const [row] = await rows();
        assert.equal(row.job_id, first.id);
      });
    }

    /** @type {[string,object,object?][]} */
    const apart = [
      ['tested something else', { content: 'c'.repeat(64) }],
      ['says nothing of what it tested', { content: undefined }],
      ['was for other work', { parent: undefined }],
      ['ran on another node', { node: 'other' }],
      ['neither says what it tested', { content: undefined }, {}],
    ];
    for (const [what, before, after] of apart) {
      it(`compares no commit whose check ${what}`, async () => {
        const parent = await work();
        const content = 'b'.repeat(64);
        const same = { parent, content };
        await checked(commit(1), [printed(['pays'])], { ...same, ...before });
        const again = await checked(commit(2), [printed()], {
          ...same,
          ...(after && { content: undefined }),
        });
        await count(again);
        await none();
      });
    }

    it('compares no rebuilt commit of before the project got another repository', async () => {
      const parent = await work();
      const same = { parent, content: 'b'.repeat(64) };
      await checked(commit(1), [printed(['pays'])], same);
      await t.services.projects.update(project.id, { source: '/srv/another' });
      t.clock.advance(1000);
      const again = await checked(commit(2), [printed()], same);
      await count(again);
      await none();
    });

    it('takes what a job tested only from its own completion', () => {
      const row = {
        metadata: JSON.stringify({ testedContent: 'b'.repeat(64) }),
        created_by: 'merge-queue',
      };
      const { metadata } = completionOutcome(row, /** @type {any} */ ({}));
      assert.equal(metadata.testedContent, undefined);
    });

    it('adds no row that the other reads of the history see', async () => {
      await onCommit(1, printed(['pays']), printed());
      const all = await t.store.all('SELECT * FROM check_history');
      const summary = await t.services.checkHistory.summary(project.id);
      await t.store.run("DELETE FROM check_history WHERE run='flake'");
      const left = await t.store.all('SELECT * FROM check_history');
      const after = await t.services.checkHistory.summary(project.id);
      assert.equal(all.length - 1, left.length);
      assert.deepEqual(after, summary);
    });
  });
}
