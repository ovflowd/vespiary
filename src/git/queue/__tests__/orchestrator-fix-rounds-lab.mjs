import assert from 'node:assert/strict';

import { finding, paths, report } from '#test/review.mjs';

import { digest } from '../policy.mjs';
import { tick } from '../processor.mjs';
import { offer, orchestrated, put } from './orchestrator-approval-lab.mjs';

/** @import { Job } from '#services/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

/** @param {Lab} repo - Fixture whose reviews the loop asks for
 * @param {'strict'|'converge'} [convergence] - How its reviewers report
 * @param {{provider:string}} [reviewer] - Who reviews first
 * @returns {Promise<void>} Once stored */
export const autopilot = async (
  repo,
  convergence = 'strict',
  reviewer = undefined
) => {
  const { t, p } = repo;
  const { providerOverrides } = p;
  repo.p = await t.services.projects.update(p.id, {
    providerOverrides: {
      ...providerOverrides,
      review: { enabled: true, convergence, ...(reviewer && { reviewer }) },
    },
  });
};

/** @param {TestServices} t - Services
 * @returns {Promise<Lab>} A queue the orchestrator may approve, with a loop */
export const loop = async t => {
  const repo = await orchestrated(t);
  await autopilot(repo);
  return repo;
};

/** @param {string} head - Reviewed commit
 * @param {string} [blocker] - File the reviewer wants changed
 * @returns {string} The report */
const verdict = (head, blocker) =>
  blocker
    ? `1. ${blocker}:1 — crash\nRelease blocker: yes\nReproduction: open it\nSuggested fix: check it\nVERDICT: CHANGES REQUESTED ${head}`
    : `VERDICT: APPROVED ${head}`;

/** @param {Lab} repo - Fixture
 * @returns {Promise<Job & {leaseToken:string}>} The only queued job */
const next = async repo => {
  await repo.t.services.reviews.tick();
  const job = await repo.queue.lease({ nodeId: 'node' });
  assert.ok(job, 'the loop queued nothing');
  return job;
};

/** @param {string} head - Reviewed commit
 * @param {string} [blocker] - File the reviewer wants changed
 * @returns {string} The report of a reviewer in convergence mode */
const listed = (head, blocker) => {
  const location = { file: blocker ?? '', symbol: 'save', component: 'editor' };
  const found = blocker
    ? [finding({ location: { ...location, line: 1 } })]
    : [];
  return report(head, found, blocker ? [...paths, blocker] : paths);
};

/** @param {Lab} repo - Fixture
 * @param {string} head - Commit under review
 * @param {{blocker?:string,ruling?:string}} [said] - A file the reviewer wants
 * changed, or what it says about a dispute
 * @returns {Promise<Job>} The loop's review, answered */
const answer = async (repo, head, { blocker, ruling } = {}) => {
  const job = await next(repo);
  assert.equal(job.kind, 'review');
  const { providerOverrides } = await repo.t.services.projects.get(repo.p.id);
  const { convergence } = /** @type {{convergence:string}} */ (
    providerOverrides.review
  );
  const converge = convergence === 'converge';
  const said = converge ? listed(head, blocker) : verdict(head, blocker);
  return repo.queue.complete(job.id, job.leaseToken, {
    resultSummary: ruling ? `${ruling}\n${said}` : said,
    metadata: {
      baseCommit: head,
      mergeSource: digest(repo.source),
      ...(converge && {
        reviewFiles: blocker ? [...paths, blocker] : paths,
      }),
    },
  });
};

/** @param {Lab} repo - Fixture
 * @param {string} id - First job of the work
 * @param {string} said - What it reports about the blocker
 * @returns {Promise<{id:string,head:string}>} The loop's fix, pushed */
const fix = async (repo, id, said) => {
  const job = await next(repo);
  assert.equal(job.mode, 'rw');
  const round = Number(job.metadata.reviewRound);
  const name = job.branch ?? `vespiary/${id}-r${round}`;
  await repo.work('fetch', '-q', 'origin');
  // A fix starts at the target's name and continues the branch it fixes.
  const source = `origin/${job.metadata.fixBranch}`;
  await repo.work('switch', '-qfC', `fix-${job.id}`, source);
  const before = await repo.work('rev-parse', 'HEAD');
  await put(repo, { [`fix-${job.id}`]: `${round}\n` });
  await repo.commit(`fix-${job.id}`, {});
  const head = await repo.work('rev-parse', 'HEAD');
  await repo.work('push', '-qf', 'origin', `HEAD:refs/heads/${name}`);
  if (!job.branch) {
    await repo.queue.markRunning(job.id, job.leaseToken, { branch: name });
  }
  await repo.queue.complete(job.id, job.leaseToken, {
    resultSummary: `B1 ${said}\nChecks: passed`,
    metadata: {
      mergeSource: digest(repo.source),
      committed: true,
      commit: head,
      baseCommit: before,
      pushed: true,
      mergeBranch: name,
    },
  });
  return { id: job.id, head };
};

/** @typedef {{id:string,head:string,first:{id:string,head:string},reviews:string[]}} Looped
 * The approved fix, the job it continues and the loop's reviews in order */

/** Ask for a review before the loop does, which then adopts it.
 * @param {Lab} repo - Fixture
 * @param {string} id - Work to review
 * @param {string} by - Who asks
 * @returns {Promise<unknown>} Once queued */
const ask = (repo, id, by) =>
  repo.queue.enqueue(
    {
      project: repo.p.id,
      title: 'first look',
      prompt: 'Report a blocker in part-1.mjs.',
      kind: 'review',
      parentId: id,
      mode: 'ro',
    },
    { by }
  );

/** @typedef {object} Story
 * @property {number} [rounds] - Fix rounds, none for work approved at once
 * @property {string} [by] - Who queued the work
 * @property {boolean} [dispute] - Whether the fix disputes the blocker
 * @property {Record<string,string>} [files] - What the first job changes
 * @property {string} [askedFirst] - Who asks for the first review
 * @property {string} [said] - What the fix reports about the blocker */

/** Work that its review loop sends back and then approves.
 * @param {Lab} repo - Fixture
 * @param {Story} [work] - How it goes
 * @returns {Promise<Looped>} The work, approved and offered to the queue */
export const looped = async (repo, work = {}) => {
  const { rounds = 1, by, dispute, files, askedFirst, said } = work;
  const first = await offer(repo, { by, files, review: false });
  if (askedFirst) {
    await ask(repo, first.id, askedFirst);
  }
  let last = first;
  const reviews = [];
  for (let n = 1; n <= rounds; n++) {
    const review = await answer(repo, last.head, { blocker: `part-${n}.mjs` });
    reviews.push(review.id);
    const usual = dispute
      ? 'disputed: save already validates the title'
      : 'fixed: rejects an empty title';
    last = await fix(repo, first.id, said ?? usual);
  }
  const ruling = dispute ? 'B1 dismissed: save validates the title' : undefined;
  const review = await answer(repo, last.head, { ruling });
  reviews.push(review.id);
  await repo.t.services.reviews.tick();
  await tick(repo.ctx);
  return { ...last, first, reviews };
};
