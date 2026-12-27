import { render } from 'preact';
import { useState } from 'preact/hooks';
import { expect, spyOn, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location, navigate } from '../../lib/router.mjs';
import { ResultBody } from '../../pages/job.mjs';
import { Editor } from '../../pages/memory/dialogs.mjs';
import { ClampedMarkdown, InlineCode, Markdown } from '../markdown.mjs';
import { CodeBlock } from '../markdown/code.mjs';
import { MARKDOWN_LIMITS } from '../markdown/limits.mjs';
import { Mermaid } from '../markdown/mermaid.mjs';
import { MemoryFiles } from '../memory-files.mjs';
import { Inbox } from '../notifications.mjs';
import { findRenderedMarkdown } from './markdown-rendered.mjs';

/** @import { VNode } from 'preact' */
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
  subcomponents: { ClampedMarkdown, InlineCode, CodeBlock, Mermaid },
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
        'h3,h4,strong,em,s,input,blockquote,aside,details,summary,pre,table,hr,sup,a[href="https://example.com/chart.png"],.md-footnotes'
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
      'a',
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
      canvas.getByRole('link', { name: 'A remote chart' })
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

const QUEUE_LINK = '[Open queue](#/queue)';
const PROJECT = { id: 'p_app', name: 'Dashboard', sourceKind: 'git' };

/**
 * Mounts the three Markdown previews with drafts on their current page.
 * @returns {VNode} Markup for the memory files.
 */
const DraftPreviews = () => {
  const [editing, setEditing] = useState(false);
  return html`<${MemoryFiles}
      destination="Shared"
      scope="shared"
      status="active"
      projects=${[PROJECT]}
      importOnly
      done=${() => {}}
    />
    <button type="button" onClick=${() => setEditing(true)}>New memory</button>
    ${editing && html`<${Editor} projects=${[PROJECT]} item=${{ scope: 'shared', body: QUEUE_LINK }} suggestions=${[]} admin personal done=${() => {}} refresh=${async () => {}} close=${() => setEditing(false)} />`}
    <${Inbox}
      items=${[
        {
          key: 'finished',
          title: 'Work finished',
          kind: 'job',
          severity: 'info',
          at: Date.now(),
          detail: QUEUE_LINK,
          path: '/queue',
          read: false,
        },
      ]}
      change=${() => {}}
    />`;
};

/** @type {StoryObj<typeof Markdown>} */
export const DraftPreviewRouteLinks = {
  render: () => html`<${DraftPreviews} />`,
  beforeEach: () => {
    const note = { title: 'Queue', body: QUEUE_LINK };
    const post = spyOn(api, 'post').mockResolvedValue({
      results: [{ sections: [note], duplicates: 0 }],
    });
    return () => post.mockRestore();
  },
  play: async ({ canvas, userEvent }) => {
    for (const [label, prepare] of /** @type {const} */ ([
      [
        'Import Markdown',
        async () => {
          await userEvent.upload(
            canvas.getByLabelText('Choose files'),
            new File([`# Queue\n\n${QUEUE_LINK}`], 'queue.md')
          );
          const note = await canvas.findByText('Queue');
          await userEvent.click(note);
        },
      ],
      [
        'New memory',
        async () => {
          await userEvent.click(canvas.getByRole('tab', { name: 'Preview' }));
        },
      ],
      ['Work finished', null],
    ])) {
      if (prepare) {
        await userEvent.click(canvas.getByRole('button', { name: label }));
        await prepare();
      }
      const surface = prepare
        ? within(canvas.getByRole('dialog'))
        : within(canvas.getByRole('row', { name: /Work finished/ }));
      const link = await surface.findByRole('link', { name: 'Open queue' });
      await expect(link).toHaveAttribute('href', '#/queue');
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
      if (prepare) {
        await userEvent.click(surface.getByRole('button', { name: 'Cancel' }));
      }
    }
  },
};

/**
 * A controlled Markdown editor preview.
 * @returns {VNode} Markup for the markdown.
 */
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

/**
 * @param {string} open - Start of one level
 * @param {string} close - Its end
 * @returns {string} More levels than a page can draw, between two plain lines
 */
const nested = (open, close) =>
  `first = 1\n${open.repeat(900)} ${close.repeat(900)}\nlast = 1\n`;

const NESTED = Object.entries({
  bash: nested('"$(', ')"'),
  js: nested('`${', '}`'),
  python: nested('f"{', '}"'),
  rust: nested('/*', '*/'),
  // The highlighter takes one block at a time, so it is done after this one.
  ts: 'const after = true;\n',
});

/**
 * Colouring code this deep fails halfway, which must not hide its end.
 *
 * @type {StoryObj<typeof Markdown>}
 */
export const NestedCode = {
  args: {
    source: NESTED.map(
      ([language, code]) => `\`\`\`${language}\n${code}\`\`\``
    ).join('\n\n'),
  },
  play: async ({ canvasElement }) => {
    await findRenderedMarkdown(canvasElement);
    await waitFor(
      () => expect(canvasElement.querySelector('.hljs-keyword')).toBeTruthy(),
      { timeout: 10_000 }
    );
    await expect(
      Array.from(canvasElement.querySelectorAll('pre'), pre => pre.textContent)
    ).toEqual(NESTED.map(([, code]) => code));
  },
};

/**
 * The extensions of ES and CommonJS modules highlight as JavaScript.
 *
 * @type {StoryObj<typeof CodeBlock>}
 */
export const ModuleCode = {
  render: () =>
    html`<div class="markdown">
      <${CodeBlock} text="const a = 1;" language="mjs" />
      <${CodeBlock} text="const b = 2;" language="cjs" />
    </div>`,
  play: async ({ canvasElement }) => {
    await waitFor(
      () =>
        expect(canvasElement.querySelectorAll('.hljs-keyword')).toHaveLength(2),
      { timeout: 10_000 }
    );
  },
};

const SLOW = '[a]('.repeat(2900);

/**
 * One regular expression of the Markdown grammar takes far too long on the
 * first block, during which the page must still work.
 *
 * @type {StoryObj<typeof Markdown>}
 */
export const SlowCode = {
  render: () => html`<div></div>`,
  play: async ({ canvasElement }) => {
    let last = performance.now();
    let frozen = 0;
    /** Notes how long the page let no timer run. */
    const beat = () => {
      const now = performance.now();
      frozen = Math.max(frozen, now - last);
      last = now;
    };
    const heartbeat = setInterval(beat, 50);
    try {
      render(
        html`<${Markdown}
          source=${`\`\`\`md\n${SLOW}\n\`\`\`\n\n\`\`\`js\nconst after = true;\n\`\`\``}
        />`,
        /** @type {HTMLElement} */ (canvasElement.querySelector('div'))
      );
      await waitFor(
        () => expect(canvasElement.querySelector('.hljs-keyword')).toBeTruthy(),
        { timeout: MARKDOWN_LIMITS.workerTimeoutMs + 10_000 }
      );
      beat();
    } finally {
      clearInterval(heartbeat);
    }
    await expect(frozen).toBeLessThan(MARKDOWN_LIMITS.workerTimeoutMs);
    await expect(canvasElement.querySelector('pre')?.textContent).toBe(
      `${SLOW}\n`
    );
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
    return () => {
      document.createElement = real;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const fallback = await canvas.findByText(
      'Diagram rendering timed out.',
      {},
      { timeout: MARKDOWN_LIMITS.diagramTimeoutMs + 5000 }
    );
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
    await findRenderedMarkdown(canvasElement);
    const more = canvas.getByRole('button', { name: 'Show more' });
    const count = canvas.getAllByText('A long result.').length;
    await userEvent.click(more);
    await findRenderedMarkdown(canvasElement);
    await expect(canvas.getAllByText('A long result.').length).toBeGreaterThan(
      count
    );
  },
};

/** @type {StoryObj<typeof Markdown>} */
export const CopiedHeadingTargets = {
  render: () => html`<div data-result></div>`,
  play: async ({ canvasElement, userEvent }) => {
    const root = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[data-result]')
    );
    const canvas = within(root);
    const original = window.location.href;
    const originalRoute = location.value;
    const copy = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(
      undefined
    );
    const scroll = spyOn(Element.prototype, 'scrollIntoView');
    const route = '/jobs/j_example?view=files&md=md-other-legacy';
    const collapsed =
      '<details>\n<summary>More detail</summary>\n\n# Hidden section\n\n</details>';
    try {
      for (const [source, title, batches, details] of /** @type {const} */ ([
        ['# Step\n\n# Step\n\n# Step 2', 'Step 2', 0, false],
        [
          '# Footnote 1\n\nA reference.[^ref]\n\n[^ref]: A note.',
          'Footnote 1',
          0,
          false,
        ],
        [
          `${'A result.\n\n'.repeat(MARKDOWN_LIMITS.initialBlocks * 2)}# After many blocks`,
          'After many blocks',
          2,
          false,
        ],
        [
          `${`${'a'.repeat(1000)}\n\n`.repeat(25)}${collapsed}`,
          'Hidden section',
          1,
          true,
        ],
      ])) {
        navigate(route, { replace: true });
        render(html`<${ResultBody} text=${source} />`, root);
        await findRenderedMarkdown(root);
        for (let batch = 0; batch < batches; batch += 1) {
          const more = canvas.getByRole('button', { name: 'Show more' });
          await userEvent.click(more);
          await findRenderedMarkdown(root);
        }
        if (details) {
          const summary = await canvas.findByText('More detail');
          await userEvent.click(summary);
        }
        const heading = await canvas.findByRole('heading', {
          name: title,
        });
        const control = canvas.getByRole('button', {
          name: `Copy link to ${title}`,
        });
        copy.mockClear();
        await userEvent.click(control);
        await waitFor(() => expect(copy).toHaveBeenCalledTimes(1));
        const copied = new URL(String(copy.mock.lastCall?.[0]));
        const query = new URLSearchParams(copied.hash.split('?')[1]);
        await expect(copied.hash).toMatch(/^#\/jobs\/j_example\?/);
        await expect(query.get('view')).toBe('files');
        await expect(query.get('md-v2')).toBe(heading.id);
        await expect(query.has('md')).toBe(false);
        await expect(
          [...root.querySelectorAll('[id]')].filter(
            node => node.id === heading.id
          )
        ).toHaveLength(1);

        render(null, root);
        scroll.mockClear();
        navigate(copied.hash.slice(1), { replace: true });
        render(html`<${ResultBody} text=${source} />`, root);
        await findRenderedMarkdown(root);
        const target = await canvas.findByRole('heading', {
          name: title,
        });
        await expect(target.id).toBe(heading.id);
        await waitFor(() => expect(scroll.mock.contexts).toContain(target));
        render(null, root);
      }
    } finally {
      render(null, root);
      window.history.replaceState(null, '', original);
      location.value = originalRoute;
      copy.mockRestore();
      scroll.mockRestore();
    }
  },
};

/** @type {StoryObj<typeof Markdown>} */
export const LegacyHeadingTargets = {
  render: () => html`<div data-legacy></div>`,
  play: async ({ canvasElement }) => {
    const root = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[data-legacy]')
    );
    const canvas = within(root);
    const original = window.location.href;
    const originalRoute = location.value;
    const scroll = spyOn(Element.prototype, 'scrollIntoView');
    try {
      for (const [path, anchorPrefix, slug, source, title] of [
        [
          '/jobs/j_example',
          'result',
          'heading-2',
          '# Heading 2\n\n# Details',
          'Heading 2',
        ],
        [
          '/help/markdown',
          'help',
          'résumé',
          `${'Text.\n\n'.repeat(MARKDOWN_LIMITS.initialBlocks)}# Résumé!`,
          'Résumé!',
        ],
        [
          '/jobs/j_example',
          'result',
          'release-notesrn',
          `# [Release notes][rn]\n\n${'Introduction. '.repeat(1900)}\n\n[rn]: https://example.com/notes`,
          'Release notes',
        ],
        [
          '/',
          'chat-example',
          'step-2',
          '# Step\n\n<details>\n<summary>Updates</summary>\n\n# STEP!\n\n</details>',
          'STEP!',
        ],
      ]) {
        const query = new URLSearchParams({ md: `md-${anchorPrefix}-${slug}` });
        navigate(`${path}?${query}`, { replace: true });
        scroll.mockClear();
        render(
          html`<${Markdown} anchorPrefix=${anchorPrefix} source=${source} />`,
          root
        );
        await findRenderedMarkdown(root);
        const heading = await canvas.findByRole('heading', {
          name: title,
        });
        await waitFor(() => expect(scroll.mock.contexts).toContain(heading));
        render(null, root);
      }
    } finally {
      render(null, root);
      window.history.replaceState(null, '', original);
      location.value = originalRoute;
      scroll.mockRestore();
    }
  },
};

/** @type {StoryObj<typeof Markdown>} */
export const HeadingLinkAvailability = {
  render: () => html`
    ${[
      ['Diff preview', {}],
      ['Memory preview', { variant: 'compact' }],
      ['Confirmation preview', { openRouteLinksInNewTab: true }],
      ['Chat update', { anchorPrefix: 'chat-example' }],
      ['Job result', { anchorPrefix: 'result', copyHeadingLinks: true }],
      ['Markdown help', { anchorPrefix: 'help', copyHeadingLinks: true }],
    ].map(
      ([title, props]) =>
        html`<${Markdown} ...${props} source=${`# ${title}`} />`
    )}
  `,
  play: async ({ canvas }) => {
    for (const title of [
      'Diff preview',
      'Memory preview',
      'Confirmation preview',
      'Chat update',
    ]) {
      await expect(canvas.getByRole('heading', { name: title })).toBeVisible();
      await expect(
        canvas.queryByRole('button', { name: `Copy link to ${title}` })
      ).toBeNull();
    }
    for (const title of ['Job result', 'Markdown help']) {
      await expect(
        canvas.getByRole('button', { name: `Copy link to ${title}` })
      ).toBeVisible();
    }
  },
};

/** @type {StoryObj<typeof Markdown>} */
export const InlineCodeOnly = {
  render: () =>
    html`<p>
      <${InlineCode} text="Run \`vespiary status\` to see the job status." />
    </p>`,
};
