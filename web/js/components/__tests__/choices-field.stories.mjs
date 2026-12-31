import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ChoicesField } from '../choices-field.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * A choices field that keeps what is ticked.
 *
 * @param {any} props - The field's props; `value` is the start
 * @returns {any} The field
 */
const Controlled = props => {
  const [value, setValue] = useState(props.value);

  return html`<${ChoicesField}
    ...${props}
    value=${value}
    onChange=${setValue}
  />`;
};

/** @type {Meta<typeof ChoicesField>} */
export default {
  title: 'Forms/ChoicesField',
  component: ChoicesField,
  args: {
    path: 'messaging.approvals.inDmKinds',
    label: 'Direct messages may approve',
    schema: {
      type: 'array',
      items: {
        type: 'string',
        enum: ['commands', 'edits', 'requests', 'tools', 'other'],
      },
    },
    onChange: () => {},
  },
  render: args => html`<${Controlled} ...${args} />`,
};

/** @type {StoryObj<typeof ChoicesField>} */
export const NotSet = {
  play: async ({ canvasElement }) => {
    const boxes = within(canvasElement).getAllByRole('checkbox');

    for (const box of boxes) {
      await expect(box).toBeChecked();
    }

    await userEvent.click(/** @type {HTMLElement} */ (boxes[0]));
    await expect(boxes[0]).not.toBeChecked();
    await expect(boxes[1]).toBeChecked();
  },
};

/** @type {StoryObj<typeof ChoicesField>} */
export const SomeLeftOut = {
  args: {
    value: ['requests', 'other'],
    hint: 'What is left out waits for the group or the Approvals page.',
  },
};
