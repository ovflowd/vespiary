/** @import { CheckOverview, ShownRun } from '../../check-types.d.ts' */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** @type {Record<string,ShownRun['result']>} */
const LETTERS = { p: 'passed', f: 'failed', x: 'flaky', u: 'unclear' };

/** @param {string} letters - A result each, newest first
 * @param {Partial<ShownRun>} [more] - What all runs share
 * @returns {ShownRun[]} Runs, one every five hours */
const runsOf = (letters, more = {}) =>
  Array.from(letters, (letter, i) => ({
    at: Date.now() - (i * 5 + 2) * HOUR,
    branch: i % 5 === 3 ? 'release/2027-first-quarter' : 'main',
    result: LETTERS[letter],
    durationMs: letter === 'u' ? null : 4 * MINUTE + i * 1000,
    jobId: `j_check_${i}`,
    url: null,
    satellite: false,
    ...more,
  }));

/** @param {string} name - Command of the check
 * @param {Partial<CheckOverview>} [more] - What differs from a healthy one
 * @returns {CheckOverview} Check as the API gives it */
export const check = (name, more = {}) => ({
  id: name,
  kind: 'local',
  name,
  labels: [],
  share: { passed: 24, of: 24 },
  failed: 0,
  flaky: 0,
  usualMs: 4 * MINUTE,
  unclear: 0,
  silent: [],
  stopped: 0,
  runs: runsOf('p'.repeat(24)),
  changes: [],
  tests: [],
  ...more,
});

/** @param {number} count - How many
 * @returns {CheckOverview['changes']} Work that a check stopped */
const stopped = count =>
  [
    'Show the total price in the cart',
    'Update the sign-in page',
    'Let people sort their orders by date and by the name of the shop they bought from',
  ]
    .slice(0, count)
    .map((title, i) => ({
      jobId: `j_work_${i}`,
      title,
      at: Date.now() - (i + 1) * 26 * HOUR,
    }));

export const healthy = check('npm run lint', { usualMs: 38_000 });
export const flaky = check('npm test', {
  labels: ['flaky'],
  share: { passed: 21, of: 24 },
  failed: 1,
  flaky: 2,
  runs: runsOf(`ppxppppfppx${'p'.repeat(13)}`),
  stopped: 3,
  changes: stopped(3),
  tests: [
    {
      id: 'test-cart',
      name: 'cart / shows the total after a discount',
      folder: 'src/cart/__tests__',
      labels: ['flaky'],
      failed: 0,
      flaky: 2,
      longestMs: null,
      flakedAt: Date.now() - 3 * 24 * 60 * MINUTE,
    },
    {
      id: 'test-export',
      name: 'export / writes a file with 100,000 rows',
      folder: 'src/export/__tests__',
      labels: [],
      failed: 1,
      flaky: 0,
      longestMs: 41_000,
    },
  ],
});
export const slow = check('build.yml / Browser tests', {
  kind: 'github',
  labels: ['slow'],
  usualMs: 12 * MINUTE,
  runs: runsOf('p'.repeat(24), {
    jobId: null,
    durationMs: 12 * MINUTE,
    url: 'https://github.com/example/demo/actions/runs/7001',
  }),
});
export const breaks = check('npm run typecheck', {
  labels: ['breaks'],
  share: { passed: 18, of: 24 },
  failed: 6,
  runs: runsOf(`fppfffppfpfp${'p'.repeat(12)}`),
});
export const unclear = check('npm run test:e2e', {
  share: { passed: 9, of: 9 },
  unclear: 2,
  runs: runsOf('pupppuppppp', { satellite: true }),
});
export const silent = check('npm run test:load', {
  share: { passed: 19, of: 19 },
  unclear: 6,
  silent: [{ branch: null, commits: 5 }],
  runs: runsOf(`uuuuuppup${'p'.repeat(15)}`).map((run, i) =>
    i === 2 ? { ...run, jobId: null } : run
  ),
});
export const hangsOnOne = check('npm run test:smoke', {
  share: { passed: 10, of: 10 },
  unclear: 10,
  silent: [{ branch: 'main', commits: 10 }],
  runs: runsOf('up'.repeat(10)).map(run => ({
    ...run,
    branch: run.result === 'unclear' ? 'main' : 'next',
  })),
});
export const oneFailed = check('npm run spelling', {
  share: null,
  usualMs: 9000,
  runs: runsOf('f'),
});
export const few = check('npm run docs', {
  share: null,
  usualMs: 9000,
  runs: runsOf('pfp'),
});
export const onlyStopped = check('npm run licenses', {
  share: null,
  usualMs: null,
  runs: [],
  stopped: 1,
  changes: stopped(1),
});
export const longName = check(
  `docker compose --file deploy/compose/test.yaml run --rm tests npm run test:integration -- --reporter=junit --shard=1/4 ${'--exclude=very/long/path/without/a/break/'.repeat(4)}`,
  { labels: ['flaky', 'breaks'], share: { passed: 15, of: 24 }, flaky: 3 }
);
