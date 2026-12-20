import { useState } from 'preact/hooks';
import { expect, fireEvent, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { MarkdownField, MarkdownHelpLink } from '../markdown-field.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @param {Parameters<typeof MarkdownField>[0]} args - Initial draft */
const Draft = args => {
  const [value, setValue] = useState(args.value);
  return html`<${MarkdownField}
    ...${args}
    value=${value}
    onInput=${setValue}
  />`;
};

/** @type {Meta<typeof MarkdownField>} */
export default {
  title: 'Forms/MarkdownField',
  component: MarkdownField,
  subcomponents: { MarkdownHelpLink },
  args: { label: 'Notes', value: '' },
  render: args => html`<${Draft} ...${args} />`,
};

/** @type {StoryObj<typeof MarkdownField>} */
export const Empty = {};

/** @type {StoryObj<typeof MarkdownField>} */
export const LongText = {
  args: { value: 'Long paragraph with **formatting**.\n\n'.repeat(100) },
};

/** @type {StoryObj<typeof MarkdownField>} */
export const ErrorState = {
  args: { value: 'too long', limit: 5, error: 'Use at most 5 characters.' },
};

/** @type {StoryObj<typeof MarkdownField>} */
export const Preview = {
  args: {
    value:
      '| Item | Status |\n| --- | --- |\n| Build | OK |\n\n- [x] Tested\n\n```js\nconst ready = true;\n```\n\n```mermaid\ngraph LR\n A --> B\n```',
  },
  play: async ({ canvas }) => {
    await expect(canvas.queryByRole('table')).toBeNull();
    await userEvent.click(canvas.getByRole('tab', { name: 'Preview' }));
    await canvas.findByRole('table');
    await canvas.findByRole('checkbox', { name: 'Tested' });
  },
};

/** @type {StoryObj<typeof MarkdownField>} */
export const Shortcuts = {
  play: async ({ canvas }) => {
    const write = canvas.getByRole('tab', { name: 'Write' });
    write.focus();
    await userEvent.keyboard('{ArrowRight}');
    await expect(canvas.getByText('Nothing to preview')).toBeVisible();
    await userEvent.keyboard('{ArrowLeft}');
    await expect(write).toHaveFocus();
    const box = /** @type {HTMLTextAreaElement} */ (
      canvas.getByRole('textbox')
    );
    await userEvent.type(box, 'draft');
    box.select();
    await fireEvent.keyDown(box, { ctrlKey: true, key: 'b' });
    await fireEvent.keyDown(box, { metaKey: true, key: 'i' });
    await expect(box).toHaveValue('**_draft_**');
    await fireEvent.keyDown(box, { ctrlKey: true, shiftKey: true, key: 'P' });
    const preview = canvas.getByRole('tab', { name: 'Preview' });
    await expect(preview).toHaveFocus();
    await canvas.findByText('draft');
    await fireEvent.keyDown(preview, {
      metaKey: true,
      shiftKey: true,
      key: 'P',
    });
    await expect(box).toHaveFocus();
    await expect([box.selectionStart, box.selectionEnd]).toEqual([3, 8]);
    await fireEvent.keyDown(box, { ctrlKey: true, key: 'k' });
    await expect(box).toHaveValue('**_[draft](https://)_**');
  },
};

/** @type {StoryObj<typeof MarkdownField>} */
export const Toolbar = {
  args: { value: 'One\nTwo' },
  play: async ({ canvas }) => {
    const box = /** @type {HTMLTextAreaElement} */ (
      canvas.getByRole('textbox')
    );
    box.select();
    await userEvent.click(canvas.getByRole('button', { name: 'Task list' }));
    await expect(box).toHaveValue('- [ ] One\n- [ ] Two');
    await expect(box).toHaveFocus();
    const selection = [box.selectionStart, box.selectionEnd];
    await userEvent.click(canvas.getByRole('tab', { name: 'Preview' }));
    await canvas.findByRole('checkbox', { name: 'Two' });
    await userEvent.click(canvas.getByRole('tab', { name: 'Write' }));
    await expect([box.selectionStart, box.selectionEnd]).toEqual(selection);
    await expect(box).toHaveValue('- [ ] One\n- [ ] Two');
  },
};

/** @type {StoryObj<typeof MarkdownField>} */
export const Help = {
  render: () => html`<${MarkdownHelpLink} />`,
  play: async ({ canvas }) => {
    const link = canvas.getByRole('link', { name: 'Markdown help' });
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(link).toHaveAttribute('target', '_blank');
    await userEvent.hover(link);
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(
      'GitHub Flavored Markdown spec: https://github.github.com/gfm/'
    );
  },
};
