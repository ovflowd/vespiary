import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, glob, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';
import { promisify } from 'node:util';

import { minimalEnv } from '#core/process.mjs';
import { gitEnv } from '#executor/git.mjs';
import { jobEnvironment } from '#executor/job-environment.mjs';
import { reviewSandbox } from '#test/bubblewrap.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';
import { addOwner } from '#test/services.mjs';

import { control } from '../queue/control.mjs';
import { discover } from '../queue/enrollment.mjs';
import { processProject } from '../queue/processor.mjs';

const ROOT = new URL('../../', import.meta.url).pathname;
const AGENT = join(ROOT, '__tests__/fixtures/real-commits-agent.mjs');

/** What makes an environment in which Git shows the real commits. */
const SAFE =
  /\b(?:REAL_COMMITS_ENV|minimalEnv|gitEnv|gitEnvironmentFrom|isolatedEnv)\b/;

/** They add to an environment they are given, or only use it. */
const GIVEN = [
  'executor/git-jail/remote.mjs',
  'executor/git-jail/settings.mjs',
  'executor/git-jail/user.mjs',
  'executor/review-home.mjs',
  'git/range-diff.mjs',
];

it('lets no environment show replaced commits', () => {
  const replaced = { GIT_NO_REPLACE_OBJECTS: '', GIT_GRAFT_FILE: 'left' };
  for (const make of [minimalEnv, gitEnv, jobEnvironment]) {
    const env = make(replaced);
    assert.equal(env.GIT_NO_REPLACE_OBJECTS, '1', make.name);
    assert.equal(env.GIT_GRAFT_FILE, '/dev/null/none', make.name);
  }
});

it('starts Git only with an environment that shows the real commits', async () => {
  const starts =
    /(?:runCommand|execFile\w*|spawn\w*|createCommandRunner)\(\s*'git'|host\.git \?\?|GIT_CONFIG_NOSYSTEM/;
  const unsafe = [];
  for await (const file of glob('**/*.mjs', { cwd: ROOT })) {
    const text = await readFile(join(ROOT, file), 'utf8');
    if (!file.includes('__tests__') && starts.test(text) && !SAFE.test(text)) {
      unsafe.push(file);
    }
  }
  assert.deepEqual(unsafe.toSorted(), GIVEN);
});

it(
  'reviews all of a change whose job replaced the target in the clone, and starts no Git that would not',
  { skip: process.platform === 'win32' },
  async t => {
    const works = await reviewSandbox(t);
    if (!works) {
      return;
    }
    await using cleanup = new AsyncDisposableStack();
    const h = await createExecutorHarness();
    cleanup.defer(() => h.cleanup());
    const { services, ctx, paths } = h;
    const host = await createSourceRepo();
    h.track(host);
    for (const name of ['app.js', 'notes.txt']) {
      await writeFile(join(host, name), 'old\n');
      git(host, ['add', name]);
      git(host, ['commit', '-qm', name]);
    }
    const target = git(host, ['rev-parse', 'main']);

    // Every Git of this process and its children says so when it would show
    // replaced commits.
    const bin = join(paths.home, 'git-bin');
    const log = join(paths.home, 'unsafe-git');
    const { stdout } = await promisify(execFile)(
      'sh',
      ['-c', 'command -v git'],
      {
        encoding: 'utf8',
      }
    );
    const real = stdout.trim();
    await mkdir(bin);
    await writeFile(
      join(bin, 'git'),
      `#!/bin/sh\n[ "$GIT_NO_REPLACE_OBJECTS" = 1 ] || echo "$*" >> '${log}'\nexec '${real}' "$@"\n`
    );
    await chmod(join(bin, 'git'), 0o755);
    const { PATH } = process.env;
    cleanup.defer(() => {
      process.env.PATH = PATH;
    });
    process.env.PATH = `${bin}:${PATH}`;

    await services.settings.update('swarm', {
      provider: 'claude',
      memory: { pressureAvg10: 100 },
    });
    await services.settings.update('providers', {
      claude: { command: AGENT },
    });
    const project = await services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${host}`,
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: {
        review: { enabled: true },
        mergeQueue: {
          enabled: true,
          requireSignature: false,
          approvalMode: 'standing',
          queueReviewedWork: true,
        },
      },
    });
    // The source is a folder, which has no host to ask for required checks.
    ctx.requiredChecks = async () => async () => true;
    await addOwner(h, 'operator');
    await control(
      ctx,
      { action: 'grant', id: project.id },
      'person:operator',
      true
    );
    const executor = h.executor();
    cleanup.defer(() => executor.stop());
    await executor.start();
    const work = await services.queue.enqueue(
      { project: 'demo', title: 'Change', prompt: 'Change', maxAttempts: 1 },
      { by: 'person:ann' }
    );
    const done = await waitForState(services, work.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', JSON.stringify(done));

    let review;
    for (let i = 0; i < 600 && !review; i++) {
      await services.reviews.tick();
      await discover(ctx);
      await processProject(ctx, project);
      const { autopilot } = await services.jobs.get(work.id);
      review = autopilot?.history?.[0];
      await new Promise(resolve => {
        setTimeout(resolve, 50);
      });
    }
    assert.equal(
      review?.verdict,
      'CHANGES REQUESTED',
      review?.reviewFailure ?? ''
    );
    assert.equal(git(host, ['rev-parse', 'main']), target);
    const unsafe = await readFile(log, 'utf8').catch(error => {
      if (error.code === 'ENOENT') {
        return '';
      }
      throw error;
    });
    assert.equal(unsafe, '');
  }
);
