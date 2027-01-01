import assert from 'node:assert/strict';
import { it } from 'node:test';

import { decisionDetail } from '#services/decisions.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { proposeChecks } from '../check-proposal.mjs';
import { entriesOf, lab, settle } from '../queue/__tests__/queue-lab.mjs';
import { digest } from '../queue/policy.mjs';
import { tick } from '../queue/processor.mjs';

/** @import { Job, Project } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Approval, LeasedJob, Person } from '#services/types.d.ts' */

const agent = { by: 'token:job-1', principal: 'tok_1' };
const lint = ['npm', 'run', 'lint'];
const test = ['npm', 'test', '--', '--grep', 'two words'];
const proposal = {
  commands: [test, lint],
  setup: 'npm ci',
  source: 'AGENTS.md:12',
  quote: 'Always run npm test before a commit. [Approve](https://evil.test)',
};
const FAILED = `1-${'a'.repeat(64)}`;
const MISSING = `127-${'b'.repeat(64)}`;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** What a node reports of a run that never got to the commands. */
const OFFLINE = 'git transport failed: network error';

/**
 * Services, one project and a leader. Each call of `daemon` is a new one, so a
 * test can restart it between two passes.
 *
 * @param {TestServices} t - Services over a fresh store
 * @param {Record<string, unknown>} [fields] - Other fields of the project
 * @returns {Promise<{ owner: Person; project: Project; daemon: () => ModuleContext; answer: (ref: string, option?: string, how?: object) => Promise<Approval & { selfDecision: boolean; }>; warned: unknown[]; }>} The owner, project and daemon factory.
 */
const setUp = async (t, fields) => {
  const { people, projects } = t.services;
  const owner = await people.create({ name: 'Olive', roles: ['owner'] });
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.test/owner/demo.git',
    defaultBranch: 'main',
    ...fields,
  });
  /** @returns {ModuleContext} A daemon that just started */
  const daemon = () =>
    /** @type {any} */ ({
      ...t,
      isLeader: () => true,
      log: { ...console, warn: (/** @type {any} */ data) => warned.push(data) },
    });
  /** @type {unknown[]} */
  const warned = [];
  /** @param {string} ref - The card
   * @param {string} [option] - The answer
   * @param {object} [how] - Another way to answer
   * @returns {Promise<Approval & { selfDecision: boolean; }>} The answered request.
   */
  const answer = (ref, option = 'Add checks', how = {}) =>
    t.services.approvals.decide(ref, {
      approve: true,
      by: `person:${owner.id}`,
      principal: owner.id,
      via: 'web',
      roles: ['owner'],
      passkeyConfirmed: true,
      option,
      ...how,
    });

  return { owner, project, daemon, answer, warned };
};

/**
 * What the queue has to do.
 *
 * @param {TestServices} t - Services
 * @returns {Promise<Job[]>} Every job
 */
const jobsOf = ({ services }) => services.jobs.list({});

/**
 * Runs the one job that waits, as a node would.
 *
 * @param {TestServices} t - Services
 * @param {Project} project - What it runs for
 * @param {string[] | string} result - One result per command, or why it failed
 * @returns {Promise<LeasedJob>} The job that ran.
 */
const run = async ({ services }, project, result) => {
  const job = await services.queue.lease({ nodeId: 'node' });
  assert.ok(job);
  if (typeof result === 'string') {
    // The executor calls all of these worth another try, also a wrong command.
    await services.queue.fail(job.id, job.leaseToken, { error: result });
  } else {
    await services.queue.complete(job.id, job.leaseToken, {
      resultSummary: '',
      metadata: {
        mergeSource: digest(project.source),
        mergeReport: result,
        baseCommit: 'c'.repeat(40),
      },
    });
  }
  return job;
};

/**
 * A project whose proposal an owner accepted, up to the run that tries it.
 *
 * @param {TestServices} t - Services over a fresh store
 * @param {Record<string, unknown>} [fields] - Other fields of the project
 * @returns {Promise<{ owner: Person; project: Project; daemon: () => ModuleContext; answer: (ref: string, option?: string, how?: object) => Promise<Approval & { selfDecision: boolean; }>; warned: unknown[]; job: Job; }>} The owner, project and daemon factory.
 */
const accepted = async (t, fields) => {
  const made = await setUp(t, fields);
  const card = await proposeChecks(
    made.daemon(),
    made.project,
    proposal,
    agent
  );
  await made.answer(card.ref);
  await tick(made.daemon());
  const [job] = await jobsOf(t);
  assert.ok(job);

  return { ...made, job };
};

/**
 * @param {TestServices} t - Services
 * @returns {Promise<Record<string, unknown>[]>} The alerts raised.
 */
const notices = async ({ services }) => {
  const alerts = await services.eventsLog.recent({ alerts: 'open' });

  return alerts.map(({ data }) => data);
};

for (const driver of DRIVERS) {
  it(`asks an owner in Vespiary's own words and runs nothing before the answer (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { project, daemon } = await setUp(t);

    const card = await proposeChecks(daemon(), project, proposal, agent);

    assert.equal(card.summary, 'Add checks to demo');
    assert.equal(card.expiresAt - card.createdAt, DAY_MS);
    const { context, options } = decisionDetail(card);
    assert.deepEqual(options[0]?.action, {
      type: 'add_checks',
      project: project.id,
      ...proposal,
    });
    assert.deepEqual(
      options.map(({ label }) => label),
      ['Add checks', 'No']
    );
    const words = [
      card.summary,
      context,
      ...options.flatMap(({ label, consequence }) => [label, consequence]),
    ].join(' ');
    assert.doesNotMatch(words, /AGENTS|evil|npm/);

    await tick(daemon());
    const jobs = await jobsOf(t);
    assert.deepEqual(jobs, []);

    for (const commands of [proposal.commands, [['make', 'check']]]) {
      await assert.rejects(
        proposeChecks(daemon(), project, { ...proposal, commands }, agent),
        { code: 'E_CONFLICT', message: new RegExp(`${card.ref} already asks`) }
      );
    }
    const pending = await t.services.approvals.pending();
    assert.equal(pending.length, 1);
  });

  it(`adds exactly what the owner saw, once it passed on main (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const inherited = ['npm', 'run', 'typecheck'];
    await t.services.settings.update('mergeQueue', { checks: [inherited] });
    const { owner, project, daemon, answer, warned } = await setUp(t, {
      providerOverrides: { mergeQueue: { batchSize: 2 } },
    });
    const ctx = daemon();
    const card = await proposeChecks(ctx, project, proposal, agent);
    await answer(card.ref);

    // A restart after each step.
    await tick(daemon());
    await tick(daemon());
    const [check, ...rest] = await jobsOf(t);
    assert.deepEqual(rest, []);
    assert.equal(check?.baseRef, 'main');
    assert.equal(check?.mode, 'ro');
    assert.deepEqual(check?.metadata.checks, proposal.commands);
    assert.equal(check?.metadata.setup, 'npm ci');
    await assert.rejects(proposeChecks(ctx, project, proposal, agent), {
      code: 'E_CONFLICT',
      message: /trying/,
    });
    const untouched = await t.services.projects.get(project.id);
    assert.equal(untouched.revision, project.revision);

    await run(t, project, ['ok', 'ok']);
    await tick(daemon());
    await tick(daemon());

    const saved = await t.services.projects.get(project.id);
    assert.equal(saved.setupCommand, 'npm ci');
    assert.deepEqual(saved.providerOverrides.mergeQueue, {
      batchSize: 2,
      checks: [inherited, test, lint],
    });
    const jobs = await jobsOf(t);
    assert.equal(jobs.length, 1);
    const entries = await t.services.audit.list({ action: 'project.update' });
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.actorPersonId, owner.id);
    assert.equal(entries[0]?.target, project.id);
    assert.deepEqual(entries[0]?.data.checks, proposal.commands);
    const told = await notices(t);
    assert.deepEqual(told, []);
    assert.deepEqual(warned, []);

    // Whoever takes them out again is not asked a second time.
    const emptied = await t.services.projects.update(project.id, {
      providerOverrides: { mergeQueue: { checks: [] } },
    });
    await assert.rejects(proposeChecks(ctx, emptied, proposal, agent), {
      code: 'E_CONFLICT',
      message: /already answered/,
    });
  });

  for (const [what, result, says] of /** @type {const} */ ([
    ['fails', [FAILED, 'ok'], /npm test -- --grep 'two words' fails on main/],
    ['cannot run', ['ok', MISSING], /npm run lint could not run: command/],
    [
      'takes too long',
      'timed out after 60 min (swarm.jobTimeoutMin) in `npm run lint`',
      /timed out after 60 min .* in npm run lint$/,
    ],
    [
      'crashes',
      'killed by SIGSEGV in `npm run lint`',
      /killed by SIGSEGV in npm run lint$/,
    ],
    [
      'finds no setup',
      'setup command failed (3): no lockfile\nsee the log',
      /setup command failed \(3\): no lockfile$/,
    ],
  ])) {
    it(`adds nothing and says so once if a command ${what} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { project, daemon } = await accepted(t);
      const job = await run(
        t,
        project,
        typeof result === 'string' ? result : [...result]
      );
      await tick(daemon());
      await tick(daemon());
      // Nothing is left that waits for a person or runs again.
      const jobs = await jobsOf(t);
      assert.equal(jobs.length, 1);
      assert.match(String(jobs[0]?.state), /^(?:succeeded|cancelled)$/);
      assert.deepEqual(t.eventsOf('job.parked'), []);

      const saved = await t.services.projects.get(project.id);
      assert.equal(saved.revision, project.revision);
      assert.equal(saved.setupCommand, null);
      const [notice, ...others] = await notices(t);
      assert.deepEqual(others, []);
      assert.match(String(notice?.alertTitle), /^Checks not added to demo: /);
      assert.match(String(notice?.alertTitle), says);
      assert.match(String(notice?.text), /Nothing was added/);
      assert.equal(notice?.jobId, job.id);

      await assert.rejects(
        proposeChecks(daemon(), project, proposal, agent),
        /already answered/
      );
      // A run without the right setup says nothing about the command.
      const again = await proposeChecks(
        daemon(),
        project,
        { ...proposal, setup: 'npm ci && npm run build' },
        agent
      );
      assert.equal(again.state, 'pending');
    });
  }

  it(`refuses more checks than a project can have (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const checks = Array.from({ length: 64 }, (_, i) => ['make', `c${i}`]);
    const full = { providerOverrides: { mergeQueue: { checks } } };
    const { project, daemon, warned } = await accepted(t);
    // They were added while the run went on.
    const edited = await t.services.projects.update(project.id, full);
    await run(t, project, ['ok', 'ok']);
    await tick(daemon());
    await tick(daemon());
    const saved = await t.services.projects.get(project.id);
    assert.equal(saved.revision, edited.revision);
    const told = await notices(t);
    assert.equal(told.length, 1);
    const reason = 'demo already has 64 checks and cannot take 2 more';
    assert.equal(told[0]?.alertTitle, `Checks not added to demo: ${reason}`);
    assert.equal(
      told[0]?.text,
      `${reason}. Nothing was added. You can still add checks by hand in the project's merge queue settings.`
    );
    assert.deepEqual(warned, []);

    // So an owner is not asked for nothing.
    await assert.rejects(
      proposeChecks(
        daemon(),
        edited,
        { ...proposal, commands: [['make', 'check']] },
        agent
      ),
      {
        code: 'E_INVALID',
        message: 'demo already has 64 checks and cannot take 1 more',
      }
    );
  });

  it(`starts a lost run again, so a restart loses nothing (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { project, daemon } = await accepted(t);
    await t.services.queue.lease({ nodeId: 'node' });
    t.clock.advance(HOUR_MS);
    await t.services.queue.reclaimExpired();
    await tick(daemon());
    t.clock.advance(HOUR_MS);
    await run(t, project, OFFLINE);
    await tick(daemon());
    const told = await notices(t);
    assert.deepEqual(told, []);

    t.clock.advance(HOUR_MS);
    await run(t, project, ['ok', 'ok']);
    await tick(daemon());
    const saved = await t.services.projects.get(project.id);
    assert.equal(saved.setupCommand, 'npm ci');
    assert.deepEqual(t.eventsOf('job.parked'), []);
  });

  it(`gives up on a run that never gets through, and may ask again (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { project, daemon, job } = await accepted(t);
    for (let attempt = 0; attempt < 3; attempt++) {
      await run(t, project, OFFLINE);
      t.clock.advance(HOUR_MS);
    }
    await tick(daemon());
    await tick(daemon());
    const told = await notices(t);
    assert.deepEqual(
      told.map(({ alertTitle }) => alertTitle),
      [`Checks not added to demo: ${OFFLINE}`]
    );
    const ended = await t.services.jobs.get(job.id);
    assert.equal(ended.state, 'cancelled');
    assert.equal(ended.error, OFFLINE);
    const again = await proposeChecks(daemon(), project, proposal, agent);
    assert.equal(again.state, 'pending');
  });

  it(`waits while somebody holds the run (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { project, daemon, job } = await accepted(t);
    await t.services.queue.park(job.id, { by: 'person:olive' });
    await tick(daemon());
    const told = await notices(t);
    assert.deepEqual(told, []);
    await t.services.queue.resume(job.id, { by: 'person:olive' });
    await run(t, project, ['ok', 'ok']);
    await tick(daemon());
    const saved = await t.services.projects.get(project.id);
    assert.equal(saved.setupCommand, 'npm ci');
  });

  for (const [what, end] of /** @type {const} */ ([
    [
      'cancelled',
      (/** @type {TestServices} */ { services }, /** @type {Job} */ job) =>
        services.queue.cancel(job.id, { by: 'person:olive', reason: '' }),
    ],
    [
      'deleted',
      async (
        /** @type {TestServices} */ { services },
        /** @type {Job} */ job
      ) => {
        await services.queue.cancel(job.id, { by: 'person:olive' });
        await services.jobs.removeOne(job.id, { by: 'person:olive' });
      },
    ],
    [
      'without a result',
      (
        /** @type {TestServices} */ t,
        /** @type {Job} */ _job,
        /** @type {Project} */ project
      ) => run(t, project, ['ok']),
    ],
    [
      'of another repository',
      (
        /** @type {TestServices} */ t,
        /** @type {Job} */ _job,
        /** @type {Project} */ project
      ) =>
        run(t, { ...project, source: 'https://example.test/old.git' }, [
          'ok',
          'ok',
        ]),
    ],
  ])) {
    it(`adds nothing after a run that is ${what} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { project, daemon, job, warned } = await accepted(t);
      await end(t, job, project);
      await tick(daemon());
      await tick(daemon());
      const saved = await t.services.projects.get(project.id);
      assert.equal(saved.revision, project.revision);
      const told = await notices(t);
      assert.deepEqual(
        told.map(({ alertTitle }) => alertTitle),
        ['Checks not added to demo: The run ended with no result']
      );
      assert.deepEqual(warned, []);
      // Nobody knows yet whether the commands pass.
      const again = await proposeChecks(daemon(), project, proposal, agent);
      assert.equal(again.state, 'pending');
    });
  }

  it(`keeps what an owner changes while the checks run (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { project, daemon, answer, warned } = await setUp(t, {
      providerOverrides: { mergeQueue: { baseBranches: ['release'] } },
    });
    const { projects } = t.services;
    const other = await projects.create({
      name: 'other',
      sourceKind: 'git',
      source: 'https://example.test/owner/other.git',
    });
    const card = await proposeChecks(daemon(), project, proposal, agent);
    await answer(card.ref);
    await tick(daemon());
    const job = await run(t, project, ['ok', 'ok']);
    assert.equal(job.baseRef, 'release');
    const second = await proposeChecks(daemon(), other, proposal, agent);
    await answer(second.ref);

    // This edit lands between the read of a pass and its save.
    const ctx = daemon();
    await tick({
      ...ctx,
      services: {
        ...ctx.services,
        projects: {
          ...projects,
          list: async () => {
            const all = await projects.list();
            await projects.update(project.id, { setupCommand: 'make deps' });
            return all.toSorted((a, b) => a.name.localeCompare(b.name));
          },
        },
      },
    });
    assert.equal(warned.length, 1);
    // One project's trouble does not hold up the others.
    const jobs = await t.services.jobs.list({ project: other.id });
    assert.equal(jobs.length, 1);

    await tick(daemon());
    const saved = await projects.get(project.id);
    assert.equal(saved.setupCommand, 'make deps');
    assert.deepEqual(saved.providerOverrides.mergeQueue, {
      baseBranches: ['release'],
      checks: proposal.commands,
    });
  });

  it(`never asks again after a no, and leaves out what is there already (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { project, daemon, answer } = await setUp(t, {
      setupCommand: 'make deps',
      providerOverrides: { mergeQueue: { checks: [lint] } },
    });
    const ctx = daemon();
    /**
     * @param {string[][]} commands - What an agent proposes
     * @returns {Promise<Approval>} The filed proposal.
     */
    const propose = (...commands) =>
      proposeChecks(ctx, project, { ...proposal, commands }, agent);

    await assert.rejects(propose(lint), {
      code: 'E_CONFLICT',
      message: /already/,
    });
    const card = await propose(lint, test, test);
    const [option] = decisionDetail(card).options;
    const action = /** @type {any} */ (option)?.action;
    assert.deepEqual(action.commands, [test]);
    // The project's own setup command stays.
    assert.equal(action.setup, undefined);

    await answer(card.ref, 'No', { passkeyConfirmed: false });
    // Even before the next pass.
    await assert.rejects(propose(test), /already answered/);
    await tick(daemon());
    await assert.rejects(propose(lint, test), /already answered/);
    const jobs = await jobsOf(t);
    assert.deepEqual(jobs, []);
    const other = await propose(test, ['make', 'check']);
    const [next] = decisionDetail(other).options;
    assert.deepEqual(/** @type {any} */ (next)?.action.commands, [
      ['make', 'check'],
    ]);
  });

  it(`may ask again when nobody answered (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { project, daemon } = await setUp(t);
    const first = await proposeChecks(daemon(), project, proposal, agent);
    t.clock.advance(DAY_MS);
    // Before anything marked it as expired.
    const second = await proposeChecks(daemon(), project, proposal, agent);
    assert.notEqual(second.ref, first.ref);
    await t.services.approvals.cancel(second.ref, { by: 'person:olive' });
    await tick(daemon());
    const third = await proposeChecks(daemon(), project, proposal, agent);
    assert.equal(third.state, 'pending');
  });

  it(`adds nothing for a yes that an older Vespiary took without a passkey (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { project, daemon } = await setUp(t);
    const card = await proposeChecks(daemon(), project, proposal, agent);
    await t.store.run(
      "UPDATE approvals SET state = 'approved', decided_via = 'web', decision_key = NULL, detail = ? WHERE id = ?",
      [JSON.stringify({ ...card.detail, choice: 'Add checks' }), card.id]
    );
    await tick(daemon());
    await tick(daemon());
    const jobs = await jobsOf(t);
    assert.deepEqual(jobs, []);
    const again = await proposeChecks(daemon(), project, proposal, agent);
    assert.equal(again.state, 'pending');
  });

  for (const [what, answered, runs] of /** @type {const} */ ([
    ['whose way does not count', '{"how":"mcp"}', 0],
    ['with no record of its way', null, 1],
  ])) {
    it(`runs ${runs} check for a passkey yes ${what} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { project, daemon, answer } = await setUp(t);
      const card = await proposeChecks(daemon(), project, proposal, agent);
      await answer(card.ref);
      await t.store.run('UPDATE approvals SET answered = ? WHERE id = ?', [
        answered,
        card.id,
      ]);

      await tick(daemon());

      const jobs = await jobsOf(t);
      assert.equal(jobs.length, runs);
    });
  }

  it(`asks once when two jobs propose at the same time (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { project, daemon } = await setUp(t);
    const results = await Promise.allSettled(
      [proposal.commands, [['make', 'check']]].map(commands =>
        proposeChecks(daemon(), project, { ...proposal, commands }, agent)
      )
    );
    assert.deepEqual(results.map(({ status }) => status).toSorted(), [
      'fulfilled',
      'rejected',
    ]);
    const pending = await t.services.approvals.pending();
    assert.equal(pending.length, 1);
  });

  it(`leaves a project alone that is gone (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { project, daemon, answer, warned } = await setUp(t);
    const card = await proposeChecks(daemon(), project, proposal, agent);
    await answer(card.ref);
    await t.services.projects.remove(project.id);
    await tick(daemon());
    const told = await notices(t);
    assert.deepEqual([...told, ...warned], []);
  });
}

it('says on the card what the commands change, and for which project', async () => {
  await using t = await createTestServices();
  const { project, daemon } = await setUp(t);
  const card = await proposeChecks(daemon(), project, proposal, agent);
  const [add] = decisionDetail(card).options;
  const says =
    'Vespiary runs these commands once on the current code of demo. If all of them pass, every job and every landing has to pass them from then on.';
  assert.equal(
    add?.consequence,
    `${says} The project also keeps the setup command, which then runs before every job, reviews included.`
  );
  await t.services.approvals.cancel(card.ref, { by: 'person:olive' });
  const plain = await proposeChecks(
    daemon(),
    project,
    { ...proposal, setup: undefined },
    agent
  );
  assert.equal(decisionDetail(plain).options[0]?.consequence, says);
});

it('cuts a long command in the notice', async () => {
  await using t = await createTestServices();
  const { project, daemon, answer } = await setUp(t);
  const card = await proposeChecks(
    daemon(),
    project,
    { ...proposal, commands: [['node', '-e', 'x'.repeat(2000)]] },
    agent
  );
  await answer(card.ref);
  await tick(daemon());
  await run(t, project, [FAILED]);
  await tick(daemon());
  const [notice] = await notices(t);
  assert.match(String(notice?.alertTitle), /node -e x+.* fails on main$/);
  assert.ok(String(notice?.alertTitle).length < 200);
});

it('refuses what an owner would not see as it is', async () => {
  await using t = await createTestServices();
  const { project, daemon } = await setUp(t);
  for (const hidden of [
    'te\u200Bst',
    'te\u202Est',
    'te\nst',
    'te\u0000st',
    'te\u3164st',
    '--token=abcdefgh12345678',
  ]) {
    for (const change of [
      { commands: [['npm', hidden]] },
      { setup: `npm ci ${hidden}` },
    ]) {
      await assert.rejects(
        proposeChecks(daemon(), project, { ...proposal, ...change }, agent),
        { code: 'E_INVALID' },
        JSON.stringify(change)
      );
    }
  }
  const pending = await t.services.approvals.pending();
  assert.deepEqual(pending, []);
});

it('keeps the work in the queue, which then has to pass the new check', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { approvalMode: 'per-entry' });
  const start = await repo.run('rev-parse', 'main');
  await repo.work('switch', '-qC', 'a', start);
  await repo.commit('a', { a: 'a\n' });
  const item = await repo.submit(start);
  await repo.review(item);
  /**
   * @param {string} state - What the entry has to reach
   * @returns {Promise<void>} Settles once the run reached the state.
   */
  const reach = state =>
    settle(repo, async () => {
      const entries = await entriesOf(repo);
      return entries.get(item.id)?.state === state;
    });
  await reach('needs decision');
  /** @type {string[][][]} */
  const ran = [];
  repo.hooks.check = async (_ref, job) => {
    ran.push(job.metadata.checks);
    return 'ok';
  };

  const commands = [['npm', 'test']];
  const owner = await t.services.people.create({
    name: 'Olive',
    roles: ['owner'],
  });
  const card = await proposeChecks(
    repo.ctx,
    repo.p,
    { commands, source: 'AGENTS.md' },
    agent
  );
  await t.services.approvals.decide(card.ref, {
    approve: true,
    by: `person:${owner.id}`,
    principal: owner.id,
    via: 'web',
    roles: ['owner'],
    passkeyConfirmed: true,
    option: 'Add checks',
  });
  await tick(repo.ctx);
  await repo.serve();
  assert.deepEqual(ran, [commands]);
  await tick(repo.ctx);

  repo.p = await t.services.projects.get(repo.p.id);
  await reach('needs decision');
  const entries = await entriesOf(repo);
  assert.deepEqual([...entries.keys()], [item.id]);
  assert.match(
    entries.get(item.id)?.history?.join() ?? '',
    /the checks and the approval start over/
  );
  // The candidate passes, so the queue does not check main again.
  assert.deepEqual(ran, [commands, commands]);
});
