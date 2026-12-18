import { html } from '../../lib/html.mjs';
import { SeverityMeter } from '../severity-meter.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof SeverityMeter>} */
export default {
  title: 'Data/SeverityMeter',
  component: SeverityMeter,
};

/** @type {StoryObj<typeof SeverityMeter>} */
export const Info = { args: { level: 'info' } };

/** @type {StoryObj<typeof SeverityMeter>} */
export const Warning = { args: { level: 'warning' } };

/** @type {StoryObj<typeof SeverityMeter>} */
export const ErrorLevel = { args: { level: 'error' } };

/** @type {StoryObj<typeof SeverityMeter>} */
export const EveryLevel = {
  render: () =>
    html`<div class="stack">
      ${['debug', 'info', 'notice', 'warning', 'error', 'critical'].map(
        level => html`<${SeverityMeter} level=${level} />`
      )}
    </div>`,
};
