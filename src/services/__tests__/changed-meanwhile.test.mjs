import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { MINUTE_MS } from '#core/constants.mjs';
import { validateProviderRoles } from '#providers/roles.mjs';
import { holdAfter } from '#test/hold-after.mjs';
import { meet } from '#test/meet.mjs';
import { finding, finish, head, report, setup } from '#test/review.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { makeCleanUp } from '../review/followup-jobs.mjs';
import { createTransactor } from '../transactor.mjs';

const OWNER = {
  actor: 'owner',
  via: 'web',
  admin: true,
  projects: null,
  person: null,
};

/**
 * Notes that every job about orchids gets.
 *
 * @param {any} services - The services
 * @param {string[]} titles - The notes
 * @returns {Promise<{ job: any, ids: string[] }>} Such a job, and the notes
 */
const orchids = async (services, titles) => {
  const project = await createProject(services);
  await services.settings.update('swarm', { memoryTokens: 1000 });
  const ids = [];
  for (const title of titles) {
    const made = await services.memories.execute(OWNER, {
      action: 'create',
      scope: 'shared',
      title,
      body: `water the ${title} daily`,
    });
    ids.push(...made.ids);
  }
  const job = await services.queue.enqueue(
    { project: project.name, title: 'orchid', prompt: 'water the orchid' },
    { by: 'test' }
  );

  return { job, ids };
};

for (const driver of DRIVERS) {
  it(`starts a job whose note is deleted while it is read (${driver})`, async context => {
    await using t = await createTestServices({ driver });
    const { memories } = t.services;
    const { job, ids } = await orchids(t.services, ['orchid']);
    const deleted = holdAfter(
      context,
      t.store,
      sql => sql.startsWith('SELECT m.*'),
      () => memories.execute(OWNER, { action: 'delete', id: ids[0] })
    );
    await memories.context(job);
    const { status } = await deleted;
    assert.equal(status, 'fulfilled');
    const kept = await t.store.all('SELECT memory_id FROM memory_jobs');
    assert.deepEqual(kept, []);
  });

  it(`starts a job while its note is being deleted (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { memories } = t.services;
    const { job, ids } = await orchids(t.services, ['orchid']);
    const deleted = Promise.withResolvers();
    const deleting = t.store.tx(async () => {
      await t.store.run('DELETE FROM memories WHERE id = ?', [ids[0]]);
      deleted.resolve(undefined);
      await sleep(400);
    });
    await deleted.promise;
    await Promise.all([memories.context(job), deleting]);
    const kept = await t.store.all('SELECT memory_id FROM memory_jobs');
    assert.deepEqual(kept, []);
  });

  it(`starts a job while somebody deletes its notes in another order (${driver})`, async context => {
    await using t = await createTestServices({ driver });
    const { memories } = t.services;
    const { job, ids } = await orchids(t.services, ['orchid', 'orchid pot']);
    const notes = [];
    for (const id of ids.toSorted().toReversed()) {
      const { items } = /** @type {any} */ (
        await memories.execute(OWNER, { action: 'list', id })
      );
      notes.push({ id, revision: items[0].revision });
    }
    meet(context, t.store, [
      ['UPDATE memories SET last_used'],
      ['DELETE FROM memories'],
    ]);
    const ended = await Promise.allSettled([
      memories.context(job),
      memories.execute(OWNER, { action: 'delete', targets: notes }),
    ]);
    assert.deepEqual(
      ended.map(one => one.status === 'rejected' && one.reason),
      [false, false]
    );
  });

  // Each finds its own note first, and the other one after it.
  it(`gives two jobs the same notes at once (${driver})`, async context => {
    await using t = await createTestServices({ driver });
    const { memories, queue } = t.services;
    const { job } = await orchids(t.services, ['orchid', 'fern']);
    const other = await queue.enqueue(
      { project: 'demo', title: 'fern', prompt: 'water the fern' },
      { by: 'test' }
    );
    const mark = 'UPDATE memories SET last_used';
    meet(context, t.store, [[mark], [mark]]);
    await Promise.all([memories.context(job), memories.context(other)]);
    const used = await t.store.get('SELECT COUNT(*) AS n FROM memory_jobs');
    assert.equal(Number(used?.n), 4);
  });

  it(`does not leave the orchestrator on a provider that is switched off (${driver})`, async context => {
    await using t = await createTestServices({ driver });
    const { settings } = t.services;
    settings.registerValidator((section, _value, all, previous) =>
      validateProviderRoles(section, all, previous)
    );
    await settings.update('swarm', { provider: 'claude' });
    await settings.update('orchestrator', { provider: 'claude' });
    // Each is checked against the other one, then written.
    meet(context, t.store, [
      ['SELECT', 'orchestrator'],
      ['SELECT', 'providers'],
    ]);
    const saved = await Promise.allSettled([
      settings.update('orchestrator', { provider: 'codex' }),
      settings.update('providers', { codex: { enabled: false } }),
    ]);
    settings.invalidate();
    const { orchestrator, providers } = await settings.getAll();
    assert.ok(
      orchestrator.provider === 'claude' || providers.codex.enabled,
      'a disabled provider'
    );
    assert.equal(
      saved.filter(({ status }) => status === 'fulfilled').length,
      1
    );
  });

  it(`remembers a clean-up that somebody started beside the daily one (${driver})`, async context => {
    await using t = await createTestServices({ driver });
    const { settings, reviews, followups } = t.services;
    const scope = { projects: null, private: true };
    await settings.update('swarm', { review: { autoCleanUp: false } });
    await setup(t, { convergence: 'converge' });
    await reviews.tick();
    const outside = finding({
      class: 'logic',
      severity: 'medium',
      blocking: false,
      origin: 'out-of-scope',
      location: {
        file: 'src/a/x.mjs',
        symbol: 'one',
        component: 'src/a/x.mjs',
        line: 3,
      },
    });
    await finish(t, report(head, [outside]), { baseCommit: head });
    await reviews.tick();
    t.clock.advance(3 * MINUTE_MS);
    await settings.update('swarm', { review: { autoCleanUp: true } });
    /** @type {any} */
    let first;
    const started = holdAfter(
      context,
      t.store,
      sql => sql.includes("k.namespace='followups.clean-up'"),
      async () => {
        first = await followups.cleanUp(scope, 'demo', { by: 'person' });
      }
    );
    await followups.tick();
    const { status } = await started;
    assert.equal(status, 'fulfilled');
    const [group] = await followups.cleanUps(scope);
    assert.equal(group?.jobId, first.jobId);
    await assert.rejects(followups.cleanUp(scope, 'demo', { by: 'person' }), {
      message: /already running/,
    });
  });

  it(`remembers a clean-up that starts while the daily one is put off (${driver})`, async context => {
    await using t = await createTestServices({ driver });
    const { followups } = t.services;
    const scope = { projects: null, private: true };
    const project = await createProject(t.services);
    await followups.add({
      project,
      job: null,
      rule: 'noticed',
      bug: {
        file: 'src/a.mjs',
        symbol: 'one',
        line: 3,
        class: 'logic',
        severity: 'medium',
        problem: 'one returns the newest entry',
      },
    });
    const { postpone } = makeCleanUp(
      /** @type {any} */ ({
        store: t.store,
        clock: t.clock,
        tx: createTransactor(t),
      }),
      async () => assert.fail('nothing to queue'),
      async () => []
    );
    const started = holdAfter(
      context,
      t.store,
      (sql, params) =>
        sql.includes('FROM kv') && params.includes('followups.clean-up'),
      () => followups.cleanUp(scope, 'demo', { by: 'person' })
    );
    await postpone(project.id);
    const { status } = await started;
    assert.equal(status, 'fulfilled');
    // SQLite and the lock let it wait longer than the test does.
    const [job] = await t.services.jobs.list({});
    const [group] = await followups.cleanUps(scope);
    assert.equal(group?.jobId, job.id);
  });

  it(`queues no review for a project that is being removed (${driver})`, async context => {
    await using t = await createTestServices({ driver });
    const { reviews, projects, queue } = t.services;
    const root = await setup(t);
    const removal = holdAfter(
      context,
      t.store,
      sql => sql.startsWith('INSERT INTO jobs'),
      () => projects.remove(String(root.projectId))
    );
    await reviews.tick();
    const { status } = await removal;
    const waiting = await queue.list({ state: 'queued' });
    // SQLite lets the removal wait, which then finds the review.
    assert.equal(waiting.length, status === 'fulfilled' ? 0 : 1);
  });
}
