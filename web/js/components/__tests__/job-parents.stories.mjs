import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { HeaderParents } from '../../pages/job/header-parents.mjs';
import { JobTimeline } from '../../pages/job/job-details.mjs';

/** @import { StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;
const MAIN = `9f12ab7730cd4${'0'.repeat(27)}`;
const CHANGES = [
  `c40d81fa72be59${'1'.repeat(26)}`,
  `5b7e2c914f0a36${'2'.repeat(26)}`,
];

const JOB = {
  id: 'j_01mah4qdffn3w8k2v5x7z9',
  title: 'Polish the job page after 0.3.0-rc.5',
  state: 'succeeded',
  model: 'gpt-6.3-astra',
  provider: 'codex',
  createdAt: Date.now() - 90 * MINUTE,
};

let count = 0;
/** @param {string} type - Relation
 * @param {string} title - Stored title
 * @param {number} minutes - Age
 * @param {Record<string, unknown>} [rest] - Other fields
 * @returns {{ type: string; title: string; id: string; createdAt: number; state: string; model: string; provider: string }} The job, type, title and 3.
 */
const linked = (type, title, minutes, rest) => ({
  ...JOB,
  type,
  title,
  id: `j_01mah5related0000000${String((count += 1)).padStart(3, '0')}`,
  createdAt: Date.now() - minutes * MINUTE,
  ...rest,
});

/** @param {string} title - Stored title
 * @param {number} minutes - Age
 * @param {Record<string, unknown>} rest - Commit and state
 * @returns {{ type: string; title: string; id: string; createdAt: number; state: string; model: string; provider: string }} A job fixture with the requested revision and lifecycle state.
 */
const queued = (title, minutes, rest) =>
  linked('parent', title, minutes, { createdBy: 'merge-queue', ...rest });

const LANDING = [
  queued(`Integrate ${JOB.id}`, 62, { baseRef: MAIN }),
  queued(`Check ${MAIN}`, 60, { baseRef: MAIN }),
  queued(`Check ${CHANGES[0]}`, 60, { baseRef: CHANGES[0] }),
  queued(`Integrate ${JOB.id}`, 41, { baseRef: MAIN }),
  queued(`Check ${MAIN}`, 40, { baseRef: MAIN }),
  queued(`Check ${CHANGES[1]}`, 40, { baseRef: CHANGES[1] }),
];

const REVIEW = linked('reviewOf', JOB.title, 75, { kind: 'review', round: 1 });

export default {
  title: 'Jobs/JobParents',
  component: HeaderParents,
};

const ANCESTORS = [
  ['Rework the job page for 0.3.0', 'succeeded'],
  ['Split the header into title, state and actions', 'succeeded'],
  ['Keep the header on one line on a phone', 'failed'],
  ['Shorten the branch in the details', 'succeeded'],
  ['Show who asked for the job', 'succeeded'],
].map(([title, state], i) => ({
  ...JOB,
  id: `j_ancestor_${i}`,
  relatedId: i ? `j_ancestor_${i - 1}` : undefined,
  type: 'followUpOf',
  title,
  state,
  createdAt: JOB.createdAt - (6 - i) * 47 * MINUTE,
}));

/** @type {StoryObj} */
export const ParentChain = {
  render: () =>
    html`<${HeaderParents}
      job=${{
        ...JOB,
        stack: [
          ...ANCESTORS,
          { ...JOB, type: 'followUpOf', relatedId: 'j_ancestor_4' },
        ],
        relations: [ANCESTORS[4]],
      }}
    />`,
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: '3 more ancestors' })
    );
    const dialog = await canvas.findByRole('dialog', { name: 'Parent chain' });
    const list = within(dialog);
    await expect(
      list.getAllByRole('link').map(link => link.textContent)
    ).toEqual([ANCESTORS[3].title, ANCESTORS[2].title, ANCESTORS[1].title]);
    await expect(dialog.querySelectorAll('li .badge')).toHaveLength(1);
    await expect(list.getByText('Failed')).toBeVisible();
    for (const row of list.getAllByRole('listitem')) {
      const time = /** @type {HTMLElement} */ (row.querySelector('time'));
      await expect(time.getClientRects()).toHaveLength(1);
      await expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
    }
  },
};

/** A job that only others link to has no line in the header.
 * @type {StoryObj} */
export const NoParent = {
  render: () =>
    html`<${HeaderParents} job=${{ ...JOB, relatedJobs: [REVIEW] }} />`,
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector('.job-header-context')).toBeNull();
  },
};

/** @param {HTMLElement} canvasElement - Story canvas
 * @returns {string[]} One line per related job: what happened and to which */
const sentences = canvasElement =>
  [...canvasElement.querySelectorAll('.job-stack .stack-step')].map(row => {
    const link = /** @type {HTMLElement} */ (
      row.querySelector('a[href*="jobs"]')
    );
    let node = link.previousSibling;
    while (node && !node.textContent?.trim()) {
      node = node.previousSibling;
    }
    return `${node?.textContent?.trim()} ${link.textContent}`;
  });

/** The Timeline card says how each job is linked, in the direction it reads.
 * @type {StoryObj} */
export const KindsInTheTimeline = {
  render: () => {
    const sent = { jobId: JOB.id };
    return html`<${JobTimeline}
      job=${{
        ...JOB,
        relations: [
          linked('dependsOn', 'Save drafts', 200, sent),
          linked('references', 'Keep the log', 190, sent),
          linked('followUpOf', 'Polish the header', 180, sent),
        ],
        relatedJobs: [
          REVIEW,
          linked('references', JOB.title, 70, { kind: 'review', round: 2 }),
          linked('references', 'Explain a parked job', 60),
          linked('fixOf', JOB.title, 50, { round: 1 }),
        ],
      }}
    />`;
  },
  play: async ({ canvasElement }) => {
    await expect(sentences(canvasElement)).toEqual([
      'made this job depend on Save drafts',
      'made this job refer to Keep the log',
      'created this job as a follow-up of Polish the header',
      'created a review Round 1',
      'created a review Round 2',
      'referred to this job in Explain a parked job',
      'created a fix Round 1',
    ]);
    // A fix of round 1 is not a second try at its review.
    await expect(canvasElement).not.toHaveTextContent('2nd try');
  },
};

/** The merge queue names its jobs after ids and commits.
 * @type {StoryObj} */
export const Landing = {
  render: () =>
    html`<${JobTimeline}
      job=${{
        ...JOB,
        merge: { state: 'landed', target: 'main', base: MAIN },
        relatedJobs: LANDING,
      }}
    />`,
  play: async ({ canvasElement }) => {
    await expect(sentences(canvasElement)).toEqual([
      'created a sub-job Integration',
      'created a sub-job Checks of main',
      'created a sub-job Checks of the change',
      'created a sub-job Integration',
      'created a sub-job Checks of main',
      'created a sub-job Checks of the change',
    ]);
    await expect(canvasElement).toHaveTextContent('5b7e2c9 2nd try');
    await expect(canvasElement).not.toHaveTextContent('j_01');
  },
};
