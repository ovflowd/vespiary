import { signal } from '@preact/signals';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { JobHeader } from '../../pages/job/job-header.mjs';
import { JobsTable } from '../../pages/queue.mjs';
import { ConfirmHost, Modal } from '../dialog.mjs';
import { JobActions } from '../job-actions.mjs';
import { Pagination } from '../pagination.mjs';
import { expectAttached } from './attached-pager.mjs';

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

/** @type {import('@storybook/preact-vite').StoryObj<typeof JobsTable>} */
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
    if (menu) {
      await userEvent.click(menu);
    }
    const cancel = await canvas.findByRole('button', {
      name: `Cancel job ${job.title}`,
    });
    cancel.focus();
    const hint = await canvas.findByRole('tooltip', { name: 'Cancel job' });
    await expect(hint).toBeVisible();
    const actions = canvas.getAllByRole('button');
    await expect(actions.at(-1)).toBe(cancel);
    const priority = canvas.getByRole('button', { description: 'Priority' });
    const reorder = canvas.getByRole('group', { name: 'Reorder' });
    const moves = within(reorder).getAllByRole('button');
    await expect(moves).toHaveLength(4);
    await expect(actions.indexOf(priority)).toBeLessThan(
      actions.indexOf(moves[0])
    );
    for (const button of [priority, cancel, ...moves]) {
      await expect(getComputedStyle(button).borderTopColor).toBe(
        'rgba(0, 0, 0, 0)'
      );
    }
    await expect(getComputedStyle(reorder).boxShadow).toContain('inset');
    await expect(getComputedStyle(moves[1]).borderInlineStartColor).not.toBe(
      'rgba(0, 0, 0, 0)'
    );
    await userEvent.keyboard('{Enter}');
    const dialog = await within(document.body).findByRole('dialog', {
      name: `Cancel “${job.title}”?`,
    });
    await expect(
      within(dialog).getByRole('button', { name: 'Cancel job' })
    ).toBeVisible();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Keep running' })
    );
  },
};

const following = { ...job, id: 'j_next', title: 'Verify the next deployment' };

/**
 * Simulates the jobs resource removing the preceding row from its response.
 * @param {'queued' | 'parked'} state - State of the edited job
 * @param {'Model' | 'Priority'} action - Draft to edit
 * @returns {import('@storybook/preact-vite').StoryObj<typeof JobsTable>} The refresh interaction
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
          : canvas.getByRole('button', { description: action })
      );
      const dialog = await canvas.findByRole('dialog');
      const fields = within(dialog);
      let input;
      if (action === 'Model') {
        await userEvent.click(
          fields.getByRole('button', { name: 'Provider default' })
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
          fields.getByRole('button', { name: 'Provider default' })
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
 * @returns {import('@storybook/preact-vite').StoryObj<typeof JobsTable>} The phone interaction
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
    await userEvent.click(first.getByRole('button', { description: action }));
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
    const button = canvas.getByRole('button', { name: /5\.5.*Read-only/ });
    await expect(button).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(button);
    await expect(canvas.queryByRole('dialog')).toBeNull();
  },
  render: () =>
    html`<${JobsTable}
      active=${false}
      list=${[{ ...job, state: 'succeeded', metadata: { model: 'gpt-5.5' } }]}
      projects=${[]}
      footer=${html`<${Pagination} page=${2} size=${50} total=${340} change=${() => {}} />`}
    />`,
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
    await expect(canvas.getAllByRole('button').at(-1)).toBe(remove);
    const moves = within(canvas.getByRole('group', { name: 'Reorder' }));
    const [first, second] = moves.getAllByRole('button');
    await expect(second.getBoundingClientRect().left).toBeCloseTo(
      first.getBoundingClientRect().right,
      0
    );
    await userEvent.click(remove);
    const dialog = await canvas.findByRole('dialog');
    await expect(dialog).toHaveTextContent('removes the job from the queue');
    await expect(
      within(dialog).getByRole('button', { name: 'Keep running' })
    ).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect(canvas.queryByRole('dialog')).toBeNull();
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
    await expect(
      canvas.getByRole('button', { name: /^Priority of / })
    ).toBeVisible();
  },
};

export const Finished = header('succeeded');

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
    const size = Number.parseFloat(
      getComputedStyle(cancel).getPropertyValue('--control-sm')
    );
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
      const dialog = await canvas.findByRole('dialog', {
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
    again.focus();
    const hint = await canvas.findByRole('tooltip', { name: 'Run again' });
    await expect(hint).toBeVisible();
  },
};
