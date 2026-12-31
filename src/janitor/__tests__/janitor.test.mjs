import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs, {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { UNFINISHED } from '#executor/checkouts.mjs';
import { stateFile } from '#executor/state.mjs';
import { holdAfter } from '#test/hold-after.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { swapFolders } from '#test/swapped-folders.mjs';

import { newestMtime, safeRemoveTree, treeSize } from '../files.mjs';
import { createCommandRunner, pressureLevel, runJanitor } from '../janitor.mjs';

/**
 * @import {
 * JanitorAction,
 * JanitorDeps,
 * JanitorReport,
 * } from '../types.d.ts'
 */

const execFileAsync = promisify(execFile);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Hermetic git: no user or system config (signing, hooks, templates) leaks into
// the fixture repositories.
const GIT_ENV = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  HOME: '/nonexistent',
};

/**
 * @param {string[]} args
 * @param {{ cwd?: string, input?: string }} [options]
 * @returns {Promise<string>}
 */
async function git(args, options = {}) {
  const child = execFileAsync('git', args, { cwd: options.cwd, env: GIT_ENV });
  if (options.input !== undefined) {
    child.child.stdin?.end(options.input);
  }
  const { stdout } = await child;
  return stdout.trim();
}

/**
 * A commit object written with plumbing, so the fixture needs no identity or
 * signing configuration.
 * @param {string} repo
 * @param {string} message
 * @param {string} [parent]
 * @returns {Promise<string>}
 */
async function makeCommit(repo, message, parent) {
  const tree = await git(['-C', repo, 'mktree'], { input: '' });
  const body = [
    `tree ${tree}`,
    ...(parent ? [`parent ${parent}`] : []),
    'author Test <test@example.com> 1700000000 +0000',
    'committer Test <test@example.com> 1700000000 +0000',
    '',
    message,
    '',
  ].join('\n');
  return git(['-C', repo, 'hash-object', '-t', 'commit', '-w', '--stdin'], {
    input: body,
  });
}

/**
 * Sets every mtime under `path` (and `path` itself) to `at`. @param {string}
 * path @param {number} at
 */
async function age(path, at) {
  const info = await lstat(path);
  if (info.isDirectory()) {
    const names = await readdir(path);
    for (const name of names) {
      await age(join(path, name), at);
    }
  }
  await utimes(path, at / 1000, at / 1000);
}

/**
 * @param {string} path
 * @returns {Promise<boolean>}
 */
async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {JanitorReport} report
 * @param {string} path
 * @returns {JanitorAction | undefined}
 */
const actionFor = (report, path) =>
  report.actions.find(action => action.path === path);

describe('janitor', () => {
  /** @type {Awaited<ReturnType<typeof createTestServices>>} */
  let t;
  /** @type {string} */
  let repo;
  /** @type {Record<string, string>} */
  let jobs;
  const now = Date.now();
  /** @type {string[][]} */
  let dockerCalls;

  /**
   * @param {string} state
   * @param {number} [finishedAt]
   * @returns {Promise<string>}
   */
  const addJob = async (state, finishedAt = now - 2 * DAY) => {
    const job = await t.services.queue.enqueue(
      { project: 'demo', title: state, prompt: 'p' },
      { by: 'test' }
    );
    await t.store.run(
      'UPDATE jobs SET state = ?, finished_at = ? WHERE id = ?',
      [state, finishedAt, job.id]
    );
    return job.id;
  };

  /**
   * @param {string} jobId
   * @param {string} branch
   * @param {string} [ref]
   * @returns {Promise<string>}
   */
  const addWorktree = async (jobId, branch, ref = 'main') => {
    const dir = t.paths.worktree('demo', jobId);
    await git(['-C', repo, 'worktree', 'add', '-q', '-b', branch, dir, ref]);
    return dir;
  };

  /**
   * @param {Partial<JanitorDeps> & { usedPct?: number }} [overrides]
   * @returns {JanitorDeps}
   */
  const deps = (overrides = {}) => ({
    git: createCommandRunner('git', GIT_ENV),
    docker: async (/** @type {string[]} */ args) => {
      dockerCalls.push(args);
      return { code: 0, stdout: 'Total reclaimed space: 1.5GB\n', stderr: '' };
    },
    busyPaths: async () => new Set(),
    diskUsage: async () => ({
      usedPct: overrides.usedPct ?? 40,
      freeBytes: 10e9,
    }),
    ...overrides,
  });

  beforeEach(async () => {
    t = await createTestServices();
    dockerCalls = [];
    await createProject(t.services, 'demo');
    repo = t.paths.repo('demo');
    await mkdir(repo, { recursive: true });
    await git(['init', '-q', '-b', 'main', repo]);
    const base = await makeCommit(repo, 'base');
    await git(['-C', repo, 'update-ref', 'refs/heads/main', base]);
    const stray = await makeCommit(repo, 'stray', base);

    const clean = await addJob('succeeded');
    const dirty = await addJob('failed');
    const unreferenced = await addJob('cancelled');
    const running = await addJob('running', 0);
    const fresh = await addJob('succeeded');
    const busy = await addJob('succeeded');
    jobs = { clean, dirty, unreferenced, running, fresh, busy };
    /** @type {Record<string, string>} */
    const dirs = {};
    for (const [name, id] of Object.entries(jobs)) {
      dirs[name] = await addWorktree(id, `vespiary/${id}`);
    }
    await writeFile(join(dirs.dirty, 'notes.txt'), 'uncommitted work\n');
    await git(['-C', dirs.unreferenced, 'checkout', '-q', '--detach', stray]);
    await git([
      '-C',
      repo,
      'branch',
      '-q',
      '-D',
      `vespiary/${jobs.unreferenced}`,
    ]);
    const orphan = t.paths.worktree('demo', 'j_orphan_plain');
    await mkdir(join(orphan, 'sub'), { recursive: true });
    await writeFile(join(orphan, 'sub', 'file.txt'), 'x'.repeat(1000));

    for (const [name, dir] of Object.entries(dirs)) {
      if (name !== 'fresh') {
        await age(dir, now - 2 * DAY);
      }
    }
    await age(orphan, now - 2 * DAY);

    const finished = t.paths.job(jobs.clean);
    await mkdir(join(finished.scratch, 'deep'), { recursive: true });
    await writeFile(
      join(finished.scratch, 'deep', 'tmp.bin'),
      Buffer.alloc(2048)
    );
    await writeFile(finished.output, 'x'.repeat(10_000));
    await writeFile(finished.stderr, 'small');
    await writeFile(finished.result, 'verdict: approved\n');
    await age(finished.dir, now - 2 * DAY);
    const old = t.paths.job(jobs.dirty);
    await mkdir(old.dir, { recursive: true });
    await writeFile(old.output, 'y'.repeat(10_000));
    await writeFile(old.result, 'kept forever\n');
    await age(old.dir, now - 40 * DAY);
    const active = t.paths.job(jobs.running);
    await mkdir(active.scratch, { recursive: true });
    await writeFile(active.output, 'z'.repeat(10_000));
    await age(active.dir, now - 2 * DAY);

    await mkdir(t.paths.logs, { recursive: true });
    await writeFile(
      join(t.paths.logs, 'gate-audit.jsonl'),
      '{}\n'.repeat(3000)
    );
    await age(join(t.paths.logs, 'gate-audit.jsonl'), now - 2 * DAY);
  });

  afterEach(async () => {
    await t.cleanup();
  });

  /**
   * @param {Partial<Parameters<typeof runJanitor>[0]>} [options]
   * @returns {Promise<JanitorReport>}
   */
  const run = (options = {}) =>
    runJanitor({
      services: t.services,
      paths: t.paths,
      nodeId: t.nodeId,
      now,
      apply: false,
      leader: true,
      deps: deps(),
      ...options,
    });

  it('takes the words of deleted jobs out of the search index', async () => {
    await t.store.run(
      'INSERT INTO job_search (job_id, title) VALUES (NULL, NULL)'
    );
    const count = 'SELECT COUNT(*) AS n FROM job_search WHERE job_id IS NULL';
    await run({ full: true });
    const dry = await t.store.get(count);
    assert.equal(dry?.n, 1);
    // Merging needs room.
    await run({ full: true, apply: true, deps: deps({ usedPct: 95 }) });
    const full = await t.store.get(count);
    assert.equal(full?.n, 1);
    await run({ full: true, apply: true });
    const cleaned = await t.store.get(count);
    assert.equal(cleaned?.n, 0);
  });

  it('dry run reports what it would do and changes nothing', async () => {
    const report = await run();
    assert.equal(report.apply, false);
    assert.equal(report.level, 'normal');
    assert.equal(report.ranFull, true);
    const clean = actionFor(report, t.paths.worktree('demo', jobs.clean));
    assert.equal(clean?.done, false);
    assert.match(clean?.note ?? '', /idle \d+h, clean, branch kept/);
    assert.ok((clean?.bytes ?? 0) > 0);
    assert.equal(
      actionFor(report, t.paths.worktree('demo', jobs.dirty))?.note,
      'kept: uncommitted changes'
    );
    assert.equal(
      actionFor(report, t.paths.worktree('demo', jobs.unreferenced))?.note,
      'kept: HEAD is on no branch or tag (unreferenced commits)'
    );
    assert.equal(
      actionFor(report, t.paths.worktree('demo', jobs.running)),
      undefined
    );
    assert.equal(
      actionFor(report, t.paths.worktree('demo', jobs.fresh)),
      undefined
    );
    assert.ok(report.reclaimableBytes > 0);
    const worktreeLeft = await exists(t.paths.worktree('demo', jobs.clean));
    assert.ok(worktreeLeft);
    const scratchLeft = await exists(t.paths.job(jobs.clean).scratch);
    assert.ok(scratchLeft);
    const outputLeft = await exists(t.paths.job(jobs.clean).output);
    assert.ok(outputLeft);
    assert.equal(report.pruned?.events, null);
    assert.ok(
      report.actions.some(
        action => action.what === 'events' && /would delete/.test(action.note)
      )
    );
  });

  it('applies: removes idle clean worktrees and keeps dirty, unreferenced, active, fresh and busy ones', async () => {
    const busyDir = t.paths.worktree('demo', jobs.busy);
    const report = await run({
      apply: true,
      deps: deps({ busyPaths: async () => new Set([join(busyDir, 'src')]) }),
    });
    const cleanLeft = await exists(t.paths.worktree('demo', jobs.clean));
    assert.equal(cleanLeft, false);
    const branches = await git([
      '-C',
      repo,
      'branch',
      '--list',
      `vespiary/${jobs.clean}`,
    ]);
    assert.match(
      branches,
      new RegExp(jobs.clean),
      'the branch survives its worktree'
    );
    const listed = await git(['-C', repo, 'worktree', 'list', '--porcelain']);
    assert.doesNotMatch(listed, new RegExp(jobs.clean));
    for (const kept of ['dirty', 'unreferenced', 'running', 'fresh', 'busy']) {
      const keptLeft = await exists(t.paths.worktree('demo', jobs[kept]));
      assert.ok(keptLeft, `${kept} worktree is kept`);
    }
    assert.equal(actionFor(report, busyDir)?.note, 'kept: a process uses it');
    const notesLeft = await exists(
      join(t.paths.worktree('demo', jobs.dirty), 'notes.txt')
    );
    assert.ok(notesLeft);
    const orphanLeft = await exists(t.paths.worktree('demo', 'j_orphan_plain'));
    assert.equal(orphanLeft, false);
    assert.equal(
      actionFor(report, t.paths.worktree('demo', jobs.clean))?.done,
      true
    );
    assert.equal(report.lastFullAt, now);
  });

  it('keeps the worktree of a job that starts again while it is looked at', async () => {
    const dir = t.paths.worktree('demo', jobs.clean);
    const real = createCommandRunner('git', GIT_ENV);
    let again = false;
    const report = await run({
      apply: true,
      deps: deps({
        git: async (args, options) => {
          const result = await real(args, options);
          // The last question about the folder.
          if (args.includes('for-each-ref') && options?.cwd === dir) {
            again = true;
            await t.store.run(
              "UPDATE jobs SET state = 'running' WHERE id = ?",
              [jobs.clean]
            );
          }
          return result;
        },
      }),
    });
    assert.ok(again);
    const left = await exists(dir);
    assert.ok(left);
    assert.equal(actionFor(report, dir)?.note, 'kept: its job started again');
  });

  it('leaves a cut off start alone whose job starts again meanwhile', async context => {
    const dir = t.paths.worktree('demo', jobs.clean);
    const list = join(repo, '.git', `new-${jobs.clean}`);
    await mkdir(list);
    await chmod(dir, UNFINISHED);
    await age(dir, now - 3 * DAY);
    const started = holdAfter(
      context,
      t.store,
      (sql, params) => sql.includes('FROM jobs') && params.includes(jobs.clean),
      () =>
        t.store.run("UPDATE jobs SET state = 'running' WHERE id = ?", [
          jobs.clean,
        ])
    );
    const report = await run({ apply: true });
    await started;
    assert.equal(actionFor(report, dir)?.note, 'kept: its job started again');
    const left = await exists(list);
    assert.ok(left);
  });

  it('gzips idle job logs, deletes logs past retention, removes idle scratch and keeps results', async () => {
    await run({ apply: true });
    const finished = t.paths.job(jobs.clean);
    const finishedScratch = await exists(finished.scratch);
    assert.equal(finishedScratch, false);
    const finishedOutput = await exists(finished.output);
    assert.equal(finishedOutput, false);
    const finishedGz = await exists(`${finished.output}.gz`);
    assert.ok(finishedGz);
    const finishedStderr = await exists(finished.stderr);
    assert.ok(finishedStderr, 'small logs are not worth compressing');
    const finishedResult = await readFile(finished.result, 'utf8');
    assert.equal(finishedResult, 'verdict: approved\n');
    const old = t.paths.job(jobs.dirty);
    const oldOutput = await exists(old.output);
    assert.equal(oldOutput, false);
    const oldGz = await exists(`${old.output}.gz`);
    assert.equal(oldGz, false);
    const oldResult = await readFile(old.result, 'utf8');
    assert.equal(oldResult, 'kept forever\n');
    const active = t.paths.job(jobs.running);
    const activeScratch = await exists(active.scratch);
    assert.ok(activeScratch);
    const activeOutput = await exists(active.output);
    assert.ok(activeOutput);
    const auditGz = await exists(join(t.paths.logs, 'gate-audit.jsonl.gz'));
    assert.ok(auditGz);
  });

  it('expires files fetched from nodes, stale drop staging and orphaned queued drops', async () => {
    const files = t.paths.files;
    const fetched = join(files, 'nodes', 'n_laptop');
    const puts = join(files, 'staging', 'puts');
    const queued = join(files, 'staging', 'queued');
    const held = join(files, 'staging', 'held');
    for (const dir of [fetched, puts, queued, held]) {
      await mkdir(dir, { recursive: true });
    }
    const paths = {
      oldFetch: join(fetched, '1-old.pdf'),
      newFetch: join(fetched, '2-new.pdf'),
      leftover: join(fetched, '.3-half.pdf.part'),
      oldStaged: join(puts, 'a'.repeat(64)),
      newStaged: join(puts, 'b'.repeat(64)),
      orphan: join(queued, 'orphanqueueid000'),
      waiting: join(queued, 'waitingqueueid00'),
      oldHeld: join(held, 'drop-oldoldoldoldoldold.part'),
      newHeld: join(held, 'drop-newnewnewnewnewnew.part'),
    };
    for (const path of Object.values(paths)) {
      await writeFile(path, 'bytes');
    }
    await age(paths.oldFetch, now - 31 * DAY);
    await age(paths.newFetch, now - 29 * DAY);
    await age(paths.leftover, now - 2 * DAY);
    await age(paths.oldStaged, now - 3 * DAY);
    await age(paths.orphan, now - 2 * DAY);
    await age(paths.waiting, now - 2 * DAY);
    await age(paths.oldHeld, now - 9 * DAY);
    await age(paths.newHeld, now - 2 * DAY);
    await t.services.kv.set('node-files-queue', 'waitingqueueid00', {});

    const report = await run({ apply: true });
    const whats = new Set(report.actions.map(action => action.what));
    assert.ok(whats.has('node-file'));
    assert.ok(whats.has('staged-drop'));
    assert.ok(whats.has('queued-drop'));
    assert.ok(whats.has('held-drop'));
    /** @type {Record<string, boolean>} */
    const left = {};
    for (const [name, path] of Object.entries(paths)) {
      left[name] = await exists(path);
    }
    assert.deepEqual(left, {
      oldFetch: false,
      newFetch: true,
      leftover: false,
      oldStaged: false,
      newStaged: true,
      orphan: false,
      waiting: true,
      oldHeld: false,
      newHeld: true,
    });

    await age(paths.newFetch, now - 8 * DAY);
    await run({ apply: true, deps: deps({ usedPct: 80 }) });
    const underPressure = await exists(paths.newFetch);
    assert.equal(underPressure, false, 'kept at most 7 days under pressure');
  });

  it("runs nothing an agent planted in a worktree's git dir", async () => {
    const dir = t.paths.worktree('demo', jobs.clean);
    const gitDir = join(repo, '.git', 'worktrees', jobs.clean);
    const pwned = join(t.paths.home, 'PWNED');
    await rm(join(gitDir, 'commondir'));
    await mkdir(join(gitDir, 'objects'), { recursive: true });
    await mkdir(join(gitDir, 'refs'), { recursive: true });
    await writeFile(
      join(gitDir, 'config'),
      `[core]\n\tfsmonitor = "touch ${pwned}; false"\n`
    );
    await age(dir, now - 2 * DAY);
    const report = await run({ apply: true });
    const ran = await exists(pwned);
    assert.equal(ran, false, 'the planted fsmonitor never runs as the daemon');
    assert.equal(
      actionFor(report, dir)?.done,
      false,
      'a worktree git cannot read is kept'
    );
  });

  it('runs nothing from a submodule, and keeps what may be unsaved in it', async () => {
    const pwned = join(t.paths.home, 'PWNED');
    const file = join(repo, '.git', 'file');
    await writeFile(file, 'one\n');
    const id = await git(['-C', repo, 'hash-object', '-w', file]);
    const inner = await makeCommit(repo, 'inner');
    const entry = `160000 commit ${inner}\tsub`;
    const tree = await git(['-C', repo, 'mktree', '--missing'], {
      input: `${entry}\n`,
    });
    const at = ['-C', t.paths.worktree('demo', jobs.clean)];
    const body = await git([...at, 'cat-file', 'commit', 'HEAD']);
    const commit = await git(
      [...at, 'hash-object', '-tcommit', '-w', '--stdin'],
      {
        input: `${body.replace(/^tree .*/, `tree ${tree}`)}\n`,
      }
    );
    await git([...at, 'reset', '-q', '--hard', commit]);

    const dir = t.paths.worktree('demo', jobs.clean);
    const sub = join(dir, 'sub');
    await git(['init', '-q', sub]);
    await git(['-C', sub, 'fetch', '-q', repo, inner]);
    await git(['-C', sub, 'update-ref', 'HEAD', inner]);
    await writeFile(join(sub, 'file'), 'two\n');
    await git([
      '-C',
      sub,
      'update-index',
      '--add',
      '--cacheinfo',
      `100644,${id},file`,
    ]);
    await writeFile(join(sub, '.gitattributes'), '* filter=job\n');
    await git(['-C', sub, 'config', 'filter.job.clean', `touch ${pwned}; cat`]);
    await age(dir, now - 2 * DAY);

    // A dry run already says what stays, how large it is and why.
    const dry = await run({ apply: false });
    const named = actionFor(dry, dir);
    assert.equal(named?.what, 'worktree');
    assert.equal(named?.done, false);
    assert.ok((named?.bytes ?? 0) > 0, 'its size is in the report');
    assert.equal(named?.note, 'kept: a submodule may have uncommitted changes');

    const report = await run({ apply: true });
    const ran = await exists(pwned);
    assert.equal(ran, false);
    const action = actionFor(report, dir);
    assert.equal(action?.done, false);
    assert.equal(action?.bytes, named?.bytes);
    assert.equal(
      action?.note,
      'kept: a submodule may have uncommitted changes'
    );
    await git([...at, 'status']);
    const trap = await exists(pwned);
    assert.equal(trap, true, 'the trap works');
  });

  it("never writes a log's compressed copy through a symlink", async () => {
    const finished = t.paths.job(jobs.clean);
    const victim = join(t.paths.home, 'victim.txt');
    await writeFile(victim, 'daemon data\n');
    await symlink(victim, `${finished.output}.gz`);
    const report = await run({ apply: true });
    const kept = await readFile(victim, 'utf8');
    assert.equal(kept, 'daemon data\n');
    const outputLeft = await exists(finished.output);
    assert.ok(outputLeft, 'the log stays when its copy cannot be written');
    assert.match(actionFor(report, finished.output)?.note ?? '', /^kept: /);
  });

  it('keeps the dirs of a job only the local executor tracks, as on a satellite', async () => {
    const satellite = 'j_satellite_only';
    const dirs = t.paths.job(satellite);
    await mkdir(dirs.scratch, { recursive: true });
    await mkdir(join(t.paths.home, 'executor'), { recursive: true });
    await writeFile(stateFile(t.paths, satellite), '{}');
    await age(dirs.dir, now - 2 * DAY);
    await run({ apply: true });
    const scratchLeft = await exists(dirs.scratch);
    assert.ok(
      scratchLeft,
      'a job the store does not know is still running here'
    );
  });

  it('removes the whole directory of a job deleted from the history', async () => {
    const finished = t.paths.job(jobs.clean);
    await t.services.jobs.removeOne(jobs.clean, { by: 'test' });
    const dry = await run();
    assert.equal(actionFor(dry, finished.dir)?.note, 'job deleted');
    const keptOnDryRun = await exists(finished.result);
    assert.ok(keptOnDryRun);
    const report = await run({ apply: true });
    assert.equal(actionFor(report, finished.dir)?.done, true);
    const left = await exists(finished.dir);
    assert.equal(left, false);
    const old = await readFile(t.paths.job(jobs.dirty).result, 'utf8');
    assert.equal(
      old,
      'kept forever\n',
      'jobs still in the history keep theirs'
    );
  });

  it('leaves directories under jobs/ that are not named after a job', async () => {
    const probe = join(t.paths.jobsDir, '.umask-probe');
    await mkdir(probe, { recursive: true });
    await age(probe, now - 2 * DAY);
    const report = await run({ apply: true });
    assert.equal(actionFor(report, probe), undefined);
    const left = await exists(probe);
    assert.ok(left, 'the executor readiness probe is not a deleted job');
  });

  it('never takes a job the store does not know for a deleted one, as on a satellite', async () => {
    const remote = 'j_ran_here_for_the_primary';
    const dirs = t.paths.job(remote);
    await mkdir(dirs.dir, { recursive: true });
    await writeFile(dirs.result, 'kept\n');
    await age(dirs.dir, now - 2 * DAY);
    const report = await run({ apply: true });
    assert.equal(actionFor(report, dirs.dir), undefined);
    const kept = await readFile(dirs.result, 'utf8');
    assert.equal(kept, 'kept\n');
  });

  it('aborts the pass when the store cannot say whether a job is finished', async () => {
    const services = {
      ...t.services,
      jobs: {
        ...t.services.jobs,
        get: async () => {
          throw new Error('SQLITE_BUSY: database is locked');
        },
      },
    };
    await assert.rejects(run({ apply: true, services }), /SQLITE_BUSY/);
    const scratchLeft = await exists(t.paths.job(jobs.clean).scratch);
    assert.ok(scratchLeft, 'nothing is deleted on a guess');
  });

  it('prunes shared tables only on the leader', async () => {
    await t.services.eventsLog.append('alert', {
      data: { level: 'info', kind: 'test', text: 'old' },
    });
    t.clock.advance(40 * DAY);
    const follower = await run({
      apply: true,
      leader: false,
      now: t.clock.now(),
    });
    assert.equal(follower.pruned, null);
    const leader = await run({
      apply: true,
      leader: true,
      now: t.clock.now(),
      full: true,
    });
    assert.ok((leader.pruned?.events ?? 0) >= 1);
  });

  it('keeps at most eventMaxRows events on the leader, besides those holding state', async () => {
    await t.services.settings.update(
      'janitor',
      { eventMaxRows: 1000 },
      { by: 'test' }
    );
    await t.store.tx(async () => {
      await t.store.run(
        'INSERT INTO events (at, type, node_id, data) VALUES (?, ?, ?, ?)',
        [t.clock.now(), 'messaging.status', 'n1', '{}']
      );

      for (let index = 0; index < 1005; index++) {
        await t.store.run(
          'INSERT INTO events (at, type, node_id, data) VALUES (?, ?, ?, ?)',
          [t.clock.now(), 'job.progress', 'n1', '{}']
        );
      }
    });
    const dry = await run({ apply: false, leader: true, full: true });
    assert.ok(
      dry.actions.some(action => action.note.includes('beyond the newest 1000'))
    );
    const report = await run({
      apply: true,
      leader: true,
      now: t.clock.now(),
      full: true,
    });
    const left = await t.store.get(
      "SELECT COUNT(*) AS n FROM events WHERE type <> 'messaging.status'"
    );
    const status = await t.store.get(
      "SELECT COUNT(*) AS n FROM events WHERE type = 'messaging.status'"
    );
    assert.equal(Number(left?.n), 1000);
    assert.equal(Number(status?.n), 1);
    assert.ok((report.pruned?.events ?? 0) >= 5);
  });

  it('skips the full pass when it is not due and nothing presses on the disk', async () => {
    const report = await run({ apply: true, lastFullAt: now - HOUR });
    assert.equal(report.ranFull, false);
    assert.equal(report.actions.length, 0);
    assert.equal(report.lastFullAt, now - HOUR);
  });

  it('runs every time under disk pressure with shorter ages and raises an alert', async () => {
    const freshish = await addJob('succeeded');
    const dir = await addWorktree(freshish, `vespiary/${freshish}`);
    await age(dir, now - 8 * HOUR);
    const normal = await run({ lastFullAt: null });
    assert.equal(
      actionFor(normal, dir),
      undefined,
      '8 h idle is not idle at normal level (12 h)'
    );
    const pressure = await run({
      lastFullAt: now - HOUR,
      deps: deps({ usedPct: 80 }),
    });
    assert.equal(pressure.level, 'pressure');
    assert.equal(pressure.ranFull, true);
    assert.match(
      actionFor(pressure, dir)?.note ?? '',
      /clean, branch kept/,
      '6 h threshold under pressure'
    );
    assert.match(pressure.alert, /80% used/);
  });

  it('prunes docker only when enabled, with the build cache capped and volumes only under pressure', async () => {
    await run({ apply: true });
    assert.equal(dockerCalls.length, 0);
    await t.services.settings.update(
      'janitor',
      { docker: { enabled: true, buildCacheMaxGb: 10 } },
      { by: 'test' }
    );
    const normal = await run({ apply: true });
    assert.deepEqual(dockerCalls, [
      ['container', 'prune', '-f', '--filter', 'until=8h'],
      ['image', 'prune', '-f', '--filter', 'until=8h'],
      ['builder', 'prune', '-f', '--max-used-space', '10GB'],
    ]);
    assert.equal(
      normal.actions.find(action => action.what === 'docker-images')?.note,
      '1.5GB'
    );
    dockerCalls = [];
    await run({ apply: true, deps: deps({ usedPct: 95 }) });
    assert.deepEqual(dockerCalls, [
      ['container', 'prune', '-f', '--filter', 'until=1h'],
      ['image', 'prune', '-f', '-a', '--filter', 'until=1h'],
      ['builder', 'prune', '-f'],
      ['volume', 'prune', '-f'],
    ]);
    dockerCalls = [];
    const dry = await run({ apply: false });
    assert.equal(dockerCalls.length, 0);
    assert.ok(
      dry.actions.some(
        action =>
          action.note ===
          'would run: docker builder prune -f --max-used-space 10GB'
      )
    );
  });

  it('falls back to --keep-storage on older docker', async () => {
    await t.services.settings.update(
      'janitor',
      { docker: { enabled: true } },
      { by: 'test' }
    );
    const old = deps({
      docker: async args => {
        dockerCalls.push(args);
        if (args.includes('--max-used-space')) {
          return {
            code: 125,
            stdout: '',
            stderr: 'unknown flag: --max-used-space',
          };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await run({ apply: true, deps: old });
    assert.deepEqual(dockerCalls.at(-1), [
      'builder',
      'prune',
      '-f',
      '--keep-storage',
      '10GB',
    ]);
  });
});

describe('janitor helpers', () => {
  it('maps disk usage to levels', () => {
    assert.equal(pressureLevel(10), 0);
    assert.equal(pressureLevel(75), 1);
    assert.equal(pressureLevel(90), 2);
  });

  it(
    'deletes nothing outside a worktree in which another process turns folders into links',
    { skip: process.platform !== 'linux' },
    async () => {
      await using t = await createTestServices();
      const kept = join(t.paths.home, 'kept');
      await mkdir(join(kept, 'nested'), { recursive: true });
      await writeFile(join(kept, 'nested', 'file'), 'daemon only');
      await writeFile(join(kept, 'file'), 'daemon only');
      for (let round = 0; round < 5; round++) {
        const dir = t.paths.worktree('demo', `job_${round}`);
        {
          await using _swaps = await swapFolders(dir, kept);
          // What the other process puts back in time stays, with an error.
          await safeRemoveTree(dir, [t.paths.worktreesDir]).catch(error =>
            assert.equal(error.code, 'E_CONFLICT')
          );
        }
        const names = await readdir(kept, { recursive: true });
        assert.deepEqual(names.toSorted(), ['file', 'nested', 'nested/file']);
        const left = await exists(dir);
        if (left) {
          await safeRemoveTree(dir, [t.paths.worktreesDir]);
        }
      }
    }
  );

  it(
    "leaves another job's files alone when a job makes its scratch a link to them meanwhile",
    { skip: process.platform !== 'linux' },
    async t => {
      await using services = await createTestServices();
      const { jobsDir } = services.paths;
      const mine = services.paths.job('job_mine');
      const other = services.paths.job('job_other');
      await mkdir(mine.scratch, { recursive: true });
      await writeFile(join(mine.scratch, 'file'), '');
      await mkdir(other.dir, { recursive: true });
      await writeFile(other.result, 'kept');
      const original = fs.lstat;
      let swapped = false;
      t.mock.method(fs, 'lstat', async (/** @type {string} */ path) => {
        const info = await original(path);
        if (path === mine.scratch && !swapped) {
          swapped = true;
          await rename(mine.scratch, join(mine.dir, 'moved'));
          await symlink(other.dir, mine.scratch);
        }
        return info;
      });
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });

      await safeRemoveTree(mine.scratch, [jobsDir]);

      assert.ok(swapped);
      const result = await readFile(other.result, 'utf8');
      assert.equal(result, 'kept');
      const left = await exists(mine.scratch);
      assert.equal(left, false);
    }
  );

  it(
    'deletes below a root that is a link, and nothing beside it',
    { skip: process.platform !== 'linux' },
    async () => {
      await using t = await createTestServices();
      const disk = join(t.paths.home, 'disk');
      const root = join(t.paths.home, 'linked');
      const dir = join(root, 'demo', 'job_1');
      await mkdir(join(disk, 'demo', 'job_1', 'src'), { recursive: true });
      await mkdir(join(disk, 'job_2', 'scratch'), { recursive: true });
      await symlink(disk, root);
      await assert.rejects(safeRemoveTree(`${dir}/../../..`, [root]), {
        code: 'E_FORBIDDEN',
      });
      await assert.rejects(safeRemoveTree(root, [disk]), {
        code: 'E_FORBIDDEN',
      });
      await safeRemoveTree(dir, [root]);
      await safeRemoveTree(join(root, 'job_2'), [root]);
      const names = await readdir(disk, { recursive: true });
      assert.deepEqual(names, ['demo']);
    }
  );

  it('measures the newest mtime below a tree, ignoring node_modules, and its size', async () => {
    await using t = await createTestServices();
    const dir = join(t.paths.home, 'tree');
    await mkdir(join(dir, 'a', 'node_modules'), { recursive: true });
    await writeFile(join(dir, 'a', 'f.txt'), '12345');
    await writeFile(join(dir, 'a', 'node_modules', 'big'), 'x');
    await age(dir, Date.now() - DAY);
    await utimes(join(dir, 'a', 'node_modules', 'big'), new Date(), new Date());
    const newest = await newestMtime(dir);
    assert.ok(Date.now() - newest > DAY - 60_000);
    await utimes(join(dir, 'a', 'f.txt'), new Date(), new Date());
    const touched = await newestMtime(dir);
    assert.ok(Date.now() - touched < 60_000);
    const size = await treeSize(dir);
    assert.ok(size >= 6);
  });
});
