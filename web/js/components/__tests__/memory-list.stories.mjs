import { expect, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { MemoryPage } from '../../pages/memory.mjs';
import { MemoryList } from '../memory-list.mjs';
/** @import {Meta} from '@storybook/preact-vite' */
const note = {
  id: 'one',
  title: 'Running tests',
  body: 'The integration suite uses a disposable database.',
  tags: ['testing', 'database'],
  status: 'active',
  source: 'person',
  pinned: true,
  uses: 8,
};
/** @type {Meta<typeof MemoryList>} */
export default {
  title: 'Memory/List',
  component: MemoryList,
  args: {
    items: [
      note,
      {
        ...note,
        id: 'two',
        sourceJobId: 'j_example',
        projectName: 'Dashboard',
        source: 'agent',
        title: 'Package layout',
        body: 'Shared controls live in web/js/components.',
        status: 'pending',
        pinned: false,
        uses: 0,
      },
    ],
    editable: true,
    edit: () => {},
    change: () => {},
  },
};
export const Review = {};
export const Reader = { args: { editable: false } };
export const Empty = { args: { items: [] } };

/** @type {import('@storybook/preact-vite').StoryObj<typeof MemoryPage>} */
export const EditPersonal = {
  render: () => html`<${MemoryPage} />`,
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async input =>
      Response.json(
        String(input).endsWith('/projects')
          ? { projects: [] }
          : { items: [note], total: 1, admin: false, personal: true }
      );
    return () => {
      globalThis.fetch = real;
    };
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('tab', { name: 'Mine' }));
    const edit = await canvas.findByRole('button', { name: 'Edit' });
    await userEvent.click(edit);
    await expect(canvas.getByDisplayValue(note.body)).toBeVisible();
  },
};
