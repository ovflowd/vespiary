import { useState } from 'preact/hooks';
import { expect, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { TagInput } from '../tag-input.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * @param {Parameters<typeof TagInput>[0]} props - Initial state
 * @returns {VNode} Markup for the tag input.
 */
const Tags = props => {
  const [values, set] = useState(props.values);
  return html`<${TagInput} ...${props} values=${values} onChange=${set} />`;
};
/** @type {Meta<typeof TagInput>} */
export default {
  title: 'Forms/TagInput',
  component: TagInput,
  args: {
    values: [],
    scope: 'shared',
    groups: [
      {
        scope: 'shared',
        tagCounts: [
          { tag: 'ci', count: 1 },
          { tag: 'docs', count: 8 },
        ],
      },
      { scope: 'project', tagCounts: [{ tag: 'private', count: 40 }] },
    ],
  },
  render: args => html`<${Tags} ...${args} />`,
};
export const Empty = {};
export const Full = {
  args: { values: Array.from({ length: 20 }, (_, i) => String(i)) },
};
/** @type {StoryObj<typeof TagInput>} */
export const Keyboard = {
  play: async ({ canvas }) => {
    const input = canvas.getByRole('combobox');
    await userEvent.click(input);
    await expect(canvas.getAllByRole('option')[0]).toHaveTextContent('docs8');
    await userEvent.keyboard('ci{ArrowDown}');
    await expect(canvas.getAllByRole('option')).toHaveLength(1);
    await expect(input).toHaveAttribute(
      'aria-activedescendant',
      canvas.getByRole('option').id
    );
    await userEvent.keyboard('{Enter}docs,other{Tab}');
    await canvas.findByRole('button', { name: 'Remove other' });
    await userEvent.keyboard('{Backspace}ci{Enter}');
    await canvas.findByText('Tag already added.');
    await expect(input).toHaveValue('ci');
    await userEvent.clear(input);
    await expect(
      canvas.queryByRole('button', { name: 'Remove other' })
    ).toBeNull();
    await userEvent.paste('a, b, c');
    await canvas.findByRole('button', { name: 'Remove c' });
    await userEvent.keyboard('new');
    await canvas.findByText("Create 'new'");
    await userEvent.keyboard('{Escape}');
    await expect(input).toHaveAttribute('aria-expanded', 'false');
  },
};

/** @type {StoryObj<typeof TagInput>} */
export const RejectedCandidates = {
  args: { values: Array.from({ length: 19 }, (_, i) => String(i)) },
  play: async ({ canvas }) => {
    const input = canvas.getByRole('combobox');
    const long = 'x'.repeat(49);
    await userEvent.type(input, long);
    for (const key of ['{Tab}', '{Enter}', ',']) {
      await userEvent.keyboard(key);
      await expect(input).toHaveValue(long);
    }
    await userEvent.clear(input);
    await userEvent.paste(`${long},valid,overflow`);
    await canvas.findByRole('button', { name: 'Remove valid' });
    await expect(input).toHaveValue(`${long},overflow`);
  },
};

/** @type {StoryObj<typeof TagInput>} */
export const RejectedCandidateNavigation = {
  render: args => html`
    <button type="button">Before tags</button>
    <${Tags} ...${args} />
    <button type="button">After tags</button>
  `,
  play: async ({ canvas }) => {
    const input = canvas.getByRole('combobox');
    const long = 'x'.repeat(49);
    await userEvent.type(input, long);
    await userEvent.tab();
    await expect(input).toHaveFocus();
    await userEvent.tab();
    await expect(
      canvas.getByRole('button', { name: 'After tags' })
    ).toHaveFocus();
    await userEvent.tab({ shift: true });
    await expect(input).toHaveFocus();
    await userEvent.tab({ shift: true });
    await expect(
      canvas.getByRole('button', { name: 'Before tags' })
    ).toHaveFocus();
    await expect(input).toHaveValue(long);
    await expect(input).toHaveAccessibleDescription(
      /Use at most 48 characters per tag\./
    );
  },
};
