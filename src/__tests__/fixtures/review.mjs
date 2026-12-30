import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { fingerprint } from '#src/review/contract.mjs';
import { git } from '#test/executor.mjs';
import { createProject } from '#test/services.mjs';

/** @import { Job } from '#services/models.d.ts' */
/** @import {Finding} from '#src/review/contract.mjs' */
const head = 'a'.repeat(40);
const next = 'b'.repeat(40);
const by = { by: 'tester' };
const defect =
  '1. src/job.mjs:90 — crash\nRelease blocker: yes\nReproduction: open a job\nSuggested fix: check the value';
const note =
  '2. src/job.mjs:12 — naming\nRelease blocker: no\nReproduction: read line 12\nSuggested fix: rename';
const approved = `VERDICT: APPROVED ${head}`;
const changes = `${defect}\n${note}\nVERDICT: CHANGES REQUESTED ${head}`;
/** @import {TestServices} from '#test/types.d.ts' */
/** @param {TestServices} t - Test store
 * @param {Record<string,unknown>} [review] - Project options
 * @param {string} [branch] - Work branch
 * @param {{checkout?:{commit:string,baseCommit?:string,committed?:boolean,pushed?:boolean,mergeBranch?:string},title?:string}} [options] - Root checkout and original work title
 * @returns {Promise<Job>}
 */
async function setup(t, review = {}, branch = 'topic', options = {}) {
  const { nodes, queue, projects } = t.services;
  const known = await nodes.list();
  // A test that needs another platform registers its runner first.
  if (!known.some(node => node.id === 'node')) {
    await nodes.register({
      id: 'node',
      name: 'Review runner',
      role: 'standalone',
      version: '1',
      platform: 'linux',
    });
  }
  const project = await createProject(t.services);
  // Off, the loop asks at every limit, which most tests use to stop it. Tests
  // of the default pass `autoExtend: true`.
  await projects.update(project.id, {
    providerOverrides: {
      review: { convergence: 'strict', autoExtend: false, ...review },
    },
  });
  const job = await queue.enqueue(
    {
      project: project.id,
      title: options.title ?? 'work',
      prompt: 'edit',
      branch,
    },
    by
  );
  await finish(t, 'done', options.checkout ?? { commit: head });
  return job;
}
/** @param {TestServices} t - Test store
 * @param {string} text - Full verdict
 * @param {Record<string,unknown>} [metadata] - Checkout evidence
 * @param {string} [nodeId] - Node holding the checkout
 * @returns {Promise<Job>}
 */
async function finish(
  t,
  text,
  metadata = { baseCommit: head },
  nodeId = 'node'
) {
  const { queue } = t.services;
  const job = await queue.lease({ nodeId });
  assert.ok(job);
  if (job.mode === 'rw' && !job.branch) {
    await queue.markRunning(job.id, job.leaseToken, {
      branch: `vespiary/${job.id}`,
    });
  }
  return queue.complete(job.id, job.leaseToken, {
    resultSummary: text.slice(0, 20),
    resultText: text,
    metadata:
      job.kind === 'review'
        ? { reviewFiles: ['src/feature.mjs'], ...metadata }
        : metadata,
  });
}

export { setup, finish, by, head, next, approved, defect, note, changes };

/** Create a remote that advertises a real source commit.
 * @param {TestServices} t - Test store
 * @returns {Promise<{repo:string,source:string,commit:string}>} Published topic branch */
export async function publishedReviewSource(t) {
  const repo = join(t.paths.home, 'published.git');
  await mkdir(repo);
  git(repo, ['init', '--quiet', '-b', 'main']);
  git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'Published work']);
  git(repo, ['switch', '-qc', 'topic']);
  git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'Reviewed change']);
  git(repo, ['switch', '-q', 'main']);
  return {
    repo,
    source: pathToFileURL(repo).href,
    commit: git(repo, ['rev-parse', 'topic']),
  };
}

/** @param {TestServices} t - Test store
 * @param {number} delay - Backoff in milliseconds
 * @param {string[]} [labels] - Runner labels */
export async function awaitRetry(t, delay, labels = []) {
  const { reviews, queue } = t.services;
  t.clock.advance(delay - 1);
  await reviews.tick();
  const early = await queue.lease({ nodeId: 'node', labels });
  assert.equal(early, null);
  t.clock.advance(1);
  await reviews.tick();
}

/**
 * @param {Partial<Finding>} [values] - Fixture overrides
 * @returns {Finding}
 */
export function finding(values = {}) {
  /** @type {Finding} */
  const item = {
    id: '',
    class: 'data-loss',
    origin: 'pre-existing-in-branch',
    blocking: true,
    severity: 'high',
    reachable: 'ordinary single-user flow',
    reproduction: 'tests/save.test.mjs',
    suggestion: 'Persist the value before closing.',
    location: {
      file: 'src/feature.mjs',
      symbol: 'save',
      component: 'editor',
      line: 12,
    },
    ...values,
  };
  item.id = fingerprint(item);
  return item;
}

export const paths = ['src/feature.mjs'];
export const inspected = {
  sha: head,
  files: paths,
  checks: [{ command: 'git diff --check', result: 'exit 0' }],
};

/** @param {string} tag - Fence tag
 * @param {unknown} data - Contract payload
 * @returns {string}
 */
export const block = (tag, data) =>
  `Completed inspection.\n\n\`\`\`${tag}\n${JSON.stringify(data)}\n\`\`\``;

/** @param {string} commit - Exact head
 * @param {Finding[]} findings - Reported issues
 * @param {string[]|number[]} [files] - Inspected paths or indices
 * @returns {string}
 */
export const report = (commit, findings, files = paths) =>
  block('vespiary-review', {
    version: 1,
    inspected: { ...inspected, sha: commit, files },
    head: commit,
    status: 'complete',
    findings,
  });
