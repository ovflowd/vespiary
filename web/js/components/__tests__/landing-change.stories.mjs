import { expect } from 'storybook/test';

import { ChangeLink, LandingChange, QuotedText } from '../landing-change.mjs';
import { landingChange, landingCommits } from './merge-fixtures.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof LandingChange>} */
export default {
  title: 'Data/LandingChange',
  component: LandingChange,
  subcomponents: { ChangeLink, QuotedText },
  args: { change: landingChange },
};

/** @type {StoryObj<typeof LandingChange>} */
export const Pending = {
  play: async ({ canvas }) => {
    const link = canvas.getByRole('link', { name: 'See the change on GitHub' });
    await expect(link).toHaveAttribute('href', landingChange.url);
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(canvas.getByText(/before you approve/)).toBeVisible();
  },
};

/** @type {StoryObj<typeof LandingChange>} */
export const Decided = {
  args: { decided: true },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('link')).toBeVisible();
    await expect(canvas.queryByText(/before you approve/)).toBeNull();
  },
};

/** @type {StoryObj<typeof LandingChange>} */
export const NoHost = {
  args: { change: null, commits: landingCommits },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText('Vespiary has no link to this change.')
    ).toBeVisible();
    await expect(
      canvas.getByText('git diff e17ca239e17c 26dab48826da')
    ).toBeVisible();
    await expect(canvas.queryByRole('link')).toBeNull();
  },
};
