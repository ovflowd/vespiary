import { useState } from 'preact/hooks';
import { expect, fireEvent, userEvent, within } from 'storybook/test';

import { formatEdit } from '../../lib/editor.mjs';
import { html } from '../../lib/html.mjs';
import { EditorFooter, PlainEditor } from '../markdown-editor-parts.mjs';
import { MarkdownField, MarkdownHelpLink } from '../markdown-field.mjs';
import { MarkdownToolbar } from '../markdown-toolbar.mjs';
import styles from './markdown-field.module.css';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * @param {Parameters<typeof MarkdownField>[0]} args - Initial draft
 * @returns {VNode} Markup for the markdown field.
 */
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
  subcomponents: {
    EditorFooter,
    MarkdownHelpLink,
    MarkdownToolbar,
    PlainEditor,
  },
  args: { label: 'Notes', value: '' },
  render: args => html`<${Draft} ...${args} />`,
};

/** @type {StoryObj<typeof MarkdownField>} */
export const Empty = {
  play: async ({ canvas }) => {
    const box = canvas.getByRole('textbox');
    await expect(canvas.getByText('0 characters')).toBeVisible();
    await userEvent.type(box, 'éé');
    await expect(
      canvas.getByText('2 characters · up to 4 tokens')
    ).toBeVisible();
    await userEvent.clear(box);
    await expect(canvas.queryByText(/tokens/)).toBeNull();
  },
};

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
    const url = await canvas.findByRole('textbox', { name: 'Link URL' });
    await userEvent.type(url, 'https://example.org{Enter}');
    await expect(box).toHaveValue('**_[draft](https://example.org)_**');
    await fireEvent.keyDown(box, { ctrlKey: true, key: 'z' });
    await expect(box).toHaveValue('**_draft_**');
    await fireEvent.keyDown(box, { ctrlKey: true, key: 'y' });
    await expect(box).toHaveValue('**_[draft](https://example.org)_**');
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
    const bar = canvas.getByRole('group', { name: 'Formatting' });
    await expect(bar.previousElementSibling).toHaveClass('md-editor-head');
    const more = canvas.queryByRole('button', { name: 'More formatting' });
    if (more) {
      await userEvent.click(more);
      await userEvent.unhover(more);
    }
    for (const button of within(bar).getAllByRole('button')) {
      await expect(getComputedStyle(button)).toMatchObject({
        borderWidth: '0px',
        backgroundColor: 'rgba(0, 0, 0, 0)',
      });
    }
    await userEvent.click(canvas.getByRole('button', { name: 'Task list' }));
    await expect(box).toHaveValue('- [ ] One\n- [ ] Two');
    await expect(box).toHaveFocus();
    const selection = [box.selectionStart, box.selectionEnd];
    await userEvent.click(canvas.getByRole('tab', { name: 'Preview' }));
    await canvas.findByRole('checkbox', { name: 'Two' });
    await expect(
      canvas.queryByRole('group', { name: 'Formatting' })
    ).toBeNull();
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

/** @type {StoryObj<typeof MarkdownField>} */
export const Narrow = {
  render: args =>
    html`<div class=${styles['md-story-narrow']}><${Draft} ...${args} /></div>`,
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: 'More formatting' })
    );
    await canvas.findByRole('button', { name: 'Table' });
  },
};

/** @type {StoryObj<typeof MarkdownField>} */
export const Selection = {
  args: { value: 'selection' },
  play: async ({ canvas }) => {
    const box = /** @type {HTMLTextAreaElement} */ (
      canvas.getByRole('textbox')
    );
    box.focus();
    box.select();
    await userEvent.paste('https://example.org');
    await expect(box).toHaveValue('[selection](https://example.org)');
    await userEvent.click(canvas.getByRole('button', { name: 'Undo' }));
    await expect(box).toHaveValue('selection');
    await fireEvent.keyDown(box, { metaKey: true, shiftKey: true, key: 'Z' });
    await expect(box).toHaveValue('[selection](https://example.org)');
    await userEvent.click(canvas.getByRole('button', { name: 'Undo' }));
    await fireEvent.keyDown(box, { ctrlKey: true, key: 'e' });
    await expect(box).toHaveValue('`selection`');
    await fireEvent.keyDown(box, { ctrlKey: true, key: 'e' });
    await fireEvent.keyDown(box, {
      ctrlKey: true,
      shiftKey: true,
      key: '&',
      code: 'Digit7',
    });
    await expect(box).toHaveValue('1. selection');
    await fireEvent.keyDown(box, { ctrlKey: true, key: 'p' });
    await canvas.findByRole('list');
    await userEvent.click(canvas.getByRole('tab', { name: 'Write' }));
    await userEvent.click(canvas.getByRole('button', { name: 'Undo' }));
    await expect(box).toHaveValue('selection');
  },
};

/** @type {StoryObj<typeof MarkdownField>} */
export const RepeatBlockCommands = {
  play: async ({ canvas }) => {
    const box = /** @type {HTMLTextAreaElement} */ (
      canvas.getByRole('textbox')
    );
    for (const [command, arg] of [
      ['Horizontal rule', ''],
      ['Table', '| A |\n| --- |\n| B |'],
    ]) {
      box.value = 'abc';
      box.setSelectionRange(3, 3);
      Object.assign(box, formatEdit(box, command, arg));
      await expect(box.value).toContain(arg || '---');
      await expect(formatEdit(box, command, arg)).toEqual({
        value: 'abc',
        selectionStart: 3,
        selectionEnd: 3,
      });
    }
  },
};
