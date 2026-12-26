import { useState } from 'preact/hooks';
import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import {
  TermsHost,
  cancelReview,
  reviewTerms,
  TermsBanner,
  StartFailure,
  pendingReviews,
} from '../terms.mjs';
import { opened } from './opened.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof TermsHost>} */
export default {
  title: 'Integrations/Terms',
  component: TermsHost,
  subcomponents: { TermsBanner, StartFailure },
  render: () => html`<${TermsHost} />`,
  play: async context => {
    await opened(context);
    const title = context.canvasElement.querySelector('h2');
    await expect(title).toHaveFocus();
    const checkbox = /** @type {HTMLInputElement} */ (
      context.canvasElement.querySelector('input[type=checkbox]')
    );
    const button = context.canvasElement.querySelector('button[type=submit]');
    await expect(button).toBeDisabled();
    const root = within(context.canvasElement);
    await expect(root.getAllByRole('listitem')).toHaveLength(3);
    await expect(
      root.getByText('Show the full notice').parentElement
    ).not.toHaveAttribute('open');
    for (const link of root.queryAllByRole('link')) {
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(link.getAttribute('rel')).toContain('noopener');
    }
    const label = checkbox.closest('label');
    const text = label?.querySelector('span');
    await expect(text?.getBoundingClientRect().left).toBeGreaterThan(
      checkbox.getBoundingClientRect().right + 5
    );
    const dialog = root.getByRole('dialog');
    await expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
    checkbox.focus();
    await userEvent.keyboard('[Space]');
    await expect(button).toBeEnabled();
    await expect(checkbox).toHaveAccessibleName(/^I have read/);
  },
};

/**
 * @param {string} kind - Kind to connect
 * @returns {{ beforeEach: () => () => void }} Story setup that installs the terms response for this integration and returns cleanup.
 */
const review = kind => ({
  beforeEach: () => {
    const post = spyOn(api, 'post').mockResolvedValue({ challengeId: 'story' });
    void showReview(kind);
    return () => {
      cancelReview();
      post.mockRestore();
    };
  },
});
export const Claude = review('claude');
export const Codex = review('codex');
export const Opencode = review('opencode');
export const Grok = review('grok');
export const Copilot = review('copilot');
export const Perplexity = review('perplexity');
export const Ollama = review('ollama');
export const Mlx = review('mlx');
export const Github = review('github');
export const Gitlab = review('gitlab');
export const Gitea = review('gitea');
export const Git = review('git');
export const Sftp = review('sftp');
export const Scp = review('scp');
export const Smb = review('smb');
export const GithubActions = review('github-actions');
export const Telegram = review('telegram');
export const Discord = review('discord');
export const Slack = review('slack');
export const Whatsapp = review('whatsapp');
export const Mcp = review('mcp');
export const Skill = review('skill');
export const Marketplace = review('marketplace');

/** @param {string} kind - Kind to connect */
async function showReview(kind) {
  try {
    await reviewTerms(kind);
  } catch (error) {
    if (!(
      error instanceof Error && error.message === 'Terms were not accepted.'
    )) {
      throw error;
    }
  }
}

const reviews = ['Day', 'Night', 'Lab'].map((name, index) => ({
  key: name,
  name,
  kind: index === 2 ? 'codex' : 'copilot',
  id: `agent:${index}`,
}));

/**
 * Reset the one-time reminder for each viewport.
 * @returns {() => void} Cleanup callback that restores the original test state.
 */
const prepare = () => {
  const key = 'vespiary.terms.seen.person_story';
  localStorage.removeItem(key);
  let count = 0;
  const post = spyOn(api, 'post').mockImplementation(async () => ({
    challengeId: String(++count),
  }));
  pendingReviews.value = reviews;
  return () => {
    cancelReview();
    localStorage.removeItem(key);
    pendingReviews.value = [];
    post.mockRestore();
  };
};
/** @type {StoryObj<typeof TermsHost>} */
export const Banner = {
  beforeEach: prepare,
  render: () => html`<${TermsBanner} reviews=${reviews} /><${TermsHost} />`,
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByText('3 integrations need a terms review')
    ).toBeVisible();
  },
};
/** @type {StoryObj<typeof TermsHost>} */
export const ReminderSeen = {
  beforeEach: prepare,
  render: () => {
    const [visit, setVisit] = useState(0);
    const targets =
      visit < 2 ? reviews : [{ ...reviews[0], key: 'next-version' }];
    return html`<button onClick=${() => setVisit(visit + 1)}>
        Revisit dashboard
      </button>
      <${TermsBanner} key=${visit} reviews=${targets} />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const revisit = canvas.getByRole('button', { name: 'Revisit dashboard' });
    await userEvent.click(
      canvas.getByRole('button', { name: 'Dismiss terms reminder' })
    );
    await userEvent.click(revisit);
    await expect(
      canvas.queryByRole('button', { name: 'Review all' })
    ).toBeNull();
    await userEvent.click(revisit);
    await expect(
      canvas.getByText('1 integration needs a terms review')
    ).toBeVisible();
  },
};
/** @type {StoryObj<typeof TermsHost>} */
export const ReviewAll = {
  ...Banner,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Review all' }));
    const dialog = await canvas.findByRole('dialog');
    const boxes = within(dialog).getAllByRole('checkbox');
    const submit = within(dialog).getByRole('button', {
      name: 'Accept and continue',
    });
    await expect(boxes).toHaveLength(3);
    for (const box of boxes) {
      await expect(submit).toBeDisabled();
      await userEvent.click(box);
    }
    await expect(submit).toBeEnabled();
    await userEvent.click(boxes[1]);
    await expect(submit).toBeDisabled();
    await userEvent.click(boxes[1]);
    await userEvent.click(submit);
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(6));
    for (const [index, target] of reviews.entries()) {
      await expect(api.post).toHaveBeenCalledWith(
        `/integrations/${encodeURIComponent(target.id)}/terms`,
        {
          accepted: true,
          challengeId: String(index + 1),
          termsVersion: expect.any(String),
        }
      );
    }
    await userEvent.click(canvas.getByRole('button', { name: 'Review all' }));
    const reopened = await canvas.findByRole('dialog');
    for (const box of within(reopened).getAllByRole('checkbox')) {
      await expect(box).not.toBeChecked();
    }
  },
};
/** @type {StoryObj<typeof TermsHost>} */
export const BlockedStart = {
  beforeEach: prepare,
  render: () =>
    html`<${StartFailure}
        source=${{ provider: 'copilot', accountId: '1', error: 'Acknowledge with --accept-terms' }}
      /><${TermsHost} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText(/GitHub Copilot.*needs/)).toBeVisible();
    await expect(canvasElement.textContent).not.toContain('--accept-terms');
    const trigger = canvas.getByRole('button', { name: 'Review terms' });
    await expect(canvas.queryByRole('dialog')).toBeNull();
    trigger.focus();
    await userEvent.keyboard('[Enter]');
    const dialog = await canvas.findByRole('dialog');
    await expect(within(dialog).getByText('Night')).toBeVisible();
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    await waitFor(() => expect(canvas.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
    await expect(api.post).toHaveBeenCalledTimes(1);
  },
};
