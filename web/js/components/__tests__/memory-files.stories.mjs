import { expect, userEvent } from 'storybook/test';

import { MemoryFiles } from '../memory-files.mjs';

/** @type {import('@storybook/preact-vite').Meta<typeof MemoryFiles>} */
export default {
  title: 'Memory/Markdown',
  component: MemoryFiles,
  args: {
    destination: 'Shared',
    scope: 'shared',
    status: 'active',
    done: () => {},
  },
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof MemoryFiles>} */
export const Preview = {
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({
        sections: [{ title: 'Tests', body: 'Run npm test.' }],
        duplicates: 1,
      });
    return () => {
      globalThis.fetch = real;
    };
  },
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: 'Import Markdown' })
    );
    await userEvent.upload(
      canvas.getByLabelText('Markdown files'),
      new File(['# Tests\nRun npm test.'], 'AGENTS.md', {
        type: 'text/markdown',
      })
    );
    const text = await canvas.findByText('Run npm test.');
    await expect(text).toBeVisible();
  },
};
