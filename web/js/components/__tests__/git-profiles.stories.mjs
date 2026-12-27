import { expect, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toasts } from '../../lib/toast.mjs';
import { ProfilesPanel } from '../../pages/git/profiles-panel.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const profile = {
  id: 'gp_1',
  updatedAt: 123,
  name: 'work',
  userName: 'Build Bot',
  userEmail: 'bot@example.com',
  signing: 'ssh',
  githubUser: 'octocat',
  hasKey: true,
  publicKey: 'ssh-ed25519 AAAA bot@example.com',
  hosts: ['github.com'],
  isDefault: true,
};

/** @type {Meta<typeof ProfilesPanel>} */
export default {
  title: 'Pages/GitProfiles',
  component: ProfilesPanel,
  render: () =>
    html`<${ProfilesPanel}
      loading=${false}
      reload=${async () => {}}
      data=${{ profiles: [profile, { ...profile, id: 'gp_3', name: 'remote', signing: 'signer', hasKey: false, signerSocket: '/signer' }, { ...profile, id: 'gp_2', name: 'local', signing: 'none', publicKey: null, hasKey: false, githubUser: null, hosts: [], isDefault: false }] }}
    />`,
};

/**
 * @param {ReturnType<typeof within>} canvas - Story canvas
 * @param {string} name - Row name
 * @returns {Promise<void>}
 */
const openEditor = async (canvas, name) => {
  await userEvent.click(
    canvas.getByRole('button', { name: `More actions for ${name}` })
  );
  const menu = canvas.getByRole('group', { name: `More actions for ${name}` });
  await userEvent.click(within(menu).getByRole('button', { name: 'Edit' }));
};

/** @type {StoryObj<typeof ProfilesPanel>} */
export const Rows = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: 'Test local' })
    ).toBeEnabled();
    const wrap = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.table-wrap')
    );
    await expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth);
    const user = canvas.getAllByText('GitHub user octocat')[0];
    await expect(user.getClientRects()).toHaveLength(1);
  },
};

/** @type {StoryObj<typeof ProfilesPanel>} */
export const Edit = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await openEditor(canvas, 'work');
    const dialog = await canvas.findByRole('dialog');
    const form = within(dialog);
    await expect(form.getByDisplayValue('Build Bot')).toBeVisible();
    await expect(form.getByDisplayValue('bot@example.com')).toBeVisible();
    await expect(form.getByDisplayValue('octocat')).toBeVisible();
    await expect(
      form.getByRole('checkbox', { name: 'Default profile everywhere else' })
    ).toBeChecked();
    await expect(
      form.getByRole('checkbox', { name: 'Replace the existing key' })
    ).not.toBeChecked();
    await expect(form.getByText('github.com')).toBeVisible();
  },
};

/**
 * Submits an editor and captures the PATCH before the dialog closes.
 *
 * @param {HTMLElement} element - Story canvas
 * @param {string} name - Row name
 * @returns {Promise<any>} Posted fields
 */
const save = async (element, name) => {
  const canvas = within(element);
  await openEditor(canvas, name);
  const dialog = await canvas.findByRole('dialog');
  const form = within(dialog);
  if (name === 'work') {
    await userEvent.click(
      form.getByRole('checkbox', { name: 'Replace the existing key' })
    );
  } else if (name === 'remote') {
    await userEvent.clear(form.getByDisplayValue(profile.publicKey));
  } else {
    await userEvent.type(form.getByDisplayValue('Build Bot'), ' Two');
  }
  const patch = api.patch;
  /** @type {unknown} */
  let fields;
  try {
    api.patch = async (_path, body) => {
      fields = body;
      return {
        ...profile,
        publicKey: name === 'work' ? 'ssh-ed25519 BBBB' : null,
      };
    };
    await userEvent.click(form.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fields).toBeDefined());
    return fields;
  } finally {
    api.patch = patch;
  }
};

/** @type {StoryObj<typeof ProfilesPanel>} */
export const Save = {
  play: async ({ canvasElement }) => {
    const body = await save(canvasElement, 'local');
    await expect(body).toMatchObject({
      expectedUpdatedAt: 123,
      userName: 'Build Bot Two',
    });
    await expect(body).not.toHaveProperty('signing');
  },
};

/** @type {StoryObj<typeof ProfilesPanel>} */
export const ReplaceKey = {
  play: async ({ canvasElement }) => {
    const body = await save(canvasElement, 'work');
    await expect(body).toMatchObject({ generate: true });
    await expect(body).not.toHaveProperty('signing');
  },
};

/** @type {StoryObj<typeof ProfilesPanel>} */
export const ResetSigner = {
  play: async ({ canvasElement }) => {
    const body = await save(canvasElement, 'remote');
    await expect(body).toMatchObject({ publicKey: null });
    await expect(body).not.toHaveProperty('signerSocket');
  },
};

/** @type {StoryObj<typeof ProfilesPanel>} */
export const FailedCheck = {
  play: async ({ canvasElement }) => {
    const post = api.post;
    try {
      api.post = async () => ({ status: 'fail', detail: 'Key missing' });
      await userEvent.click(
        within(canvasElement).getByRole('button', { name: 'Test work' })
      );
      await waitFor(() =>
        expect(toasts.value.at(-1)).toMatchObject({
          kind: 'danger',
          text: 'work: Key missing',
        })
      );
    } finally {
      api.post = post;
    }
  },
};

/** @type {StoryObj<typeof ProfilesPanel>} */
export const SelectedChecks = {
  play: async ({ canvas }) => {
    const post = api.post;
    const calls = /** @type {string[]} */ ([]);
    try {
      api.post = async path => {
        calls.push(path);
        return calls.length === 1
          ? { status: 'ok' }
          : { status: 'fail', detail: 'Signer unavailable' };
      };
      await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
      await userEvent.click(canvas.getByLabelText('Select page'));
      await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
      await userEvent.click(canvas.getByRole('menuitem', { name: /Test 3/ }));
      await waitFor(() =>
        expect(toasts.value.at(-1)).toMatchObject({
          kind: 'danger',
          text: 'Item 2 of 3 failed. 1 completed. remote — Signer unavailable',
        })
      );
      await expect(calls).toEqual([
        '/git/profiles/gp_1/check',
        '/git/profiles/gp_3/check',
      ]);
      await expect(
        canvas.getByRole('button', { name: 'Select' })
      ).toBeVisible();
      await expect(canvas.queryByLabelText('Select page')).toBeNull();
    } finally {
      api.post = post;
    }
  },
};
