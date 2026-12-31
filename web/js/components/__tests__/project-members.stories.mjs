import { expect, spyOn, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { Members } from '../../pages/projects/members.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const PROJECT = { id: 'p_web', name: 'web' };

const MEMBERSHIP = {
  members: [
    {
      id: 'person_ana',
      name: 'Ana Silva',
      groups: [{ id: 'owner', name: 'Owner', everywhere: true }],
    },
    {
      id: 'person_rae',
      name: 'Rae Kim',
      groups: [
        { id: 'triage', name: 'Triage', everywhere: true },
        { id: 'developer', name: 'Developer', everywhere: false },
      ],
    },
  ],
  groups: ['Developer', 'Write', 'SRE', 'Triage', 'Read'].map(name => ({
    id: name.toLowerCase(),
    name,
  })),
};

/** @type {Meta<typeof Members>} */
export default {
  title: 'Projects/Members',
  component: Members,
  render: () => html`<${Members} project=${PROJECT} />`,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/people'
        ? { people: [{ id: 'person_sam', name: 'Sam Lee' }] }
        : MEMBERSHIP
    );
    const put = spyOn(api, 'put').mockResolvedValue({});

    return () => {
      get.mockRestore();
      put.mockRestore();
    };
  },
};

/**
 * Roles held in every project show as such, and are not changed here: only
 * those of this project are sent.
 *
 * @type {StoryObj<typeof Members>}
 */
export const ChangesRoles = {
  play: async ({ canvas, userEvent }) => {
    const listed = await canvas.findByText('Triage (every project), Developer');
    await expect(listed).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Change the roles of Rae Kim' })
    );
    await expect(
      canvas.queryByRole('checkbox', { name: /^Triage/ })
    ).toBeNull();
    await expect(
      canvas.getByRole('checkbox', { name: /^Developer/ })
    ).toBeChecked();
    await userEvent.click(canvas.getByRole('checkbox', { name: /^Write/ }));
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/people/person_rae/groups', {
        project: PROJECT.id,
        groups: ['developer', 'write'],
      })
    );
  },
};

/** @type {StoryObj<typeof Members>} */
export const AddsSomebody = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    const add = await canvas.findByRole('button', { name: 'Add member' });
    await userEvent.click(add);
    const form = within(canvasElement);
    const save = form.getByRole('button', { name: 'Save' });
    await expect(save).toBeDisabled();
    await form.findByRole('option', { name: 'Sam Lee' });
    const who = form.getByRole('combobox', { name: /^Person/ });
    await userEvent.selectOptions(who, 'person_sam');
    await userEvent.click(form.getByRole('checkbox', { name: /^Read/ }));
    await userEvent.click(save);
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/people/person_sam/groups', {
        project: PROJECT.id,
        groups: ['read'],
      })
    );
  },
};

/**
 * On a narrow screen nothing runs past the edge.
 *
 * @type {StoryObj<typeof Members>}
 */
export const Phone = {
  globals: { viewport: { value: 'compact' } },
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByRole('button', { name: 'Add member' });
    await expect(canvasElement.scrollWidth).toBeLessThanOrEqual(
      canvasElement.clientWidth
    );
  },
};
