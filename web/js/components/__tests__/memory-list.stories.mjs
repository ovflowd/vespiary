import { expect, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { MemoryPage } from '../../pages/memory.mjs';
import { MemoryList } from '../memory-list.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */
const project = {
  id: 'p_app',
  name: 'Dashboard',
  sourceKind: 'git',
  source: 'git@example.com:dashboard.git',
};
const note = {
  id: 'one',
  title: 'Running tests',
  body: 'The integration suite uses a disposable database.',
  tags: ['sales, EU', 'beta'],
  status: 'active',
  source: 'person',
  author: 'person:person_story',
  scope: 'person',
  pinned: true,
  uses: 8,
  lastUsed: Date.now() - 3500000,
};
const suggestion = {
  ...note,
  id: 'two',
  sourceJobId: 'j_example',
  projectId: project.id,
  projectName: project.name,
  scope: 'project',
  source: 'agent',
  author: 'worker',
  title: 'Package layout',
  body: 'Shared controls live in web/js/components.',
  status: 'pending',
  pinned: false,
  uses: 0,
  lastUsed: null,
};
const shared = {
  ...note,
  id: 'three',
  scope: 'shared',
  title: 'Release checklist',
  pinned: false,
  body: 'Check the changelog.\nRun the test suite.\nBuild the documentation.\nPublish the release notes.',
};

/** @type {Meta<typeof MemoryList>} */
export default {
  title: 'Memory/List',
  component: MemoryList,
  args: {
    items: [note, { ...suggestion, needsReview: true }],
    admin: true,
    personal: true,
    edit: () => {},
    change: () => {},
  },
};

/** @type {StoryObj<typeof MemoryList>} */
export const Review = {
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/Needs review/)).toBeVisible();
  },
};
export const Reader = { args: { admin: false, personal: false } };

/** Mock the paged command API, including unfiltered counts.
 * @param {any[]} records - Initial notes
 * @param {boolean} [admin] - Owner controls
 * @returns {StoryObj<typeof MemoryPage>} Full page story
 */
const page = (records, admin = true) => ({
  render: () => html`<${MemoryPage} />`,
  beforeEach: () => {
    const real = globalThis.fetch;
    let rows = [...records];
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith('/projects')) {
        return Response.json({ projects: [project] });
      }
      if (String(input).endsWith('/people')) {
        return Response.json({
          people: [{ id: 'person_story', name: 'Claudio' }],
        });
      }
      const q = JSON.parse(String(init?.body));
      if (q.action === 'retrieve') {
        return Response.json({ matches: [note], tokens: 245, budget: 2000 });
      }
      if (q.action === 'create') {
        return Response.json(
          {
            error: {
              code: 'E_INVALID',
              message: 'Possible credential in reference text.',
            },
          },
          { status: 400 }
        );
      }
      if (q.action === 'update') {
        rows = rows.map(item => (item.id === q.id ? { ...item, ...q } : item));
        return Response.json({ ids: [q.id] });
      }
      if (q.action === 'approve') {
        rows = rows.map(item =>
          item.id === q.id ? { ...item, status: 'active' } : item
        );
        return Response.json({ ids: [q.id] });
      }
      const filtered = rows.filter(
        m =>
          (!q.status || m.status === q.status) &&
          (!q.scope || m.scope === q.scope) &&
          (!q.search || m.title.includes(q.search)) &&
          (!q.tags ||
            q.tags.every((/** @type {string} */ t) => m.tags.includes(t)))
      );
      const counts = rows.map(({ scope, status, projectId }) => ({
        scope,
        status,
        projectId,
        count: 1,
      }));
      return Response.json({
        items: filtered.slice(q.offset ?? 0, (q.offset ?? 0) + q.limit),
        total: filtered.length,
        facets: { tags: note.tags, counts },
        admin,
        personal: true,
      });
    };
    return () => {
      globalThis.fetch = real;
    };
  },
});

/** @type {StoryObj<typeof MemoryPage>} */
export const Empty = {
  ...page([]),
  play: async ({ canvas }) => {
    await canvas.findByText('No memories yet');
    await waitFor(() =>
      expect(
        canvas.getAllByRole('button', { name: 'New memory' })
      ).toHaveLength(2)
    );
  },
};

/** @type {StoryObj<typeof MemoryPage>} */
export const SuggestionsPending = {
  ...page([note, suggestion, shared]),
  play: async ({ canvas }) => {
    const pending = await canvas.findByRole('button', { name: /Suggested 1/ });
    await userEvent.click(pending);
    await canvas.findByRole('button', { name: 'Discard' });
    await expect(canvas.getByRole('button', { name: 'Accept' })).toBeVisible();
  },
};

/** @type {StoryObj<typeof MemoryPage>} */
export const EditPersonal = {
  ...page([note, shared], false),
  play: async ({ canvas }) => {
    const mine = await canvas.findByRole('button', { name: /Mine 1/ });
    await expect(
      canvas.queryByRole('button', { name: 'Edit Release checklist' })
    ).toBeNull();
    await userEvent.click(mine);
    const edit = await canvas.findByRole('button', {
      name: 'Edit Running tests',
    });
    await userEvent.click(edit);
    const body = canvas.getByDisplayValue(note.body);
    await userEvent.type(body, ' Edited');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    const edited = await canvas.findByText(`${note.body} Edited`);
    await expect(edited).toBeVisible();
    await expect(canvas.getByText('sales, EU')).toBeVisible();
  },
};

/** @type {StoryObj<typeof MemoryPage>} */
export const ManyItems = {
  ...page(
    Array.from({ length: 40 }, (_, i) => ({
      ...note,
      id: String(i),
      title: `Note ${i + 1}`,
    }))
  ),
  play: async ({ canvas }) => {
    const next = await canvas.findByRole('button', { name: 'Load older' });
    next.scrollIntoView();
    await canvas.findByText('Note 19');
    await expect(canvas.getByText('Note 1')).toBeInTheDocument();
  },
};

/** @type {StoryObj<typeof MemoryPage>} */
export const NoMatches = {
  ...page([note]),
  play: async ({ canvas }) => {
    await canvas.findByText(note.title);
    await userEvent.type(canvas.getByRole('searchbox'), 'missing');
    await canvas.findByText('No memories match these filters');
    await expect(
      canvas.getByRole('button', { name: 'Clear filters' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof MemoryPage>} */
export const Narrow = {
  ...page([note, suggestion, shared]),
  globals: { viewport: { value: 'small' } },
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByText(note.title);
    const input = canvas.getByLabelText('Tags');
    await userEvent.type(input, 'sales, EU{Enter}beta{Enter}');
    await canvas.findByRole('button', { name: 'Remove beta' });
    const field = input.getBoundingClientRect();
    const button = canvas
      .getByRole('button', { name: 'Add' })
      .getBoundingClientRect();
    await expect(Math.abs(button.top - field.top)).toBeLessThan(2);
    await expect(canvasElement.scrollWidth).toBeLessThanOrEqual(
      canvasElement.clientWidth
    );
    await canvas.findByRole('button', { name: 'Show more' });
  },
};

/** @type {StoryObj<typeof MemoryPage>} */
export const Preview = {
  ...page([note]),
  play: async ({ canvas }) => {
    const open = await canvas.findByRole('button', {
      name: 'Preview retrieval',
    });
    await userEvent.click(open);
    await userEvent.type(
      canvas.getByLabelText(/Task description/),
      'Run integration tests'
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Preview' }));
    await canvas.findByText(/245 \/ 2000 tokens/);
  },
};

/** @type {StoryObj<typeof MemoryPage>} */
export const NewMemory = {
  ...page([note]),
  play: async ({ canvas }) => {
    await canvas.findByText(note.title);
    const create = await canvas.findByRole('button', { name: 'New memory' });
    await userEvent.click(create);
    await canvas.findByText(/Keep credentials/);
  },
};

/** @type {StoryObj<typeof MemoryPage>} */
export const CredentialWarning = {
  ...page([note]),
  play: async ({ canvas }) => {
    await canvas.findByText(note.title);
    const create = await canvas.findByRole('button', { name: 'New memory' });
    await userEvent.click(create);
    await userEvent.type(canvas.getByLabelText(/Title/), 'Access');
    await userEvent.type(
      canvas.getByLabelText(/Reference text/),
      'Review this note'
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await canvas.findByText(/Possible credential/);
    await expect(canvas.getByDisplayValue('Review this note')).toBeVisible();
  },
};

/** @type {StoryObj<typeof MemoryPage>} */
export const ReviewFirstSuggestion = {
  ...page([suggestion]),
  play: async ({ canvas }) => {
    const review = await canvas.findByRole('button', {
      name: 'Review suggestions',
    });
    await userEvent.click(review);
    const accept = await canvas.findByRole('button', { name: 'Accept' });
    await userEvent.click(accept);
    const reset = await canvas.findByRole('button', { name: 'Clear filters' });
    await userEvent.click(reset);
    await canvas.findByText(suggestion.title);
    await expect(canvas.queryByRole('button', { name: 'Accept' })).toBeNull();
  },
};
