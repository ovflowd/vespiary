import { html } from '../../lib/html.mjs';
import { ItemCard } from '../item-card.mjs';
import { Badge } from '../ui/badge.mjs';
import { StateBadge } from '../ui/state-badge.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof ItemCard>} */
export default {
  title: 'Layout/ItemCard',
  component: ItemCard,
  args: {
    title: 'Ana',
    aside: html`<${Badge} tone="info" plain=${true}>owner<//>`,
  },
  render: args =>
    html`<${ItemCard} ...${args}>
      <p class="small muted">May queue jobs, approve and change settings.</p>
    <//>`,
};

/** @type {StoryObj<typeof ItemCard>} */
export const WithBadge = {};

/** @type {StoryObj<typeof ItemCard>} */
export const WithSubtitle = {
  args: {
    title: 'Team chat',
    subtitle: html`Telegram · <code>team</code>`,
    aside: html`<${StateBadge} state="connected" />`,
  },
};

/** @type {StoryObj<typeof ItemCard>} */
export const InAGrid = {
  render: () =>
    html`<div class="grid">
      ${['pending', 'approved', 'denied'].map(
        state =>
          html`<${ItemCard}
            title=${html`<code>A-12</code> push`}
            aside=${html`<${StateBadge} state=${state} />`}
          >
            <p>Push the branch <code>fix/login</code> to origin.</p>
          <//>`
      )}
    </div>`,
};
