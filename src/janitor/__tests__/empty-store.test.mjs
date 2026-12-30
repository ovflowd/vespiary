import assert from 'node:assert/strict';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { DAY_MS } from '#core/constants.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { createLogger } from '#core/logger.mjs';
import { dropUnknownUploads, webUploadDir } from '#messaging/web-chat.mjs';
import { checkStart } from '#src/start-checks.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import { cleanupWaits, holdUnknownFiles } from '../empty-store.mjs';
import { runJanitor } from '../janitor.mjs';
import { runPass } from '../report.mjs';
import { createJanitorModule } from '../schedule.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { JanitorDeps } from '../types.d.ts' */

/** How much of an alert the dashboard shows (`MAX_LOG_TEXT`). */
const SHOWN = 300;

/** @type {JanitorDeps} */
const deps = {
  git: async () => ({ code: 1, stdout: '', stderr: '' }),
  docker: async () => ({ code: 0, stdout: '', stderr: '' }),
  busyPaths: async () => new Set(),
  diskUsage: async () => ({ usedPct: 40, freeBytes: 10e9 }),
};

/**
 * Queues a job and ends it.
 *
 * @param {TestServices} t - The services
 * @returns {Promise<string>} Its id
 */
const finishedJob = async t => {
  const job = await t.services.queue.enqueue(
    { project: 'demo', title: 'x', prompt: 'p' },
    { by: 'test' }
  );
  await t.store.run("UPDATE jobs SET state = 'succeeded' WHERE id = ?", [
    job.id,
  ]);

  return job.id;
};

/**
 * Leaves what a job keeps in its folder, with a log past the retention.
 *
 * @param {Paths} paths - The home's paths
 * @param {string} id - The job
 * @returns {Promise<{ dir: string, log: string }>} The folder and the old log
 */
const jobFolder = async (paths, id) => {
  const { dir, output, result } = paths.job(id);
  await mkdir(join(dir, 'drafts'), { recursive: true });
  await writeFile(join(dir, 'drafts', 'unsaved.js'), 'mine\n');
  await writeFile(result, 'mine\n');
  await writeFile(output, 'mine\n');
  const old = (Date.now() - 60 * DAY_MS) / 1000;
  await utimes(output, old, old);

  return { dir, log: output };
};

/**
 * One applied pass over a home.
 *
 * @param {TestServices} t - The services
 * @param {{ paths?: Paths, nodeId?: string, leader?: boolean }} [node] - Another
 * node that shares the store
 * @returns {ReturnType<typeof runJanitor>} The report
 */
const clean = (t, node = {}) =>
  runJanitor({
    services: t.services,
    paths: node.paths ?? t.paths,
    nodeId: node.nodeId ?? t.nodeId,
    leader: node.leader ?? true,
    now: Date.now(),
    apply: true,
    deps,
  });

/**
 * The part of a daemon's context a pass needs.
 *
 * @param {TestServices} t - The services
 * @param {'single' | 'satellite'} [mode] - What the node is
 * @returns {ModuleContext} The context
 */
const contextOf = (t, mode = 'single') =>
  /** @type {any} */ ({
    services: t.services,
    paths: t.paths,
    nodeId: t.nodeId,
    clock: { now: () => Date.now() },
    log: createLogger({ level: 'silent' }),
    config: { cluster: { mode, nodeName: 'box' }, executor: {} },
    isLeader: () => true,
  });

/**
 * What a daemon does at start.
 *
 * @param {ModuleContext} ctx - The node
 * @returns {Promise<boolean>} Whether its files wait
 */
const startOn = ctx => holdUnknownFiles(ctx, webUploadDir(ctx.paths));

/** The pass the janitor's own timer makes. */
const SCHEDULED = { apply: true, full: false, scheduled: true };

/**
 * Leaves a file from the dashboard chat, sent longer ago than it keeps any.
 *
 * @param {Paths} paths - The home's paths
 * @returns {Promise<string>} The file
 */
const chatFile = async paths => {
  const path = join(webUploadDir(paths), 'contract.pdf');
  await mkdir(webUploadDir(paths), { recursive: true });
  await writeFile(path, 'theirs\n');
  const sent = (Date.now() - 91 * DAY_MS) / 1000;
  await utimes(path, sent, sent);

  return path;
};

for (const driver of DRIVERS) {
  describe(`job folders and what the database knows (${driver})`, () => {
    it('keeps the folders of old jobs beside a new database', async () => {
      await using old = await createTestServices({ driver });
      await createProject(old.services, 'demo');
      const id = await finishedJob(old);
      await using t = await createTestServices({ driver });
      const { dir } = await jobFolder(t.paths, id);
      await clean(t);
      const kept = await pathExists(join(dir, 'drafts', 'unsaved.js'));
      assert.ok(kept);
    });

    it('keeps the folder of a job newer than a restored backup, and removes one deleted before it', async () => {
      await using t = await createTestServices({ driver });
      await createProject(t.services, 'demo');
      const deleted = await finishedJob(t);
      const listed = await finishedJob(t);
      const newer = await finishedJob(t);
      await t.services.jobs.removeOne(deleted, { by: 'test' });
      // The backup has never heard of the newer job.
      await t.store.run('DELETE FROM jobs WHERE id = ?', [newer]);
      const ids = { deleted, listed, newer };
      for (const id of Object.values(ids)) {
        await jobFolder(t.paths, id);
      }
      await clean(t);
      /** @type {Record<string, boolean>} */
      const left = {};
      for (const [name, id] of Object.entries(ids)) {
        left[name] = await pathExists(t.paths.job(id).dir);
      }
      assert.deepEqual(left, { deleted: false, listed: true, newer: true });
    });

    it('removes the folders of jobs deleted together, and of no job that could not be', async () => {
      await using t = await createTestServices({ driver });
      await createProject(t.services, 'demo');
      const first = await finishedJob(t);
      const second = await finishedJob(t);
      const queued = await t.services.queue.enqueue(
        { project: 'demo', title: 'x', prompt: 'p' },
        { by: 'test' }
      );
      const removed = await t.services.jobs.remove(
        { all: true },
        { by: 'test' }
      );
      assert.equal(removed.deleted, 2);
      for (const id of [first, second]) {
        const { dir } = await jobFolder(t.paths, id);
        await clean(t);
        const left = await pathExists(dir);
        assert.equal(left, false);
      }
      const recorded = await t.services.jobs.wasDeleted(queued.id);
      assert.equal(recorded, false);
    });

    it('keeps the folders of a deleted project, whose jobs stay in the history', async () => {
      await using t = await createTestServices({ driver });
      const project = await createProject(t.services, 'demo');
      const id = await finishedJob(t);
      const { dir } = await jobFolder(t.paths, id);
      await t.services.projects.remove(project.id);
      await clean(t);
      const kept = await pathExists(dir);
      assert.ok(kept);
    });

    it('tells a member that was off which of its folders may go', async () => {
      await using t = await createTestServices({ driver });
      await using disk = await createTestServices();
      const node = { paths: disk.paths, nodeId: 'n_member', leader: false };
      await createProject(t.services, 'demo');
      const id = await finishedJob(t);
      const { dir } = await jobFolder(node.paths, id);
      const unknown = await jobFolder(node.paths, 'j_of_another_database');
      await t.services.jobs.removeOne(id, { by: 'test' });
      t.clock.advance(400 * DAY_MS);
      await clean(t);
      await clean(t, node);
      const left = await pathExists(dir);
      assert.equal(left, false, 'the record outlives events and audit rows');
      const kept = await pathExists(unknown.dir);
      assert.ok(kept);
    });
  });

  describe(`a new database beside old files (${driver})`, () => {
    it('leaves every file alone in scheduled passes until somebody cleans up', async () => {
      await using t = await createTestServices({ driver });
      const ctx = contextOf(t);
      const { dir, log } = await jobFolder(t.paths, 'j_of_another_database');
      const found = await startOn(ctx);
      assert.equal(found, true);

      // A job in the new database does not answer for the old files.
      await createProject(t.services, 'demo');
      await finishedJob(t);
      const again = await startOn(ctx);
      assert.equal(again, true);

      const held = await runPass(ctx, deps, SCHEDULED);
      assert.match(held.actions[0].note, /^kept: the alert about files/);
      const dry = await runPass(ctx, deps, { apply: false, full: false });
      assert.ok(
        dry.actions.some(action => action.path === log),
        'a dry run shows what would go'
      );
      let kept = await pathExists(log);
      assert.ok(kept);
      let waits = await cleanupWaits(ctx);
      assert.ok(waits);

      await runPass(ctx, deps, { apply: true, full: false });
      waits = await cleanupWaits(ctx);
      assert.equal(waits, false);
      kept = await pathExists(log);
      assert.equal(kept, false, 'the pass that answers is a full one');
      kept = await pathExists(dir);
      assert.ok(kept, 'the folder itself stays');
      const after = await startOn(ctx);
      assert.equal(after, false, 'the next start does not ask again');
    });

    it('asks nothing on a new installation or where the database knows one of the jobs', async () => {
      await using t = await createTestServices({ driver });
      const ctx = contextOf(t);
      const fresh = await startOn(ctx);
      assert.equal(fresh, false);

      await createProject(t.services, 'demo');
      const id = await finishedJob(t);
      await jobFolder(t.paths, 'j_left_over');
      await jobFolder(t.paths, id);
      const listed = await startOn(ctx);
      assert.equal(listed, false);

      await t.services.jobs.removeOne(id, { by: 'test' });
      const cleared = await startOn(ctx);
      assert.equal(cleared, false);

      // Deleted by a version that kept no record of it.
      await t.store.run('DELETE FROM kv WHERE key = ?', [id]);
      await t.store.run(
        "INSERT INTO usage (id, job_id, node_id, provider, role, at) VALUES ('u_1', ?, 'n1', 'claude', 'swarm', 1)",
        [id]
      );
      const earlier = await startOn(ctx);
      assert.equal(earlier, false);
    });

    it('finds one known job among many folders', async () => {
      await using t = await createTestServices({ driver });
      await createProject(t.services, 'demo');
      const id = await finishedJob(t);
      const others = Array.from({ length: 1100 }, (_, n) => `j_other_${n}`);
      const none = await t.services.jobs.knowsAny(others);
      assert.equal(none, false);
      const one = await t.services.jobs.knowsAny([...others, id]);
      assert.equal(one, true);
    });

    it('asks a member that joins with old folders once the database has jobs', async () => {
      await using t = await createTestServices({ driver });
      await using disk = await createTestServices();
      await createProject(t.services, 'demo');
      const id = await finishedJob(t);
      await jobFolder(t.paths, id);
      const first = await startOn(contextOf(t));
      assert.equal(first, false);

      const member = {
        ...contextOf(t),
        paths: disk.paths,
        nodeId: 'n_member',
        isLeader: () => false,
      };
      const { log } = await jobFolder(disk.paths, 'j_of_another_database');
      const waits = await startOn(member);
      assert.equal(waits, true);
      await runPass(member, deps, SCHEDULED);
      const kept = await pathExists(log);
      assert.ok(kept);
    });

    it('never waits on a satellite, whose own store has none of its jobs', async () => {
      await using t = await createTestServices({ driver });
      const satellite = contextOf(t, 'satellite');
      const { log } = await jobFolder(t.paths, 'j_of_the_primary');
      let waits = await startOn(satellite);
      assert.equal(waits, false);

      // It waited before it became one.
      await startOn(contextOf(t));
      waits = await startOn(satellite);
      assert.equal(waits, false);
      await runPass(satellite, deps, SCHEDULED);
      const kept = await pathExists(log);
      assert.equal(kept, false);
    });

    it('keeps files from the dashboard chat until somebody answers', async () => {
      await using t = await createTestServices({ driver });
      const ctx = contextOf(t);
      const file = await chatFile(t.paths);
      const waits = await startOn(ctx);
      assert.equal(waits, true, 'also without any job folder');
      const later = { now: () => Date.now() + 90 * DAY_MS };
      await dropUnknownUploads(ctx);
      await dropUnknownUploads({ ...ctx, clock: later });
      let kept = await pathExists(file);
      assert.ok(kept, 'nobody answered, however long ago it was found');

      await runPass(ctx, deps, { apply: true, full: false });
      await dropUnknownUploads(ctx);
      await dropUnknownUploads({ ...ctx, clock: later });
      kept = await pathExists(file);
      assert.equal(kept, false);
    });

    it('asks nothing beside files from the dashboard chat that it knows', async () => {
      await using t = await createTestServices({ driver });
      const person = await t.services.people.create({ name: 'Ada' });
      const path = await chatFile(t.paths);
      await t.services.webChat.addUpload({
        personId: person.id,
        kind: 'file',
        path,
        mime: 'application/pdf',
        size: 7,
        original: 'contract.pdf',
      });
      let waits = await startOn(contextOf(t));
      assert.equal(waits, false);

      // Its file is still there when the daemon ends right after the removal.
      await t.services.people.create({ name: 'Bo', roles: ['owner'] });
      await t.services.people.remove(person.id);
      waits = await startOn(contextOf(t));
      assert.equal(waits, false, 'it knows the file it is about to delete');
    });

    it('raises the alert again when it was dismissed or got too old', async () => {
      await using t = await createTestServices({ driver });
      const { eventsLog, nodes } = t.services;
      await nodes.register({
        id: t.nodeId,
        name: 'box',
        role: 'member',
        version: '1',
      });
      const ctx = contextOf(t);
      const open = () => eventsLog.recent({ alerts: 'open' });
      await jobFolder(t.paths, 'j_of_another_database');
      await startOn(ctx);
      await runPass(ctx, deps, SCHEDULED);
      await runPass(ctx, deps, SCHEDULED);
      const [first, ...more] = await open();
      assert.equal(first.data.kind, 'empty_store');
      assert.equal(more.length, 0, 'one is enough');

      await eventsLog.dismissAlerts([first.id]);
      await runPass(ctx, deps, SCHEDULED);
      const [second] = await open();
      assert.notEqual(second.id, first.id);

      t.clock.advance(8 * DAY_MS);
      await eventsLog.sweepAlerts();
      let left = await open();
      assert.equal(left.length, 0);
      await runPass(ctx, deps, SCHEDULED);
      left = await open();
      assert.equal(left.length, 1);
    });
  });
}

it('does not take the pass of its own timer for an answer', async () => {
  await using t = await createTestServices();
  const ctx = contextOf(t);
  const { log } = await jobFolder(t.paths, 'j_of_another_database');
  await startOn(ctx);
  const module = createJanitorModule({ firstRunDelayMs: 1, deps });
  await module.start?.(ctx);
  await waitUntil(async () => {
    const report = await t.services.kv.get('janitor', `report:${t.nodeId}`);

    return Boolean(report);
  });
  await module.stop?.();
  const waits = await cleanupWaits(ctx);
  assert.ok(waits);
  const kept = await pathExists(log);
  assert.ok(kept);
});

it('raises an alert at start that a real cleanup ends', async () => {
  const module = createJanitorModule({ intervalMs: 0, deps });
  await using stack = new AsyncDisposableStack();
  const daemon = await startTestDaemon({ modules: [module] });
  stack.defer(() => daemon.stop());
  const { ctx } = daemon.daemon;
  const { eventsLog } = daemon.services;
  /**
   * @param {string} kind
   * @returns {ReturnType<typeof eventsLog.recent>}
   */
  const open = async kind => {
    const alerts = await eventsLog.recent({ alerts: 'open' });

    return alerts.filter(alert => alert.data.kind === kind);
  };
  let asking = await open('empty_store');
  assert.equal(asking.length, 0, 'a new installation has no job folders');

  await jobFolder(ctx.paths, 'j_of_another_database');
  await checkStart(ctx);
  asking = await open('empty_store');
  assert.equal(asking.length, 1);
  assert.equal(asking[0].data.severity, 'critical');
  const text = String(asking[0].data.text);
  assert.match(text, /unfinished changes are kept/);
  assert.match(
    text.slice(0, SHOWN),
    /set the old database again.*Clean up now.*chat files after the chat's retention time/,
    'the page shows what to do before it cuts the text'
  );
  const before = await daemon.adminFetch('/api/v1/janitor/report');
  const unanswered = await before.json();
  assert.deepEqual(unanswered, { report: null, waits: true });

  const full = {
    ...deps,
    diskUsage: async () => ({ usedPct: 95, freeBytes: 1 }),
  };
  await runPass(ctx, full, SCHEDULED);
  const [disk] = await open('disk');
  assert.match(
    String(disk.data.text),
    /no files are cleaned up.*janitor run --apply/
  );

  const response = await daemon.adminFetch('/api/v1/janitor/run', {
    method: 'POST',
    body: { apply: true },
  });
  assert.equal(response.status, 200);
  asking = await open('empty_store');
  assert.equal(asking.length, 0);
  const after = await daemon.adminFetch('/api/v1/janitor/report');
  /** @type {any} */
  const answered = await after.json();
  assert.equal(Object.hasOwn(answered, 'waits'), false);
});
