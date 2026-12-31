import { signal } from '@preact/signals';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { JobHeader } from '../../pages/job/job-header.mjs';
import { JobsTable } from '../../pages/queue.mjs';
import { ConfirmHost, Modal } from '../dialog.mjs';
import { JobActions } from '../job-actions.mjs';
import { Pagination } from '../pagination/pagination.mjs';
import { expectAttached } from './attached-pager.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof JobActions>} */
export default {
  title: 'Data/JobActions',
  component: JobActions,
  subcomponents: { JobsTable },
};

const now = Date.now();
const job = {
  id: 'j_demo',
  projectId: 'web',
  title: 'Verify deployment',
  provider: 'codex',
  position: 1,
  createdAt: now,
  finishedAt: now,
  attempts: 0,
  maxAttempts: 1,
};

/** @type {StoryObj<typeof JobsTable>} */
export const ActiveQueue = {
  render: () =>
    html`<${JobsTable}
        active
        list=${[{ ...job, state: 'queued', model: 'gpt-6.3-astra', kind: 'review', priority: 2 }]}
        projects=${[]}
        reload=${() => {}}
      /><${ConfirmHost} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const menu = canvas.queryByRole('button', {
      name: `Actions for ${job.title}`,
    });
    const card = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.jobs-table')
    );
    await expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
    await expect(canvas.getByText('Queued')).toBeVisible();
    for (const tip of canvasElement.querySelectorAll('.tooltip[hidden]')) {
      await expect(getComputedStyle(tip).display).toBe('none');
    }
    // A job that waits has nothing to run again.
    await expect(
      canvas.queryByRole('button', { name: /^Run again/ })
    ).toBeNull();
    if (menu) {
      await userEvent.click(menu);
    }
    const cancel = await canvas.findByRole('button', {
      name: `Cancel job ${job.title}`,
    });
    const actions = canvas.getAllByRole('button');
    await expect(actions.at(-1)).toBe(cancel);
    await expect(
      canvas.getByRole('button', { name: /^Priority of / })
    ).toBeVisible();
    const moves = canvas.getAllByRole('button', { name: /^Move / });
    await expect(moves).toHaveLength(4);
    const reorder = canvas.queryByRole('group', { name: 'Reorder' });
    if (reorder) {
      cancel.focus();
      const hint = await canvas.findByRole('tooltip');
      await expect(hint).toHaveTextContent('Cancel job');
      await expect(getComputedStyle(reorder).boxShadow).toContain('inset');
      await expect(getComputedStyle(moves[1]).borderInlineStartColor).not.toBe(
        'rgba(0, 0, 0, 0)'
      );
    } else {
      // In the menu every entry has its words on a line of its own.
      const tops = moves.map(move => move.getBoundingClientRect().top);
      await expect(tops).toEqual([...new Set(tops)].toSorted((a, b) => a - b));
      await expect(moves[0]).toHaveTextContent('Move to top');
      await expect(cancel).toHaveTextContent('Cancel job');
      cancel.focus();
    }
    await userEvent.keyboard('{Enter}');
    const dialog = await within(document.body).findByRole('alertdialog', {
      name: `Cancel “${job.title}”?`,
    });
    await expect(
      within(dialog).getByRole('button', { name: 'Cancel job' })
    ).toBeVisible();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Keep job' })
    );
    await waitFor(() => expect(menu ?? cancel).toHaveFocus());
  },
};

const following = { ...job, id: 'j_next', title: 'Verify the next deployment' };

/**
 * Simulates the jobs resource removing the preceding row from its response.
 * @param {'queued' | 'parked'} state - State of the edited job
 * @param {'Model' | 'Priority'} action - Draft to edit
 * @returns {StoryObj<typeof JobsTable>} The refresh interaction
 */
const refreshDraft = (state, action) => {
  const first = { ...job, state: 'running' };
  const next = { ...following, state, priority: 2, position: 2 };
  const list = signal([first, next]);
  return {
    beforeEach: () => {
      list.value = [first, next];
    },
    render: () =>
      html`<${JobsTable} active list=${list.value} projects=${[]} />`,
    play: async ({ canvasElement }) => {
      const canvas = within(canvasElement);
      const menu = canvas.queryByRole('button', {
        name: `Actions for ${next.title}`,
      });
      if (menu) {
        await userEvent.click(menu);
      }
      await userEvent.click(
        action === 'Model'
          ? canvas.getByRole('button', { name: /^Model of/ })
          : canvas.getByRole('button', { name: /^Priority of / })
      );
      const dialog = await canvas.findByRole('dialog');
      const fields = within(dialog);
      let input;
      if (action === 'Model') {
        await userEvent.click(
          fields.getByRole('button', { name: 'OpenAI Codex default' })
        );
        await userEvent.click(
          fields.getByRole('button', { name: /Other model id/ })
        );
        input = fields.getByRole('textbox', { name: 'Custom model ID' });
        await userEvent.type(input, 'custom-queue-draft');
      } else {
        input = fields.getByRole('spinbutton', { name: 'Priority' });
        await userEvent.clear(input);
        await userEvent.type(input, '65');
      }

      list.value = [{ ...next, position: 1 }];
      await waitFor(() => expect(canvas.queryByText(job.title)).toBeNull());
      await expect(canvas.getByRole('dialog')).toBe(dialog);
      await expect(input).toHaveValue(
        action === 'Model' ? 'custom-queue-draft' : 65
      );
      if (action === 'Model') {
        await userEvent.keyboard('{Escape}');
        await expect(
          fields.getByRole('button', { name: 'OpenAI Codex default' })
        ).toHaveFocus();
        await userEvent.keyboard('{Escape}');
      } else {
        await userEvent.click(fields.getByRole('button', { name: 'Cancel' }));
      }
      await waitFor(() => expect(canvas.queryByRole('dialog')).toBeNull());
    },
  };
};

export const RefreshWithModelDraft = refreshDraft('queued', 'Model');
export const RefreshWithPriorityDraft = refreshDraft('queued', 'Priority');
export const RefreshWithParkedPriorityDraft = refreshDraft(
  'parked',
  'Priority'
);

/**
 * @param {string} action - Editor to open from the first row
 * @param {boolean} scroll - Scroll the row away or press Escape with the menu open
 * @returns {StoryObj<typeof JobsTable>} The phone interaction
 */
const queueDialog = (action, scroll) => ({
  parameters: {
    viewport: {
      options: {
        phone: {
          name: 'Phone',
          styles: { width: '390px', height: '844px' },
          type: 'mobile',
        },
      },
    },
  },
  globals: { viewport: { value: 'phone', isRotated: false } },
  render: () =>
    html`<${JobsTable}
      active
      projects=${[]}
      list=${Array.from({ length: 35 }, (_, i) => ({
        ...job,
        id: `j_${i}`,
        title: `Job ${i + 1}`,
        position: i + 1,
        state: 'queued',
        priority: 0,
      }))}
    />`,
  play: async ({ canvasElement }) => {
    const row = /** @type {HTMLElement} */ (
      canvasElement.querySelector('tbody tr')
    );
    const first = within(row);
    const menu = first.getByRole('button', { name: 'Actions for Job 1' });
    await userEvent.click(menu);
    if (action === 'Model') {
      const trigger = first.getByRole('button', { name: /^Model of Job 1/ });
      await userEvent.click(trigger);
      const sheet = first.getByRole('dialog');
      await expect(sheet.matches(':popover-open')).toBe(true);
      try {
        if (scroll) {
          window.scrollBy(0, row.getBoundingClientRect().bottom + 100);
          await waitFor(() =>
            expect(row.getBoundingClientRect().bottom).toBeLessThan(0)
          );
          await expect(sheet).toBeVisible();
          await expect(sheet.getBoundingClientRect().bottom).toBeCloseTo(
            window.innerHeight,
            0
          );
        }
        await userEvent.keyboard('{Escape}');
        await expect(first.queryByRole('dialog')).toBeNull();
        await expect(trigger).toHaveFocus();
      } finally {
        window.scrollTo(0, 0);
      }
      return;
    }
    await userEvent.click(first.getByRole('button', { name: /^Priority of / }));
    const dialog = first.getByRole('dialog');
    if (!(dialog instanceof HTMLDialogElement)) {
      throw new Error('Expected a native dialog');
    }
    await expect(dialog.matches(':modal')).toBe(true);
    if (scroll) {
      try {
        window.scrollBy(0, row.getBoundingClientRect().bottom + 100);
        await waitFor(() =>
          expect(menu).toHaveAttribute('aria-expanded', 'false')
        );
        await expect(row.getBoundingClientRect().bottom).toBeLessThan(0);
        await expect(dialog.getBoundingClientRect().width).toBeGreaterThan(0);
        await expect(dialog).toBeVisible();
        await userEvent.click(
          within(dialog).getByRole('button', {
            name: 'Cancel',
          })
        );
      } finally {
        window.scrollTo(0, 0);
      }
    } else {
      // Synthetic key events need the browser's default close request.
      const escape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      if (document.activeElement?.dispatchEvent(escape)) {
        dialog.requestClose();
      }
    }
    await waitFor(() =>
      expect(document.querySelector('dialog:modal')).toBeNull()
    );
    menu.focus();
    await expect(menu).toHaveFocus();
  },
});

export const ScrollWithPriority = queueDialog('Priority', true);
export const ScrollWithModel = queueDialog('Model', true);
export const EscapeFromPriority = queueDialog('Priority', false);
export const EscapeFromModel = queueDialog('Model', false);

/** @type {StoryObj<typeof JobsTable>} */
export const HistoryQueue = {
  play: async ({ canvasElement }) => {
    await expectAttached(canvasElement);
    const canvas = within(canvasElement);
    // The model of a finished job is a fact, not a switched-off button.
    await expect(canvas.queryByRole('button', { name: /5\.5/ })).toBeNull();
    const model = canvas.getByText('5.5');
    await expect(getComputedStyle(model).opacity).toBe('1');
    const card = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.jobs-table')
    );
    await expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
  },
  render: () =>
    html`<${JobsTable}
      active=${false}
      list=${[
        {
          ...job,
          state: 'succeeded',
          metadata: { model: 'gpt-5.5' },
          merge: { id: job.id, target: 'main', state: 'failed' },
          ci: { state: 'none' },
        },
      ]}
      projects=${[]}
      footer=${html`<${Pagination} page=${2} size=${50} total=${340} change=${() => {}} />`}
    />`,
};

const long = {
  ...job,
  title:
    'Investigate why the merge queue keeps rebuilding the same speculative batch after a flaky integration check',
  model: 'gpt-6.3-astra-codex',
  effort: 'high',
  createdAt: now - 3_000_000,
  finishedAt: now - 1_000_000,
  links: {
    issues: [
      {
        title: 'Update the project overview',
        path: 'example/dashboard',
        host: 'github',
        kind: 'issue',
        key: '1289',
        url: 'https://github.com/example/dashboard/issues/1289',
        state: 'open',
      },
    ],
  },
};
const longProject = {
  id: 'web',
  name: 'extraordinarily-long-project-name-for-the-dashboard',
  sourceKind: 'github',
};

/**
 * Renders a list of long jobs in a page whose width the story sets.
 * @param {any[]} list - The jobs
 * @param {Record<string, any>} [props] - What else the table gets
 * @returns {StoryObj<typeof JobsTable>['render']} The page
 */
const longQueue = (list, props) => () =>
  html`<div class="main">
    <${JobsTable}
      list=${list.map((item, i) => ({ ...long, id: `j_${i}`, ...item }))}
      projects=${[longProject]}
      reload=${() => {}}
      ...${props}
    />
  </div>`;

/**
 * Checks the table at the widths a page has beside the sidebar.
 * @param {HTMLElement} root - The story's root
 * @param {number[]} widths - Page widths in CSS pixels
 * @param {(card: HTMLElement, width: number) => Promise<void>} check - What
 * holds at each
 */
const atWidths = async (root, widths, check) => {
  const page = /** @type {HTMLElement} */ (root.querySelector('.main'));
  const card = /** @type {HTMLElement} */ (page.querySelector('.jobs-table'));
  for (const width of widths) {
    page.style.width = `${width}px`;
    await waitFor(() => {
      expect(card.scrollWidth, `at ${width}px`).toBeLessThanOrEqual(
        card.clientWidth
      );
      const cut = [...card.querySelectorAll('button, .badge')].filter(
        control =>
          control.checkVisibility() &&
          control.getBoundingClientRect().right >
            card.getBoundingClientRect().right
      );
      expect(cut, `at ${width}px`).toHaveLength(0);
      // An issue's number shows whole.
      for (const label of card.querySelectorAll('.reference-mark + span')) {
        expect(label.scrollWidth, `at ${width}px`).toBeLessThanOrEqual(
          label.clientWidth
        );
      }
    });
    await check(card, width);
  }
  page.style.width = '';
};

/**
 * Long titles, a long project name and an issue: the row's buttons move into
 * its menu before the table gets wider than its card, in every row at once.
 *
 * @type {StoryObj<typeof JobsTable>}
 */
export const LongQueue = {
  render: longQueue(
    [
      { state: 'running', startedAt: now },
      { state: 'queued', priority: 3 },
      { state: 'queued', position: 2 },
      { state: 'parked', priority: -2, title: 'Short' },
    ],
    { active: true }
  ),
  play: async ({ canvas, canvasElement }) => {
    const widths = [1060, 1126, 1180, 1280, 1000, 1500];
    await atWidths(canvasElement, widths, async (_, width) => {
      await waitFor(() => {
        const menus = canvas.queryAllByRole('button', {
          name: /^Actions for /,
        });
        expect(width === 1500 ? [0] : [0, 3]).toContain(menus.length);
      });
    });
  },
};

/**
 * Finished jobs on phones: title, state and menu keep their places on the
 * first line whatever the state is, and what more there is goes below.
 *
 * @type {StoryObj<typeof JobsTable>}
 */
export const LongHistory = {
  render: longQueue(
    [
      { state: 'failed', pushError: 'the branch is protected' },
      { state: 'succeeded' },
      { state: 'cancelled' },
      { state: 'succeeded', title: 'Short' },
    ],
    {
      active: false,
      selection: { ids: new Set(['j_1']), pick: fn(), pickAll: fn() },
    }
  ),
  play: async ({ canvasElement }) => {
    await atWidths(canvasElement, [360, 390, 640], async card => {
      const rights = new Set();
      for (const row of card.querySelectorAll('.job-row')) {
        /**
         * @param {string} selector - Part of the row
         * @returns {DOMRect} The bounding box of the requested row element.
         */
        const box = selector =>
          /** @type {HTMLElement} */ (
            row.querySelector(selector)
          ).getBoundingClientRect();
        const title = box('.job-line a');
        const state = box('.job-state > .badge');
        const menu = box('.actions-cell button');
        await expect(state.left).toBeGreaterThanOrEqual(title.right);
        await expect(menu.left).toBeGreaterThanOrEqual(state.right);
        // One line: the middle of the badge is the middle of the button.
        await expect(
          Math.abs(state.top + state.bottom - menu.top - menu.bottom)
        ).toBeLessThan(4);
        rights.add(Math.round(menu.right));
      }
      await expect(rights.size).toBe(1);
    });
  },
};

/**
 * @param {string} state - The job state
 * @returns {StoryObj<typeof JobActions>} The page action group
 */
const header = state => ({
  render: () => {
    const current = {
      ...job,
      state,
      ci: { state: 'passing' },
      stack: [job, { ...job, id: 'j_child' }],
      model: 'gpt-6.3-astra',
    };
    return html`<${JobHeader} job=${current}>
        <${JobActions} labelled job=${current} reload=${() => {}} />
      <//>
      <${ConfirmHost} />`;
  },
});

/** @type {StoryObj<typeof JobActions>} */
export const Running = {
  ...header('running'),
  play: async ({ canvas }) => {
    const cancel = await canvas.findByRole('button', { name: 'Cancel job' });
    await expect(cancel).toHaveTextContent('Cancel job');
    await expect(cancel).toHaveClass('danger');
    await expect(cancel.querySelector('svg')).toBeVisible();
    cancel.focus();
    await expect(cancel).toHaveFocus();
    await expect(getComputedStyle(cancel).backgroundColor).toBe(
      getComputedStyle(cancel).borderTopColor
    );
  },
};

/** @type {StoryObj<typeof JobActions>} */
export const Queued = {
  ...header('queued'),
  play: async ({ canvas }) => {
    const remove = canvas.getByRole('button', { name: 'Remove from queue' });
    await expect(remove).toHaveTextContent('Remove from queue');
    const park = canvas.getByRole('button', { name: /^Park / });
    const more = canvas.getByRole('button', { name: 'More actions' });
    await expect(canvas.getAllByRole('button').at(-1)).toBe(more);
    // One line, from the left like everything above it.
    await expect(park.getBoundingClientRect().top).toBe(
      remove.getBoundingClientRect().top
    );
    await userEvent.click(more);
    await expect(
      canvas.getAllByRole('button', { name: /^Move / })
    ).toHaveLength(4);
    await userEvent.click(more);
    await userEvent.click(remove);
    const dialog = await canvas.findByRole('alertdialog');
    await expect(dialog).toHaveTextContent('removes the job from the queue');
    await expect(
      within(dialog).getByRole('button', { name: 'Keep job' })
    ).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect(canvas.queryByRole('alertdialog')).toBeNull();
  },
};

/** @type {StoryObj<typeof JobActions>} */
export const Parked = {
  ...header('parked'),
  play: async ({ canvas }) => {
    const resume = canvas.getByRole('button', { name: /^Run again:/ });
    await expect(
      canvas.getByRole('button', { name: 'Cancel' })
    ).toHaveTextContent('Cancel');
    await expect(resume).not.toHaveClass('primary');
    await expect(resume).toHaveTextContent('Run again');
    await userEvent.click(canvas.getByRole('button', { name: 'More actions' }));
    await expect(
      canvas.getByRole('button', { name: /^Priority of / })
    ).toBeVisible();
  },
};

export const Finished = header('succeeded');

/** @type {StoryObj<typeof JobActions>} */
export const StartFresh = {
  render: () =>
    html`<${JobActions}
      labelled
      job=${{ ...job, mode: 'rw', state: 'cancelled' }}
      reload=${fn()}
      onRerun=${fn()}
    />`,
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Run options' }));
    await expect(
      canvas.getByRole('button', { name: 'Start fresh' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof JobActions>} */
export const RerunBaseOptions = {
  render: () =>
    html`<${JobActions}
      labelled
      job=${{ ...job, state: 'succeeded', baseRef: 'main', metadata: { baseCommit: 'a'.repeat(40) } }}
      reload=${fn()}
      onRerun=${fn()}
    />`,
  play: async ({ canvas }) => {
    const group = canvas.getByRole('group', {
      name: `Run again: ${job.title}`,
    });
    const options = within(group).getByRole('button', { name: 'Base options' });
    await userEvent.click(options);
    const sameCommit = canvas.getByRole('button', {
      name: 'Run again on the same commit',
    });
    await expect(sameCommit).toBeVisible();
  },
};

/** @type {StoryObj<typeof JobActions>} */
export const Failed = {
  ...header('failed'),
  play: async ({ canvas }) => {
    const retry = canvas.getByRole('button', { name: /^Run again:/ });
    await expect(retry).not.toHaveClass('primary');
    await expect(retry).toHaveTextContent('Run again');
    await expect(canvas.queryByText('Cancel job')).toBeNull();
  },
};

/** @type {StoryObj<typeof JobActions>} */
export const FinishedTriage = {
  render: () =>
    html`<${JobActions}
      labelled
      job=${{ ...job, state: 'succeeded', createdBy: 'review-triage', attempts: 1 }}
      reload=${fn()}
    />`,
  play: async ({ canvas }) => {
    const again = canvas.getByRole('button', { name: /^Run again:/ });
    await expect(again).toHaveAttribute('aria-disabled', 'true');
    again.focus();
    const hint = await canvas.findByRole('tooltip');
    await expect(hint).toHaveTextContent(
      'The review loop starts triage itself.'
    );
  },
};

/** @type {StoryObj<typeof JobActions>} */
export const Hover = {
  render: () =>
    html`<${JobActions}
      job=${{ ...job, state: 'running' }}
      reload=${() => {}}
    />`,
  play: async ({ canvas }) => {
    const cancel = await canvas.findByRole('button', {
      name: `Cancel job ${job.title}`,
    });
    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize
    );
    const narrow = matchMedia('(max-width: 900px), (pointer: coarse)').matches;
    const size = narrow ? 2.75 : 2;
    const rect = cancel.getBoundingClientRect();
    await expect(rect.width / rem).toBeCloseTo(size);
    await expect(rect.height / rem).toBeCloseTo(size);
    await userEvent.hover(cancel);
    const hint = await canvas.findByRole('tooltip');
    await expect(hint).toHaveTextContent('Cancel job');
  },
};

/** @type {StoryObj<typeof JobActions>} */
export const Denied = {
  ...header('running'),
  parameters: { rights: { admin: false, actions: [], projects: null } },
  play: async ({ canvas }) => {
    const cancel = await canvas.findByRole('button', { name: 'Cancel job' });
    await expect(cancel).toHaveAttribute('aria-disabled', 'true');
    cancel.focus();
    const hint = await canvas.findByRole('tooltip');
    await expect(hint).toHaveTextContent(
      'Your roles don’t let you change the queue'
    );
    await userEvent.keyboard('{Enter}');
    await expect(canvas.queryByRole('dialog')).toBeNull();
  },
};

const approvals = [
  { kind: 'runner', id: 'ap_1', ref: 'A-12', state: 'pending', since: now },
  { kind: 'runner', id: 'ap_2', ref: 'A-13', state: 'denied', since: now },
];

/**
 * @param {Record<string, unknown>[]} waits - What the parked job waits for
 * @returns {VNode} Its controls
 */
const waiting = waits =>
  html`<${JobActions}
      labelled
      job=${{ ...job, state: 'parked', waits }}
      reload=${fn()}
    /><${ConfirmHost} />`;

/** @type {StoryObj<typeof JobActions>} */
export const WaitsForApprovals = {
  render: () => waiting(approvals),
  parameters: {
    rights: { admin: false, actions: ['queue'], projects: null },
  },
  play: async ({ canvas }) => {
    const again = canvas.getByRole('button', { name: /^Run again:/ });
    await expect(again).toHaveAttribute('aria-disabled', 'true');
    again.focus();
    const hint = await canvas.findByRole('tooltip');
    await expect(hint).toHaveTextContent(
      'Waiting for runner approval A-12. Runner approval A-13 was denied.'
    );
  },
};

/** @type {StoryObj<typeof JobActions>} */
export const OwnerSkipsRunnerApproval = {
  render: () => waiting(approvals),
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /^Run again:/ }));
    const dialog = await canvas.findByRole('dialog', { name: 'Run again?' });
    await expect(dialog).toHaveTextContent(
      'releases the job without waiting for runner approval'
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
  },
};

/** @type {StoryObj<typeof JobActions>} */
export const WaitsForWhatNobodySkips = {
  render: () =>
    waiting([{ kind: 'packages', id: 'ap_3', ref: 'A-14', state: 'pending' }]),
  play: async ({ canvas }) => {
    const again = canvas.getByRole('button', { name: /^Run again:/ });
    await expect(again).toHaveAttribute('aria-disabled', 'true');
    await userEvent.hover(again);
    const hint = await canvas.findByRole('tooltip');
    await expect(hint).toHaveTextContent('Waiting for approval A-14.');
  },
};

/** @type {StoryObj<typeof JobActions>} */
export const InDialog = {
  render: () =>
    html`<${Modal} open title=${job.title} onClose=${() => {}}>
        <${JobActions}
          labelled
          job=${{ ...job, state: 'running' }}
          reload=${() => {}}
        />
      <//>
      <${ConfirmHost} />`,
  play: async ({ canvas }) => {
    const cancel = await canvas.findByRole('button', { name: 'Cancel job' });
    const post = api.post;
    const send = fn(async () => ({}));
    api.post = send;
    try {
      await userEvent.click(cancel);
      const dialog = await canvas.findByRole('alertdialog', {
        name: `Cancel “${job.title}”?`,
      });
      await expect(dialog).toHaveTextContent('stops any running work');
      await expect(dialog).toHaveTextContent('keeps the job’s branch');
      await expect(
        within(dialog).getByRole('button', { name: 'Keep running' })
      ).toHaveFocus();
      await userEvent.keyboard('{Enter}');
      await expect(send).not.toHaveBeenCalled();
      await expect(cancel).toHaveFocus();
      await userEvent.click(cancel);
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Cancel job' })
      );
      await expect(send).toHaveBeenCalledExactlyOnceWith(
        '/jobs/j_demo/cancel',
        {}
      );
    } finally {
      api.post = post;
    }
  },
};

/** @type {StoryObj<typeof JobActions>} */
export const CancelledRow = {
  render: () =>
    html`<${JobActions}
      job=${{ ...job, state: 'cancelled' }}
      reload=${() => {}}
    />`,
  play: async ({ canvas }) => {
    const menu = canvas.queryByRole('button', {
      name: `Actions for ${job.title}`,
    });
    if (menu) {
      await userEvent.click(menu);
    }
    const again = canvas.getByRole('button', {
      name: `Run again: ${job.title}`,
    });
    await expect(again).not.toHaveClass('primary');
    if (menu) {
      await expect(again).toHaveTextContent('Run again');
    } else {
      again.focus();
      const hint = await canvas.findByRole('tooltip');
      await expect(hint).toHaveTextContent('Run again');
    }
  },
};

/** @type {StoryObj<typeof JobsTable>} */
export const CancelInPlace = {
  render: () => {
    const rows = signal(
      Array.from({ length: 36 }, (_, i) => ({
        ...job,
        id: `j_${i}`,
        title: `Build ${i}`,
        state: 'running',
      }))
    );
    /**
     * Simulate a fresh queue snapshot after cancellation.
     * @returns {VNode} Markup for the jobs table.
     */
    const Queue = () =>
      html`<${JobsTable}
          active
          projects=${[]}
          list=${rows.value}
          reload=${async () => {
            rows.value = rows.value.filter(row => row.id !== 'j_17');
          }}
        /><${ConfirmHost} />`;
    return html`<${Queue} />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const original = api.post;
    api.post = async () => ({});
    try {
      const button = canvas.getByRole('button', {
        name: 'Cancel job Build 17',
      });
      // The next row takes focus, not its button: a held key stops there.
      const next = canvas
        .getByRole('button', { name: 'Cancel job Build 18' })
        .closest('tr');
      button.scrollIntoView({ block: 'center' });
      const top = window.scrollY;
      await expect(top).toBeGreaterThan(0);
      await userEvent.click(button);
      const dialog = await canvas.findByRole('alertdialog');
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Cancel job' })
      );
      await waitFor(() => expect(button).not.toBeInTheDocument());
      await expect(next).toHaveFocus();
      await expect(window.scrollY).toBe(top);
    } finally {
      api.post = original;
    }
  },
};
