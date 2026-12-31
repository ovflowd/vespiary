/** Who the merge queue's own jobs are created by, as the API reports it. */
const QUEUE = 'merge-queue';

/**
 * Titles the merge queue stores for its own jobs, what people read, and whether
 * an agent does the work instead of Git and the project's commands. A fix of
 * a failed integration is not among them: it is queued in the name of whoever
 * asked for it and keeps its title.
 */
const NAMES = /** @type {[RegExp, string, boolean][]} */ ([
  [/^Integrate j_\w+$/, 'Integration', false],
  [/^Check ([a-f0-9]{40,64})$/, 'Checks', false],
  // Proposed checks run where the project's default branch is.
  [/^Check the default branch$/, 'Checks', false],
  [/^Regenerate j_\w+$/, 'Generated files', false],
  [/^Repair checks of j_\w+$/, 'Repair of the checks', true],
  [/^Review check repair of j_\w+$/, 'Review of the repair', true],
  [/^Conflict repair j_\w+$/, 'Conflict repair', true],
  [/^Lightweight review j_\w+$/, 'Review of the conflict repair', true],
]);

const ordinals = new Intl.PluralRules('en', { type: 'ordinal' });
/** @type {Record<string, string>} */
const ENDINGS = { one: 'st', two: 'nd', few: 'rd' };

/**
 * The merge queue names its jobs after ids and commits. Only a job that the
 * merge queue itself created is one of them: anyone can give a job such a
 * title, and it stays as it is then, with its model.
 *
 * @param {{ title?: string | null, createdBy?: string | null }} job - Stored
 * title and who created the job
 * @returns {{ name: string, commit?: string, agent: boolean } | null} The name,
 * the commit a check ran on, and whether an agent did the work
 */
export const queueJob = ({ title, createdBy }) => {
  if (createdBy !== QUEUE) {
    return null;
  }
  for (const [pattern, name, agent] of NAMES) {
    const match = pattern.exec(title ?? '');
    if (match) {
      return { name, commit: match[1], agent };
    }
  }
  return null;
};

/**
 * Each attempt to land checks the target and the change. An integration starts
 * from the target, which tells the two apart.
 *
 * @param {{ title: string, createdBy?: string | null, baseRef?: string | null }[]} jobs
 * - Sub-jobs of one piece of work
 * @param {{ base?: string, target?: string } | null} [entry] - Its place in the
 * merge queue
 * @returns {(commit: string) => string} Names the checks of a commit
 */
export const checksOf = (jobs, entry) => {
  const bases = new Set(
    jobs
      .filter(job => queueJob(job)?.name === 'Integration')
      .map(job => job.baseRef)
  );
  bases.add(entry?.base);
  bases.delete(undefined);
  return commit => {
    if (bases.has(commit)) {
      return `Checks of ${entry?.target ?? 'the target branch'}`;
    }
    return bases.size ? 'Checks of the change' : 'Checks';
  };
};

/**
 * @param {number} count - Which attempt this is
 * @returns {string} e.g. `2nd try`, or nothing for the first
 */
export const tryLabel = count =>
  count > 1 ? `${count}${ENDINGS[ordinals.select(count)] ?? 'th'} try` : '';
