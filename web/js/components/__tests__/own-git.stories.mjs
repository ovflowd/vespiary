import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toasts } from '../../lib/toast.mjs';
import { ProfilePage } from '../../pages/profile.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { TermsHost } from '../terms.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const DAY = 24 * 60 * 60 * 1000;
const HOSTS = [
  { host: 'github.com', hostType: 'github' },
  { host: 'gitlab.com', hostType: 'gitlab' },
  { host: 'git.example.com', hostType: 'gitea' },
  { host: 'code.example.org', hostType: 'generic' },
];

/**
 * @param {Record<string, unknown>} fields - What differs
 * @returns {{ id: string; label: string; host: string; hostType: string; method: string; login: string; publicKey: null; expiresAt: null; check: { status: string; at: number; detail: string; }; emails: string[]; isDefault: boolean; }} The account's row.
 */
const account = fields => ({
  id: 'ga_1',
  label: 'GitHub',
  host: 'github.com',
  hostType: 'github',
  method: 'cli',
  login: 'claudio',
  publicKey: null,
  expiresAt: null,
  check: { status: 'ok', at: 1, detail: '' },
  emails: ['claudio@example.org', '1234567+claudio@users.noreply.github.com'],
  isDefault: true,
  ...fields,
});

const EMPTY = { accounts: [], profiles: [], hosts: HOSTS, shared: false };
const FILLED = {
  hosts: HOSTS,
  shared: true,
  accounts: [
    account({}),
    account({
      id: 'ga_2',
      label: 'work',
      method: 'token',
      login: 'claudio-at-work',
      isDefault: false,
      expiresAt: Date.now() + 5 * DAY,
      check: {
        status: 'warn',
        at: 1,
        detail:
          'This token may not list your addresses. It needs “Email addresses: read” (classic: user:email). Until then only GitHub’s private address can be used.',
      },
      emails: ['7654321+claudio-at-work@users.noreply.github.com'],
    }),
    account({
      id: 'ga_3',
      label: 'GitLab',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'token',
      expiresAt: Date.now() - DAY,
      check: {
        status: 'fail',
        at: 1,
        detail: 'GET /user: HTTP 401: the token expired',
        login: 'claudio',
      },
      emails: ['claudio@example.org', 'old@example.org'],
    }),
    account({
      id: 'ga_4',
      label: 'code.example.org',
      host: 'code.example.org',
      hostType: 'generic',
      method: 'ssh',
      login: null,
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample vespiary',
      check: null,
      emails: [],
    }),
  ],
  profiles: [
    {
      id: 'gp_1',
      name: 'Claudio',
      email: '1234567+claudio@users.noreply.github.com',
      account: 'ga_1',
      onlyOn: null,
      confirmed: true,
      isDefault: true,
    },
    {
      id: 'gp_4',
      name: 'Claudio at work',
      email: '7654321+claudio-at-work@users.noreply.github.com',
      account: 'ga_2',
      onlyOn: null,
      confirmed: true,
      isDefault: false,
    },
    {
      id: 'gp_2',
      name: 'Claudio W',
      email: 'old@example.org',
      account: 'ga_1',
      onlyOn: null,
      confirmed: false,
      isDefault: false,
    },
    {
      id: 'gp_3',
      name: 'Claudio',
      email: 'claudio@code.example.org',
      account: 'ga_4',
      onlyOn: 'code.example.org',
      confirmed: true,
      isDefault: true,
    },
    {
      id: 'gp_5',
      name: 'Claudio',
      email: 'shared@example.org',
      account: 'ga_4',
      onlyOn: 'code.example.org',
      confirmed: false,
      isDefault: false,
    },
  ],
};

/**
 * Answers the page's reads and records its changes.
 *
 * @param {any} git - GET /auth/profile/git
 * @returns {() => void} Restores the API
 */
const answer = git => {
  const mocks = [
    spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/auth/profile/git') {
        return git;
      }
      if (path === '/login-tools') {
        return {
          tools: ['gh', 'glab'].map(id => ({ id, installed: true })),
        };
      }
      if (path.includes('/qr')) {
        return { svg: '<svg xmlns="http://www.w3.org/2000/svg" />' };
      }

      return {
        passkeys: [
          { id: 'c1', label: 'Laptop', createdAt: Date.now() - 90 * DAY },
          { id: 'c2', label: 'Phone', createdAt: Date.now() - 2 * DAY },
        ],
        invites: [{ idHash: 'i1', expiresAt: Date.now() + 20 * DAY }],
      };
    }),
    spyOn(api, 'post').mockImplementation(async path => {
      if (path === '/integrations/terms/challenge') {
        return { challengeId: 'story' };
      }
      if (path === '/auth/profile/git/device') {
        return {
          id: 'flow',
          state: 'waiting',
          userCode: 'DC28-BD97',
          verificationUri: 'https://github.com/login/device',
        };
      }

      return path.endsWith('/poll')
        ? { id: 'flow', state: 'done' }
        : { ...git, id: 'ga_1' };
    }),
    spyOn(api, 'patch').mockResolvedValue(git),
    spyOn(api, 'del').mockResolvedValue(null),
  ];

  return () => {
    for (const mock of mocks) {
      mock.mockRestore();
    }
    toasts.value = [];
  };
};

/**
 * Presses a button that opens a dialog.
 *
 * @param {ReturnType<typeof within>} canvas - The story
 * @param {string} name - The button
 * @returns {Promise<any>} The opened dialog.
 */
const openDialog = async (canvas, name) => {
  const button = await canvas.findByRole('button', { name });
  await userEvent.click(button);

  return canvas.findByRole('dialog');
};

/** @type {Meta<typeof ProfilePage>} */
export default {
  title: 'Profile/Git',
  component: ProfilePage,
  render: () => html`<${ProfilePage} git /><${TermsHost} /><${ConfirmHost} />`,
};

/** @type {StoryObj<typeof ProfilePage>} */
export const Nothing = {
  beforeEach: () => answer(EMPTY),
  play: async ({ canvas }) => {
    await canvas.findByText('No account connected yet.');
    await expect(canvas.getByRole('tab', { name: 'Git' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(
      canvas.getByRole('button', { name: 'Add a name' })
    ).toBeDisabled();
  },
};

/** @type {StoryObj<typeof ProfilePage>} */
export const Connected = {
  beforeEach: () => answer(FILLED),
  play: async ({ canvas }) => {
    await canvas.findByText('Does not work');
    // Only what has a rival can be made the default, and no name that is not
    // used.
    const prefer = canvas.getAllByRole('button', { name: /^Make default/ });
    await expect(prefer).toHaveLength(2);
    await expect(
      canvas.queryByRole('button', { name: 'Test code.example.org' })
    ).toBeNull();
    // A token can be renewed at any time, a sign-in that works renews itself.
    await expect(
      canvas.getByRole('button', { name: 'Renew work' })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Sign in again to GitHub' })
    ).toBeNull();
    await expect(
      canvas.getByText(/Somebody else here has this address/)
    ).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Make default: work' })
    );
    await expect(api.patch).toHaveBeenCalledWith(
      '/auth/profile/git/accounts/ga_2',
      { default: true }
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Remove work' }));
    const dialog = await canvas.findByRole('alertdialog');
    await expect(dialog).toHaveTextContent(
      'Names that no other account confirms for the same place go too. Also delete the token on github.com'
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
    await expect(api.del).not.toHaveBeenCalled();
  },
};

/**
 * An SSH key says nothing about addresses, and a sign-in that gh could not
 * renew.
 *
 * @type {StoryObj<typeof ProfilePage>}
 */
export const NoAddress = {
  beforeEach: () =>
    answer({
      ...EMPTY,
      accounts: [
        account({
          method: 'ssh',
          login: null,
          publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample vespiary',
          check: null,
          emails: [],
        }),
        account({
          id: 'ga_2',
          label: 'GitLab',
          host: 'gitlab.com',
          hostType: 'gitlab',
          check: {
            status: 'warn',
            at: 1,
            detail:
              'glab could not refresh the login on node-2, check the CLI or sign in again',
          },
          emails: [],
        }),
      ],
    }),
  play: async ({ canvas }) => {
    await canvas.findByText(/None of your accounts confirms an address/);
    await expect(
      canvas.getByRole('button', { name: 'Add a name' })
    ).toBeDisabled();
    await openDialog(canvas, 'Sign in again to GitLab');
  },
};

/**
 * Credentials that cannot be opened: only what still helps is offered.
 *
 * @type {StoryObj<typeof ProfilePage>}
 */
export const Unreadable = {
  beforeEach: () =>
    answer({
      ...EMPTY,
      accounts: [
        account({
          check: {
            status: 'fail',
            at: 1,
            detail:
              'The stored credential cannot be opened. Remove the account and connect it again.',
            unreadable: true,
          },
        }),
        account({
          id: 'ga_2',
          label: 'GitLab',
          host: 'gitlab.com',
          hostType: 'gitlab',
          method: 'token',
          check: {
            status: 'fail',
            at: 1,
            detail:
              'The stored credential cannot be opened. Renew it, or remove the account and connect it again.',
            unreadable: true,
          },
        }),
      ],
    }),
  play: async ({ canvas }) => {
    await canvas.findByRole('button', { name: 'Renew GitLab' });
    await expect(
      canvas.queryByRole('button', { name: /^(Test|Sign in again)/ })
    ).toBeNull();
    await expect(
      canvas.getAllByRole('button', { name: /^Remove/ })
    ).toHaveLength(2);
  },
};

/** @type {StoryObj<typeof ProfilePage>} */
export const Connecting = {
  beforeEach: () => answer({ ...EMPTY, shared: true }),
  play: async ({ canvas }) => {
    const dialog = await openDialog(canvas, 'Connect an account');
    const form = within(dialog);
    await form.findByText(/These passkeys can sign in as you/);
    await form.findByText(/Invite link, not used yet/);
    const fine = 'a fine-grained token only those you pick';
    await expect(dialog).toHaveTextContent(fine);
    await userEvent.selectOptions(form.getByLabelText('Host'), 'gitlab.com');
    await expect(dialog).toHaveTextContent('reaches all your repositories');
    await expect(dialog).not.toHaveTextContent(fine);
    await userEvent.selectOptions(form.getByLabelText('Host'), 'github.com');
    await expect(dialog).toHaveTextContent('Others can start work here too');
    await expect(
      form.getByRole('button', { name: 'Get a code' })
    ).toBeEnabled();
    await userEvent.selectOptions(
      form.getByLabelText('Connect with'),
      'Access token'
    );
    await expect(form.getByRole('button', { name: 'Connect' })).toBeDisabled();
    await expect(form.getByLabelText(/^Token/)).toHaveAttribute(
      'type',
      'password'
    );
  },
};

/** @type {StoryObj<typeof ProfilePage>} */
export const PlainHost = {
  beforeEach: () => answer(EMPTY),
  play: async ({ canvas }) => {
    const dialog = await openDialog(canvas, 'Connect an account');
    const form = within(dialog);
    await userEvent.selectOptions(
      form.getByLabelText('Host'),
      'code.example.org'
    );
    await expect(
      form.queryByRole('option', { name: 'Sign-in with a code' })
    ).toBeNull();
    await userEvent.selectOptions(
      form.getByLabelText('Connect with'),
      'SSH key'
    );
    await expect(form.getByLabelText('Private key')).toBeVisible();
    await expect(form.getByRole('button', { name: 'Connect' })).toBeEnabled();
  },
};

/** @type {StoryObj<typeof ProfilePage>} */
export const NewToken = {
  beforeEach: () => answer(FILLED),
  play: async ({ canvas }) => {
    const dialog = await openDialog(canvas, 'Renew GitLab');
    const form = within(dialog);
    await userEvent.type(form.getByLabelText(/^New token/), 'glpat-new');
    await userEvent.click(form.getByRole('button', { name: 'Renew' }));
    await expect(api.patch).toHaveBeenCalledWith(
      '/auth/profile/git/accounts/ga_3',
      { token: 'glpat-new' }
    );
    await waitFor(() => expect(canvas.queryByRole('dialog')).toBeNull());
  },
};

/** @type {StoryObj<typeof ProfilePage>} */
export const AddingName = {
  beforeEach: () => answer(FILLED),
  play: async ({ canvas }) => {
    const dialog = await openDialog(canvas, 'Add a name');
    const form = within(dialog);
    await expect(form.getByLabelText(/^Name/)).toHaveValue('Claudio');
    // GitHub and GitLab confirmed it, and it is offered once.
    await expect(
      form.getAllByRole('option', { name: 'claudio@example.org' })
    ).toHaveLength(1);
    // A name that is not used does not keep its address.
    await expect(
      form.getByRole('option', { name: 'old@example.org' })
    ).toBeEnabled();
    await userEvent.selectOptions(
      form.getByLabelText('Address'),
      'Another one, on code.example.org only'
    );
    await expect(form.getByRole('button', { name: 'Add' })).toBeDisabled();
    await userEvent.type(
      form.getByLabelText(/^Your address/),
      'me@code.example.org'
    );
    await userEvent.click(form.getByRole('button', { name: 'Add' }));
    await expect(api.post).toHaveBeenCalledWith('/auth/profile/git/profiles', {
      name: 'Claudio',
      email: 'me@code.example.org',
      account: 'ga_4',
    });
  },
};
