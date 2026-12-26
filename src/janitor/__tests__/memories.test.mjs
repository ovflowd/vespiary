import assert from 'node:assert/strict';
import { it } from 'node:test';

import { memoryCommand } from '#api/routes/memories.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { runJanitor } from '../janitor.mjs';
import { recordPass } from '../report.mjs';

/** @import { JanitorReport } from '../types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */

/** Run a full pass on a healthy disk.
 * @param {TestServices} t - Services
 * @param {{apply?:boolean,leader?:boolean}} [options] - Kind of pass
 * @returns {Promise<{ report: JanitorReport; memories: Map<string, string>; }>}
 */
const clean = async (t, { apply = true, leader = true } = {}) => {
  const report = await runJanitor({
    services: t.services,
    paths: t.paths,
    nodeId: t.nodeId,
    now: t.clock.now(),
    apply,
    leader,
    deps: {
      git: async () => ({ code: 0, stdout: '', stderr: '' }),
      docker: async () => ({ code: 0, stdout: '', stderr: '' }),
      busyPaths: async () => new Set(),
      diskUsage: async () => ({ usedPct: 10, freeBytes: 1e9 }),
    },
  });
  return {
    report,
    memories: new Map(
      report.actions
        .filter(action => action.what === 'memory')
        .map(action => [action.path, action.note])
    ),
  };
};

/** Queue jobs in a project, started unless told otherwise.
 * @param {TestServices} t - Services
 * @param {string} project - Project id
 * @param {number} count - How many
 * @param {boolean} [started] - Whether their agents ran
 */
const runJobs = async (t, project, count, started = true) => {
  for (let i = 0; i < count; i++) {
    const job = await t.services.queue.enqueue(
      { project, title: 'Build', prompt: 'Build' },
      { by: 'cli' }
    );
    if (started) {
      await t.store.run('UPDATE jobs SET started_at=? WHERE id=?', [
        t.clock.now(),
        job.id,
      ]);
    }
  }
};

for (const driver of DRIVERS) {
  it(`archives expired, copied and unused memories, and no others (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const s = t.services;
    const busy = await createProject(s, 'busy');
    const quiet = await createProject(s, 'quiet');
    const anna = await s.people.create({ name: 'Anna' });
    const owner = /** @type {const} */ ({
      actor: 'owner',
      via: 'web',
      role: 'admin',
      personId: anna.id,
    });
    /**
     * @param {Record<string,unknown>} note - Fields that matter
     * @returns {Promise<string>}
     */
    const add = async note => {
      const saved = await memoryCommand(s, owner, {
        action: 'create',
        scope: 'shared',
        title: 'Note',
        ...note,
      });
      assert.ok('ids' in saved && saved.ids);
      return saved.ids[0];
    };
    const inBusy = { scope: 'project', projectId: busy.id };
    const expired = await add({ body: 'a', expiresAt: t.clock.now() + 1 });
    const unused = await add({ body: 'b' });
    const unusedProject = await add({ ...inBusy, body: 'c' });
    const quietProject = await add({
      scope: 'project',
      projectId: quiet.id,
      body: 'd',
    });
    const pinned = await add({ body: 'e', pinned: true });
    const personal = await add({ scope: 'person', body: 'f' });
    const suggested = await add({ body: 'g' });
    await t.store.run("UPDATE memories SET status='pending' WHERE id=?", [
      suggested,
    ]);

    t.clock.advance(91 * DAY_MS);
    const original = await add({ body: 'Same  text' });
    const copy = await add({ body: 'same text' });
    const elsewhere = await add({ ...inBusy, body: 'same text' });
    await t.store.run('UPDATE memories SET last_used=? WHERE id=?', [
      t.clock.now(),
      original,
    ]);
    const idle = await clean(t);
    assert.deepEqual(
      idle.memories,
      new Map([
        [copy, 'archive: copy of another memory'],
        [expired, 'archive: expired'],
      ]),
      'no job ran that could have used the others'
    );

    await runJobs(t, busy.id, 19);
    await runJobs(t, busy.id, 5, false);
    const few = await clean(t);
    assert.deepEqual(few.memories, new Map(), 'too few jobs started');
    await runJobs(t, busy.id, 1);
    const expected = new Map([
      [unused, 'archive: not used for 90 days'],
      [unusedProject, 'archive: not used for 90 days'],
    ]);
    const dry = await clean(t, { apply: false });
    assert.deepEqual(dry.memories, expected);
    const member = await clean(t, { leader: false });
    assert.deepEqual(member.memories, new Map());
    const { memories, report } = await clean(t);
    assert.deepEqual(memories, expected);

    const rows = await t.store.all('SELECT id,status FROM memories');
    const status = new Map(rows.map(row => [row.id, row.status]));
    for (const id of [expired, copy, unused, unusedProject]) {
      assert.equal(status.get(id), 'archived');
    }
    for (const id of [quietProject, pinned, personal, original, elsewhere]) {
      assert.equal(status.get(id), 'active');
    }
    assert.equal(status.get(suggested), 'pending');
    const audit = await s.audit.list({
      action: 'memory.archive',
      actor: 'janitor',
    });
    assert.equal(audit.length, 4);
    const archived = audit.find(entry => entry.target === unused);
    assert.deepEqual(archived?.data, { reason: 'not used for 90 days' });

    await recordPass(
      /** @type {ModuleContext} */ (
        /** @type {unknown} */ ({ services: s, nodeId: t.nodeId })
      ),
      report
    );
    const [entry] = await s.eventsLog.list({ types: ['janitor.pass'] });
    assert.equal(entry?.data.actions, 2);

    await memoryCommand(s, owner, { action: 'restore', id: unused });
    const again = await clean(t);
    assert.deepEqual(again.memories, new Map());
  });
}

it('spares memories a job or a direct message received', async () => {
  await using t = await createTestServices();
  const s = t.services;
  const project = await createProject(s);
  const caller = /** @type {const} */ ({
    actor: 'cli',
    via: 'socket',
    role: 'admin',
  });
  for (const [scope, body] of [
    ['shared', 'first'],
    ['project', 'second'],
  ]) {
    await memoryCommand(s, caller, {
      action: 'create',
      projectId: project.id,
      title: 'Note',
      scope,
      body,
    });
  }
  t.clock.advance(91 * DAY_MS);
  await s.memories.chat('person', 'first');
  const job = await s.queue.enqueue(
    { project: project.id, title: 'Build', prompt: 'Build' },
    { by: 'cli' }
  );
  await runJobs(t, project.id, 20);
  const chatted = await clean(t, { apply: false });
  assert.equal(chatted.memories.size, 1, 'only the project note went unused');
  await s.memories.context(job);
  const used = await clean(t);
  assert.equal(used.memories.size, 0);
});

it('keeps unused memories while jobs receive none, and survives unreadable ones', async () => {
  await using t = await createTestServices();
  const s = t.services;
  const project = await createProject(s);
  const caller = /** @type {const} */ ({
    actor: 'cli',
    via: 'socket',
    role: 'admin',
  });
  const note = { action: 'create', scope: 'shared', title: 'Note' };
  await memoryCommand(s, caller, { ...note, body: 'first' });
  await memoryCommand(s, caller, { ...note, body: 'second' });
  await t.store.run('UPDATE memories SET ciphertext=?', [Buffer.from('lost')]);
  await s.settings.update('swarm', { memoryTokens: 0 });
  t.clock.advance(91 * DAY_MS);
  await runJobs(t, project.id, 20);
  const off = await clean(t);
  assert.equal(off.memories.size, 0);
  await s.settings.update('swarm', { memoryTokens: 1500 });
  await s.settings.update('janitor', { memoryUnusedDays: 120 });
  const longer = await clean(t);
  assert.equal(longer.memories.size, 0);
  await s.settings.update('janitor', { memoryUnusedDays: 30 });
  const on = await clean(t);
  assert.equal(on.memories.size, 2);
});

it('keeps the notes of a quiet project when work resumes', async () => {
  await using t = await createTestServices();
  const s = t.services;
  const project = await createProject(s);
  const caller = /** @type {const} */ ({
    actor: 'cli',
    via: 'socket',
    role: 'admin',
  });
  for (const scope of ['shared', 'project']) {
    await memoryCommand(s, caller, {
      action: 'create',
      projectId: project.id,
      title: 'Note',
      body: 'x'.repeat(1600),
      scope,
    });
  }
  await runJobs(t, project.id, 30);
  t.clock.advance(100 * DAY_MS);
  const quiet = await clean(t);
  assert.equal(quiet.memories.size, 0, 'the earlier jobs do not count');

  await runJobs(t, project.id, 1, false);
  const cancelled = await s.queue.enqueue(
    { project: project.id, title: 'Build', prompt: 'Build' },
    { by: 'cli' }
  );
  await s.queue.cancel(cancelled.id, { by: 'cli' });
  await runJobs(t, project.id, 1);
  const resumed = await clean(t);
  assert.equal(resumed.memories.size, 0);
});

for (const driver of DRIVERS) {
  it(`archives only exact copies, and lets a person bring one back (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const s = t.services;
    const project = await createProject(s);
    const caller = /** @type {const} */ ({
      actor: 'cli',
      via: 'socket',
      role: 'admin',
    });
    /**
     * @param {Record<string,unknown>} note - Fields that matter
     * @returns {Promise<string>}
     */
    const add = async note => {
      const saved = await memoryCommand(s, caller, {
        action: 'create',
        scope: 'project',
        projectId: project.id,
        title: 'Lint',
        body: 'Run oxlint',
        ...note,
      });
      assert.ok('ids' in saved && saved.ids);
      t.clock.advance(1000);
      return saved.ids[0];
    };
    await add({ title: 'Branch of the API repository', body: 'main' });
    await add({ title: 'Branch of the web repository', body: 'main' });
    await add({ tags: ['web'] });
    const lasting = await add({});
    const passing = await add({ expiresAt: t.clock.now() + DAY_MS });
    await t.store.run('UPDATE memories SET last_used=? WHERE id=?', [
      t.clock.now(),
      passing,
    ]);
    const distinct = await clean(t);
    assert.deepEqual(distinct.memories, new Map());
    t.clock.advance(2 * DAY_MS);
    const later = await clean(t);
    assert.deepEqual(
      later.memories,
      new Map([[passing, 'archive: expired']]),
      'the lasting note stays'
    );

    const copy = await add({});
    const twice = await clean(t);
    assert.deepEqual([...twice.memories.keys()], [lasting]);
    await memoryCommand(s, caller, { action: 'pin', id: copy });
    t.clock.advance(1000);
    await memoryCommand(s, caller, { action: 'restore', id: lasting });
    for (let pass = 0; pass < 3; pass++) {
      t.clock.advance(DAY_MS);
      const again = await clean(t);
      assert.deepEqual(again.memories, new Map());
    }
    await memoryCommand(s, caller, { action: 'pin', id: copy, pinned: false });
    const last = await clean(t);
    assert.deepEqual([...last.memories.keys()], [lasting]);
  });
}
