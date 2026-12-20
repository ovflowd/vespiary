import { expect, fireEvent, userEvent } from 'storybook/test';

import { FileDropZone } from '../file-drop-zone.mjs';
import { MemoryFiles } from '../memory-files.mjs';

/** @param {any} canvas - Story queries */
const openDialog = async canvas => {
  await userEvent.click(
    canvas.getByRole('button', { name: 'Import Markdown' })
  );
};
/** @param {any} canvas - Story queries
 * @param {File[]} files - Dropped notes
 */
const dropNotes = async (canvas, files) => {
  await openDialog(canvas);
  const dataTransfer = new DataTransfer();
  for (const file of files) {
    dataTransfer.items.add(file);
  }
  canvas
    .getByText('Drop Markdown files or a folder here')
    .dispatchEvent(
      new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true })
    );
  await canvas.findByText(/files? · .* skipped$/);
};

/** @type {import('@storybook/preact-vite').Meta<typeof MemoryFiles>} */
export default {
  title: 'Memory/Markdown',
  component: MemoryFiles,
  subcomponents: { FileDropZone },
  args: {
    destination: 'Shared',
    scope: 'shared',
    status: 'active',
    admin: true,
    personal: true,
    projects: [
      { id: 'one', name: 'Project one', source: '', sourceKind: 'git' },
    ],
    done: () => {},
  },
  beforeEach: () => {
    const real = globalThis.fetch;
    let retry = true;
    globalThis.fetch = async (_, options) => {
      const { files, action } = JSON.parse(String(options?.body));
      if (files[0].name === 'blocked.md') {
        return Response.json(
          { error: { message: 'Possible credential in body' } },
          { status: 400 }
        );
      }
      if (action === 'import') {
        if (retry && files[0].name === 'Tests.md') {
          retry = false;
          return Response.json(
            { error: { message: 'Import failed' } },
            { status: 500 }
          );
        }
        return Response.json({
          results: files.map(() => ({ ids: ['new'], duplicates: 0 })),
        });
      }
      return Response.json({
        results: files.map((/** @type {{name:string,text:string}} */ file) => ({
          sections: [
            {
              title: 'Tests',
              body: file.name === 'Tests.md' ? 'Run npm test.' : file.text,
            },
          ],
          duplicates: 0,
        })),
      });
    };
    return () => {
      globalThis.fetch = real;
    };
  },
};
/** @typedef {import('@storybook/preact-vite').StoryObj<typeof MemoryFiles>} Story */
/** @type {Story} */
export const Empty = {
  play: async ({ canvas }) => {
    await openDialog(canvas);
    await expect(canvas.getByText('Import for review')).toBeDisabled();
  },
};
/** @type {Story} */
export const DraggingOver = {
  play: async ({ canvas }) => {
    await openDialog(canvas);
    await fireEvent.dragOver(
      canvas.getByText('Drop Markdown files or a folder here')
    );
  },
};
/** @type {Story} */
export const Folder = {
  play: async ({ canvas }) => {
    const file = new File(
      ['---\ntags: test\n---\n# Tests\nRun npm test.'],
      'Tests.md'
    );
    Object.defineProperty(file, 'webkitRelativePath', {
      value: 'notes/dev/Tests.md',
    });
    await openDialog(canvas);
    const folder = canvas.getByLabelText('Choose folder');
    await expect(folder).toHaveProperty('webkitdirectory', true);
    await userEvent.upload(folder, file);
    await canvas.findByText('notes/dev/Tests.md');
    await userEvent.click(canvas.getByText('Tests'));
    await expect(canvas.getByText('Run npm test.')).toBeVisible();
  },
};
/** @type {Story} */
export const Skipped = {
  play: async ({ canvas }) => {
    await dropNotes(canvas, [
      new File(['x'], 'archive.zip'),
      new File(['x'.repeat(800001)], 'large.txt'),
      new File(['ok'], 'valid.markdown'),
    ]);
    await expect(canvas.getByText('File too large')).toBeVisible();
    await expect(canvas.getByText('Unsupported file type')).toBeVisible();
    await userEvent.click(canvas.getByLabelText('Remove valid.markdown'));
    await expect(canvas.getByText('Import for review')).toBeDisabled();
  },
};
/** @type {Story} */
export const LargeSelection = {
  play: async ({ canvas }) => {
    await dropNotes(
      canvas,
      Array.from(
        { length: 50 },
        (_, i) => new File([String(i)], `note-${i}.txt`)
      )
    );
  },
};
/** @type {Story} */
export const Errors = {
  play: async ({ canvas }) => {
    await dropNotes(canvas, [new File(['text'], 'blocked.md')]);
    await canvas.findByText('Possible credential in body');
    await expect(canvas.getByText('0 files · 0 B · 1 skipped')).toBeVisible();
  },
};
/** @type {Story} */
export const Retry = {
  play: async ({ canvas }) => {
    await openDialog(canvas);
    await userEvent.selectOptions(canvas.getByLabelText('Scope'), 'project');
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: /Project/ }),
      'one'
    );
    await userEvent.upload(
      canvas.getByLabelText('Choose files'),
      new File(['text'], 'Tests.md')
    );
    await canvas.findByText('Tests');
    await userEvent.click(canvas.getByText('Import for review'));
    const retry = await canvas.findByText('Retry');
    await userEvent.click(retry);
    const link = await canvas.findByRole('link', { name: /Review Tests/ });
    await expect(link.getAttribute('href')).toContain('project=one');
  },
};

/** @type {Story} */
export const AddAndClear = {
  play: async ({ canvas }) => {
    await dropNotes(canvas, [new File(['one'], 'first.md')]);
    await userEvent.click(canvas.getByText('Add more'));
    await userEvent.upload(
      canvas.getByLabelText('Choose files'),
      new File(['two'], 'second.txt')
    );
    await canvas.findByText('2 files · 6 B · 0 skipped');
    await userEvent.click(canvas.getByText('Clear'));
    await expect(
      canvas.getByText('Drop Markdown files or a folder here')
    ).toBeVisible();
    await expect(canvas.getByText('Import for review')).toBeDisabled();
  },
};

/** @param {string} scope - Launcher destination
 * @param {string} [projectId] - Selected project
 * @returns {Story} Import from the current destination
 */
const launcherDestination = (scope, projectId) => ({
  args: { scope, projectId, importOnly: !!projectId },
  play: async ({ canvas }) => {
    await dropNotes(canvas, [new File(['private'], 'private.md')]);
    await expect(canvas.getByLabelText('Scope')).toHaveValue(scope);
    if (projectId) {
      await expect(
        canvas.getByRole('combobox', { name: /Project/ })
      ).toHaveValue(projectId);
    }
    await userEvent.click(canvas.getByText('Import for review'));
    const link = await canvas.findByRole('link', { name: /Review private/ });
    await expect(link.getAttribute('href')).toContain(
      `scope=${scope}&project=${projectId ?? ''}&`
    );
  },
});
export const Mine = launcherDestination('person');
export const Project = launcherDestination('project', 'one');
const importBody =
  'Run npm test.\n\n[View jobs](#/jobs) · [View memory][memory]\n\n[memory]: #/memory';

/** @type {import('@storybook/preact-vite').StoryObj<typeof MemoryFiles>} */
export const Preview = {
  name: 'Preview preserves the pending import when following dashboard links',
  play: async ({ canvas }) => {
    await dropNotes(canvas, [new File([importBody], 'AGENTS.md')]);
    const summary = await canvas.findByText('Tests');
    await userEvent.click(summary);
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
      await expect(canvas.getByText('AGENTS.md')).toBeVisible();
      await expect(
        canvas.getByRole('button', { name: 'Import for review' })
      ).toBeEnabled();
    }
  },
};
