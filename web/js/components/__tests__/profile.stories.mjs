import { expect, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { THEME_KEY } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { location as route, navigate } from '../../lib/router.mjs';
import { setTheme, theme } from '../../lib/theme.mjs';
import { ProfilePage } from '../../pages/profile.mjs';
import { Toasts } from '../toasts.mjs';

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

/**
 * Somebody who is no owner links an account at a Git host with a code, and
 * removes one they linked.
 *
 * @type {StoryObj<typeof ProfilePage>}
 */
export const LinkGitAccount = {
  parameters: { rights: { admin: false, actions: ['ask'], projects: [] } },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/auth/profile/git/links') {
        return {
          links: [{ id: 'gl_1', host: 'gitlab.com', login: 'claudio' }],
          hosts: [{ host: 'github.com', hostType: 'github', via: 'code' }],
        };
      }
      if (path === '/login-tools') {
        return { tools: [{ id: 'gh', installed: true }] };
      }
      if (path.includes('/qr')) {
        return { svg: '<svg xmlns="http://www.w3.org/2000/svg" />' };
      }
      return path === '/messaging/channels'
        ? { channels: [] }
        : {
            person: { ...person, roles: ['member'], permissions: null },
            passkeys: [],
            sessions: [],
          };
    });
    const post = spyOn(api, 'post').mockImplementation(async path =>
      path.endsWith('/poll')
        ? { id: 'flow', state: 'waiting', userCode: 'DC28-BD97' }
        : {
            id: 'flow',
            state: 'waiting',
            userCode: 'DC28-BD97',
            verificationUri: 'https://github.com/login/device',
          }
    );
    return () => {
      get.mockRestore();
      post.mockRestore();
    };
  },
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', {
      name: 'Link github.com',
    });
    await expect(
      canvas.getByRole('button', { name: 'Unlink claudio on gitlab.com' })
    ).toBeVisible();
    await expect(
      canvas.getByText(/asks you to allow it its usual access/)
    ).toBeVisible();
    await userEvent.click(button);
    const dialog = await canvas.findByRole('dialog');
    const code = await within(dialog).findByText('DC28-BD97');
    await expect(code).toBeVisible();
    await expect(api.post).toHaveBeenCalledWith('/auth/profile/git/links', {
      host: 'github.com',
    });
  },
};

/**
 * Once the code is entered, the account it linked is named.
 *
 * @type {StoryObj<typeof ProfilePage>}
 */
export const LinkedWithACode = {
  parameters: LinkGitAccount.parameters,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/auth/profile/git/links') {
        return {
          links: [],
          hosts: [{ host: 'github.com', hostType: 'github', via: 'code' }],
        };
      }
      if (path === '/login-tools') {
        return { tools: [{ id: 'gh', installed: true }] };
      }
      return path === '/messaging/channels'
        ? { channels: [] }
        : {
            person: { ...person, roles: ['member'], permissions: null },
            passkeys: [],
            sessions: [],
          };
    });
    const post = spyOn(api, 'post').mockResolvedValue({
      id: 'flow',
      host: 'github.com',
      state: 'done',
      accountId: 'gl_2',
      login: 'octocat',
    });
    return () => {
      get.mockRestore();
      post.mockRestore();
    };
  },
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', {
      name: 'Link github.com',
    });
    await userEvent.click(button);
    const dialog = await canvas.findByRole('dialog');
    const named = await within(dialog).findByText(
      'Linked octocat on github.com'
    );
    await expect(named).toBeVisible();
    await expect(dialog).toHaveTextContent('unlink it');
  },
};

const STATE = `vgs_${'s'.repeat(43)}`;

/**
 * The Profile as a browser opens it on the way back from a Gitea host.
 *
 * @param {Record<string, string>} answer - What the host sent with the state
 * @returns {() => () => void} What sets the page up, and takes it down
 */
const backFromGitea = answer => () => {
  const hash = window.location.hash;
  const previous = route.value;
  const query = new URLSearchParams({ state: STATE, ...answer });
  navigate(`/profile?${query}`, { replace: true });
  const get = spyOn(api, 'get').mockImplementation(async path => {
    if (path === '/auth/profile/git/links') {
      return { links: [], hosts: [] };
    }
    return path === '/messaging/channels'
      ? { channels: [] }
      : {
          person: { ...person, roles: ['member'], permissions: null },
          passkeys: [],
          sessions: [],
        };
  });
  const post = spyOn(api, 'post').mockResolvedValue({
    links: [{ id: 'gl_9', host: 'git.example.com', login: 'bob' }],
    linked: 'gl_9',
  });
  return () => {
    window.history.replaceState(window.history.state, '', hash || '#/');
    route.value = previous;
    get.mockRestore();
    post.mockRestore();
  };
};

/**
 * The code a Gitea host sent back finishes the link and leaves the address.
 * Earlier stories may still be mounted and follow the address too, so neither
 * story counts the calls or the toasts.
 *
 * @type {StoryObj<typeof ProfilePage>}
 */
export const FinishGiteaLink = {
  parameters: { rights: { admin: false, actions: ['ask'], projects: [] } },
  beforeEach: backFromGitea({ code: 'forge-code' }),
  render: () => html`<${ProfilePage} /><${Toasts} />`,
  play: async ({ canvas }) => {
    await canvas.findAllByText('Linked bob on git.example.com.');
    await expect(api.post).toHaveBeenCalledWith(
      '/auth/profile/git/links/finish',
      { state: STATE, code: 'forge-code' }
    );
    await expect(window.location.hash).toBe('#/profile');
  },
};

/**
 * A Gitea that already granted the application something else says so.
 *
 * @type {StoryObj<typeof ProfilePage>}
 */
export const RefusedGiteaLink = {
  parameters: { rights: { admin: false, actions: ['ask'], projects: [] } },
  beforeEach: backFromGitea({
    error: 'server_error',
    error_description: 'a grant exists with different scope',
  }),
  render: () => html`<${ProfilePage} /><${Toasts} />`,
  play: async ({ canvas }) => {
    await canvas.findAllByText(/Revoke it in Gitea/);
    await expect(api.post).not.toHaveBeenCalled();
    await expect(window.location.hash).toBe('#/profile');
  },
};
