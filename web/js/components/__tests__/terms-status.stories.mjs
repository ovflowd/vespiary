import { expect, fn, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { IntegrationItem } from '../../pages/integrations/card.mjs';
import { TermsStatus } from '../terms.mjs';

/** @type {import('@storybook/preact-vite').Meta<typeof TermsStatus>} */
export default {
  title: 'Integrations/TermsStatus',
  component: TermsStatus,
  args: { reload: fn() },
};

const item = { kind: 'github', id: 'git:demo' };
export const Legacy = { args: { item } };
export const Accepted = {
  args: {
    item: {
      ...item,
      acceptance: { person: 'Rae', at: Date.UTC(2026, 11, 19, 12) },
    },
  },
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof TermsStatus>} */
export const Card = {
  render: () =>
    html`<div class="integration-grid">
      <${IntegrationItem}
        item=${{
          id: 'agent:demo',
          kind: 'copilot',
          group: 'agent',
          name: 'Daily',
          status: 'ok',
          removable: true,
          acceptance: null,
        }}
        reload=${fn()}
      />
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Needs terms review')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Review terms' })
    ).toBeEnabled();
    for (const name of ['Test', 'Manage']) {
      const control = canvas.getByRole('button', { name });
      await expect(control).toHaveAttribute('aria-disabled', 'true');
      await expect(control).toHaveAccessibleDescription(
        /Review the current terms/
      );
    }
  },
};
