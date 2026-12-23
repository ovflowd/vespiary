import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ProviderFallback } from '../provider-fallback.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * The switch of an orchestrator that keeps its edits, with what it saves.
 *
 * @param {{ target: any }} props - The orchestrator
 * @returns {any} The switch and the saved list
 */
const Controlled = ({ target: initial }) => {
  const [target, setTarget] = useState(initial);

  return html`<div class="stack">
    <${ProviderFallback} target=${target} onChange=${setTarget} />
    <output aria-label="Saved"
      >${JSON.stringify(target.fallbacks ?? null)}</output
    >
  </div>`;
};

/** @type {Meta<typeof ProviderFallback>} */
export default {
  title: 'Forms/ProviderFallback',
  component: ProviderFallback,
  args: { target: { provider: 'claude', account: null }, onChange: () => {} },
  render: args => html`<${Controlled} ...${args} />`,
};

/** @type {StoryObj<typeof ProviderFallback>} */
export const OffByDefault = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const box = canvas.getByRole('checkbox', { name: /another provider/ });
    await expect(box).not.toBeChecked();
    await expect(
      canvas.getByText(/Tries Grok \(xAI\), then OpenAI Codex/)
    ).toBeVisible();
    await userEvent.click(box);
    await expect(box).toBeChecked();
    await expect(canvas.getByLabelText('Saved')).toHaveTextContent(
      '["claude","grok","codex"]'
    );
    await userEvent.click(box);
    await expect(canvas.getByLabelText('Saved')).toHaveTextContent('null');
  },
};

/** @type {StoryObj<typeof ProviderFallback>} */
export const OwnOrder = {
  args: {
    target: { provider: 'claude', account: null, fallbacks: ['codex', 'grok'] },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText(/Tries OpenAI Codex, then Grok \(xAI\)/)
    ).toBeVisible();
  },
};
