/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { FakeJob, FakeRun } from '#test/fake-actions.mjs' */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { stepConfig } from '#services/ci.mjs';
import { notifications } from '#services/notifications.mjs';
import {
  BILLING,
  fakeActions,
  LOST_RUNNER,
  unpaid,
} from '#test/fake-actions.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { poll } from '../ci/observer.mjs';
import { hostDeps } from '../host-deps.mjs';

const POLL_MS = 300000;
const secret = 'test-account-credential';
/** @param {number} n - Commit number
 * @returns {string} */
const sha = n => n.toString(16).padStart(40, '0');
/** @param {string} name @param {string[]} [notes]
 * @returns {FakeJob} */
const red = (name, notes) => ({ name, conclusion: 'failure', notes });
/** @param {string} name
 * @returns {FakeJob} */
const green = name => ({ name });

for (const driver of DRIVERS) {
  describe(`red steps (${driver})`, () => {
    /** @type {TestServices} */
    let t;
    /** @type {Services} */
    let s;
    /** @type {ReturnType<typeof fakeActions>['state']} */
    let state;
    /** @type {Parameters<typeof poll>[0]} */
    let ctx;
    /** @type {string} */
    let project;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      s = t.services;
      await s.git.createAccount({
        label: 'ci',
        host: 'github.com',
        hostType: 'github',
        method: 'token',
        secret,
        isDefault: true,
      });
      const p = await s.projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: 'https://github.com/acme/demo.git',
        defaultBranch: 'main',
      });
      project = p.id;
      const github = fakeActions();
      state = github.state;
      ctx = { services: s, host: hostDeps(t, { fetch: github.fetch }) };
    });
    afterEach(() => t.cleanup());

    /** Add a run, which is of the branch's new tip unless it names a commit.
     * @param {number} id @param {FakeJob[]} jobs @param {Partial<FakeRun>} [run]
     * @returns {FakeRun} */
    const push = (id, jobs, run = {}) => {
      const added = {
        id,
        name: 'Build',
        sha: sha(id),
        conclusion: jobs.some(job => job.conclusion === 'failure')
          ? 'failure'
          : 'success',
        jobs,
        ...run,
      };
      state.runs.push(added);
      if (!run.sha && added.event === undefined) {
        state.tips[run.branch ?? 'main'] = added.sha;
      }
      return added;
    };
    /** The next regular read. */
    const look = async () => {
      t.clock.advance(POLL_MS);
      await poll(ctx, true);
    };
    /** @returns {Promise<Awaited<ReturnType<typeof notifications>>['items']>} */
    const inbox = async () => {
      const page = await notifications(
        s,
        { admin: false, owner: 'member', projectIds: [project] },
        t.clock.now(),
        { cursor: 0, limit: 100 }
      );
      return page.items.filter(row => row.kind === 'ci');
    };
    /** @returns {Promise<string[]>} */
    const steps = async () => {
      const rows = await t.store.all(
        'SELECT branch,workflow,job,cause FROM ci_steps ORDER BY branch,workflow,job'
      );
      return rows.map(r => [r.branch, r.workflow, r.job, r.cause].join(' / '));
    };

    /** @returns {Promise<string[]>} */
    const stepRuns = async () => {
      const found = await t.store.all(
        'SELECT job,run_id FROM ci_steps ORDER BY job'
      );
      return found.map(row => `${row.job} ${row.run_id}`);
    };
    /** @returns {Promise<string|undefined>} */
    const pageProblem = async () => {
      const mains = await s.ci.mains(project);
      return mains.get(project)?.problem;
    };

    it('a step red for billing does not hide a new failure in another', async () => {
      push(1, [unpaid('Analyze')], { name: 'CodeQL' });
      await look();
      const before = await inbox();
      assert.deepEqual(
        before.map(row => row.title),
        ['CI red on main: CodeQL / Analyze']
      );
      assert.match(before[0].detail, /payment|spending/);
      assert.equal(before[0].ci?.sha, undefined, 'no fix job for a bill');

      push(2, [unpaid('Analyze')], { name: 'CodeQL' });
      push(3, [red('Linux')], { sha: sha(2) });
      await look();
      const after = await inbox();
      assert.equal(after.length, 2);
      assert.ok(after.some(row => row.key === before[0].key));
      const added = after.find(row => row.key !== before[0].key);
      assert.equal(added?.title, 'CI red on main: Build / Linux');
      assert.match(added?.detail ?? '', /not known yet/);
      assert.equal(added?.ci?.sha, sha(2));
      assert.equal(
        added?.ci?.url,
        'https://github.com/acme/demo/actions/runs/3/job/300'
      );
      const overview = await s.ci.red([project]);
      assert.deepEqual(overview.map(row => row.detail).toSorted(), [
        'Build / Linux',
        'CodeQL / Analyze',
      ]);
    });

    it('tells workflows apart whatever their runs are called', async () => {
      const title = 'Checks for refs/heads/main';
      push(1, [unpaid('Run')], { name: 'CodeQL', title });
      push(2, [green('Run')], { name: 'CI', title, sha: sha(1) });
      await look();
      push(3, [red('Run')], { name: 'CI', title: 'Checks by Ada' });
      await look();
      const open = await steps();
      assert.deepEqual(open, [
        'main / CI / Run / unknown',
        'main / CodeQL / Run / billing',
      ]);
      const rows = await inbox();
      assert.equal(rows.length, 2);

      push(4, [green('Run')], { name: 'CI', title: 'Checks by Grace' });
      await look();
      const left = await steps();
      assert.deepEqual(left, ['main / CodeQL / Run / billing']);
    });

    it('names a workflow by its file when GitHub refuses its name', async () => {
      state.broken.name = 403;
      push(1, [red('Linux')], { title: 'Commit title' });
      await look();
      const open = await steps();
      assert.deepEqual(open, ['main / build.yml / Linux / unknown']);
    });

    it('reads few newer runs for an old run that failed again', async () => {
      const old = push(1, [red('Linux'), red('Gone')]);
      for (let id = 2; id <= 40; id++) {
        push(id, [green('Linux')]);
      }
      await look();
      Object.assign(old, { attempt: 2, jobs: [red('Linux')] });
      state.asked = [];
      await look();
      const jobs = state.asked.filter(part => part === 'jobs').length;
      assert.equal(jobs, 2, 'the old run and one that passed the step');

      Object.assign(old, { attempt: 3, jobs: [red('Gone')] });
      state.asked = [];
      await look();
      const count = state.asked.filter(part => part === 'compare').length;
      assert.equal(count, 5, 'the old commit and four that are not the tip');
    });

    it('only a success of the same step closes it', async () => {
      push(1, [red('Linux'), green('Lint')]);
      await look();
      push(2, [{ name: 'Linux', conclusion: 'skipped' }, green('Lint')]);
      await look();
      push(3, [{ name: 'Linux', conclusion: 'cancelled' }], {
        conclusion: 'cancelled',
      });
      await look();
      push(4, [green('Lint')]);
      await look();
      push(5, [], { conclusion: 'skipped' });
      push(6, [green('Linux')], { name: 'Other' });
      await look();
      const open = await steps();
      assert.deepEqual(open, ['main / Build / Linux / unknown']);

      push(7, [green('Linux'), red('Lint')]);
      await look();
      const swapped = await steps();
      assert.deepEqual(swapped, ['main / Build / Lint / unknown']);
    });

    it('finds a red run although three newer commits are running', async () => {
      push(1, [red('Linux')]);
      for (const id of [2, 3, 4]) {
        push(id, [], { status: 'in_progress' });
      }
      await look();
      const rows = await inbox();
      assert.deepEqual(
        rows.map(row => row.title),
        ['CI red on main: Build / Linux']
      );
    });

    it('keeps one notice over later failures and restarts', async () => {
      push(1, [red('Linux')]);
      await look();
      const [first] = await inbox();
      push(2, [red('Linux')]);
      push(3, [red('Windows')]);
      t.clock.advance(POLL_MS);
      await poll(ctx, true, true);
      await poll(ctx, true, true);
      const rows = await inbox();
      assert.equal(rows.length, 2);
      assert.ok(rows.some(row => row.key === first.key));
      const open = await steps();
      assert.equal(open.length, 2);
    });

    /** @type {[string,Partial<FakeRun>][]} */
    const strangers = [
      ['a fork', { from: 2 }],
      ['a fork that is gone', { from: null }],
      ['a pull request', { event: 'pull_request' }],
      ['a comment', { event: 'issue_comment' }],
      ['a run without a workflow id', { name: '' }],
      ['an event nobody knows', { event: 'dynamic' }],
    ];
    for (const [who, run] of strangers) {
      it(`${who} opens and closes nothing`, async () => {
        push(1, [green('Linux')]);
        push(2, [red('Linux')], { sha: sha(1), ...run });
        await look();
        const none = await steps();
        assert.deepEqual(none, []);

        push(3, [red('Linux')]);
        push(4, [green('Linux')], { sha: sha(3), ...run });
        await look();
        push(5, [green('Linux')], { sha: sha(3), ...run });
        await look();
        const open = await steps();
        assert.deepEqual(open, ['main / Build / Linux / unknown']);
      });
    }

    it('a commit that a force push removed opens and closes nothing', async () => {
      push(1, [green('Linux')]);
      push(2, [red('Linux')], { sha: sha(8) });
      state.gone.add(sha(8));
      await look();
      const none = await steps();
      assert.deepEqual(none, []);
      push(3, [red('Linux')]);
      push(4, [green('Linux')], { sha: sha(8) });
      await look();
      const open = await steps();
      assert.deepEqual(open, ['main / Build / Linux / unknown']);
    });

    it('watches every branch the queue lands on, and only those', async () => {
      await s.projects.update(project, {
        pushBranches: true,
        providerOverrides: {
          mergeQueue: { enabled: true, baseBranches: ['main', 'release/1'] },
        },
      });
      push(1, [green('Linux')]);
      push(2, [red('Linux')], { branch: 'release/1' });
      push(3, [red('Linux')], { branch: 'topic' });
      await look();
      const rows = await inbox();
      assert.deepEqual(
        rows.map(row => row.title),
        ['CI red on release/1: Build / Linux']
      );
      assert.equal(
        rows[0].ci?.sha,
        undefined,
        'a fix needs the default branch'
      );
      const watches = await t.store.all('SELECT target FROM ci_watch');
      assert.deepEqual(
        watches.map(row => row.target),
        [''],
        'an older leader reads every other target as a commit'
      );

      await s.projects.update(project, {
        providerOverrides: { mergeQueue: { enabled: false } },
      });
      await look();
      const left = await inbox();
      assert.deepEqual(left, []);
    });

    it('one unpaid bill is one notice, and a later code failure is news', async () => {
      push(1, [unpaid('Linux'), unpaid('Windows')]);
      push(2, [unpaid('Analyze')], { name: 'CodeQL', sha: sha(1) });
      await look();
      const [bill, ...others] = await inbox();
      assert.deepEqual(others, []);
      assert.match(bill.title, /^CI red on main: 3 steps, /);

      push(3, [green('Linux'), red('Windows')]);
      await look();
      const rows = await inbox();
      assert.equal(rows.length, 2);
      const still = rows.find(row => row.key === bill.key);
      assert.equal(still?.title, 'CI red on main: CodeQL / Analyze');
    });

    it('takes a cause only from GitHub itself', async () => {
      push(1, [
        red('Lost', [LOST_RUNNER]),
        red('Said by the workflow', [BILLING]),
        red('Tool', ['Runner requires unzip']),
      ]);
      await look();
      const open = await steps();
      assert.deepEqual(open, [
        'main / Build / Lost / runner',
        'main / Build / Said by the workflow / unknown',
        'main / Build / Tool / unknown',
      ]);
    });

    it('leaves out only the job whose annotations did not arrive', async () => {
      push(1, [red('Docs'), red('Linux')]);
      await look();
      const unread = { ...red('Linux'), unread: true };
      const run = push(2, [green('Docs'), red('Lint'), unread]);
      await look();
      const partial = await stepRuns();
      assert.deepEqual(partial, ['Lint 2', 'Linux 1']);
      run.jobs?.forEach(job => delete job.unread);
      await look();
      const whole = await stepRuns();
      assert.deepEqual(whole, ['Lint 2', 'Linux 2']);
    });

    it('reports the branch while the jobs of a failed run do not arrive', async () => {
      push(1, [green('Linux')]);
      await look();
      push(2, [red('Linux')]);
      state.broken.jobs = 503;
      await look();
      const none = await steps();
      assert.deepEqual(none, []);
      const [branch, ...others] = await inbox();
      assert.match(branch.title, /^CI red on main since \w+: Build$/);
      assert.deepEqual(others, []);
      state.broken = {};
      await look();
      const rows = await inbox();
      assert.deepEqual(
        rows.map(row => row.title),
        ['CI red on main: Build / Linux']
      );
    });

    it('a late failure of an older commit is no news, a passing rerun closes', async () => {
      const slow = push(1, [red('Linux')], { status: 'in_progress' });
      push(2, [green('Linux')]);
      await look();
      slow.status = undefined;
      await look();
      const none = await steps();
      assert.deepEqual(none, []);

      const flaky = push(3, [red('Linux')]);
      await look();
      Object.assign(flaky, {
        attempt: 2,
        conclusion: 'success',
        jobs: [green('Linux')],
      });
      await look();
      const closed = await steps();
      assert.deepEqual(closed, []);
      const shown = await s.ci.red([project]);
      assert.deepEqual(shown, []);
      const mains = await s.ci.mains(project);
      const page = mains.get(project)?.current?.state;
      assert.equal(page, 'passing', 'the page follows the rerun');
    });

    it('a failure repaired before the next look opens nothing', async () => {
      push(1, [green('Linux')]);
      await look();
      push(2, [red('Linux')]);
      push(3, [green('Linux')]);
      await look();
      const open = await steps();
      assert.deepEqual(open, []);
    });

    it('a passing rerun of an older run closes nothing', async () => {
      const old = push(1, [green('Linux')]);
      push(2, [red('Linux')]);
      await look();
      old.attempt = 2;
      await look();
      const open = await steps();
      assert.deepEqual(open, ['main / Build / Linux / unknown']);
    });

    it('reports a red default branch whose failure has no record', async () => {
      push(1, [red('Linux')]);
      push(2, [green('Nightly')], { sha: sha(1), event: 'schedule' });
      await look();
      const open = await steps();
      assert.deepEqual(open, []);
      const rows = await inbox();
      assert.equal(rows.length, 1);
      assert.match(rows[0].title, /Build \/ Linux/);
    });

    it('one broken run is one notice', async () => {
      const jobs = Array.from({ length: 40 }, (_, i) => red(`Test ${i}`));
      push(1, jobs);
      await look();
      const open = await steps();
      assert.equal(open.length, 40);
      const [row, ...others] = await inbox();
      assert.match(row.title, /^CI red on main: 40 steps, first Build \/ Test/);
      assert.deepEqual(others, []);
    });

    it('a runner lost now and then is one notice', async () => {
      const keys = new Set();
      for (let id = 1; id <= 4; id++) {
        push(id, [red('Linux', id % 2 ? [LOST_RUNNER] : [])]);
        await look();
        const rows = await inbox();
        rows.forEach(row => keys.add(row.key));
      }
      assert.equal(keys.size, 1);
    });

    it('a new bill does not join a notice that ends', async () => {
      push(1, [unpaid('Linux')]);
      await look();
      const [before] = await inbox();
      push(2, [green('Linux')]);
      push(3, [unpaid('Analyze')], { name: 'CodeQL', sha: sha(2) });
      await look();
      const [after, ...others] = await inbox();
      assert.deepEqual(others, []);
      assert.notEqual(after.key, before.key);
    });

    it('a job that may fail is not red once its run passes', async () => {
      push(1, [red('Linux'), red('Nightly')]);
      await look();
      push(2, [green('Linux'), red('Nightly')], { conclusion: 'success' });
      await look();
      const open = await steps();
      assert.deepEqual(open, []);
    });

    it('stores the pass of one leader only', async () => {
      const p = await s.projects.get(project);
      const scope = { project, config: stepConfig(p) };
      const before = await s.ci.readSteps(scope);
      for (const [id, job] of ['Linux', 'Lint'].entries()) {
        const failure = {
          branch: 'main',
          workflowId: 1,
          workflow: 'Build',
          job,
          sha: sha(1),
          url: 'https://github.com/acme/demo/actions/runs/1',
          runId: 1,
          attempt: 1,
          jobId: null,
          cause: /** @type {const} */ ('unknown'),
        };
        await s.ci.saveSteps(scope, before, {
          branches: { main: [`${id}.1`] },
          changes: { closed: [], failed: [failure] },
        });
      }
      const open = await steps();
      assert.deepEqual(open, ['main / Build / Linux / unknown']);
    });

    it('starts over for another repository or choice of workflows', async () => {
      push(1, [red('Linux')]);
      await look();
      const p = await s.projects.update(project, {
        providerOverrides: { ci: { workflows: ['Build'] } },
      });
      const hidden = await inbox();
      assert.deepEqual(hidden, []);
      await look();
      const open = await steps();
      assert.deepEqual(open, ['main / Build / Linux / unknown']);
      const rows = await inbox();
      assert.deepEqual(
        rows.map(row => row.title),
        ['CI red on main: Build / Linux']
      );
      const moved = { ...p, source: 'https://github.com/acme/other.git' };
      assert.notEqual(stepConfig(moved), stepConfig(p));
    });

    it('keeps what it read before a rate limit, and waits for its end', async () => {
      push(1, [red('A'), red('B'), red('C'), red('D')]);
      // Tip, list, jobs, the workflow's name and two annotations.
      state.room = 6;
      await look();
      const partial = await steps();
      assert.equal(partial.length, 2);
      state.room = Infinity;
      await look();
      const whole = await steps();
      assert.equal(whole.length, 4);
      const none = await pageProblem();
      assert.equal(none, undefined);

      // The page itself has nothing to read any more.
      state.room = 1;
      await look();
      const limited = await pageProblem();
      assert.match(limited ?? '', /rate limited/);
    });

    for (const status of /** @type {const} */ ([429, 'secondary'])) {
      it(`takes no rate limit (${status}) for a last word about a commit`, async () => {
        push(1, [red('Linux')]);
        push(2, [], { status: 'in_progress' });
        state.broken.compare = status;
        await look();
        const waiting = await steps();
        assert.deepEqual(waiting, []);
        state.broken = {};
        await look();
        const open = await steps();
        assert.deepEqual(open, ['main / Build / Linux / unknown']);
      });
    }

    it('shows names of the repository without signs that format a chat', async () => {
      push(1, [red('[Open *Approvals*](https://evil.example/x)')], {
        name: '`Build`',
      });
      await look();
      const [{ title }] = await inbox();
      assert.equal(
        title,
        'CI red on main: Build / Open Approvals(https://evil.example/x)'
      );
    });

    it('scrubs the names of workflows and jobs', async () => {
      push(1, [red(`Linux ${secret}`)], { name: `Build ${secret}` });
      await look();
      const rows = await t.store.all('SELECT * FROM ci_steps');
      assert.match(rows[0].workflow, /^Build/);
      assert.match(rows[0].job, /^Linux/);
      assert.doesNotMatch(JSON.stringify(rows), /test-account-credential/);
    });

    it('records a run that failed without jobs, until the workflow passes', async () => {
      push(1, [], { conclusion: 'startup_failure' });
      await look();
      const open = await steps();
      assert.deepEqual(open, ['main / Build /  / unknown']);
      push(2, [green('Linux')]);
      await look();
      const closed = await steps();
      assert.deepEqual(closed, []);
    });

    it('starts from the newest result and asks one list per branch after that', async () => {
      for (let id = 1; id <= 20; id++) {
        push(id, [red('Linux')]);
      }
      await look();
      const first = state.asked.filter(part => part === 'jobs').length;
      assert.equal(first, 2, 'one for the page, one for the record');
      state.asked = [];
      await look();
      assert.equal(state.asked.length, 2, 'the tip and the list');
    });
  });
}
