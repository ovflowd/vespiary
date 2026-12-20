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

const importBody =
  'Run npm test.\n\n[View jobs](#/jobs) · [View memory][memory]\n\n[memory]: #/memory';

/** @type {import('@storybook/preact-vite').StoryObj<typeof MemoryFiles>} */
export const Preview = {
  name: 'Preview preserves the pending import when following dashboard links',
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({
        sections: [{ title: 'Tests', body: importBody }],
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
    const input = /** @type {HTMLInputElement} */ (
      canvas.getByLabelText('Markdown files')
    );
    const file = new File([`# Tests\n${importBody}`], 'AGENTS.md', {
      type: 'text/markdown',
    });
    await userEvent.upload(input, file);
    const hash = document.location.hash;
    for (const [label, href] of [
      ['View jobs', '#/jobs'],
      ['View memory', '#/memory'],
    ]) {
      const link = await canvas.findByRole('link', { name: label });
      await expect(link).toHaveAttribute('href', href);
      await expect(link).toHaveAttribute('target', '_blank');
      await userEvent.click(link);
      await expect(document.location.hash).toBe(hash);
      await expect(canvas.getByRole('dialog')).toBeVisible();
      await expect(input.files?.[0]).toBe(file);
      await expect(
        canvas.getByText('1 new · 1 duplicates skipped')
      ).toBeVisible();
      await expect(
        canvas.getByRole('button', { name: 'Import for review' })
      ).toBeEnabled();
    }
  },
};
