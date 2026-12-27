import { expect, fn, spyOn, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { ago } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { IntegrationItem } from '../../pages/integrations/card.mjs';
import { TermsStatus } from '../terms.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof TermsStatus>} */
export default {
  title: 'Integrations/TermsStatus',
  component: TermsStatus,
  args: { reload: fn() },
};

const item = { kind: 'github', id: 'git:demo' };
export const Legacy = { args: { item } };
const at = Date.UTC(2026, 11, 19, 11, 36);
/** @type {StoryObj<typeof TermsStatus>} */
export const Accepted = {
  args: {
    item: {
      ...item,
      acceptance: {
        person: 'Claudio',
        personId: 'person_story',
        at,
        version: '2026-12-19',
      },
    },
  },
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByRole('link', { name: 'Claudio' })).toHaveAttribute(
      'href',
      '#/people?person=person_story'
    );
    const time = canvasElement.querySelector('time');
    await expect(time).toHaveTextContent(ago(at));
    await expect(time).toHaveAttribute('datetime', new Date(at).toISOString());
    await expect(time).toHaveAccessibleDescription(
      '2026-12-19 11:36 UTC, terms version 2026-12-19'
    );
  },
};

/** @type {StoryObj<typeof TermsStatus>} */
export const LocalOperator = {
  args: {
    item: { ...item, acceptance: { person: 'cli', at, version: '2026-12-19' } },
  },
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.queryByRole('link')).toBeNull();
    await expect(canvas.getByText('the CLI')).toBeVisible();
    await expect(canvasElement.querySelector('time')).toHaveTextContent(
      ago(at)
    );
  },
};

/** @type {StoryObj<typeof TermsStatus>} */
export const Card = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ models: [] });
    return () => get.mockRestore();
  },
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
          signIn: true,
        }}
        reload=${fn()}
      />
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByText(/^Sign in/)).toBeNull();
    await expect(canvas.getByText('Needs terms review')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Review terms' })
    ).toBeEnabled();
    for (const name of [
      'Test Daily',
      'Account settings for Daily',
      'Models for GitHub Copilot',
      'Provider settings for all GitHub Copilot accounts',
      'Disable Daily',
      'Disconnect Daily',
    ]) {
      const control = canvas.getByRole('button', { name });
      await expect(control).toHaveAttribute('aria-disabled', 'true');
      await expect(control).toHaveAccessibleDescription(
        /Review the current terms/
      );
    }
  },
};
