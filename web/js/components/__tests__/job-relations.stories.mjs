import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { HeaderRelations } from '../../pages/job/header-relations.mjs';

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

const LONG =
  'Keep the scroll position of the transcript, the open rounds and the unsaved comment when a live update arrives while the page is in the background, also on a phone with a slow connection';

let count = 0;
/** @param {string} type - Relation
 * @param {string} title - Stored title
 * @param {number} minutes - Age
 * @param {Record<string, unknown>} [rest] - Other fields */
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
 * @param {Record<string, unknown>} rest - Commit and state */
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

const STATES = [
  'succeeded',
  'succeeded',
  'running',
  'succeeded',
  'failed',
  'succeeded',
  'succeeded',
  'cancelled',
  'succeeded',
  'queued',
  'succeeded',
  'parked',
];
const PARTS = [
  'Name the owner in the header',
  'Show the review rounds as a list',
  'Move the merge badge beside the state',
  'Fold the prompt after ten lines',
  'Keep the log at the end while it grows',
  'Align the details with the timeline',
  'Say why a job cannot change its model',
  'Copy the branch with one click',
  'Show the cost of all rounds together',
  'Open files at the changed line',
  'Explain a parked job in plain words',
  'Keep focus on the button that was pressed',
];

/** Open the dialog, as a click on the summary does.
 * @param {any} canvas - Story canvas
 * @param {string} [name] - Title of the dialog
 * @returns {Promise<HTMLElement>} The open dialog */
const open = async (canvas, name = 'Job relations') => {
  const buttons = canvas.getAllByRole('button');
  await userEvent.click(buttons.at(-1));
  return canvas.findByRole('dialog', { name });
};

/** Every job keeps its time on one line, inside the dialog.
 * @param {HTMLElement} dialog - Open dialog */
const expectTidy = async dialog => {
  const rows = within(dialog).getAllByRole('listitem');
  for (const row of rows) {
    const time = /** @type {HTMLElement} */ (row.querySelector('time'));
    await expect(time.getClientRects()).toHaveLength(1);
    await expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
    await expect(getComputedStyle(row).fontSize).toBe('13.6px');
  }
  await expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
};

export default {
  title: 'Jobs/JobRelations',
  component: HeaderRelations,
};

/** @type {StoryObj} */
export const OneJob = {
  render: () =>
    html`<${HeaderRelations} job=${{ ...JOB, relatedJobs: [REVIEW] }} />`,
  play: async ({ canvas }) => {
    const dialog = await open(canvas);
    const list = within(dialog);
    await expect(list.getByRole('heading', { name: 'Review' })).toBeVisible();
    await expect(list.getByRole('link', { name: 'Round 1' })).toBeVisible();
    await expect(list.getByRole('img', { name: 'Succeeded' })).toBeVisible();
    await expect(dialog.querySelector('li .badge')).toBeNull();
    await expect(list.queryByText('gpt-6.3-astra')).toBeNull();
    await expectTidy(dialog);
  },
};

/** @type {StoryObj} */
export const Landing = {
  render: () =>
    html`<${HeaderRelations}
      job=${{
        ...JOB,
        merge: { state: 'landed', target: 'main', base: MAIN },
        relatedJobs: [
          REVIEW,
          linked(
            'references',
            'Check: do the SQLite upgrades keep every saved draft?',
            64,
            { state: 'cancelled' }
          ),
          ...LANDING,
        ],
      }}
    />`,
  play: async ({ canvas }) => {
    const dialog = await open(canvas);
    const list = within(dialog);
    const [, , landing] = list.getAllByRole('list');
    const rows = within(landing).getAllByRole('listitem');
    await expect(
      rows.map(row => row.querySelector('.job-relation-name')?.textContent)
    ).toEqual([
      'Integration',
      'Checks of main9f12ab7',
      'Checks of the changec40d81f',
      'Integration2nd try',
      'Checks of main9f12ab72nd try',
      'Checks of the change5b7e2c92nd try',
    ]);
    await expect(
      list.getByRole('heading', { name: '6 sub-jobs · all succeeded' })
    ).toBeVisible();
    await expect(dialog).not.toHaveTextContent('j_01');
    // Only the cancelled job needs words for its state.
    await expect(dialog.querySelectorAll('li .badge')).toHaveLength(1);
    await expect(list.getByText('Cancelled')).toBeVisible();
    await expectTidy(dialog);
  },
};

/**
 * A sub-job that is only titled like the merge queue's keeps its title and
 * its model, and does not count as a try of the checks.
 *
 * @type {StoryObj}
 */
export const TitledLikeTheQueue = {
  render: () =>
    html`<${HeaderRelations}
      job=${{
        ...JOB,
        merge: { state: 'landed', target: 'main', base: MAIN },
        relatedJobs: [
          linked('parent', `Check ${CHANGES[0]}`, 70, {
            createdBy: `job:${JOB.id}`,
            model: 'claude-opus-5-5',
          }),
          linked('parent', `Integrate ${JOB.id}`, 69, {
            createdBy: 'token:orchestrator',
            baseRef: CHANGES[1],
          }),
          ...LANDING.slice(0, 3),
        ],
      }}
    />`,
  play: async ({ canvas }) => {
    const dialog = await open(canvas);
    const rows = within(dialog).getAllByRole('listitem');
    await expect(
      rows.map(row => row.querySelector('.job-relation-name')?.textContent)
    ).toEqual([
      `Check ${CHANGES[0]}`,
      `Integrate ${JOB.id}`,
      'Integration',
      'Checks of main9f12ab7',
      'Checks of the changec40d81f',
    ]);
    await expect(rows[0]).toHaveTextContent('claude-opus-5-5');
  },
};

/** @type {StoryObj} */
export const MixedStates = {
  render: () =>
    html`<${HeaderRelations}
      job=${{
        ...JOB,
        relatedJobs: STATES.map((state, i) =>
          linked('parent', PARTS[i], 80 - i * 6, {
            state,
            ...(i % 4 === 2 && { model: 'claude-opus-5-5' }),
          })
        ),
      }}
    />`,
  play: async ({ canvas }) => {
    const dialog = await open(canvas);
    const list = within(dialog);
    await expect(
      list.getByRole('heading', { name: '12 sub-jobs · 7 succeeded' })
    ).toBeVisible();
    await expect(dialog.querySelectorAll('li .badge')).toHaveLength(5);
    await expect(list.getAllByRole('img', { name: 'Succeeded' })).toHaveLength(
      7
    );
    await expect(list.getAllByText('claude-opus-5-5')).toHaveLength(3);
    await expect(list.queryByText('gpt-6.3-astra')).toBeNull();
    // A title that fits says everything already.
    await expect(
      dialog.querySelector('.job-relation-name [role="tooltip"]')
    ).toBeNull();
    await expectTidy(dialog);
  },
};

/** @type {StoryObj} */
export const LongTitles = {
  render: () =>
    html`<${HeaderRelations}
      job=${{
        ...JOB,
        relatedJobs: [
          linked('followUpOf', LONG, 60 * 26),
          linked('followUpOf', `Test: ${LONG}`, 45, { state: 'failed' }),
          linked('parent', LONG.slice(0, 110), 12, { state: 'running' }),
        ],
      }}
    />`,
  play: async ({ canvas }) => {
    const dialog = await open(canvas);
    const list = within(dialog);
    // The titles are measured once the dialog shows, and a cut one is drawn
    // again with its tooltip.
    await waitFor(() =>
      expect(
        dialog.querySelectorAll('.job-relation-name [role="tooltip"]')
      ).toHaveLength(3)
    );
    const link = list.getByRole('link', { name: LONG });
    const row = /** @type {HTMLElement} */ (link.closest('li'));
    await expect(link.offsetWidth).toBeGreaterThan(row.offsetWidth * 0.6);
    await expectTidy(dialog);
    await userEvent.hover(link);
    const tip = await list.findByText(LONG, { selector: '.tooltip-body' });
    await expect(tip).toBeVisible();
    await userEvent.unhover(link);
  },
};

/** @type {StoryObj} */
export const LongList = {
  render: () =>
    html`<${HeaderRelations}
      job=${{
        ...JOB,
        relatedJobs: Array.from({ length: 40 }, (_, i) =>
          linked('parent', `${PARTS[i % 12]}, part ${i + 1}`, 400 - i * 9)
        ),
      }}
    />`,
  play: async ({ canvas }) => {
    const dialog = await open(canvas);
    const list = within(dialog);
    await expect(
      canvas.getByText('40 sub-jobs · all succeeded', { selector: 'button *' })
    ).toBeInTheDocument();
    await expect(dialog.scrollHeight).toBeGreaterThan(dialog.clientHeight);
    const last = list.getAllByRole('link').at(-1);
    last?.focus();
    last?.scrollIntoView({ block: 'end' });
    const close = list.getByRole('button', { name: 'Close' });
    await expect(close.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      dialog.getBoundingClientRect().top
    );
    await expectTidy(dialog);
    dialog.scrollTo(0, 0);
  },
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
    html`<${HeaderRelations}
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
    const dialog = await open(canvas, 'Parent chain');
    const list = within(dialog);
    await expect(
      list.getAllByRole('link').map(link => link.textContent)
    ).toEqual([ANCESTORS[3].title, ANCESTORS[2].title, ANCESTORS[1].title]);
    await expect(dialog.querySelectorAll('li .badge')).toHaveLength(1);
    await expect(list.getByText('Failed')).toBeVisible();
    await expectTidy(dialog);
  },
};

/** What this job points to, named by the relation and the other job's title.
 * @type {StoryObj} */
export const PointsToOthers = {
  render: () =>
    html`<${HeaderRelations}
        job=${{
          ...JOB,
          relations: [
            linked('dependsOn', PARTS[0], 200),
            linked('dependsOn', PARTS[1], 190),
            linked('references', PARTS[2], 180, { state: 'failed' }),
          ],
          relatedJobs: [1, 2, 2].map((round, i) =>
            linked('fixOf', JOB.title, 90 - i * 10, {
              round,
              originalTitle: `Fix round ${round}: ${JOB.title}`,
            })
          ),
        }}
      /><${HeaderRelations}
        job=${{ ...JOB, relations: [linked('dependsOn', PARTS[3], 20, { state: 'running' })] }}
      />`,
  play: async ({ canvas }) => {
    const only = canvas.getByRole('button', {
      name: `Depends on ${PARTS[3]} · running`,
    });
    await expect(only).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: '6 relations' }));
    const dialog = await canvas.findByRole('dialog', { name: 'Job relations' });
    const list = within(dialog);
    await expect(
      list.getAllByRole('heading', { level: 3 }).map(node => node.textContent)
    ).toEqual([
      'Depends on 2 jobs · all succeeded',
      'Refers to',
      '3 fixes · all succeeded',
    ]);
    await expect(
      [...dialog.querySelectorAll('.job-relation-name')].map(
        node => node.textContent
      )
    ).toEqual([...PARTS.slice(0, 3), 'Round 1', 'Round 2', 'Round 22nd try']);
    await expectTidy(dialog);
  },
};
