import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location as route } from '../../lib/router.mjs';
import { MergeList } from '../../pages/merge-queue.mjs';
import { MergeTable, RetiredTable } from '../../pages/queue/merge-table.mjs';
import { expectAttached } from './attached-pager.mjs';
import {
  entry,
  expectNoOverflow,
  lane,
  longReport,
  longTitle,
  manyRetired,
  openQueue,
  outcomes,
  retired,
} from './merge-fixtures.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const waiting = Array.from({ length: 4 }, (_, i) =>
  entry(`j_wait_${i}`, 'waiting', {
    queuedBehind: i + 3,
    priority: 4 - i,
    ...(i === 1 && { depends: ['j_wait_0'] }),
  })
);
const landing = [
  entry('j_run_1', 'landing', { candidate: '26dab488'.repeat(5) }),
  entry('j_run_2', 'checking', {
    checks: ['j_base', 'j_candidate'],
    integration: 'j_integration',
    ci: { state: 'running' },
  }),
  entry('j_run_3', 'needs decision', { candidate: '26dab488'.repeat(5) }),
];
const failed = [
  'VespiaryError: Automatic reintegration disabled',
  'VespiaryError: INTEGRATED\nEQUIVALENCE: COMPLETE',
  'VespiaryError: Target kept moving. Retry when the branch is quieter.',
  longReport,
].map((reason, i) =>
  entry(`j_failed_${i}`, 'failed', {
    reason,
    status: `Blocked · ${reason}`,
    attempt: 4,
    limit: 4,
    unchanged: i === 1,
    parentId: 'j_parent',
    ci: { state: 'none' },
  })
);
const wide = [
  entry('j_wide_1', 'waiting', {
    title: longTitle,
    parentId: 'j_parent',
    queuedBehind: 7,
  }),
  entry('j_wide_2', 'failed', {
    title: longTitle,
    reason: longReport,
    repair: {
      stage: 'parked',
      attempts: [
        { target: 'codex:mini', status: 'rejected', tokens: 610, duration: 90 },
      ],
      report: {
        hunks: [
          {
            path: 'CHANGELOG.md',
            main: '- Dashboard fields have Write and Preview tabs, shortcuts and a link to the guide.\n'.repeat(
              12
            ),
            incoming: '- Jobs can be filtered.',
          },
          {
            path: 'CHANGELOG.md',
            main: '',
            incoming: '- Queue counts are live.',
          },
          {
            path: 'src/features/project-picker/keyboard-navigation.mjs',
            main: 'const limit = 5;',
            incoming: 'const limit = 8;',
            resolution: 'const limit = 8;',
          },
        ],
      },
    },
  }),
  retired('j_wide_3', 'removed', { title: longTitle, reason: longReport }),
  retired('j_wide_4', 'superseded', {
    title: longTitle,
    supersededBy: 'j_wide_1',
  }),
];
const all = [...landing, ...waiting, ...failed, ...outcomes, ...wide];

/** @param {any[]} lanes - Queues on the page */
const page = lanes =>
  html`<${MergeList}
    projects=${[{ id: 'project', name: 'Dashboard', sourceKind: 'git', source: 'https://github.com/example/dashboard' }]}
    resource=${{ data: lanes, reload: async () => {} }}
  />`;

/** @type {Meta<typeof MergeTable>} */
export default {
  title: 'Pages/MergeQueueTable',
  component: MergeTable,
  subcomponents: { RetiredTable },
  beforeEach: ({ parameters, canvasElement }) =>
    openQueue(canvasElement, parameters.entries ?? all, parameters.query),
  render: (_, { parameters }) => page([lane(parameters.entries ?? all)]),
};

/** @param {HTMLElement} root - Story canvas */
const loaded = root =>
  waitFor(() =>
    expect(root.querySelector('tbody tr:not(.sk-row)')).not.toBeNull()
  );

/** @param {HTMLElement} root - Story canvas
 * @returns {(string|undefined)[]} Titles of the rows shown */
const titles = root =>
  [...root.querySelectorAll('.merge-work a.truncate')].map(link =>
    link.textContent?.trim()
  );

/** @param {ReturnType<typeof within>} canvas - Story or one queue
 * @param {string} name - Tab
 * @returns {Promise<void>} Settles once the tab is chosen */
const open = async (canvas, name) => {
  const chips = within(canvas.getByRole('group', { name: 'Queue status' }));
  await userEvent.click(
    chips.getByRole('button', { name: new RegExp(`^${name}`) })
  );
};

/** @param {string} state - Tab in the URL
 * @param {any[]} [entries] - Queue
 * @param {StoryObj['play']} [play] - Further checks
 * @returns {StoryObj} Open tab */
const tab = (state, entries = all, play = undefined) => ({
  parameters: { entries, query: state && `&state=${state}` },
  play: async context => {
    const { canvasElement } = context;
    await loaded(canvasElement);
    await expectNoOverflow(canvasElement);
    await play?.(context);
  },
});

export const Active = tab('', all, async ({ canvas }) => {
  await expect(
    canvas.getByText('Waiting for an owner to approve landing', {
      selector: '.merge-reason',
    })
  ).toBeVisible();
  await expect(
    canvas.getByRole('button', { name: 'Approve Land' })
  ).toBeVisible();
});
export const Waiting = tab('waiting', all, async ({ canvas }) => {
  await expect(canvas.getByText('Behind 3 other entries')).toBeVisible();
  await expect(
    canvas.getByText('Waits for Refresh the navigation 0')
  ).toBeVisible();
  const [, second] = canvas.getAllByRole('button', { name: /^Actions for/ });
  await userEvent.click(second);
  for (const name of [
    'Move up',
    'Move down',
    'Raise priority',
    'Lower priority',
  ]) {
    await expect(canvas.getByRole('button', { name })).toBeVisible();
  }
  await expect(canvas.getByRole('link', { name: 'View review' })).toBeVisible();
});
export const Landing = tab('landing');
export const Failed = tab('failed', all, async ({ canvas, canvasElement }) => {
  await expect(canvas.queryByText(/VespiaryError/)).toBeNull();
  const reasons = within(canvasElement).getAllByText(/./, {
    selector: '.merge-reason',
  });
  await expect(reasons[0]).toHaveTextContent(/automatic rebuilding is off/);
  await expect(reasons[1]).toHaveTextContent(/may already be on the target/);
  await expect(reasons[2]).toHaveTextContent(/target branch kept moving/);
  await expect(reasons[3]).toHaveTextContent(/^The integration agent stopped/);
  // Trying again cannot change one of them, so it offers the next step instead.
  await expect(canvas.getAllByRole('button', { name: 'Retry' })).toHaveLength(
    failed.length
  );
  await expect(canvas.getByRole('button', { name: 'Queue fix' })).toBeVisible();
});

export const Retired = tab('retired', outcomes, async ({ canvasElement }) => {
  const canvas = within(canvasElement);
  /** @param {string} title - Row
   * @returns {HTMLElement} Its status cell */
  const status = title => {
    const cell = canvas
      .getByRole('link', { name: title })
      .closest('tr')
      ?.querySelector('.merge-state');
    if (!(cell instanceof HTMLElement)) {
      throw new Error('Missing status');
    }
    return cell;
  };
  await expect(canvas.queryByText('Pending')).toBeNull();
  await expect(canvas.queryByText('Review')).toBeNull();
  await expect(status('Add a branch selector')).toHaveTextContent(
    'main already had this change'
  );
  await expect(status('Remember the last tab')).toHaveTextContent(
    'By the queue: its branch changed after the review'
  );
  const removed = status('Update the setup guide');
  await expect(removed).toHaveTextContent('By');
  await expect(removed).toHaveTextContent('Robin');
  await expect(removed).toHaveTextContent('1 hour ago');
  await userEvent.hover(
    within(removed).getByRole('button', { name: 'Removed' })
  );
  await waitFor(() =>
    expect(canvas.getByRole('tooltip')).toHaveTextContent(
      /Earlier failure: This change may already be on the target/
    )
  );
  const replacement = within(status('Polish the job filters')).getByRole(
    'link',
    { name: 'Show build times' }
  );
  await expect(replacement).toHaveAttribute(
    'href',
    '#/queue?view=merge&entry=j_landed&base=main'
  );
});

/** @type {StoryObj} */
export const RetiredWithoutAudit = {
  parameters: { entries: outcomes, query: '&state=retired' },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockRejectedValue(new Error('Audit offline'));
    return () => get.mockRestore();
  },
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByText('Could not load who removed work and when');
    await expect(titles(canvasElement)).toHaveLength(outcomes.length);
    await expectNoOverflow(canvasElement);
  },
};

/** @type {StoryObj} */
export const NoQueues = {
  render: () => page([]),
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('link', { name: 'Merge queue settings' })
    ).toHaveAttribute('href', '#/settings/mergeQueue');
  },
};

/** @type {StoryObj} */
export const EmptyTabs = {
  parameters: { entries: [] },
  play: async ({ canvas }) => {
    for (const [name, text] of [
      ['Retired', 'Nothing has left the queue yet'],
      ['Failed', 'Nothing has failed'],
      ['Landing', 'Nothing is landing'],
      ['Waiting', 'Nothing is waiting'],
      ['Active', 'Nothing in the queue'],
    ]) {
      await open(canvas, name);
      await expect(canvas.getByText(text)).toBeVisible();
      await expect(canvas.queryByRole('navigation')).toBeNull();
    }
  },
};

export const OnePage = tab(
  'retired',
  manyRetired(12),
  async ({ canvas, canvasElement }) => {
    await expect(canvas.queryByRole('navigation')).toBeNull();
    await expect(titles(canvasElement)).toHaveLength(12);
  }
);

export const SeveralPages = tab(
  'retired',
  manyRetired(120),
  async ({ canvas, canvasElement }) => {
    // Newest retirement first, although it had the oldest review.
    await expect(titles(canvasElement)).toHaveLength(50);
    await expect(titles(canvasElement)[0]).toBe('Older change 0');
    await expect(canvas.getByText('1–50 of 120')).toBeVisible();
    await expectAttached(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
    await canvas.findByText('51–100 of 120');
    await expect(titles(canvasElement)[0]).toBe('Older change 50');
    await expect(route.value.query.get('page')).toBe('2');
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Rows per page' }),
      '10'
    );
    await canvas.findByText('1–10 of 120');
    await expect(route.value.query.get('rows')).toBe('10');
    await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
    await canvas.findByText('11–20 of 120');
    await expectNoOverflow(canvasElement);
    await open(canvas, 'Active');
    await expect(route.value.query.has('page')).toBe(false);
    await open(canvas, 'Retired');
    await canvas.findByText('1–10 of 120');
  }
);

const queue = Array.from({ length: 60 }, (_, i) =>
  entry(`j_many_${i}`, 'waiting', {
    title: `Queued change ${i}`,
    queuedBehind: i,
  })
);
export const SelectAcrossPages = tab('', queue, async ({ canvas }) => {
  await userEvent.click(
    canvas.getByRole('checkbox', { name: 'Select Queued change 1' })
  );
  await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
  await canvas.findByText('51–60 of 60');
  await expect(canvas.getByText('1 selected')).toBeVisible();
  await expect(canvas.getByText('#51')).toBeVisible();
  await userEvent.click(
    canvas.getByRole('checkbox', { name: 'Select all entries on this page' })
  );
  await expect(canvas.getByText('11 selected')).toBeVisible();
  const [first] = canvas.getAllByRole('button', { name: /^Actions for/ });
  await userEvent.click(first);
  // The row above it is on the previous page.
  await expect(canvas.getByRole('button', { name: 'Move up' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await userEvent.click(canvas.getByRole('button', { name: 'Previous' }));
  await canvas.findByText('1–50 of 60');
  await expect(
    canvas.getByRole('checkbox', { name: 'Select Queued change 1' })
  ).toBeChecked();
  await open(canvas, 'Waiting');
  await expect(canvas.queryByText(/ selected$/)).toBeNull();
});

/** @type {StoryObj} */
export const LinkedEntry = {
  parameters: {
    entries: manyRetired(120),
    query: '&entry=j_old_70&base=main',
  },
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByText('Older change 70');
    await expect(
      canvas.getByRole('button', { name: /^Retired/ })
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(canvas.getByText('51–100 of 120')).toBeVisible();
    const row = canvas.getByText('Older change 70').closest('tr');
    await waitFor(() => {
      const top = row?.getBoundingClientRect().top ?? -1;
      return expect(top > 0 && top < window.innerHeight).toBe(true);
    });
    await open(canvas, 'Active');
    await expect(canvas.getByText('Nothing in the queue')).toBeVisible();
    await expect(titles(canvasElement)).toHaveLength(0);
  },
};

/** @type {StoryObj} */
export const SeparateQueues = {
  parameters: { entries: manyRetired(60) },
  render: (_, { parameters }) =>
    page([
      lane(parameters.entries),
      lane(parameters.entries, { key: 'next', base: 'next' }),
    ]),
  play: async ({ canvasElement }) => {
    const [first, second] = [
      ...canvasElement.querySelectorAll('.merge-lane'),
    ].map(card => within(/** @type {HTMLElement} */ (card)));
    await open(first, 'Retired');
    await first.findByText('1–50 of 60');
    await userEvent.click(first.getByRole('button', { name: 'Next' }));
    await first.findByText('51–60 of 60');
    await expect(second.getByText('Nothing in the queue')).toBeVisible();
    await open(second, 'Retired');
    await second.findByText('1–50 of 60');
    await expect(first.getByText('51–60 of 60')).toBeVisible();
    await expectNoOverflow(canvasElement);
  },
};

export const LongText = tab('', wide, async ({ canvas, canvasElement }) => {
  await userEvent.click(canvas.getByRole('button', { name: /^Conflict in/ }));
  await expect(canvas.getByText(/610 tokens/)).toBeVisible();
  await expectNoOverflow(canvasElement);
});

/** Open every tab at one window width, and with less room beside a sidebar.
 * @param {number} width - Window width
 * @returns {StoryObj} Wide content in all tabs */
const atWidth = width => ({
  parameters: {
    entries: [...all, ...manyRetired(60)],
    viewport: {
      options: {
        checked: {
          name: `${width} px`,
          styles: { width: `${width}px`, height: '800px' },
          type: width < 600 ? 'mobile' : 'desktop',
        },
      },
    },
  },
  globals: { viewport: { value: 'checked', isRotated: false } },
  play: async ({ canvas, canvasElement }) => {
    await expect(window.innerWidth).toBe(width);
    const list = /** @type {HTMLElement} */ (canvasElement.firstElementChild);
    for (const name of ['Active', 'Waiting', 'Landing', 'Failed', 'Retired']) {
      await open(canvas, name);
      await loaded(canvasElement);
      for (const room of [0, 40, 250]) {
        if (width - room >= 300) {
          list.style.marginInlineEnd = `${room}px`;
          await expectNoOverflow(canvasElement);
        }
      }
      list.style.marginInlineEnd = '';
    }
  },
});
export const Width1280 = atWidth(1280);
export const Width900 = atWidth(900);
export const Width390 = atWidth(390);
