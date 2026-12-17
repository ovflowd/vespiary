import { html } from '../../lib/html.mjs';
import { Badge, StateBadge } from '../ui.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const TONES = ['neutral', 'info', 'ok', 'warn', 'danger'];

const STATES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'parked',
  'needs_login',
  'connected',
  'error',
  null,
];

/** @type {Meta<typeof Badge>} */
export default {
  title: 'Data/Badge',
  component: Badge,
  subcomponents: { StateBadge },
  args: { tone: 'neutral', children: 'disabled' },
};

/** @type {StoryObj<typeof Badge>} */
export const Default = {};

/** @type {StoryObj<typeof Badge>} */
export const Tones = {
  render: () =>
    html`<div class="row">
      ${TONES.map(tone => html`<${Badge} tone=${tone}>${tone}<//>`)}
    </div>`,
};

/** @type {StoryObj<typeof Badge>} */
export const Plain = {
  render: () =>
    html`<div class="row">
      ${TONES.map(tone => html`<${Badge} tone=${tone} plain=${true}>${tone}<//>`)}
    </div>`,
};

/** @type {StoryObj<typeof Badge>} */
export const States = {
  render: () =>
    html`<div class="row">
      ${STATES.map(state => html`<${StateBadge} state=${state} />`)}
    </div>`,
};
