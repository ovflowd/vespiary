import { html } from '../../lib/html.mjs';
import { InlineCode, Markdown } from '../markdown.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const TEXT = `# Result

Moved CI to **Node 26** and fixed _two_ flaky tests.

- \`ci.yml\` runs on 24 and 26
- the cache key includes the lockfile

1. Opened the pull request
2. Waited for checks

> The coverage gate still holds.

\`\`\`sh
node --run test
\`\`\`

| File | Lines |
| :--- | ----: |
| ci.yml | 12 |
| package.json | 2 |

See [the pull request](https://github.com/ovflowd/vespiary/pull/1) or the
[job](#/jobs/j_1).`;

/** @type {Meta<typeof Markdown>} */
export default {
  title: 'Data/Markdown',
  component: Markdown,
  subcomponents: { InlineCode },
  args: { text: TEXT },
};

/** @type {StoryObj<typeof Markdown>} */
export const Rich = {};

/** @type {StoryObj<typeof Markdown>} */
export const Plain = { args: { text: 'One line from a person in chat.' } };

/** @type {StoryObj<typeof Markdown>} */
export const TooLongToParse = {
  args: { text: `${'A very long result. '.repeat(12_000)}` },
};

/**
 * One line of server text, such as an integration's detail: its code spans
 * as code, every other mark as written, never a link.
 *
 * @type {StoryObj<typeof Markdown>}
 */
export const InlineCodeOnly = {
  render: () =>
    html`<p class="muted small">
      <${InlineCode}
        text="SFTP · deploy@files.example.com:22 · host key not pinned yet: \`vespiary integrations pin file:web\` · see [docs](https://example.com) *as is*"
      />
    </p>`,
};
