/** @import { FakeJob } from '#test/fake-actions.mjs' */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { labelsOf } from '#services/check-labels.mjs';
import { ciLab, green, sha } from '#test/ci-lab.mjs';
import { LOST_RUNNER, unpaid } from '#test/fake-actions.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { poll } from '../ci/observer.mjs';

const POLL_MS = 300000;
/** @param {string} name @param {Partial<FakeJob>} [more]
 * @returns {FakeJob} */
const red = (name, more) => ({ name, conclusion: 'failure', ...more });

/** @param {number} n - Minutes after ten
 * @returns {string} */
const minute = n =>
  new Date(Date.parse('2026-01-01T10:00:00Z') + n * 60_000).toISOString();

for (const driver of DRIVERS) {
  describe(`history of GitHub steps (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof ciLab>>} */
    let lab;

    beforeEach(async () => {
      lab = await ciLab(driver, {
        mergeQueue: { enabled: true, baseBranches: ['main', 'next'] },
      });
      await lab.t.services.projects.update(lab.project, { pushBranches: true });
      lab.push(1, [green('Old')]);
      await look();
    });
    afterEach(() => lab.t.cleanup());

    /** The next regular read. */
    const look = async () => {
      lab.t.clock.advance(POLL_MS);
      await poll(lab.ctx, true);
    };
    /** @returns {Promise<string[]>} */
    const kept = async () => {
      const rows = await lab.t.store.all(
        "SELECT * FROM check_history WHERE name<>'build.yml / Old' ORDER BY sha,name,at"
      );
      assert.ok(
        rows.every(row => row.kind === 'github' && !row.test && !row.node)
      );
      return rows.map(row =>
        [
          Number.parseInt(row.sha, 16),
          row.name,
          row.result,
          Number(row.duration_ms) / 1000,
          Number(row.landed),
        ].join(' ')
      );
    };

    /** @returns {Promise<string[]>} */
    const opened = async () => {
      const rows = await lab.t.store.all(
        'SELECT job FROM ci_steps ORDER BY job'
      );
      return rows.map(row => row.job);
    };

    it('keeps the result and time of each job, of green runs too', async () => {
      lab.state.asked = [];
      lab.push(2, [green('Linux'), { ...green('Lint'), took: 5 }]);
      lab.push(3, [red('Linux', { took: 90 }), green('Lint')], {
        branch: 'next',
      });
      lab.push(4, [{ name: 'Linux', conclusion: 'skipped' }], {
        conclusion: 'skipped',
      });
      await look();
      const rows = await kept();
      assert.deepEqual(rows, [
        '2 build.yml / Lint passed 5 1',
        '2 build.yml / Linux passed 60 1',
        '3 build.yml / Lint passed 60 1',
        '3 build.yml / Linux failed 90 1',
      ]);
      const branches = await lab.t.store.all(
        'SELECT DISTINCT sha,branch FROM check_history ORDER BY sha'
      );
      assert.deepEqual(
        branches.map(row => row.branch),
        ['main', 'main', 'next']
      );
      const read = lab.state.asked.filter(part => part === 'jobs');
      assert.equal(read.length, 2, 'the records and the history share a read');
    });

    it('counts only runs of this repository on a watched branch', async () => {
      const { push, state } = lab;
      push(2, [green('Linux')], { from: 9, event: 'push' });
      push(3, [green('Linux')], { event: 'pull_request' });
      push(4, [green('Linux')], { branch: 'topic' });
      push(5, [green('Linux')], { event: 'push' });
      state.gone.add(sha(5));
      push(6, [green('Linux')]);
      await look();
      const rows = await kept();
      assert.deepEqual(rows, ['6 build.yml / Linux passed 60 1']);
    });

    it('a second look, another daemon and a partial rerun add nothing twice', async () => {
      const { push, ctx, t, project, state } = lab;
      const run = push(2, [
        red('Linux', { start: '2026-01-01T10:00:00Z' }),
        { ...green('Lint'), start: '2026-01-01T10:00:01Z' },
      ]);
      await look();
      const first = await kept();
      assert.equal(first.length, 2);
      // Another daemon that saw nothing yet.
      await t.services.kv.delete('ci.seen', project);
      await look();
      await Promise.all([poll(ctx, true), poll(ctx, true)]);
      const again = await kept();
      assert.deepEqual(again, first);

      // GitHub lists the jobs it did not run again with their old times.
      Object.assign(run, {
        attempt: 2,
        conclusion: 'success',
        jobs: [
          { ...green('Linux'), start: '2026-01-01T11:00:00Z' },
          { ...green('Lint'), start: '2026-01-01T10:00:01Z' },
        ],
      });
      await look();
      const rerun = await kept();
      assert.deepEqual(rerun, [
        '2 build.yml / Lint passed 60 1',
        '2 build.yml / Linux failed 60 1',
        '2 build.yml / Linux passed 60 1',
      ]);
      const items = await t.services.checkHistory.summary(project);
      const linux = items.find(item => item.name.endsWith('Linux'));
      assert.equal(linux?.flaky, 1);
      assert.ok(state.asked.length > 0);
    });

    it('a lost runner and a time limit are unclear, an unpaid bill is nothing', async () => {
      lab.push(2, [
        unpaid('Bill'),
        red('Lost', { notes: [LOST_RUNNER] }),
        red('Gone', { cut: true }),
        { name: 'Late', conclusion: 'timed_out' },
        red('Broken'),
        { name: 'Stopped', conclusion: 'cancelled' },
        { name: 'Skipped', conclusion: 'skipped' },
        red('Never', { ran: false }),
      ]);
      await look();
      const rows = await kept();
      assert.deepEqual(rows, [
        '2 build.yml / Broken failed 60 1',
        '2 build.yml / Gone unclear 0 1',
        '2 build.yml / Late unclear 0 1',
        '2 build.yml / Lost unclear 0 1',
      ]);
      const items = await lab.t.services.checkHistory.summary(lab.project);
      const lost = items.find(item => item.name.endsWith('Lost'));
      assert.deepEqual([lost?.runs, lost?.unclear], [0, 1]);
    });

    it('takes the end of a job as its time, and no time below zero', async () => {
      const start = '2026-01-01T10:00:00Z';
      lab.push(2, [
        { ...green('Linux'), start, took: 90 },
        { ...green('Odd'), start, took: -5 },
      ]);
      await look();
      const rows = await lab.t.store.all(
        'SELECT at,duration_ms FROM check_history WHERE sha=? ORDER BY name',
        [sha(2)]
      );
      const begun = Date.parse(start);
      assert.deepEqual(
        rows.map(row => [Number(row.at) - begun, Number(row.duration_ms)]),
        [
          [90_000, 90_000],
          [-5000, 0],
        ]
      );
    });

    it('no number of green runs keeps a red one out', async () => {
      const { push, state, t } = lab;
      push(2, [red('Tests', { start: minute(2) })]);
      push(3, [red('Tests', { start: minute(3), cut: true })]);
      for (let id = 100; id < 140; id++) {
        push(id, [{ ...green('Tests'), start: minute(id) }], {
          sha: sha(3),
          event: 'workflow_dispatch',
        });
      }
      state.asked = [];
      await look();
      const rows = await t.store.all(
        "SELECT result,event,COUNT(*) AS n FROM check_history WHERE name LIKE '%Tests' GROUP BY result,event ORDER BY result"
      );
      assert.deepEqual(
        rows.map(row => [row.result, row.event, Number(row.n)]),
        [
          ['failed', 'push', 1],
          ['passed', 'workflow_dispatch', 24],
          ['unclear', 'push', 1],
        ]
      );
      const read = state.asked.filter(part => part === 'jobs').length;
      assert.equal(read, 27, 'each run once, and the red tip for the page');
    });

    it('a rerun of old runs takes no place of newer commits', async () => {
      const { project, push, t } = lab;
      const at = (/** @type {number} */ n) =>
        new Date(t.clock.now() - (100 - n) * 60_000).toISOString();
      const seen = async () => {
        const p = await t.services.projects.get(project);
        const found = await t.services.checkHistory.overview(p);
        const step = found.find(one => one.name.endsWith('Tests'));
        assert.ok(step);
        return [step.share, step.failed, step.labels];
      };
      const old = [];
      for (let n = 2; n <= 40; n++) {
        const bad = n > 34 && n % 2 === 1;
        const created = at(n);
        const job = bad ? red('Tests') : green('Tests');
        old.push(push(n, [{ ...job, start: created }], { created }));
        if (n % 10 === 0) {
          await look();
        }
      }
      const before = await seen();
      assert.deepEqual(before, [{ passed: 21, of: 24 }, 3, ['breaks']]);
      // A commit whose results are deleted already comes back, too.
      await t.services.checkHistory.prune(0);
      for (const run of old.slice(0, 24)) {
        run.attempt = 2;
        run.jobs = [{ ...green('Tests'), start: at(200 + run.id) }];
      }
      await look();
      const after = await seen();
      assert.deepEqual(after, before);
      await t.services.checkHistory.prune(0);
      const cleaned = await seen();
      assert.deepEqual(cleaned, before);
    });

    it('an open page hears of green runs', async () => {
      const { push, t } = lab;
      const count = () =>
        t.recorded.filter(event => event.type === 'ci.updated').length;
      await look();
      const before = count();
      await look();
      assert.equal(count(), before, 'nothing new');
      // Not the tip, whose own state would be news.
      push(2, [green('Linux')], { sha: sha(1), event: 'schedule' });
      await look();
      assert.equal(count(), before + 1);
    });

    it('a push and a manual run that disagree are no flake', async () => {
      const { push, project, t } = lab;
      const labels = async () => {
        const items = await t.services.checkHistory.summary(project);
        const item = items.find(step => step.name.endsWith('Tests'));
        assert.ok(item);
        const runs = await t.services.checkHistory.runsOf(project, item.item);
        const said = labelsOf(runs, { now: t.clock.now(), slowMs: 300_000 });
        return { said, events: runs.map(run => run.event) };
      };
      for (const id of [4, 5, 6]) {
        push(id, [{ ...green('Tests'), start: minute(0) }]);
      }
      await look();
      for (const id of [2, 3]) {
        push(id, [red('Tests', { start: minute(id) })]);
        push(id + 100, [{ ...green('Tests'), start: minute(id + 100) }], {
          sha: sha(id),
          event: 'workflow_dispatch',
        });
        await look();
      }
      const apart = await labels();
      assert.deepEqual(apart, {
        said: [],
        events: [
          'workflow_dispatch',
          'workflow_dispatch',
          ...Array(5).fill('push'),
        ],
      });
      for (const id of [2, 3]) {
        push(id + 200, [red('Tests', { start: minute(id + 200) })], {
          sha: sha(id),
          event: 'workflow_dispatch',
        });
      }
      await look();
      const same = await labels();
      assert.deepEqual(same.said, ['flaky']);
    });

    it('keeps nothing of a repository that the project left meanwhile', async () => {
      const { ctx, project, push, t } = lab;
      push(2, [green('Linux')]);
      const { fetch } = ctx.host;
      ctx.host.fetch = async (url, init) => {
        const answer = await fetch(url, init);
        if (/runs\/2\/jobs/.test(url)) {
          await t.services.projects.update(project, {
            source: 'https://github.com/acme/other.git',
          });
        }
        return answer;
      };
      await look();
      const rows = await t.store.all('SELECT name FROM check_history');
      assert.deepEqual(rows, []);
    });

    it('two jobs of one name are one result, the worse one', async () => {
      lab.push(2, [green('Linux'), red('Linux'), green('Linux')]);
      await look();
      const rows = await kept();
      assert.deepEqual(rows, ['2 build.yml / Linux failed 60 1']);
    });

    it('reads again only after a rate limit', async () => {
      const { push, state, t, ctx } = lab;
      for (const status of [503, 404]) {
        state.broken.jobs = status;
        push(status, [green('Linux')]);
        await look();
        state.broken.jobs = undefined;
        state.asked = [];
        await look();
        assert.ok(!state.asked.includes('jobs'), 'one result less');
      }
      const none = await kept();
      assert.deepEqual(none, []);

      for (let id = 600; id < 610; id++) {
        push(id, [green('Linux')]);
      }
      state.room = 9;
      await look();
      const some = await kept();
      assert.ok(some.length < 10);
      state.room = Infinity;
      for (let i = 0; i < 4; i++) {
        t.clock.advance(3_600_000);
        await poll(ctx, true);
      }
      const all = await kept();
      assert.equal(all.length, 10, 'nothing lost and nothing twice');
    });

    describe('a green run that cannot be read', () => {
      beforeEach(async () => {
        lab.push(2, [green('x'.repeat(2000))]);
        await look();
      });

      it('is asked for once', async () => {
        lab.push(3, [green('Linux')]);
        await look();
        lab.state.asked = [];
        for (let i = 0; i < 10; i++) {
          await look();
        }
        assert.ok(!lab.state.asked.includes('jobs'));
      });

      it('keeps no repaired step red', async () => {
        lab.push(3, [red('Linux')]);
        await look();
        const before = await opened();
        assert.deepEqual(before, ['Linux']);
        lab.push(4, [green('Linux')]);
        await look();
        const after = await opened();
        assert.deepEqual(after, []);
      });

      it('hides no new failure', async () => {
        lab.push(3, [red('Linux')]);
        await look();
        lab.push(4, [red('Linux'), red('Mac')]);
        await look();
        const open = await opened();
        assert.deepEqual(open, ['Linux', 'Mac']);
      });
    });

    it('a job that may fail is no result of a green run', async () => {
      lab.push(2, [red('Trial'), red('Odd', { cut: true }), green('Linux')], {
        conclusion: 'success',
      });
      await look();
      const rows = await kept();
      assert.deepEqual(rows, ['2 build.yml / Linux passed 60 1']);
    });

    it('asks once for each green run and never for one it knows', async () => {
      const { push, state } = lab;
      state.asked = [];
      for (let id = 2; id < 42; id++) {
        push(id, [green('Linux'), green('Lint')]);
        await look();
      }
      const count = (/** @type {string} */ part) =>
        state.asked.filter(asked => asked === part).length;
      assert.equal(count('jobs'), 40);
      assert.equal(count('compare'), 0, 'each was the tip');
      state.asked = [];
      await look();
      assert.equal(count('jobs') + count('compare'), 0);

      // After a pause only the runs that can still count are read.
      for (let id = 42; id < 82; id++) {
        push(id, [green('Linux')]);
      }
      await look();
      assert.equal(count('jobs'), 24);
      assert.equal(count('compare'), 23);
    });
  });
}
