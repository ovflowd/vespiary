import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { StandingApprovals } from '../../pages/settings/standing-approvals.mjs';
import { ConfirmHost } from '../dialog.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const posted = fn();

/** @type {Meta<typeof StandingApprovals>} */
export default {
  title: 'Pages/StandingApprovals',
  component: StandingApprovals,
  decorators: [story => html`${story()}<${ConfirmHost} />`],
  beforeEach: () => {
    const real = globalThis.fetch;
    posted.mockClear();
    const rules = ['a', 'b', 'c'].map(id => ({
      id,
      kind: 'round-limit',
      projectIds: id === 'c' ? ['p', 'p_gone'] : ['p'],
      maxRounds: 3,
      expiresAt: Date.now() + 86400000,
      revokedAt: /** @type {number|null} */ (null),
    }));
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/projects')) {
        return Response.json({ projects: [{ id: 'p', name: 'Web' }] });
      }
      if (url.endsWith('/standing-approvals')) {
        return Response.json({ rules });
      }
      if (init?.method === 'POST' && url.endsWith('/standing-approvals/c')) {
        posted(JSON.parse(String(init.body)));
        return Response.json({});
      }
      if (init?.method === 'DELETE' && url.endsWith('/standing-approvals/b')) {
        rules[1].revokedAt = Date.now();
        return Response.json({});
      }
      return real(input, init);
    };
    return () => {
      globalThis.fetch = real;
    };
  },
};

/** @param {string} label - Dialog action */
async function answer(label) {
  const dialog = await within(document.body).findByRole('alertdialog');
  await userEvent.click(within(dialog).getByText(label));
}

/** @param {boolean} editing - Start with an existing rule
 * @returns {StoryObj<typeof StandingApprovals>} Exercise the draft across list actions */
const preserve = editing => ({
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const rounds = await page.findByRole('spinbutton');
    if (editing) {
      await userEvent.click(page.getAllByText('Edit')[0]);
    }
    const field = editing ? page.getByRole('spinbutton') : rounds;
    await userEvent.clear(field);
    await userEvent.type(field, '17');
    await userEvent.click(page.getAllByText('Revoke')[1]);
    await answer('Revoke');
    await page.findByText(/revoked/);
    await expect(page.getByRole('spinbutton')).toHaveValue(17);
    await userEvent.click(page.getAllByText('Edit')[1]);
    await answer('Cancel');
    await expect(page.getByRole('spinbutton')).toHaveValue(17);
    await userEvent.click(
      editing
        ? page.getByRole('button', { name: 'Cancel' })
        : page.getAllByText('Edit')[0]
    );
    await answer('Discard changes');
    await expect(page.getByRole('spinbutton')).toHaveValue(editing ? null : 3);
    const [rule] = page.getAllByRole('listitem');
    await expect(rule).toHaveTextContent('Web · 3 rounds · expires tomorrow');
  },
});

export const CreateDraft = preserve(false);
export const EditDraft = preserve(true);

/**
 * The daemon refuses a deleted project, and no checkbox could take it out.
 *
 * @type {StoryObj<typeof StandingApprovals>}
 */
export const EditAfterProjectDeleted = {
  play: async ({ canvas }) => {
    const rule = await canvas.findByText(/Web, Deleted project/);
    await expect(rule).toBeVisible();
    await userEvent.click(canvas.getAllByText('Edit')[2]);
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(posted).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ projectIds: ['p'], maxRounds: 3 })
      )
    );
  },
};
