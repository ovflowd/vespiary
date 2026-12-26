import { html } from '../../lib/html.mjs';
import { Entry, KeyValues } from '../key-values.mjs';
import { Card } from '../ui/card.mjs';
import { StateBadge } from '../ui/state-badge.mjs';
import { Time } from '../ui/time.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * The facts of the example.
 *
 * @returns {any} The entries
 */
const entries = () =>
  html`<${Entry} term="State"><${StateBadge} state="idle" /><//>
    <${Entry} term="Since"><${Time} at=${Date.now() - 3_600_000} /><//>
    <${Entry} term="Provider">claude<//>
    <${Entry} term="Working folder" class="mono"
      >/var/lib/vespiary/orchestrator<//
    >`;

/** @type {Meta<typeof KeyValues>} */
export default {
  title: 'Data/KeyValues',
  component: KeyValues,
  subcomponents: { Entry },
  render: args => html`<${KeyValues} ...${args}>${entries()}<//>`,
};

/** @type {StoryObj<typeof KeyValues>} */
export const Default = {};

/** @type {StoryObj<typeof KeyValues>} */
export const Small = { args: { small: true } };

/** @type {StoryObj<typeof KeyValues>} */
export const InACard = {
  render: args =>
    html`<${Card} title="Orchestrator"
      ><${KeyValues} ...${args}>${entries()}<//><//
    >`,
};
