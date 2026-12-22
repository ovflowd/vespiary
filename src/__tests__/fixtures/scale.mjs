import { REF_ALPHABET } from '#core/constants.mjs';

/** @import { Store } from '#store/types.d.ts' */

/**
 * @typedef {object} ScaleOptions
 * @property {string} projectId - The project every job belongs to
 * @property {number} [now] - When the newest row was created
 * @property {number} [series] - Reviewed branches, each a job with reviews
 * @property {number} [reviews] - Reviews per branch
 * @property {number} [queued] - How many of the newest branches still wait
 * @property {number} [pending] - Pending approvals
 * @property {number} [decided] - Decided approvals
 */

const SYLLABLES =
  'ba ce di fo gu ha je ki lo mu na pe ri so tu va we xi yo za'.split(' ');

/** Made-up words, so the text compresses about as well as English does. */
const WORDS = Array.from({ length: 4_000 }, (_, i) =>
  [i % 20, Math.floor(i / 20) % 20, Math.floor(i / 400) % 20]
    .slice(0, 1 + (i % 3))
    .map(index => SYLLABLES[index])
    .join('')
);

/**
 * Prose of a length, different for every seed.
 *
 * @param {number} length - Characters
 * @param {number} seed - Picks the words
 * @returns {string} The text
 */
const prose = (length, seed) => {
  let state = (seed * 2_654_435_761 + 1) % 4_294_967_296;
  let text = '';

  while (text.length < length) {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    text += `${WORDS[Math.floor(state / 65_536) % WORDS.length]} `;
  }

  return text.slice(0, length);
};

/**
 * A 40-character commit id.
 *
 * @param {number} seed - Makes it unique
 * @returns {string} The id
 */
const commit = seed => seed.toString(16).padStart(40, 'a');

/**
 * An id that sorts in creation order, like the real ones.
 *
 * @param {string} prefix - Such as `j`
 * @param {number} index - Its place
 * @returns {string} The id
 */
const idAt = (prefix, index) =>
  `${prefix}_01${String(index).padStart(20, '0')}`;

/**
 * A unique approval ref.
 *
 * @param {number} index - Its place
 * @returns {string} Six characters of the ref alphabet
 */
const refAt = index =>
  Array.from({ length: 6 }, (_, place) =>
    REF_ALPHABET.at(
      Math.floor(index / REF_ALPHABET.length ** place) % REF_ALPHABET.length
    )
  ).join('');

/**
 * One round of a review series as the autopilot stores it.
 *
 * @param {number} seed - Varies the text
 * @param {number} round - Its number
 * @param {string} reviewId - The review job
 * @returns {Record<string, unknown>} The round
 */
const roundOf = (seed, round, reviewId) => ({
  round,
  reviewId,
  head: commit(seed + round),
  reviewedSha: commit(seed + round),
  verdict: 'changes requested',
  blockers: [prose(420, seed + round)],
  minors: [prose(260, seed + round + 1), prose(260, seed + round + 2)],
});

/**
 * Inserts one row.
 *
 * @param {Store} store - The store
 * @param {string} table - The table
 * @param {Record<string, any>} row - Its columns
 * @returns {Promise<void>}
 */
const insert = async (store, table, row) => {
  const names = Object.keys(row);

  await store.run(
    `INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`,
    Object.values(row)
  );
};

/**
 * Columns every seeded job shares.
 *
 * @param {ScaleOptions & { now: number }} options - The project and clock
 * @param {number} index - The job's place
 * @returns {Record<string, any>} The columns
 */
const jobRow = ({ projectId, now }, index) => ({
  id: idAt('j', index),
  project_id: projectId,
  prompt: prose(4_000, index),
  provider: 'claude',
  model: 'opus',
  rank: index,
  max_attempts: 2,
  attempts: 1,
  created_by: 'orchestrator',
  created_at: now - 1_000_000 + index,
  updated_at: now - 1_000_000 + index,
  started_at: now - 1_000_000 + index,
  finished_at: now - 500_000 + index,
  result_summary: prose(700, index),
});

/**
 * Seeds one branch: its job, whose row carries the review series, and the
 * reviews of it.
 *
 * @param {Store} store - The store
 * @param {Required<ScaleOptions>} options - The sizes
 * @param {number} branch - Which branch
 * @returns {Promise<void>}
 */
const seedSeries = async (store, options, branch) => {
  const first = branch * (options.reviews + 1);
  const waiting = branch >= options.series - options.queued;
  const root = idAt('j', first);
  const reviewIds = Array.from({ length: options.reviews }, (_, i) =>
    idAt('j', first + i + 1)
  );
  const sha = commit(first);

  await insert(store, 'jobs', {
    ...jobRow(options, first),
    title: `Keep the rank of branch ${branch} on retry`,
    kind: 'agent',
    mode: 'rw',
    branch: `vespiary/${root}`,
    state: waiting ? 'queued' : 'succeeded',
    ...(waiting
      ? { started_at: null, finished_at: null, result_summary: null }
      : {
          review_status: 'approved',
          review_data: JSON.stringify({
            policy: 'converge',
            round: options.reviews,
            limit: 5,
            workId: root,
            approvedSha: sha,
            history: reviewIds.map((id, i) => roundOf(first, i + 1, id)),
          }),
        }),
    metadata: JSON.stringify(
      waiting
        ? {}
        : {
            commit: sha,
            commits: 1,
            pushed: true,
            diffStat: prose(300, first),
            subjectBody: prose(500, first),
          }
    ),
  });

  if (waiting) {
    return;
  }

  for (const [i, id] of reviewIds.entries()) {
    await insert(store, 'jobs', {
      ...jobRow(options, first + i + 1),
      title: `Review round ${i + 1}: Keep the rank of branch ${branch}`,
      kind: 'review',
      mode: 'ro',
      parent_id: root,
      review_root: root,
      state: 'succeeded',
      metadata: JSON.stringify({
        reviewCommit: sha,
        verdict: 'changes requested',
        reviewRound: i + 1,
        blockers: [prose(420, first + i)],
        minors: [prose(260, first + i), prose(260, first + i + 1)],
        reviewFiles: Array.from(
          { length: 12 },
          (_, n) => `src/a/file-${n}.mjs`
        ),
      }),
    });
    await insert(store, 'job_relations', {
      job_id: id,
      related_id: root,
      relation: 'reviewOf',
      created_by: 'vespiary',
      reason: 'Seeded',
      created_at: options.now,
    });
  }
};

/**
 * Seeds one approval of a review series, with its report and history.
 *
 * @param {Store} store - The store
 * @param {Required<ScaleOptions>} options - The sizes
 * @param {number} index - Its place; the pending ones come last
 * @returns {Promise<void>}
 */
const seedApproval = async (store, options, index) => {
  const pending = index >= options.decided;
  const branch = index % (options.series - options.queued);
  const jobId = idAt('j', branch * (options.reviews + 1));

  await insert(store, 'approvals', {
    id: idAt('ap', index),
    ref: refAt(index),
    kind: 'approval',
    summary: `Review of branch ${branch} needs a decision.\n\n${prose(400, index)}`,
    detail: JSON.stringify({
      head: commit(index),
      choices: ['another', 'three', 'sweep', 'land'],
      ...(!pending && { choice: 'land' }),
      report: prose(12_000, index),
      minors: [prose(1_200, index), prose(1_200, index + 1)],
      rounds: Array.from({ length: 5 }, (_, i) => ({
        jobId,
        head: commit(index + i),
        result: 'changes requested',
        blockers: 1,
        minors: 2,
      })),
    }),
    requested_by: 'vespiary',
    job_id: jobId,
    state: pending ? 'pending' : 'approved',
    created_at: options.now - 1_000_000 + index,
    expires_at: options.now + 86_400_000 + index,
    ...(!pending && {
      decided_by: 'owner',
      decided_via: 'web',
      decided_at: options.now - 900_000 + index,
    }),
  });
};

/**
 * Fills a store with a history of an owner's size, by default about 2,000
 * jobs on 600 branches, writing rows directly: the services would take
 * minutes to run that many reviews.
 *
 * @param {Store} store - The migrated store
 * @param {ScaleOptions} options - The project and sizes
 * @returns {Promise<void>}
 */
export const seedScale = async (store, options) => {
  const sizes = {
    now: Date.now(),
    series: 600,
    reviews: 3,
    queued: 100,
    pending: 60,
    decided: 400,
    ...options,
  };

  await store.tx(async () => {
    for (let branch = 0; branch < sizes.series; branch++) {
      await seedSeries(store, sizes, branch);
    }

    for (let i = 0; i < sizes.decided + sizes.pending; i++) {
      await seedApproval(store, sizes, i);
    }
  });
};
