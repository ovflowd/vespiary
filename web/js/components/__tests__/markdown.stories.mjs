import { useState } from 'preact/hooks';
import { expect, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { BoardCard } from '../../pages/orchestrator/board-card.mjs';
import { InlineCode, Markdown } from '../markdown.mjs';
import { CodeBlock } from '../markdown/code.mjs';
import { MARKDOWN_LIMITS } from '../markdown/limits.mjs';
import { Mermaid } from '../markdown/mermaid.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const TEXT = `# Deployment report

Moved CI to **Node 26**, fixed _two_ flaky tests and ~~dropped a workaround~~. :tada:

## Files

- [x] Update the lockfile
- [ ] Publish the changes
- Review \`ci.yml\`

> The coverage gate still holds.

> [!NOTE]
> The first build is slower.

> [!TIP]
> Use the cached dependencies.

> [!IMPORTANT]
> Keep the lockfile.

> [!WARNING]
> The runner restarts.

> [!CAUTION]
> Wait for the active jobs.

<details>
<summary>Details</summary>

This is visible when expanded.

</details>

\`\`\`js
// Test the result.
const result = await run("node --test");
\`\`\`

| File | Status | Lines |
| :--- | :----: | ----: |
| ci.yml | Updated | 12 |
| package.json | Added | 2 |

---

See [the pull request](https://github.com/ovflowd/vespiary/pull/1) or https://example.com.
![A remote chart](https://example.com/chart.png)
The existing pipeline stays up.[^pipeline]

[^pipeline]: CI runs on Node 24 and 26.`;

/** @type {Meta<typeof Markdown>} */
export default {
  title: 'Data/Markdown',
  component: Markdown,
  subcomponents: { InlineCode, CodeBlock, Mermaid },
  args: { source: TEXT },
};

/**
 * Captures the themed metrics and structure of the shared rich-text fixture.
 * @param {HTMLElement} element - Story root
 * @param {boolean} compact - Expected typography density
 */
const checkTheme = async (element, compact) => {
  const root = element.querySelector('.markdown');
  const heading = root?.querySelector('h3');
  const link = root?.querySelector('a');
  if (!root || !heading || !link) {
    throw new Error('Missing themed Markdown elements.');
  }
  const tone = document.documentElement.dataset.theme;
  const snapshot = {
    heading: getComputedStyle(heading).fontSize,
    link: getComputedStyle(link).color,
    elements: [
      ...root.querySelectorAll(
        'h3,h4,strong,em,s,input,blockquote,aside,details,summary,pre,table,hr,sup,.md-image-placeholder,.md-footnotes'
      ),
    ].map(node => node.classList[0] || node.tagName.toLowerCase()),
  };
  await expect(snapshot).toEqual({
    heading: compact ? '20px' : '26.4px',
    link: tone === 'dark' ? 'rgb(127, 178, 255)' : 'rgb(27, 95, 184)',
    elements: [
      'h3',
      'strong',
      'em',
      's',
      'h4',
      'input',
      'input',
      'blockquote',
      'md-alert',
      'md-alert-title',
      'md-alert',
      'md-alert-title',
      'md-alert',
      'md-alert-title',
      'md-alert',
      'md-alert-title',
      'md-alert',
      'md-alert-title',
      'details',
      'summary',
      'pre',
      'table',
      'hr',
      'md-image-placeholder',
      'sup',
      'md-footnotes',
    ],
  });
};

/** @type {StoryObj<typeof Markdown>} */
export const Rich = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('heading', { name: /deployment report/i })
    ).toBeVisible();
    await expect(canvas.getByRole('table')).toBeVisible();
    await expect(
      canvas.getByRole('checkbox', { name: 'Update the lockfile' })
    ).toBeDisabled();
    await expect(
      canvas.getByText('A remote chart', { exact: false })
    ).toBeVisible();
    await waitFor(() =>
      expect(canvasElement.querySelector('.hljs-keyword')).toBeTruthy()
    );
    await checkTheme(canvasElement, false);
  },
};

/** @type {StoryObj<typeof Markdown>} */
export const Compact = {
  args: { variant: 'compact', stickyHeader: true, softBreaks: true },
  play: async ({ canvasElement }) => {
    await checkTheme(canvasElement, true);
  },
};

/** @type {StoryObj<typeof Markdown>} */
export const Inline = {
  args: {
    mode: 'inline',
    variant: 'compact',
    source: '**Updated** [notes](#/help/markdown)',
  },
};

/** @type {StoryObj<typeof Markdown>} */
export const OrchestratorBoard = {
  render: () =>
    html`<${BoardCard}
      id="main"
      board=${{
        data: { text: 'Next up in the [Queue](#/queue).' },
        loading: false,
        error: null,
        reload: async () => {},
      }}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('link', { name: 'Queue' })).toHaveAttribute(
      'target',
      '_blank'
    );
  },
};

/** A controlled Markdown editor preview. */
const Tasks = () => {
  const [source, setSource] = useState('- [ ] Update the lockfile');
  return html`<${Markdown} source=${source} onTaskToggle=${setSource} />`;
};

/** @type {StoryObj<typeof Markdown>} */
export const EditableTasks = {
  render: () => html`<${Tasks} />`,
  play: async ({ canvasElement, userEvent }) => {
    const task = within(canvasElement).getByRole('checkbox', {
      name: 'Update the lockfile',
    });
    await userEvent.click(task);
    await expect(task).toBeChecked();
  },
};

/** @type {StoryObj<typeof Markdown>} */
export const Diagram = {
  args: {
    source:
      '```mermaid\nflowchart LR\naccTitle: Build pipeline\naccDescr: Commit triggers CI\nA[Commit] --> B[CI]\n```',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const diagram = await canvas.findByRole(
      'img',
      { name: 'Build pipeline' },
      { timeout: 9000 }
    );
    await expect(diagram).toHaveAttribute(
      'aria-description',
      'Commit triggers CI'
    );
    const picture = diagram.getAttribute('src') ?? '';
    const root = document.documentElement;
    const before = root.dataset.theme ?? 'light';
    const switched = before === 'light' ? 'dark' : 'light';
    try {
      root.dataset.theme = switched;
      await waitFor(() => {
        const updated = diagram.getAttribute('src') ?? '';
        expect(updated).not.toEqual(picture);
        expect(decodeURIComponent(updated)).toContain(
          switched === 'dark' ? '#f2b544' : '#7d5200'
        );
      });
    } finally {
      root.dataset.theme = before;
    }
  },
};

/** @type {StoryObj<typeof Markdown>} */
export const InvalidDiagram = {
  args: { source: '```mermaid\nnot a supported diagram\n```' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const copy = await canvas.findByRole(
      'button',
      { name: 'Copy code' },
      { timeout: 9000 }
    );
    await expect(copy).toBeVisible();
    await expect(canvas.getByRole('status')).toHaveTextContent(/diagram/i);
  },
};

/** @type {StoryObj<typeof Markdown>} */
export const DiagramTimeout = {
  args: Diagram.args,
  beforeEach: () => {
    const real = document.createElement;
    const schedule = window.setTimeout;
    document.createElement = new Proxy(real, {
      apply(target, receiver, args) {
        const element = Reflect.apply(target, receiver, args);
        if (args[0] === 'iframe') {
          element.addEventListener(
            'load',
            (/** @type {Event} */ event) => event.stopImmediatePropagation(),
            { capture: true }
          );
        }
        return element;
      },
    });
    window.setTimeout = new Proxy(schedule, {
      apply(target, receiver, args) {
        if (args[1] === MARKDOWN_LIMITS.diagramTimeoutMs) {
          args[1] = 40;
        }
        return Reflect.apply(target, receiver, args);
      },
    });
    return () => {
      document.createElement = real;
      window.setTimeout = schedule;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const fallback = await canvas.findByText('Diagram rendering timed out.');
    await expect(fallback).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Copy code' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof Markdown>} */
export const ReferenceChips = {
  args: {
    source:
      'See org/repo#123, @person, abc1234, https://example.com, and `@literal`.',
    resolveReference: ({ kind, value }) =>
      kind === 'url'
        ? { href: value, label: 'External reference' }
        : { href: '#/requests' },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const name of [
      'org/repo#123',
      '@person',
      'abc1234',
      'External reference',
    ]) {
      await expect(canvas.getByRole('link', { name })).toHaveClass(
        'md-reference'
      );
    }
    await expect(canvas.getByText('@literal')).toHaveProperty(
      'tagName',
      'CODE'
    );
  },
};

/** @type {StoryObj<typeof Markdown>} */
export const LargeDocument = {
  args: { source: 'A long result.\n\n'.repeat(2500) },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    const more = await canvas.findByRole('button', { name: 'Show more' });
    const count = canvas.getAllByText('A long result.').length;
    await userEvent.click(more);
    await expect(canvas.getAllByText('A long result.').length).toBeGreaterThan(
      count
    );
  },
};

/** @type {StoryObj<typeof Markdown>} */
export const InlineCodeOnly = {
  render: () =>
    html`<p>
      <${InlineCode} text="Run \`vespiary status\` to see the job status." />
    </p>`,
};
