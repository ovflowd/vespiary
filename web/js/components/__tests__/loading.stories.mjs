import { html } from '../../lib/html.mjs';
import { Empty, Loaded, Loading, Spinner } from '../ui.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof Loading>} */
export default {
  title: 'Feedback/Loading',
  component: Loading,
  subcomponents: { Spinner, Loaded },
};

/** @type {StoryObj<typeof Loading>} */
export const Default = {};

/** @type {StoryObj<typeof Loading>} */
export const WithLabel = { args: { label: 'Waiting for a QR code…' } };

/** @type {StoryObj<typeof Loading>} */
export const SpinnerAlone = { render: () => html`<${Spinner} />` };

/** @type {StoryObj<typeof Loading>} */
export const LoadedStates = {
  render: () =>
    html`<div class="stack">
      <${Loaded} loading=${true} empty=${false} fallback=${null}>never<//>
      <${Loaded}
        loading=${false}
        empty=${true}
        fallback=${html`<${Empty} title="No jobs yet" />`}
        >never<//
      >
      <${Loaded} loading=${false} empty=${false} fallback=${null}
        ><p>The content, once loaded.</p><//
      >
    </div>`,
};
