import { useState } from 'preact/hooks';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { DraftProvider, DraftTitle } from '../draft-status.mjs';
import { JobActions } from '../job-actions.mjs';
import { PriorityBadge, PriorityDialog } from '../job-priority.mjs';
import { JobModelButton } from '../model-picker.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** A queued job as GET /queue lists it, raised above the rest. */
const JOB = {
  id: 'j_01ma29xsncq7zacrbqwq90',
  title: 'Fix the flaky checkout total test',
  state: 'queued',
  kind: 'task',
  projectId: 'p_01ma1x',
  provider: 'codex',
  model: 'gpt-5.5',
  priority: 2,
  updatedAt: 123,
  position: 1,
};

/** @type {Meta<typeof PriorityBadge>} */
export default {
  title: 'Data/JobPriority',
  component: PriorityBadge,
  subcomponents: { PriorityDialog },
  render: () =>
    html`<p>
        ${JOB.title} <${PriorityBadge} priority=${900} />
        <${PriorityBadge} priority=${2} />
        <${PriorityBadge} priority=${-1} />
        <${PriorityBadge} priority=${0} />
      </p>
      <${JobModelButton} job=${JOB} />
      <${JobActions} job=${JOB} reload=${() => {}} project="acme-web" />`,
};

/**
 * All four tiers have badges with their stored number in the tooltip. The move buttons say a move can change the priority, and the
 * priority itself changes in a small dialog.
 *
 * @type {StoryObj<typeof PriorityBadge>}
 */
export const QueuedJob = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const [tier, value] of [
      ['P0', 900],
      ['P1', 2],
      ['P2', 0],
      ['P3', -1],
    ]) {
      const badge = canvas.getByText(String(tier));
      await expect(badge).toHaveTextContent(
        `${tier}, Priority ${value}. Larger numbers run first.`
      );
    }
    const normal = canvas.getByText('P2');
    normal.focus();
    await expect(normal).toHaveFocus();
    await expect(canvas.getByRole('tooltip')).toHaveTextContent('Priority 0');

    const menu = canvas.queryByRole('button', { name: /^Actions for / });
    if (menu) {
      menu.focus();
      await userEvent.keyboard('{Enter}');
    }
    const up = canvas.getByRole('button', { name: `Move up: ${JOB.title}` });
    await expect(
      canvas.getAllByRole('button', { name: /^Move / })
    ).toHaveLength(4);
    const model = canvas.getByRole('button', {
      name: `Model of ${JOB.title} · 5.5`,
    });
    await expect(model).toHaveAccessibleDescription('codex · gpt-5.5');
    await expect(model.querySelector('.integration-icon')).toBeTruthy();
    await expect(model).toHaveAttribute('aria-haspopup', 'dialog');
    for (const action of ['Priority', 'Park']) {
      const button = canvas.getByRole('button', {
        name: new RegExp(`^${action} .*${JOB.title}`),
      });
      // Its name says it all.
      await expect(button).not.toHaveAccessibleDescription();
      await expect(button.querySelector('svg')).toBeTruthy();
    }
    await expect(
      canvas.getByRole('button', { name: `Cancel job ${JOB.title}` })
    ).toBeVisible();
    await expect(up).toHaveAccessibleDescription(/takes its priority/);

    await userEvent.click(
      canvas.getByRole('button', { name: `Priority of ${JOB.title}` })
    );
    const dialog = await within(document.body).findByRole('dialog', {
      name: 'Job priority',
    });
    await expect(within(dialog).getByLabelText(/Priority/)).toHaveValue(2);
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
  },
};

/**
 * Opens the editor from the job page, where the rare actions sit in a menu.
 *
 * @param {any} canvas - The story's queries
 * @returns {Promise<void>} Settles once it was asked for
 */
const editPriority = async canvas => {
  await userEvent.click(canvas.getByRole('button', { name: 'More actions' }));
  await userEvent.click(
    canvas.getByRole('button', { name: `Priority of ${JOB.title}` })
  );
};

/** @type {StoryObj<typeof PriorityBadge>} */
export const CancelledPriorityEdit = {
  render: () =>
    html`<${DraftProvider} scope="cancelled-priority">
      <${DraftTitle} title="Queue" />
      <${JobActions} labelled job=${JOB} reload=${() => {}} />
    <//>`,
  play: async ({ canvas }) => {
    for (const leave of ['Cancel', 'Close']) {
      await editPriority(canvas);
      const editor = await canvas.findByRole('dialog', {
        name: 'Job priority',
      });
      const dialog = within(editor);
      const input = dialog.getByRole('spinbutton', { name: 'Priority' });
      await expect(input).toHaveValue(2);
      await userEvent.clear(input);
      await userEvent.type(input, '65');
      await waitFor(() => expect(document.title).toMatch(/unsaved/i));
      await userEvent.click(dialog.getByRole('button', { name: leave }));
      await waitFor(() => expect(document.title).not.toMatch(/unsaved/i));
    }
  },
};

/** @type {() => void} */
let startJob;

/** @type {StoryObj<typeof PriorityBadge>} */
export const JobStartsDuringPriorityEdit = {
  render: () => {
    const [state, setState] = useState(JOB.state);
    startJob = () => setState('running');
    return html`<${DraftProvider} scope="started-priority">
      <${DraftTitle} title="Queue" />
      <${JobActions} labelled job=${{ ...JOB, state }} reload=${() => {}} />
    <//>`;
  },
  play: async ({ canvas }) => {
    await editPriority(canvas);
    const input = await canvas.findByRole('spinbutton', { name: 'Priority' });
    await userEvent.type(input, '5');
    await waitFor(() => expect(document.title).toMatch(/unsaved/i));
    startJob();
    await waitFor(() => expect(document.title).not.toMatch(/unsaved/i));
    await expect(canvas.queryByRole('dialog')).toBeNull();
  },
};

/** @type {StoryObj<typeof PriorityBadge>} */
export const PendingPrioritySave = {
  render: () => html`<${JobActions} labelled job=${JOB} reload=${() => {}} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const pending = Promise.withResolvers();
    const post = api.post;
    const send = fn(() => pending.promise);
    api.post = send;
    try {
      await editPriority(canvas);
      const dialog = await canvas.findByRole('dialog', {
        name: 'Job priority',
      });
      const fields = within(dialog);
      const input = fields.getByRole('spinbutton', { name: 'Priority' });
      const save = fields.getByRole('button', { name: 'Set priority' });
      await userEvent.clear(input);
      await userEvent.type(input, '65');
      await userEvent.click(save);
      await expect(send).toHaveBeenCalledExactlyOnceWith(
        `/jobs/${JOB.id}/priority`,
        { priority: 65 },
        { headers: { 'if-match': '123' } }
      );
      await expect(input).toBeDisabled();
      await expect(save).toBeDisabled();
      input.closest('form')?.requestSubmit();
      await expect(send).toHaveBeenCalledTimes(1);
      /** @type {HTMLDialogElement} */ (dialog).requestClose();
      await expect(dialog).toBeVisible();
      await userEvent.type(input, '89');
      await expect(input).toHaveValue(65);
      pending.resolve({});
      await waitFor(() => expect(canvas.queryByRole('dialog')).toBeNull());
    } finally {
      pending.resolve({});
      api.post = post;
    }
  },
};
