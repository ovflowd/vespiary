import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import {
  GitPermissionPicker,
  permissionPreset,
} from '../git-permission-picker.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { VNode } from 'preact' */

/** @type {Meta<typeof GitPermissionPicker>} */
export default {
  title: 'Forms/GitPermissionPicker',
  component: GitPermissionPicker,
};

/**
 * Editable permission selection for each preset.
 * @param {boolean} write - Whether to start with write access
 * @returns {VNode} Picker
 */
const Picker = write => {
  const [value, setValue] = useState(permissionPreset(write));
  return /** @type {VNode} */ (
    html`<${GitPermissionPicker} value=${value} onChange=${setValue} />`
  );
};

/** @type {StoryObj<typeof GitPermissionPicker>} */
export const FullLifecycle = {
  render: () => Picker(true),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const writes = canvas.getByRole('checkbox', {
      name: 'Allow write access for Code',
    });
    await expect(writes).toBeChecked();
    await userEvent.click(canvas.getByRole('button', { name: 'Read only' }));
    await expect(writes).not.toBeChecked();
    await userEvent.click(canvas.getByRole('checkbox', { name: 'Code' }));
    await expect(
      canvas.queryByRole('checkbox', { name: 'Allow write access for Code' })
    ).not.toBeInTheDocument();
  },
};
export const ReadOnly = { render: () => Picker(false) };
