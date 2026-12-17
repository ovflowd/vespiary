import { html } from '../../lib/html.mjs';
import { Icon, ICON_NAMES } from '../icons.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof Icon>} */
export default {
  title: 'Foundations/Icon',
  component: Icon,
  args: { name: 'queue' },
};

/** @type {StoryObj<typeof Icon>} */
export const Decorative = {
  render: args => html`<span class="row"><${Icon} ...${args} />Queue</span>`,
};

/** @type {StoryObj<typeof Icon>} */
export const Meaningful = { args: { name: 'check', label: 'Pushed' } };

/** @type {StoryObj<typeof Icon>} */
export const All = {
  render: () =>
    html`<ul class="grid">
      ${ICON_NAMES.map(
        name =>
          html`<li class="row small">
            <${Icon} name=${name} /><code>${name}</code>
          </li>`
      )}
    </ul>`,
};
