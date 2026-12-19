import { expect, spyOn, userEvent } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { reviewTerms } from '../terms.mjs';
import { opened } from './opened.mjs';

/** @type {import('@storybook/preact-vite').Meta<typeof ConfirmHost>} */
export default {
  title: 'Integrations/Terms',
  component: ConfirmHost,
  render: () => html`<${ConfirmHost} />`,
  play: async context => {
    await opened(context);
    const checkbox = /** @type {HTMLInputElement} */ (
      context.canvasElement.querySelector('input[type=checkbox]')
    );
    const button = context.canvasElement.querySelector('button[type=submit]');
    await expect(button).toBeDisabled();
    await userEvent.click(checkbox);
    await expect(button).toBeEnabled();
  },
};

/** @param {string} kind - Kind to connect */
const review = kind => ({
  beforeEach: () => {
    const post = spyOn(api, 'post').mockResolvedValue({ challengeId: 'story' });
    void showReview(kind);
    return () => post.mockRestore();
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
