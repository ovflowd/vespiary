import assert from 'node:assert/strict';
import { it } from 'node:test';

import { newId } from '#core/ids.mjs';
import { createTestServices } from '#test/services.mjs';

import { buildGrant } from '../grant.mjs';
import { jobChecksFor } from '../job-checks.mjs';

/** @import {Job} from '#services/types.d.ts' */
/** @typedef {{queue?:Record<string,unknown>,overrides?:Record<string,unknown>,project?:Record<string,unknown>,job?:Partial<Job>,below?:Record<string,unknown>,belowMetadata?:Record<string,unknown>,round?:string,pull?:string,recorded?:boolean}} Setup */

const checks = [['npm', 'test']];
const jobChecks = [['npm', 'run', 'test:changed']];
const queue = { enabled: true, checks, jobChecks };
const pulls = { gitPolicy: { delivery: 'pull-request' } };

/** What the grant of a job says about its checks.
 * @param {Setup} setup - Settings of the project, the job, and the job whose branch it continues
 * @returns {Promise<string[][]|undefined>} The shorter list, if it may run that */
async function granted({
  queue: own = queue,
  overrides,
  project: fields,
  job,
  below,
  belowMetadata = {},
  round = '',
  pull,
  recorded,
}) {
  await using t = await createTestServices();
  const project = await t.services.projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://git.example.com/acme/web.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: own, ...overrides },
    ...fields,
  });
  let baseRef = job?.baseRef ?? null;
  if (below) {
    const { id } = await t.services.queue.enqueue(
      {
        project: project.id,
        title: 'work',
        prompt: 'edit',
        ...below,
        branch: null,
      },
      { by: 'test' }
    );
    await t.store.run('UPDATE jobs SET branch=?,metadata = ? WHERE id = ?', [
      typeof below.branch === 'string' ? below.branch : null,
      JSON.stringify(belowMetadata),
      id,
    ]);
    baseRef = `vespiary/${id}${round}`;
  }
  if (pull) {
    // What delivery leaves behind once the job itself was deleted.
    await t.services.kv.set('git-pulls', newId('j'), {
      project: project.id,
      branch: pull === 'base' ? baseRef : pull,
      number: 1,
    });
  }
  const work = /** @type {Job} */ ({
    id: 'j_1',
    mode: 'rw',
    branch: null,
    metadata: {},
    ...job,
    baseRef,
  });
  if (recorded) {
    const saved = await t.services.queue.enqueue(
      { project: project.id, title: 'work', prompt: 'edit', baseRef },
      { by: 'test' }
    );
    work.id = saved.id;
    work.state = saved.state;
  }
  const grant = await buildGrant(
    {
      services: t.services,
      host: { fetch, now: Date.now },
      log: { warn() {} },
    },
    {
      jobId: work.id,
      projectId: project.id,
      purpose: 'job',
      mode: work.mode,
      baseRef: work.baseRef,
      job: work,
    }
  );
  return grant.jobChecks;
}

for (const [name, setup] of /** @type {[string,Setup][]} */ ([
  ['is for the default branch', {}],
  ['names the target', { job: { baseRef: 'refs/remotes/origin/main' } }],
  [
    'is for another branch of the queue',
    {
      queue: { ...queue, baseBranches: ['main', 'next'] },
      job: { baseRef: 'next' },
    },
  ],
  ['has a branch of Vespiary', { job: { branch: 'vespiary/j_9-r1' } }],
  ['has a fallback branch', { job: { branch: 'vespiary-j_9' } }],
  [
    'has a branch without a pull request',
    { job: { branch: 'vespiary/work' }, pull: 'vespiary/other' },
  ],
  ['continues such work', { below: { baseRef: 'main' } }],
  [
    'continues a later round of such work',
    { below: { baseRef: 'main' }, round: '-r1' },
  ],
  [
    'is delivered to the queue',
    { overrides: { gitPolicy: { delivery: 'merge-queue' } } },
  ],
])) {
  it(`lets a job run the shorter list when it ${name}`, async () => {
    const list = await granted(setup);
    assert.deepEqual(list, jobChecks);
  });
}

for (const [name, setup] of /** @type {[string,Setup][]} */ ([
  ['no shorter list is set', { queue: { enabled: true, checks } }],
  ['the shorter list is empty', { queue: { ...queue, jobChecks: [] } }],
  ['the queue is off', { queue: { ...queue, enabled: false } }],
  ['the queue has no checks', { queue: { enabled: true, jobChecks } }],
  ['branches stay local', { project: { pushBranches: false } }],
  ['work opens a pull request', { overrides: pulls }],
  [
    'rules may open a pull request',
    { overrides: { gitPolicy: { delivery: 'rules' } } },
  ],
  ['the target is not known', { project: { defaultBranch: null } }],
  ['the target has no queue', { job: { baseRef: 'next' } }],
  [
    'only the metadata of the job names a target with a queue',
    { job: { baseRef: 'next', metadata: { targetBranch: 'main' } } },
  ],
  ['the job starts from a commit', { job: { baseRef: 'a'.repeat(40) } }],
  ['the job pushes to a branch of a person', { job: { branch: 'topic' } }],
  ['the work below is gone', { job: { baseRef: `vespiary/${newId('j')}` } }],
  [
    'the work below is for a branch without a queue',
    { below: { baseRef: 'next' } },
  ],
  [
    'the work below is on a branch of a person',
    { below: { baseRef: 'main', branch: 'topic' } },
  ],
  [
    'the work below has a pull request',
    {
      below: { baseRef: 'main' },
      belowMetadata: { pullRequest: { number: 1, state: 'open' } },
    },
  ],
  [
    'its branch has a pull request',
    { job: { branch: 'vespiary/work' }, pull: 'vespiary/work' },
  ],
  [
    'the branch it continues has a pull request',
    {
      job: { metadata: { fixBranch: 'vespiary/work' } },
      pull: 'vespiary/work',
    },
  ],
  [
    'a later round of the work below has a pull request',
    { below: { baseRef: 'main' }, round: '-r1', pull: 'base' },
  ],
  [
    'the project is a folder',
    { project: { sourceKind: 'path', source: '/srv/web' } },
  ],
])) {
  it(`leaves a job the checks of the queue when ${name}`, async () => {
    const list = await granted(setup);
    assert.equal(list, undefined);
  });
}

it('leaves jobs whose bases name each other the checks of the queue', async () => {
  await using t = await createTestServices();
  const project = await t.services.projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://git.example.com/acme/web.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: queue },
  });
  const [one, two] = [newId('j'), newId('j')];
  let reads = 0;
  const jobs = {
    hasPull: async () => false,
    /** Ends a search that goes round, so it fails here instead of hanging.
     * @param {string} id - One of the two
     * @returns {Promise<{ branch: null; baseRef: string; metadata: {}; }>}
     */
    get: async id => ({
      branch: null,
      baseRef: ++reads > 9 ? 'main' : `vespiary/${id === one ? two : one}`,
      metadata: {},
    }),
  };
  const work = await jobs.get(one);
  const list = await jobChecksFor({ ...t.services, jobs }, project, work);
  assert.equal(list, undefined);
});

for (const [ref, served, shorter] of /** @type {const} */ ([
  ['origin/next', 'next', false],
  ['origin/next', 'origin/next', false],
  ['refs/remotes/origin/next', 'next', true],
  ['refs/heads/origin/next', 'next', false],
  ['refs/heads/origin/next', 'origin/next', true],
  ['next', 'refs/heads/next', true],
  ['next', 'refs/remotes/origin/next', true],
])) {
  it(`selects job checks only for a known served branch (${ref}, ${served})`, async () => {
    const list = await granted({
      queue: { ...queue, baseBranches: [served] },
      job: { baseRef: ref },
      recorded: true,
    });
    assert.deepEqual(list, shorter ? jobChecks : undefined);
  });
}

for (const [originalBase, fixBase, served, shorter] of /** @type {const} */ ([
  ['main', 'next', 'next', false],
  ['main', 'next', 'refs/heads/next', false],
  ['main', 'next', 'refs/remotes/origin/next', false],
  ['next', 'next', 'refs/heads/next', true],
])) {
  it(`requires recorded fix lineage for job checks (${originalBase}, ${fixBase}, ${served})`, async () => {
    await using t = await createTestServices();
    const { projects, queue: jobsQueue, jobs } = t.services;
    const project = await projects.create({
      name: 'web',
      sourceKind: 'git',
      source: 'https://git.example.com/acme/web.git',
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: {
        mergeQueue: { ...queue, baseBranches: [served] },
        gitPolicy: { delivery: 'branch' },
      },
    });
    const input = { project: project.id, title: 'work', prompt: 'edit' };
    const by = { by: 'test' };
    const head = 'a'.repeat(40);
    const original = await jobsQueue.enqueue(
      { ...input, baseRef: originalBase },
      by
    );
    const lease = await jobsQueue.lease({ nodeId: 'node' });
    assert.ok(lease?.leaseToken);
    assert.equal(lease.id, original.id);
    await jobsQueue.complete(original.id, lease.leaseToken, {
      metadata: { commit: head, checkedOutBase: originalBase },
    });
    const fix = await jobsQueue.enqueue(
      { ...input, parentId: original.id, baseRef: fixBase },
      by
    );
    assert.equal(fix.metadata.fixOf, original.id);
    assert.equal(fix.baseRef, fixBase);
    const grant = await buildGrant(
      {
        services: t.services,
        host: { fetch, now: Date.now },
        log: { warn() {} },
      },
      {
        jobId: fix.id,
        projectId: project.id,
        purpose: 'job',
        mode: fix.mode,
        baseRef: fix.baseRef,
        job: fix,
      }
    );
    assert.deepEqual(grant.jobChecks, shorter ? jobChecks : undefined);
    const fixLease = await jobsQueue.lease({ nodeId: 'node' });
    assert.ok(fixLease?.leaseToken);
    assert.equal(fixLease.id, fix.id);
    await jobsQueue.complete(fix.id, fixLease.leaseToken, {
      metadata: { commit: 'b'.repeat(40), checkedOutBase: fixBase },
    });
    const bases = await jobs.workBases(project, [fix.id]);
    assert.equal(bases.get(fix.id), shorter ? fixBase : undefined);
  });
}
