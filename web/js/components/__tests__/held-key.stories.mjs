import { useState } from 'preact/hooks';
import { expect, mocked, spyOn, userEvent, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { useKeepFocus } from '../../lib/list-focus.mjs';
import { MergeList } from '../../pages/queue/merge-panel.mjs';
import { ActionButton } from '../buttons/action-button.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { entry, lane, openQueue } from './merge-fixtures.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof ActionButton>} */
export default {
  title: 'Actions/HeldKey',
  component: ActionButton,
};

const failed = Array.from({ length: 4 }, (_, i) =>
  entry(`j_failed_${i}`, 'failed', {
    reason: 'VespiaryError: Target kept moving.',
    tries: { used: 4, limit: 4 },
    ci: { state: 'none' },
  })
);

/** @returns {any[]} The commands the story's daemon got */
const sent = () =>
  mocked(api.post).mock.calls.map(call => /** @type {any} */ (call[1]));

/**
 * The queue as the page shows it: a retried entry waits again.
 * @returns {VNode} Markup for the merge list.
 */
const Queue = () => {
  useKeepFocus();
  const [entries, setEntries] = useState(failed);
  /** Reads the queue again. */
  const reload = async () => {
    const retried = new Set(sent().map(body => body.id));
    setEntries(
      failed.map(e =>
        retried.has(e.id) ? entry(e.id, 'waiting', { title: e.title }) : e
      )
    );
  };
  return html`<${MergeList}
      projects=${[{ id: 'project', name: 'Dashboard', sourceKind: 'git' }]}
      resource=${{ data: [lane(entries)], reload }}
    /><${ConfirmHost} />`;
};

/**
 * A failed row's Retry acts at once. Enter held on it retries that row only:
 * the next row takes focus, not its Retry.
 *
 * @type {StoryObj<typeof ActionButton>}
 */
export const RetryOfAFailedRow = {
  beforeEach: ({ canvasElement }) => {
    const post = spyOn(api, 'post').mockResolvedValue({ ok: true });
    const close = openQueue(canvasElement, failed, '&state=failed');
    return () => {
      close();
      post.mockRestore();
    };
  },
  render: () => html`<${Queue} />`,
  play: async ({ canvas }) => {
    const user = userEvent.setup({ delay: 30 });
    const retries = () => canvas.queryAllByRole('button', { name: /^Retry R/ });
    await waitFor(() => expect(retries()).toHaveLength(4));
    retries()[0].focus();
    await user.keyboard('{Enter>40/}');
    await waitFor(() => expect(retries()).toHaveLength(3));
    await expect(sent()).toEqual([
      expect.objectContaining({ action: 'retry', id: 'j_failed_0' }),
    ]);
    await expect(document.activeElement?.localName).toBe('tr');
    await user.keyboard('{Enter>12/}');
    await expect(retries()).toHaveLength(3);
  },
};

/**
 * A list without keys: the button of a row that goes stands for the next.
 * @returns {VNode} Markup for the action button.
 */
const Reused = () => {
  const [rows, setRows] = useState(['Build', 'Review', 'Deploy', 'Check']);
  return html`<ul class="stack">
    ${rows.map(
      row =>
        html`<li class="row">
          ${row}
          <${ActionButton}
            class="small"
            label=${`Remove ${row}`}
            onClick=${() => setRows(rows.filter(other => other !== row))}
            >Remove<//
          >
        </li>`
    )}
  </ul>`;
};

/**
 * Where a row's button stays and only its row changes under it, focus never
 * moves. A held Enter still removes one row, and a new press the next.
 *
 * @type {StoryObj<typeof ActionButton>}
 */
export const RowsThatReuseTheButton = {
  render: () => html`<${Reused} />`,
  play: async ({ canvas }) => {
    const user = userEvent.setup({ delay: 30 });
    canvas.getByRole('button', { name: 'Remove Build' }).focus();
    await user.keyboard('{Enter>12/}');
    await expect(canvas.getAllByRole('listitem')).toHaveLength(3);
    await expect(
      canvas.getByRole('button', { name: 'Remove Review' })
    ).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(canvas.getAllByRole('listitem')).toHaveLength(2)
    );
  },
};
