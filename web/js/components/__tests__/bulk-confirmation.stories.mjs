import { expect, userEvent, within } from 'storybook/test';

import { runBatch } from '../../lib/bulk.mjs';
import { html } from '../../lib/html.mjs';
import { BulkFooter, BulkTargets } from '../bulk-confirmation.mjs';
import { BulkDialog } from '../bulk-dialog.mjs';
import { BulkConfirmation } from '../dialog.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

/** @type {Meta<typeof BulkConfirmation>} */
export default {
  title: 'Data/BulkConfirmation',
  component: BulkConfirmation,
  subcomponents: { BulkDialog, BulkFooter, BulkTargets },
};

const suggestion = {
  title: 'Restored bulk drafts can still report default values',
  detail: 'Keep the submitted values available while refreshing the draft.',
};
const suggestions = [
  suggestion,
  {
    title: 'Describe permission failures in the editor',
    detail: 'Keep the draft open when a write is denied.',
  },
  {
    title: 'Check the destination before retrying',
    detail: 'Use the branch from the latest queue response.',
  },
  {
    title: 'Keep keyboard focus on the active row',
    detail: 'Restore focus after the list refreshes.',
  },
];

/** @type {StoryObj} */
export const OneItem = {
  render: () =>
    html`<${BulkDialog}
      count=${1}
      total=${1}
      close=${() => {}}
      remove=${{
        label: 'Accept',
        noun: 'suggestion',
        danger: false,
        description: 'Future jobs can use the accepted suggestion.',
        items: () => [suggestion],
        run: async () => {},
      }}
    />`,
  play: async ({ canvas }) => {
    const modal = await canvas.findByRole('dialog');
    const dialog = within(modal);
    await expect(dialog.queryByRole('radio')).toBeNull();
    await expect(
      dialog.getByRole('heading', { name: 'Affected items 1' })
    ).toBeVisible();
    await expect(dialog.getByRole('listitem')).toHaveTextContent(
      suggestion.title
    );
    await expect(
      dialog.getByRole('button', { name: 'Accept suggestion' })
    ).toBeEnabled();
  },
};

/** @type {StoryObj} */
export const ManyItems = {
  render: () =>
    html`<${BulkConfirmation}
      title="Remove failed entries?"
      description="These entries leave the merge queue, keeping their jobs and branches."
      items=${Array.from({ length: 12 }, (_, i) => ({
        title: suggestions[i % suggestions.length].title,
        detail: i % 2 ? 'Integration checks failed' : 'Review needs changes',
      }))}
      confirmLabel="Remove 12 entries"
      danger
      close=${() => {}}
      submit=${() => {}}
    />`,
  play: async ({ canvas }) => {
    const list = await canvas.findByRole('list', { name: 'Affected items 12' });
    list.focus();
    await expect(list).toHaveFocus();
    await expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
  },
};

/** @type {StoryObj} */
export const TwoScopes = {
  render: () =>
    html`<${BulkDialog}
      count=${1}
      total=${4}
      close=${() => {}}
      remove=${{
        label: 'Accept',
        noun: 'suggestion',
        danger: false,
        description: 'Future jobs can use the accepted suggestions.',
        items: (/** @type {boolean} */ all) =>
          all ? suggestions : [suggestion],
        run: async () => {},
      }}
    />`,
  play: async ({ canvas }) => {
    const dialog = await canvas.findByRole('dialog');
    const selected = within(dialog).getByRole('radio', { name: 'Selected 1' });
    selected.focus();
    await userEvent.keyboard('{ArrowDown}');
    await expect(
      within(dialog).getByRole('radio', { name: 'All matching filters 4' })
    ).toBeChecked();
    await expect(within(dialog).getAllByRole('listitem')).toHaveLength(4);
    await expect(
      within(dialog).getByRole('button', { name: 'Accept 4 suggestions' })
    ).toBeEnabled();
    await expect(dialog.scrollWidth).toBeLessThanOrEqual(
      dialog.clientWidth + 1
    );
  },
};

/** @type {StoryObj} */
export const PartialFailure = {
  render: () =>
    html`<${BulkDialog}
      count=${4}
      total=${4}
      close=${() => {}}
      remove=${{
        label: 'Remove',
        noun: 'entry',
        plural: 'entries',
        description:
          'These entries leave the merge queue, keeping their jobs and branches.',
        items: () => suggestions,
        run: () =>
          runBatch(suggestions, async row => {
            if (row === suggestions[1]) {
              throw new Error(
                'The entry changed while you were reviewing it. Close and review the queue again.'
              );
            }
          }),
      }}
    />`,
  play: async ({ canvas }) => {
    const modal = await canvas.findByRole('dialog');
    const dialog = within(modal);
    const submit = dialog.getByRole('button', { name: 'Remove 4 entries' });
    await userEvent.click(submit);
    const alert = await dialog.findByRole('alert');
    await expect(alert).toHaveTextContent('Item 2 of 4 failed. 1 completed.');
    await expect(submit).toBeDisabled();
  },
};
