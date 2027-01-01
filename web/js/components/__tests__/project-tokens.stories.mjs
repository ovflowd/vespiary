import { expect, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { termsFor } from '../../lib/terms.mjs';
import { ProjectTokens } from '../../pages/projects/project-tokens.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { TermsHost } from '../terms.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const WORK = {
  id: 'ga_1',
  label: 'work',
  host: 'github.com',
  hostType: 'github',
  method: 'oauth',
};

const OWN = {
  id: 'ga_9',
  label: 'Project token',
  host: 'github.com',
  hostType: 'github',
  method: 'token',
  expiresAt: Date.UTC(2030, 0, 1),
  lastCheck: { status: 'fail', detail: 'The host refused it.', at: 0 },
};

const ROW = {
  projectId: 'p_1',
  project: 'web',
  accountId: 'ga_9',
  projectAccounts: [OWN],
  projectsAccountId: 'ga_1',
  projectsNote:
    'It is missing the read:project scope, which reading GitHub Projects needs.',
  tokenTargets: {
    git: { host: 'github.com', kind: 'github' },
    'github-projects': { host: 'github.com', kind: 'github' },
  },
};

/** What the section told the form around it about typed tokens. */
const noted = /** @type {string[]} */ ([]);

const FORM = /** @type {any} */ ({
  setPending: (/** @type {string} */ path) => noted.push(`typed ${path}`),
  clearPending: (/** @type {string} */ path) => noted.push(`cleared ${path}`),
});

/** @type {Meta<typeof ProjectTokens>} */
export default {
  title: 'Pages/ProjectTokens',
  component: ProjectTokens,
  args: { row: ROW, accounts: [WORK], form: FORM },
  render: args =>
    html`<div class="card"><${ProjectTokens} ...${args} /></div>
      <${ConfirmHost} />
      <${TermsHost} />`,
};

/**
 * One token is stored, with how its last test went and when it expires, and
 * can be tested, replaced or removed; the other can be added, and the account
 * chosen for GitHub Projects says what it lacks.
 *
 * @type {StoryObj<typeof ProjectTokens>}
 */
export const Stored = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByText('Project tokens and GitHub Projects')
    );
    await expect(
      canvas.getByRole('combobox', { name: 'GitHub Projects account' })
    ).toHaveValue('ga_1');
    await expect(canvas.getByText(/missing the read:project/)).toBeVisible();
    await expect(canvas.getByText('The host refused it.')).toBeVisible();
    await expect(canvas.getByText(/Expires/)).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Test token for this project' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Remove token for this project' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Replace token' })
    ).toBeDisabled();
    await expect(
      canvas.getByRole('button', { name: 'Save token' })
    ).toBeDisabled();
  },
};

/**
 * A new token is sent once its host's terms are accepted, and leaves the
 * field.
 *
 * @type {StoryObj<typeof ProjectTokens>}
 */
export const Saving = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const page = within(canvasElement.ownerDocument.body);
    const { post, put } = api;
    /** @type {[string, any][]} */
    const sent = [];
    noted.length = 0;
    try {
      api.post = async () => ({
        challengeId: 'c1',
        termsVersion: termsFor('github').version,
      });
      api.put = async (path, body) => {
        sent.push([path, body]);
        return { lastCheck: { status: 'ok' } };
      };
      await userEvent.click(
        canvas.getByText('Project tokens and GitHub Projects')
      );
      const field = canvas.getByLabelText('Token for GitHub Projects only');
      await expect(field).toHaveAttribute('type', 'password');
      await userEvent.type(field, 'made-up{Enter}');
      const opened = await page.findByRole('dialog');
      const dialog = within(opened);
      await userEvent.click(dialog.getByRole('checkbox'));
      await userEvent.click(
        dialog.getByRole('button', { name: 'Accept and continue' })
      );
      await waitFor(() => expect(field).toHaveValue(''));
      await waitFor(() =>
        expect(noted).toEqual([
          'typed projectToken.github-projects',
          'cleared projectToken.github-projects',
        ])
      );
      await expect(sent).toEqual([
        [
          '/git/mappings/p_1/tokens/github-projects',
          expect.objectContaining({ secret: 'made-up', accepted: true }),
        ],
      ]);
    } finally {
      api.post = post;
      api.put = put;
    }
  },
};

/**
 * Removing a token asks first, and says what the project uses afterwards.
 *
 * @type {StoryObj<typeof ProjectTokens>}
 */
export const Removing = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const page = within(canvasElement.ownerDocument.body);
    const { del } = api;
    /** @type {string[]} */
    const removed = [];
    try {
      api.del = async path => {
        removed.push(path);
      };
      await userEvent.click(
        canvas.getByText('Project tokens and GitHub Projects')
      );
      const remove = canvas.getByRole('button', {
        name: 'Remove token for this project',
      });
      await userEvent.click(remove);
      const asked = await page.findByRole('alertdialog');
      await expect(asked).toHaveAccessibleDescription(
        /no default account for github\.com/
      );
      await userEvent.click(
        within(asked).getByRole('button', { name: 'Cancel' })
      );
      await expect(removed).toEqual([]);

      await userEvent.click(remove);
      const again = await page.findByRole('alertdialog');
      await userEvent.click(
        within(again).getByRole('button', { name: 'Remove' })
      );

      await waitFor(() =>
        expect(removed).toEqual(['/git/mappings/p_1/tokens/git'])
      );
    } finally {
      api.del = del;
    }
  },
};

/**
 * Where no host can be told any more, nothing can be typed, and the stored
 * token can still be tested and removed.
 *
 * @type {StoryObj<typeof ProjectTokens>}
 */
export const NoHost = {
  args: {
    row: { ...ROW, tokenTargets: { ...ROW.tokenTargets, git: null } },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const { post } = api;
    /** @type {string[]} */
    const tested = [];
    try {
      api.post = async path => {
        tested.push(path);
        return { status: 'ok', detail: 'Connected.' };
      };
      await userEvent.click(
        canvas.getByText('Project tokens and GitHub Projects')
      );
      await expect(
        canvas.queryByLabelText('Token for this project only')
      ).toBeNull();
      await expect(
        canvas.getByRole('button', { name: 'Remove token for this project' })
      ).toBeVisible();

      await userEvent.click(
        canvas.getByRole('button', { name: 'Test token for this project' })
      );

      await waitFor(() =>
        expect(tested).toEqual(['/git/mappings/p_1/tokens/git/test'])
      );
    } finally {
      api.post = post;
    }
  },
};
