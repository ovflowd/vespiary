import { expect, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { THEME_KEY } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { setTheme, theme } from '../../lib/theme.mjs';
import { ProfilePage } from '../../pages/profile.mjs';

/** @import { StoryObj } from '@storybook/preact-vite' */

const person = {
  id: 'person_story',
  name: 'Claudio',
  roles: ['owner'],
  identities: {},
  permissions: { actions: [], projects: [] },
};

export default {
  title: 'Pages/Profile',
  component: ProfilePage,
};

/** @type {StoryObj<typeof ProfilePage>} */
export const General = {
  render: () => html`<${ProfilePage} />`,
  beforeEach: () => {
    const fetch = globalThis.fetch;
    globalThis.fetch = async input => {
      const path = new URL(String(input), location.href).pathname;
      if (path.endsWith('/people')) {
        return Response.json({ people: [person] });
      }
      return Response.json({ channels: [], passkeys: [], invites: [] });
    };
    return () => {
      globalThis.fetch = fetch;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const browser = await canvas.findByRole('heading', {
      name: 'This browser',
    });
    const card = browser.closest('.card');
    await expect(card).toHaveTextContent(person.name);
    await expect(
      canvas.queryByRole('heading', { name: 'Appearance' })
    ).toBeNull();
    await expect(
      canvas.queryByRole('navigation', { name: /pagination/i })
    ).toBeNull();
    const choices = within(canvas.getByRole('group', { name: 'Theme' }));
    const previous = theme.value;
    const root = document.documentElement;
    const attribute = root.getAttribute('data-theme');
    try {
      for (const choice of ['Light', 'Dark', 'System']) {
        const button = choices.getByRole('button', { name: choice });
        await userEvent.click(button);
        await expect(button).toHaveAttribute('aria-pressed', 'true');
        await expect(localStorage.getItem(THEME_KEY)).toBe(
          choice === 'System' ? null : choice.toLowerCase()
        );
      }
    } finally {
      setTheme(previous);
      if (attribute === null) {
        root.removeAttribute('data-theme');
      } else {
        root.setAttribute('data-theme', attribute);
      }
    }
  },
};

/**
 * Somebody who is no owner links their own chat account with a code.
 *
 * @type {StoryObj<typeof ProfilePage>}
 */
export const LinkOwnAccount = {
  parameters: { rights: { admin: false, actions: ['ask'], projects: [] } },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/messaging/channels'
        ? {
            channels: ['telegram', 'whatsapp'].map(platform => ({ platform })),
          }
        : {
            person: {
              ...person,
              roles: ['member'],
              permissions: null,
              identities: { telegram: ['123456789'] },
            },
            passkeys: [{ id: 'pk_1', label: 'Work laptop' }],
            sessions: [],
          }
    );
    const post = spyOn(api, 'post').mockResolvedValue({
      code: 'K7QM4WZD',
      expiresAt: Date.UTC(2027, 0, 1),
    });
    return () => {
      get.mockRestore();
      post.mockRestore();
    };
  },
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', { name: 'Link WhatsApp' });
    await userEvent.click(button);
    const shown = await canvas.findByRole('dialog');
    const dialog = within(shown);
    await expect(dialog.getByText('/link K7QM4WZD')).toBeVisible();
    await expect(dialog.getByText(/^Send this/)).toBeVisible();
    await expect(api.post).toHaveBeenCalledWith(
      '/people/person_story/link-code',
      {}
    );
    await expect(canvas.queryByRole('button', { name: /^Unlink/ })).toBeNull();
  },
};

/**
 * Every platform is linked, one of them with an account that no private chat
 * has confirmed: its person still makes a code, since nobody else can.
 *
 * @type {StoryObj<typeof ProfilePage>}
 */
export const LinkAgain = {
  parameters: { rights: { admin: false, actions: ['ask'], projects: [] } },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/messaging/channels'
        ? { channels: [{ platform: 'telegram' }] }
        : {
            person: {
              ...person,
              roles: ['member'],
              permissions: null,
              identities: { telegram: ['123456789'] },
            },
            passkeys: [{ id: 'pk_1', label: 'Work laptop' }],
            sessions: [],
          }
    );
    const post = spyOn(api, 'post').mockResolvedValue({
      code: 'K7QM4WZD',
      expiresAt: Date.UTC(2027, 0, 1),
    });
    return () => {
      get.mockRestore();
      post.mockRestore();
    };
  },
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', { name: 'Link code' });
    await userEvent.click(button);
    const shown = await canvas.findByRole('dialog');
    await expect(within(shown).getByText('/link K7QM4WZD')).toBeVisible();
    await expect(api.post).toHaveBeenCalledWith(
      '/people/person_story/link-code',
      {}
    );
  },
};

/**
 * A number typed in for somebody is marked, and one button proves it.
 *
 * @type {StoryObj<typeof ProfilePage>}
 */
export const ProveAnAccount = {
  parameters: { rights: { admin: false, actions: ['ask'], projects: [] } },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/messaging/channels'
        ? { channels: [{ platform: 'telegram' }] }
        : {
            person: {
              ...person,
              roles: ['member'],
              permissions: null,
              identities: { telegram: ['123456789'] },
              provenIdentities: [],
            },
            passkeys: [{ id: 'pk_1', label: 'Work laptop' }],
            sessions: [],
          }
    );
    const post = spyOn(api, 'post').mockResolvedValue({
      code: 'K7QM4WZD',
      expiresAt: Date.UTC(2027, 0, 1),
    });
    return () => {
      get.mockRestore();
      post.mockRestore();
    };
  },
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', {
      name: 'Prove an account',
    });
    await expect(canvas.getByText('Unproven')).toBeVisible();
    await userEvent.click(button);
    const shown = await canvas.findByRole('dialog');
    await expect(within(shown).getByText('/link K7QM4WZD')).toBeVisible();
  },
};
