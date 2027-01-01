import { expect, fn, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import {
  MemoryActions,
  MemoryAuthor,
  MemoryCard,
  MemoryMeta,
  MemoryRepeats,
  MemoryTags,
  MemoryWarnings,
} from '../memory-card.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const item = {
  id: 'mem_example',
  title: 'Running tests',
  body: 'The integration suite uses a disposable database.',
  tags: ['tests'],
  scope: 'project',
  projectName: 'website',
  status: 'pending',
  author: 'worker',
  source: 'agent',
  sourceJobId: 'j_0000000000000000000001',
  sourceJobTitle: 'Speed up the package build',
};
const change = fn();

/** @type {Meta<typeof MemoryCard>} */
export default {
  title: 'Memory/Card',
  component: MemoryCard,
  subcomponents: {
    MemoryActions,
    MemoryMeta,
    MemoryTags,
    MemoryAuthor,
    MemoryWarnings,
    MemoryRepeats,
  },
  args: { item },
  render: args =>
    html`<${MemoryCard}
      ...${args}
      actions=${html`<${MemoryActions} item=${args.item} edit=${fn()} change=${change} />`}
    />`,
};

/** @typedef {StoryObj<typeof MemoryCard>} Story */

/** @type {Story} */
export const Suggestion = {
  play: async ({ canvas }) => {
    const discard = canvas.getByRole('button', {
      name: 'Discard Running tests',
    });
    await userEvent.click(discard);
    await expect(change).toHaveBeenLastCalledWith('reject', item);
    await expect(
      canvas.queryByRole('button', { name: 'Delete Running tests' })
    ).toBeNull();
  },
};

/** What to check first shows on the card, wherever the card is.
 * @type {Story} */
export const ToCheck = {
  args: {
    item: {
      ...item,
      needsReview: true,
      reviewerId: 'pe_example',
      repeats: { id: 'base', title: 'Build order' },
    },
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/^Needs review/)).toBeVisible();
    await expect(
      canvas.getByText(/Accepting or merging shares it/)
    ).toBeVisible();
    await expect(canvas.getByText(/Says nearly the same as/)).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Merge Running tests' })
    ).toBeVisible();
  },
};

/** @type {Story} */
export const Active = {
  args: { item: { ...item, status: 'active', pinned: true, uses: 2 } },
  play: async ({ canvas }) => {
    for (const name of ['Edit', 'Unpin', 'Archive', 'Delete']) {
      await expect(
        canvas.getByRole('button', { name: `${name} Running tests` })
      ).toBeVisible();
    }
  },
};

/** Without actions the card only shows, as in a question about it.
 * @type {Story} */
export const Shown = {
  render: args => html`<${MemoryCard} ...${args} />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Suggested by')).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: /Running tests$/ })
    ).toBeNull();
  },
};
