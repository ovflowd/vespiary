import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempDisposable, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { dropJail, useJail } from '#executor/git-jail/index.mjs';
import { savedPacks } from '#executor/saved-pack.mjs';
import { git } from '#test/executor.mjs';
import { sandboxProblem } from '#test/git-jail.mjs';

import { GIT_TIMEOUTS } from '../constants.mjs';
import { gitEnvironmentFrom, recoveryRef } from '../git.mjs';
import { repositoryIdentity } from '../publish.mjs';
import { pushJob } from '../push-job.mjs';
import { satellite } from './fixtures/satellite.mjs';

/** @import {TestContext} from 'node:test' */
/** @import {Leased,Satellite} from './fixtures/satellite.mjs' */

/** @param {Satellite} node - Satellite
 * @param {Leased} job - Its job
 * @returns {Promise<string>} A new commit, saved and not pushed */
async function save({ cwd, finish }, job) {
  await writeFile(join(cwd, 'new'), `saved only here by ${job.id}`);
  git(cwd, ['add', 'new']);
  git(cwd, ['commit', '-qm', 'saved only here']);
  const { commit, options } = await finish(job);
  await recoveryRef(options, job.id, commit);
  return commit;
}

/** @param {Satellite} node - Satellite
 * @param {Leased} job - Recovered job
 * @param {string} commit - Saved commit */
async function recovers({ source, primary }, job, commit) {
  const pushed = await pushJob(primary, job.id);
  assert.equal(pushed.metadata.pushed, true);
  assert.equal(git(source, ['rev-parse', String(pushed.branch)]), commit);
  git(source, ['rev-list', '--objects', '--quiet', commit]);
}

it('recovers from a satellite whose Git runs in the jail', async t => {
  const node = await satellite(t);
  const missing = await sandboxProblem(node.h.ctx.paths);
  if (missing) {
    t.skip(missing);
    return;
  }
  const job = await node.start('');
  const commit = await save(node, job);
  useJail(node.h.ctx.paths);
  t.after(() => dropJail(node.h.ctx.paths));
  await recovers(node, job, commit);
});

it('recovers when temporary files are on another filesystem', async t => {
  const node = await satellite(t);
  const shared = await stat('/dev/shm').catch(() => null);
  const home = await stat(node.cwd);
  if (!shared || shared.dev === home.dev) {
    t.skip('no second filesystem');
    return;
  }
  const job = await node.start('');
  const commit = await save(node, job);
  await using other = await mkdtempDisposable('/dev/shm/vespiary-test-');
  const { TMPDIR } = process.env;
  process.env.TMPDIR = other.path;
  try {
    await recovers(node, job, commit);
  } finally {
    if (TMPDIR === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = TMPDIR;
    }
  }
});

it('leaves out of a full clone what its remote branches hold', async t => {
  const node = await satellite(t);
  const { source, cwd } = node;
  await writeFile(join(source, 'large'), randomBytes(1500000));
  git(source, ['add', 'large']);
  git(source, ['commit', '-qm', 'large']);
  git(cwd, ['pull', '-q', 'origin', 'main']);
  const job = await node.start('');
  const commit = await save(node, job);
  await recovers(node, job, commit);
  assert.ok(node.tunnel.sent < 100000, `sent ${node.tunnel.sent} bytes`);
});

it('recovers from a full clone, after the host dropped its base', async t => {
  const node = await satellite(t);
  const { source, cwd } = node;
  git(source, ['switch', '-qc', 'other']);
  await writeFile(join(source, 'other'), 'only on a branch');
  git(source, ['add', 'other']);
  git(source, ['commit', '-qm', 'other']);
  git(source, ['switch', '-q', 'main']);
  git(cwd, ['fetch', '-q', 'origin']);
  git(cwd, ['merge', '-q', '--ff-only', 'origin/other']);
  const job = await node.start('');
  const commit = await save(node, job);
  git(source, ['branch', '-qD', 'other']);
  await recovers(node, job, commit);
});

it('recovers from a shallow clone, also when all of it is asked for', async t => {
  const node = await satellite(t);
  const { source, cwd, project, tunnel } = node;
  git(source, ['commit', '--allow-empty', '-qm', 'second']);
  await rm(cwd, { recursive: true });
  git(source, ['clone', '--depth=1', project.source, cwd]);
  const job = await node.start('');
  const commit = await save(node, job);
  // Damage once, so that the primary asks a second time, for all of it.
  tunnel.once = true;
  await recovers(node, job, commit);
  assert.ok(tunnel.calls > 1);
});

for (const mine of [true, false]) {
  it(`advances a series branch on the host only for its own work (own: ${mine})`, async t => {
    const node = await satellite(t);
    const { h, source, cwd, primary } = node;
    const first = await node.start('');
    await h.services.queue.fail(first.id, first.leaseToken, {
      error: 'checks failed',
      retryable: false,
    });
    const branch = `vespiary/${first.id}-r1`;
    git(source, ['switch', '-qc', branch]);
    git(source, ['commit', '--allow-empty', '-qm', 'the round before']);
    git(source, ['switch', '-q', 'main']);
    const before = git(source, ['rev-parse', branch]);
    git(cwd, ['fetch', '-q', 'origin']);
    git(cwd, ['merge', '-q', '--ff-only', `origin/${branch}`]);
    const job = await node.start(branch, mine ? first.id : undefined);
    const commit = await save(node, job);
    const pushed = await pushJob(primary, job.id);
    const expected = mine ? branch : `vespiary/${job.id}`;
    assert.equal(pushed.branch, expected);
    assert.equal(git(source, ['rev-parse', expected]), commit);
    assert.equal(git(source, ['rev-parse', branch]), mine ? commit : before);
  });
}

it('gives up on a transfer that takes too long', async t => {
  const node = await satellite(t);
  const job = await node.start('');
  await save(node, job);
  const now = Date.now.bind(Date);
  t.mock.method(Date, 'now', () => now() + node.tunnel.late);
  node.tunnel.endless = true;
  await assert.rejects(pushJob(node.primary, job.id), /took too long/);
});

it('keeps a pack for as long as somebody asks for it', async t => {
  const node = await satellite(t);
  const { h, cwd, project } = node;
  const job = await node.start('');
  const commit = await save(node, job);
  const options = { cwd, env: gitEnvironmentFrom(process.env) };
  const identity = await repositoryIdentity(project, options);
  assert.ok(identity);
  const real = globalThis.setTimeout;
  let kept = 0;
  /** @param {() => void} task - Timer work
   * @param {number} ms - Delay
   * @returns {NodeJS.Timeout} The timer */
  const timed = (task, ms) => {
    const timer = real(task, ms);
    if (ms === GIT_TIMEOUTS.push * 2) {
      const refresh = timer.refresh.bind(timer);
      timer.refresh = () => {
        kept += 1;
        return refresh();
      };
    }
    return timer;
  };
  t.mock.method(globalThis, 'setTimeout', timed);
  const send = savedPacks(h.ctx);
  const request = {
    project: project.name,
    jobId: job.id,
    commit,
    source: project.source,
    identity,
    branch: `vespiary/${job.id}`,
    whole: false,
  };
  await send({ ...request, offset: 0 });
  await send({ ...request, offset: 1 });
  await send({ ...request, offset: -1 });
  assert.equal(kept, 2);
});

it('recovers on top of old objects of the host that fail the checks', async t => {
  const node = await satellite(t);
  const { source, cwd } = node;
  const job = await node.start('');
  // Old tools wrote a folder's mode with a leading zero.
  const file = join(cwd, 'raw');
  const folder = git(source, ['rev-parse', 'HEAD^{tree}']);
  const entry = Buffer.from('040000 old\0');
  await writeFile(file, Buffer.concat([entry, Buffer.from(folder, 'hex')]));
  const tree = git(source, [
    'hash-object',
    '-w',
    '-t',
    'tree',
    '--literally',
    file,
  ]);
  await rm(file);
  const old = git(source, ['commit-tree', tree, '-p', 'HEAD', '-m', 'old']);
  git(source, ['update-ref', 'refs/heads/main', old]);
  git(cwd, ['fetch', '-q', 'origin']);
  git(cwd, ['reset', '-q', '--hard', 'origin/main']);
  // Without its remote branches the node sends the host's history too.
  git(cwd, ['symbolic-ref', '-d', 'refs/remotes/origin/HEAD']);
  git(cwd, ['update-ref', '-d', 'refs/remotes/origin/main']);
  const commit = await save(node, job);
  await recovers(node, job, commit);
});

it('says why Git refuses an object of the saved commit', async t => {
  const node = await satellite(t);
  const { source, cwd, primary, finish } = node;
  const job = await node.start('');
  const file = join(cwd, 'raw');
  await writeFile(file, 'x');
  const blob = git(cwd, ['hash-object', '-w', file]);
  const entry = Buffer.from('100644 .git\0');
  await writeFile(file, Buffer.concat([entry, Buffer.from(blob, 'hex')]));
  const tree = git(cwd, [
    'hash-object',
    '-w',
    '-t',
    'tree',
    '--literally',
    file,
  ]);
  const bad = git(cwd, ['commit-tree', tree, '-p', 'HEAD', '-m', 'bad tree']);
  git(cwd, ['update-ref', 'HEAD', bad]);
  const { commit, options } = await finish(job);
  await recoveryRef(options, job.id, commit);
  await assert.rejects(pushJob(primary, job.id), /object that Git refuses/);
  assert.equal(git(source, ['branch', '--list', `vespiary/${job.id}`]), '');
});
