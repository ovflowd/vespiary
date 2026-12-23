import { expect, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { VerifiedMark } from '../verified-mark.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof VerifiedMark>} */
export default {
  title: 'Data/VerifiedMark',
  component: VerifiedMark,
  args: { item: { mark: 'builtIn' } },
};

/** @type {StoryObj<typeof VerifiedMark>} */
export const BuiltIn = {
  play: async ({ canvas }) => {
    const mark = canvas.getByRole('button', { name: 'Built into Vespiary' });
    await userEvent.hover(mark);
    await expect(
      canvas.getByRole('tooltip', { name: 'Built into Vespiary' })
    ).toBeVisible();
    await userEvent.unhover(mark);
  },
};

/** @type {StoryObj<typeof VerifiedMark>} */
export const Listed = { args: { item: { mark: 'listed' } } };

/** @type {StoryObj<typeof VerifiedMark>} */
export const Verified = {
  args: { item: { status: 'verified', category: 'skills' } },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('button', { name: 'Verified source' })
    ).toHaveAccessibleDescription(/does not guarantee safety/);
  },
};

/** @type {StoryObj<typeof VerifiedMark>} */
export const InLinks = {
  render: () =>
    html`<div class="stack market-copy">
      ${[
        { name: 'Ollama', mark: 'builtIn' },
        { name: 'Review notes', status: 'verified', category: 'skills' },
        { name: 'guide', status: 'unsigned', category: 'skills' },
        {
          name: 'com.example/files',
          status: 'verified',
          category: 'servers',
          registry: true,
        },
      ].map(
        item =>
          html`<a href="#/integrations/marketplace"
            ><strong
              >${item.name} <${VerifiedMark} item=${item} inLink /></strong
          ></a>`
      )}
    </div>`,
  play: async ({ canvas }) => {
    await expect(canvas.queryByRole('button')).toBeNull();
    for (const name of [
      'Ollama Built into Vespiary',
      'Review notes Verified source',
      'guide',
      'com.example/files',
    ]) {
      await expect(canvas.getByRole('link', { name })).toBeVisible();
    }
  },
};
