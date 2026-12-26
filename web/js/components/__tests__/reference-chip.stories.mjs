import { useState } from 'preact/hooks';
import { expect, fireEvent, userEvent, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { CommentList } from '../../pages/job/comments.mjs';
import { JobHeader } from '../../pages/job/job-header.mjs';
import { ChatMessageItem } from '../chat/message.mjs';
import {
  IssueLinks,
  ReferenceChip,
  ReferenceMark,
} from '../reference-chip.mjs';

/** @import { resolveReference } from '../reference-chip.mjs' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { Reference } from '../../lib/references.d.ts' */
/** @type {Reference} */
const issue = {
  title: 'Update the project overview',
  path: 'example/dashboard',
  host: 'github',
  kind: 'issue',
  key: '12',
  url: 'https://github.com/example/dashboard/issues/12',
  state: 'open',
  labels: ['dashboard', 'bug'],
  body: 'The current overview omits the linked issues.',
  assignee: 'alice',
};

/** @type {Meta<typeof ReferenceChip>} */
export default {
  title: 'Components/ReferenceChip',
  component: ReferenceChip,
  subcomponents: { IssueLinks, ReferenceMark },
  args: { refText: issue.url, initial: issue, resolve: async () => issue },
};

export const Open = {};
export const Closed = { args: { initial: { ...issue, state: 'closed' } } };
export const Merged = {
  args: {
    refText: 'https://gitlab.com/example/dashboard/-/merge_requests/12',
    initial: {
      ...issue,
      host: 'gitlab',
      state: 'merged',
      kind: 'pull',
      url: 'https://gitlab.com/example/dashboard/-/merge_requests/12',
    },
  },
};
export const Person = {
  args: {
    refText: '@pe_test',
    initial: {
      id: 'pe_test',
      title: 'Alice',
      url: '#/profile/pe_test',
      roles: ['Owner'],
    },
  },
};
export const Inaccessible = {
  args: { initial: undefined, resolve: async () => null },
  play: async (/** @type {{canvas:any}} */ { canvas }) => {
    const link = canvas.getByRole('link');
    await userEvent.hover(link);
    await expect(link).toHaveTextContent(issue.url);
    await expect(canvas.queryByRole('tooltip')).toBeNull();
  },
};
export const HoverCard = {
  args: {
    resolve: async () => ({ ...issue, body: '<img src=x onerror=alert(1)>' }),
  },
  play: async (/** @type {{canvas:any}} */ { canvas }) => {
    const link = canvas.getByRole('link');
    await userEvent.hover(link);
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent('Assignee · alice');
    await expect(tip).toHaveTextContent('Labels · dashboard, bug');
    const hostile = await canvas.findByText('<img src=x onerror=alert(1)>');
    await expect(hostile).toBeVisible();
    await expect(tip.querySelector('img')).toBeNull();
  },
};
export const SeveralLinkedIssues = {
  render: () =>
    html`<${JobHeader}
      job=${{
        id: 'j_test',
        title: 'Improve dashboard job links',
        provider: 'codex',
        state: 'queued',
        links: {
          issues: [
            issue,
            {
              ...issue,
              key: '18',
              url: 'https://github.com/example/dashboard/issues/18',
              state: 'closed',
              title: 'Fix empty state',
            },
            {
              ...issue,
              key: '33',
              url: 'https://github.com/example/dashboard/pull/33',
              kind: 'pull',
              state: 'merged',
              title: 'Add issue links',
            },
          ],
        },
      }}
    />`,
};

const comments = ['Plain comment', '**Formatted comment**'].map(
  (text, index) => ({
    id: String(index),
    text,
    author: 'Alice',
    createdAt: Date.now(),
  })
);

export const StoredCommentBodies = {
  render: () => html`<${CommentList} rows=${comments} />`,
  play: async (/** @type {{canvas:any}} */ { canvas }) => {
    for (const { text } of comments) {
      const body = await canvas.findByText(text.replaceAll('*', ''));
      await expect(body).toBeVisible();
      if (text.startsWith('**')) {
        await expect(body.tagName).toBe('STRONG');
      }
    }
  },
};

const destinations = new Map([
  ['gitlab:acme/test#42', 'https://gitlab.com/acme/test/-/issues/42'],
  ['github:acme/test#42', 'https://github.com/acme/test/issues/42'],
  ['acme/private#42', null],
]);

export const ProgressReferences = {
  beforeEach: () => {
    const get = api.get;
    api.get = /** @type {any} */ (
      async (/** @type {string} */ path) => {
        const ref =
          new URL(path, location.origin).searchParams.get('ref') ?? '';
        const url = destinations.get(ref);
        return {
          item: url
            ? {
                ...issue,
                url,
                host: ref.split(':')[0],
                path: 'acme/test',
                key: '42',
              }
            : null,
        };
      }
    );
    return () => {
      api.get = get;
    };
  },
  render: () =>
    html`<ul>
      <${ChatMessageItem}
        message=${{
          id: 1,
          direction: 'out',
          kind: 'progress',
          parts: [],
          createdAt: Date.now(),
          text: [...destinations.keys()].join('\n'),
        }}
      />
    </ul>`,
  play: async (/** @type {{canvas:any}} */ { canvas }) => {
    await userEvent.click(canvas.getByText('3 updates'));
    await waitFor(() => expect(canvas.getAllByRole('link')).toHaveLength(2));
    const links = canvas.getAllByRole('link');
    for (const [ref, url] of destinations) {
      if (url) {
        await expect(
          links.some(
            (/** @type {HTMLAnchorElement} */ link) => link.href === url
          )
        ).toBe(true);
      } else {
        const plain = canvas.getByText(ref);
        await expect(plain.closest('a')).toBeNull();
      }
    }
  },
};

/** @type {StoryObj<typeof ReferenceChip>} */
export const ProjectChange = {
  render: () => {
    const [project, setProject] = useState('first');
    return html`<button onClick=${() => setProject('second')}>
        Change project
      </button>
      <${ReferenceChip}
        refText=${issue.url}
        project=${project}
        resolve=${resolveForProject}
      />`;
  },
  play: async ({ canvas }) => {
    const link = canvas.getByRole('link');
    await userEvent.hover(link);
    const tooltip = await canvas.findByRole('tooltip');
    await expect(tooltip).toHaveTextContent(issue.title);
    await fireEvent.click(
      canvas.getByRole('button', { name: 'Change project' })
    );
    await waitFor(() => expect(canvas.queryByRole('tooltip')).toBeNull());
  },
};

/** @type {typeof resolveReference} */
const resolveForProject = async (_ref, _signal, project) =>
  project === 'first' ? issue : new Promise(() => {});
