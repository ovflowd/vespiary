import { useState } from 'preact/hooks';
import { expect, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { CommitMessages } from '../commit-messages.mjs';

/** @import { VNode } from 'preact' */
/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

/**
 * @param {{initial?:Record<string,string>}} props - The project's trailers
 * @returns {VNode} The setting with the trailers it leaves shown below
 */
const Assisted = ({ initial }) => {
  const [trailers, set] = useState(initial);
  return html`<div class="settings-card">
    <${CommitMessages} trailers=${trailers} onChange=${set} />
    <output>${JSON.stringify(trailers ?? {})}</output>
  </div>`;
};

/** @type {Meta<typeof CommitMessages>} */
export default {
  title: 'Settings/CommitMessages',
  component: CommitMessages,
};

/** @type {StoryObj<typeof CommitMessages>} */
export const SayWhichAgent = {
  render: () => html`<${Assisted} initial=${{ Tool: 'vespiary' }} />`,
  play: async ({ canvas, canvasElement }) => {
    const toggle = canvas.getByRole('switch', {
      name: 'Say which agent assisted',
    });
    const output = canvasElement.querySelector('output');
    await expect(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    await expect(toggle).toBeChecked();
    await expect(output).toHaveTextContent(
      '{"Tool":"vespiary","Assisted-by":"{agent}"}'
    );
    await userEvent.click(toggle);
    await expect(toggle).not.toBeChecked();
    await expect(output).toHaveTextContent('{"Tool":"vespiary"}');
  },
};

/** @type {StoryObj<typeof CommitMessages>} */
export const OwnAssistedLine = {
  render: () =>
    html`<${Assisted} initial=${{ 'Assisted-by': '{provider}/{model}' }} />`,
  play: async ({ canvas, canvasElement }) => {
    const toggle = canvas.getByRole('switch', {
      name: 'Say which agent assisted',
    });
    await expect(toggle).toBeChecked();
    await expect(
      canvas.getByText('Assisted-by: {provider}/{model}')
    ).toBeVisible();
    await userEvent.click(toggle);
    await userEvent.click(toggle);
    await expect(canvasElement.querySelector('output')).toHaveTextContent(
      '{"Assisted-by":"{provider}/{model}"}'
    );
  },
};
