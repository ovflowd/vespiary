import { expect, spyOn, userEvent } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { MemoryPage } from '../../pages/memory.mjs';
import { MemoryList } from '../memory-list.mjs';
/** @import {Meta} from '@storybook/preact-vite' */
const note = {
  id: 'one',
  title: 'Running tests',
  body: 'The integration suite uses a disposable database.',
  tags: ['sales, EU', 'beta'],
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
        needsReview: true,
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
/** @type {import('@storybook/preact-vite').StoryObj<typeof MemoryList>} */
export const Review = {
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/Needs review/)).toBeVisible();
  },
};
/** @type {import('@storybook/preact-vite').StoryObj<typeof MemoryList>} */
export const Author = {
  args: { items: [{ ...note, author: 'person:pe_01ma4x5v3pxxekvtdmf97q' }] },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      people: [
        { id: 'pe_01ma4x5v3pxxekvtdmf97q', name: 'Rae', roles: ['member'] },
      ],
    });
    return () => get.mockRestore();
  },
  play: async ({ canvas }) => {
    const author = await canvas.findByRole('link', { name: 'Rae' });
    await expect(author).toHaveAccessibleDescription('Rae · member · Passkey');
  },
};
export const Reader = { args: { editable: false } };
export const Empty = { args: { items: [] } };

/** @type {import('@storybook/preact-vite').StoryObj<typeof MemoryPage>} */
export const EditPersonal = {
  render: () => html`<${MemoryPage} />`,
  beforeEach: () => {
    const real = globalThis.fetch;
    let saved = note;
    globalThis.fetch = async (input, init) => {
      const command = JSON.parse(String(init?.body ?? '{}'));
      if (command.action === 'update') {
        saved = { ...note, ...command };
        return Response.json({ ids: [note.id] });
      }
      return Response.json(
        String(input).endsWith('/projects')
          ? { projects: [] }
          : { items: [saved], total: 1, admin: false, personal: true }
      );
    };
    return () => {
      globalThis.fetch = real;
    };
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('tab', { name: 'Mine' }));
    const edit = await canvas.findByRole('button', { name: 'Edit' });
    await userEvent.click(edit);
    const body = canvas.getByDisplayValue(note.body);
    await userEvent.type(body, ' Edited');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    const edited = await canvas.findByText(`${note.body} Edited`);
    await expect(edited).toBeVisible();
    await expect(canvas.getByText('sales, EU · beta')).toBeVisible();
  },
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof MemoryPage>} */
export const Pagination = {
  render: () => html`<${MemoryPage} />`,
  beforeEach: () => {
    const real = globalThis.fetch;
    const items = Array.from({ length: 40 }, (_, i) => ({
      ...note,
      id: String(i),
      title: `Note ${i + 1}`,
    }));
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith('/projects')) {
        return Response.json({ projects: [] });
      }
      const { offset, limit } = JSON.parse(String(init?.body));
      await new Promise(resolve => requestAnimationFrame(resolve));
      return Response.json({
        items: items.slice(offset, offset + limit),
        total: items.length,
      });
    };
    return () => {
      globalThis.fetch = real;
    };
  },
  play: async ({ canvas }) => {
    const next = await canvas.findByRole('button', { name: 'Next' });
    await userEvent.click(next);
    const second = await canvas.findByText('Note 19');
    await expect(second).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Previous' }));
    const first = await canvas.findByText('Note 1');
    await expect(first).toBeVisible();
  },
};
