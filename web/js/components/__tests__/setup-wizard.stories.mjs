import {
  expect,
  fireEvent,
  spyOn,
  userEvent,
  waitFor,
  within,
} from 'storybook/test';

import { DraftScope } from '../../lib/draft-scope.mjs';
import { html } from '../../lib/html.mjs';
import { location, navigate } from '../../lib/router.mjs';
import { authState } from '../../lib/session.mjs';
import { toasts } from '../../lib/toast.mjs';
import { GettingStarted } from '../../pages/overview/getting-started.mjs';
import { ProjectsPage } from '../../pages/projects.mjs';
import { SetupPage } from '../../pages/setup.mjs';
import { SetupAdvanced } from '../../pages/setup/action.mjs';
import { StepArt } from '../../pages/setup/art.mjs';
import { FirstPasskeyPage } from '../../pages/setup/first-passkey.mjs';
import { SetupFrame, StepRail } from '../../pages/setup/frame.mjs';
import { ConfirmHost, openDialogs } from '../dialog.mjs';
import { DraftProvider } from '../draft-status.mjs';
import { Shell } from '../layout.mjs';
import { Toasts } from '../toasts.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const OWNER = {
  authenticated: true,
  setup: { completed: true, codeActive: false },
  user: {
    actor: 'owner',
    via: 'passkey',
    role: 'owner',
    credentialId: 'owner',
    person: null,
    rights: { admin: true, actions: [], projects: null },
  },
  session: null,
  instance: { name: 'vespiary', rpName: 'Vespiary' },
};

/** A fresh install: nothing made yet, settings at their defaults. */
const FRESH = {
  '/accounts': { accounts: [] },
  '/git/accounts': { accounts: [] },
  '/login-tools': { tools: [] },
  '/projects': { projects: [] },
  '/people': {
    people: [
      {
        id: 'person_story',
        name: 'Claudio',
        roles: ['owner'],
        identities: {},
        aliases: [],
      },
    ],
  },
  '/settings/messaging': { value: { channels: [] }, version: 0 },
  '/settings/orchestrator': {
    section: 'orchestrator',
    value: { provider: 'claude', model: null, mode: 'tmux' },
    version: 0,
    updatedAt: null,
    updatedBy: null,
  },
  '/settings/swarm': {
    section: 'swarm',
    value: { provider: 'codex', model: null, maxConcurrentJobs: 4 },
    version: 0,
    updatedAt: null,
    updatedBy: null,
  },
  '/messaging/channels': { channels: [] },
  '/auth/passkeys': {
    passkeys: [
      {
        id: 'pk_1',
        label: 'Work laptop',
        current: true,
        personId: 'person_story',
        createdAt: Date.now() - 60_000,
        lastUsedAt: Date.now(),
      },
    ],
  },
  '/auth/invites': { invites: [] },
  '/providers': {
    node: { name: 'hive' },
    providers: [
      {
        id: 'claude',
        label: 'Claude Code',
        enabled: true,
        capabilities: { orchestrator: true, swarm: true },
        detected: { installed: true, version: '2.1.0', authenticated: true },
        login: { needed: false },
      },
      {
        id: 'codex',
        label: 'Codex',
        enabled: true,
        capabilities: { orchestrator: true, swarm: true },
        detected: { installed: true, version: '0.40.0', authenticated: false },
        login: { needed: false },
      },
    ],
  },
};

/** What a few steps have made. */
const MADE = {
  '/git/accounts': {
    accounts: [
      {
        id: 'ga_work',
        label: 'Team GitHub',
        host: 'github.com',
        hostType: 'github',
        username: 'octo',
      },
      { id: 'ga_lab', label: 'Lab', host: 'gitlab.com', hostType: 'gitlab' },
    ],
  },
  '/accounts': {
    accounts: [
      {
        id: 'acc_work',
        label: 'work',
        provider: 'claude',
        authKind: 'oauth_token',
        secret: { set: true },
      },
      {
        id: 'acc_codex',
        label: 'personal',
        provider: 'codex',
        authKind: 'api_key',
        secret: { set: true },
      },
    ],
  },
  '/projects': {
    projects: [
      {
        id: 'p_web',
        name: 'acme-web',
        sourceKind: 'git',
        source: 'git@github.com:acme/web.git',
      },
      {
        id: 'p_lab',
        name: 'docs',
        sourceKind: 'git',
        source: 'https://gitlab.com/acme/docs.git',
      },
      {
        id: 'p_local',
        name: 'local',
        sourceKind: 'path',
        source: '/srv/tools',
      },
    ],
  },
  '/settings/swarm': { ...FRESH['/settings/swarm'], version: 2 },
};

/** Everything made: every step's check passes. */
const ALL = {
  ...FRESH,
  ...MADE,
  '/settings/messaging': {
    value: { channels: [{ id: 'tg', platform: 'telegram' }] },
    version: 1,
  },
  '/messaging/channels': {
    channels: [
      {
        id: 'tg',
        label: 'Team chat',
        platform: 'telegram',
        status: 'connected',
        enabled: true,
      },
    ],
  },
  '/people': {
    people: [
      {
        ...FRESH['/people'].people[0],
        identities: { telegram: ['123456789'] },
      },
    ],
  },
};

/**
 * Answers the dashboard's API calls from a table, by path or by method and
 * path; any other one is a 404. Other requests go out as usual.
 *
 * @param {Record<string, unknown>} answers - Body or Response of each call
 * @returns {() => () => void} A story `beforeEach` that undoes itself
 */
const api = answers => () => {
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {typeof fetch} */ (
    async (input, init) => {
      const url = new URL(String(input), window.location.href);
      if (!url.pathname.startsWith('/api/v1/')) {
        return real(input, init);
      }

      const path = url.pathname.slice('/api/v1'.length);
      const answer =
        answers[`${init?.method ?? 'GET'} ${path}`] ?? answers[path];
      if (answer instanceof Response) {
        return answer;
      }

      return answer === undefined
        ? Response.json(
            { error: { code: 'E_NOT_FOUND', message: 'Not found' } },
            { status: 404 }
          )
        : Response.json(answer);
    }
  );

  return () => {
    globalThis.fetch = real;
  };
};

/**
 * A story `beforeEach` that answers the API and marks steps skipped.
 *
 * @param {Record<string, unknown>} answers - The API's answers
 * @param {string[]} [skipped] - The steps skipped on this instance
 * @returns {() => () => void} The hook
 */
const setup =
  (answers, skipped = []) =>
  () => {
    const auth = authState.peek();
    authState.value = {
      ...OWNER,
      wizard: { step: null, skipped, completedAt: null, completedBy: null },
    };
    const restore = api({ 'POST /auth/wizard': {}, ...answers })();

    return () => {
      authState.value = auth;
      restore();
    };
  };

/**
 * Waits for the wizard's heading to read a title.
 *
 * @param {HTMLElement} canvasElement - The story's root
 * @param {string} title - The heading expected
 * @returns {Promise<void>}
 */
const heading = async (canvasElement, title) => {
  const canvas = within(canvasElement);
  await waitFor(() =>
    expect(canvas.getByRole('heading', { level: 1 })).toHaveTextContent(title)
  );
};

/** @type {Meta<typeof SetupFrame>} */
export default {
  title: 'Pages/Setup',
  component: SetupFrame,
  subcomponents: { StepRail, StepArt },
  decorators: [
    (Story, { id }) => html`<${DraftProvider} scope=${id}><${Story} /><//>`,
  ],
};

/** @type {StoryObj<typeof SetupFrame>} */
export const Welcome = {
  render: () => html`<${FirstPasskeyPage} />`,
  play: async ({ canvasElement }) => {
    await heading(canvasElement, 'Welcome to Vespiary');
    const canvas = within(canvasElement);
    await waitFor(() =>
      expect(
        canvas.getByRole('navigation', { name: 'Setup steps' })
      ).toBeVisible()
    );
    await expect(
      canvasElement.querySelector('.setup-aside .setup-art')
    ).toBeNull();
    await waitFor(() =>
      expect(canvas.getByRole('button', { name: 'Get started' })).toBeVisible()
    );
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const SetupCode = {
  render: () => html`<${FirstPasskeyPage} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Get started' }));
    await heading(canvasElement, 'Enter the setup code');
    await waitFor(() =>
      expect(canvas.getByLabelText(/Setup code/)).toBeVisible()
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
    await expect(canvas.getByLabelText(/Setup code/)).toBeInvalid();
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const SetupCodeWrong = {
  beforeEach: api({
    'POST /auth/setup/check': Response.json(
      {
        error: {
          code: 'E_SETUP_CODE',
          message: 'That setup code is wrong or expired.',
        },
      },
      { status: 403 }
    ),
  }),
  render: () => html`<${FirstPasskeyPage} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Get started' }));
    await waitFor(() =>
      expect(canvas.getByRole('heading', { level: 1 })).toHaveFocus()
    );
    await userEvent.type(canvas.getByLabelText(/Setup code/), 'WXYZ-1234');
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
    await waitFor(() =>
      expect(canvas.getByRole('alert')).toHaveTextContent(/wrong or expired/)
    );
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const Passkey = {
  beforeEach: api({
    'POST /auth/setup/check': { owners: [] },
  }),
  render: () => html`<${FirstPasskeyPage} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Get started' }));
    await waitFor(() =>
      expect(canvas.getByRole('heading', { level: 1 })).toHaveFocus()
    );
    await userEvent.type(canvas.getByLabelText(/Setup code/), 'ABCD-EFGH');
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
    await heading(canvasElement, 'Create your passkey');
    await waitFor(() =>
      expect(canvas.getByLabelText(/Your name/)).toBeVisible()
    );
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const PasskeyBack = {
  beforeEach: api({
    'POST /auth/setup/check': { owners: [] },
  }),
  render: () => html`<${FirstPasskeyPage} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Get started' }));
    await waitFor(() =>
      expect(canvas.getByRole('heading', { level: 1 })).toHaveFocus()
    );
    await userEvent.type(canvas.getByLabelText(/Setup code/), 'ABCD-EFGH');
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
    await heading(canvasElement, 'Create your passkey');
    await userEvent.click(canvas.getByRole('button', { name: 'Back' }));
    await heading(canvasElement, 'Enter the setup code');
    await expect(canvas.getByLabelText(/Setup code/)).toHaveValue('ABCD-EFGH');
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const Agents = {
  beforeEach: setup({
    ...FRESH,
    ...MADE,
    '/settings/orchestrator': {
      ...FRESH['/settings/orchestrator'],
      value: { ...FRESH['/settings/orchestrator'].value, account: 'paused' },
    },
    '/accounts': {
      accounts: [
        ...MADE['/accounts'].accounts,
        { provider: 'claude', id: 'paused', label: 'Paused', enabled: false },
        { provider: 'claude', id: 'off', label: 'Off', status: 'disabled' },
      ],
    },
  }),
  render: () => html`<${SetupPage} step="providers" />`,
  play: async ({ canvasElement }) => {
    await heading(canvasElement, 'Choose your agents');
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('heading', { level: 1 })
    ).toHaveAccessibleDescription('Step 2 of 7');
    await waitFor(() =>
      expect(
        canvas.getByRole('button', { name: 'Save and continue' })
      ).toBeVisible()
    );
    await waitFor(() =>
      expect(canvas.getByRole('link', { name: 'Skip for now' })).toBeVisible()
    );
    const picker = within(
      canvas.getByRole('group', { name: 'Orchestrator' })
    ).getByRole('button', {
      name: /Model and effort/,
    });
    await userEvent.click(picker);
    const account = await canvas.findByRole('combobox', { name: 'Account' });
    const options = within(account);
    const paused = await options.findByRole('option', {
      name: 'Paused (disabled)',
    });
    await expect(paused).toBeDisabled();
    await expect(account).toHaveValue('paused');
    for (const choice of ['acc_work', '']) {
      await userEvent.selectOptions(account, choice);
      await expect(account).toHaveValue(choice);
      await expect(
        options.getAllByRole('option').map(item => item.textContent)
      ).toEqual(['Automatic (failover)', 'work']);
    }
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const AccountsEmpty = {
  beforeEach: setup(FRESH),
  render: () => html`<${SetupPage} step="accounts" />`,
  play: async ({ canvasElement }) => {
    await heading(canvasElement, 'Add provider accounts');
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('link', { name: 'Back' })).toHaveAttribute(
      'href',
      '#/setup/providers'
    );
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const AccountsMissing = {
  beforeEach: setup(FRESH),
  render: () => html`<${SetupPage} step="accounts" />`,
  play: async ({ canvasElement }) => {
    await heading(canvasElement, 'Add provider accounts');
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
    await expect(canvas.getByRole('alert')).toHaveTextContent(
      'Add an account first, or skip for now and add one later under Integrations → Agents.'
    );
    await expect(canvas.queryByText(/You can do this later/)).toBeNull();
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const AccountsFilled = {
  beforeEach: setup({ ...FRESH, ...MADE }),
  render: () => html`<${SetupPage} step="accounts" />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByText('personal')).toBeVisible());
    await waitFor(() =>
      expect(
        canvas.getByRole('link', { name: /Agents \(done\)/ })
      ).toBeVisible()
    );
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const AccountsConnected = {
  beforeEach: setup({
    ...FRESH,
    ...MADE,
    '/accounts': {
      accounts: [
        {
          id: 'cli',
          label: 'Work CLI',
          provider: 'claude',
          authKind: 'cli_login',
        },
      ],
    },
    '/providers': {
      providers: [
        {
          ...FRESH['/providers'].providers[0],
          login: { via: 'account', account: { id: 'cli', label: 'Work CLI' } },
        },
      ],
    },
  }),
  render: () => html`<${SetupPage} step="accounts" />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() =>
      expect(canvas.getAllByText('Connected')).toHaveLength(3)
    );
    await waitFor(() => expect(canvas.getByText('Work CLI')).toBeVisible());
    await expect(canvas.getByText('octo · github.com')).toBeVisible();
    await expect(canvas.queryByRole('button', { name: 'Sign in' })).toBeNull();
    await expect(canvas.queryByText('Get a code')).toBeNull();
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const AccountsAuthFailure = {
  beforeEach: setup({
    ...FRESH,
    '/accounts': {
      accounts: [
        {
          id: 'expired',
          label: 'Expired login',
          provider: 'claude',
          authKind: 'oauth_token',
          enabled: true,
          secret: { set: true },
          lastVerifiedAt: 1,
          lastError: 'Token expired',
          lastErrorClass: 'auth',
        },
      ],
    },
  }),
  render: () => html`<${SetupPage} step="accounts" />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() =>
      expect(canvas.getByRole('button', { name: 'Sign in' })).toBeVisible()
    );
    await expect(canvas.queryByText('Connected')).toBeNull();
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const AccountsNeedsLogin = {
  beforeEach: setup({
    ...FRESH,
    '/accounts': {
      accounts: [
        {
          id: 'cli',
          label: 'Work CLI',
          provider: 'claude',
          authKind: 'cli_login',
        },
      ],
    },
  }),
  render: () => html`<${SetupPage} step="accounts" />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() =>
      expect(canvas.getByRole('button', { name: 'Sign in' })).toBeVisible()
    );
    await expect(canvas.queryByText('Connected')).toBeNull();
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const GitExpired = {
  beforeEach: setup({
    ...FRESH,
    '/git/accounts': {
      accounts: [
        { ...MADE['/git/accounts'].accounts[0], method: 'cli', expiresAt: 1 },
      ],
    },
  }),
  render: () => html`<${SetupPage} step="accounts" />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByText('Expired')).toBeVisible());
    await expect(canvas.queryByText('Connected')).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'Sign in' }));
    await waitFor(() =>
      expect(canvas.getByRole('button', { name: 'Get a code' })).toBeVisible()
    );
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const GitDeviceCode = {
  beforeEach: setup(FRESH),
  render: () => html`<${SetupPage} step="accounts" />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Add Git account' })
    );
    await waitFor(() =>
      expect(canvas.getByRole('button', { name: 'Get a code' })).toBeVisible()
    );
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const ProjectEmpty = {
  beforeEach: setup(FRESH, ['accounts']),
  render: () => html`<${SetupPage} step="project" />`,
  play: async ({ canvasElement }) => {
    await heading(canvasElement, 'Register a project');
    await waitFor(() =>
      expect(
        within(canvasElement).getByRole('link', {
          name: /Accounts \(skipped\)/,
        })
      ).toBeVisible()
    );
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const ProjectFilled = {
  beforeEach: setup({ ...FRESH, ...MADE }),
  render: () => html`<${SetupPage} step="project" />`,
  play: async ({ canvasElement }) => {
    await waitFor(() =>
      expect(within(canvasElement).getByText('acme-web')).toBeVisible()
    );
    const canvas = within(canvasElement);
    await expect(
      canvasElement.querySelectorAll('.setup-list .integration-icon')
    ).toHaveLength(3);
    await expect(canvas.queryByLabelText(/Repository URL/)).toBeNull();
    await expect(
      canvas.getByRole('button', { name: 'Add project' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const ProjectAdd = {
  beforeEach: setup({ ...FRESH, ...MADE }),
  render: () => html`<${SetupPage} step="project" />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const add = await canvas.findByRole('button', { name: 'Add project' });
    await userEvent.click(add);
    await userEvent.type(
      canvas.getByLabelText(/Repository URL/),
      'https://github.com/acme/app'
    );
    const field = await canvas.findByLabelText('Git account');
    await userEvent.selectOptions(field, 'ga_work');
    await expect(field).toHaveValue('ga_work');
    await expect(canvas.queryByRole('option', { name: 'Lab' })).toBeNull();
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const ProjectSaved = {
  beforeEach: setup({
    ...FRESH,
    ...MADE,
    'POST /projects/import': {
      id: 'p_app',
      name: 'app',
      sourceKind: 'git',
      source: 'https://github.com/acme/app',
    },
  }),
  render: () => html`<${SetupPage} step="project" />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const add = await canvas.findByRole('button', { name: 'Add project' });
    await userEvent.click(add);
    await userEvent.type(canvas.getByPlaceholderText('my-app'), 'app');
    await userEvent.type(
      canvas.getByLabelText(/Repository URL/),
      'https://github.com/acme/app'
    );
    const field = await canvas.findByLabelText('Git account');
    await userEvent.selectOptions(field, 'ga_work');
    const requests = spyOn(globalThis, 'fetch');
    try {
      await userEvent.click(
        canvas.getByRole('button', { name: 'Add project' })
      );
      await waitFor(() =>
        expect(canvas.queryByLabelText(/Repository URL/)).toBeNull()
      );
      await expect(requests).toHaveBeenCalledWith(
        '/api/v1/projects/import',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"account":"ga_work"'),
        })
      );
    } finally {
      requests.mockRestore();
    }
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const ProjectFolder = {
  beforeEach: setup({ ...FRESH, '/git/accounts': MADE['/git/accounts'] }),
  render: () => html`<${SetupPage} step="project" />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const source = await canvas.findByLabelText('Source');
    await userEvent.selectOptions(source, 'path');
    await waitFor(() =>
      expect(canvas.getByLabelText(/Absolute path/)).toBeVisible()
    );
    await expect(canvas.queryByLabelText('Git account')).toBeNull();
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const ProjectOverlap = {
  beforeEach: () => {
    // A dialog left by another story would move the toast out of this canvas.
    openDialogs.value = [];
    toasts.value = [];
    const restore = setup({
      ...FRESH,
      'POST /projects': {
        name: 'docs',
        sourceKind: 'path',
        source: '/srv/site/docs',
        warning:
          "This folder overlaps site. Someone limited to one project may reach another project's files.",
      },
    })();
    return () => {
      toasts.value = [];
      restore();
    };
  },
  render: () => html`<${SetupPage} step="project" /><${Toasts} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const source = await canvas.findByLabelText('Source');
    await userEvent.selectOptions(source, 'path');
    await userEvent.type(canvas.getByPlaceholderText('my-app'), 'docs');
    await userEvent.type(
      canvas.getByLabelText(/Absolute path/),
      '/srv/site/docs'
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Add project' }));
    const notice = await canvas.findByText(/Project docs added.*overlaps site/);
    await expect(notice).toBeVisible();
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const ProjectCancel = {
  beforeEach: setup({ ...FRESH, ...MADE }),
  render: () => html`<${SetupPage} step="project" />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const add = await canvas.findByRole('button', { name: 'Add project' });
    await userEvent.click(add);
    await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
    await expect(canvas.queryByLabelText(/Repository URL/)).toBeNull();
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const Chat = {
  beforeEach: setup({ ...FRESH, ...MADE }),
  render: () => html`<${SetupPage} step="messaging" />`,
  play: async ({ canvasElement }) => {
    await heading(canvasElement, 'Connect a chat channel');
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const People = {
  beforeEach: setup({ ...FRESH, ...MADE }),
  render: () => html`<${SetupPage} step="people" />`,
  play: async ({ canvasElement }) => {
    await heading(canvasElement, 'Add people');
    await waitFor(() =>
      expect(
        within(canvasElement).getByRole('button', { name: 'Finish' })
      ).toBeVisible()
    );
    const main = [...canvasElement.querySelectorAll('button.primary')];
    await expect(main.map(button => button.textContent)).toEqual(['Finish']);
    // A button without a frame starts where the text above it does.
    const skip = within(canvasElement).getByRole('button', {
      name: 'Skip setup',
    });
    const text = document.createRange();
    text.selectNodeContents(skip);
    const footer = /** @type {HTMLElement} */ (skip.closest('.setup-footer'));
    await expect(
      Math.abs(
        text.getBoundingClientRect().left - footer.getBoundingClientRect().left
      )
    ).toBeLessThan(2);
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const DonePartly = {
  beforeEach: setup({ ...FRESH, ...MADE }, ['messaging', 'people']),
  render: () => html`<${SetupPage} step="done" />`,
  play: async ({ canvasElement }) => {
    await heading(canvasElement, 'Your hive is ready');
    const canvas = within(canvasElement);
    await waitFor(() =>
      expect(canvas.getByRole('link', { name: 'Set up Chat' })).toHaveAttribute(
        'href',
        '#/setup/messaging'
      )
    );
    await waitFor(() =>
      expect(
        canvas.getByRole('button', { name: /Queue a first job/ })
      ).toBeVisible()
    );
    await expect(
      canvas.queryByRole('link', { name: /Invite people/ })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const DoneAlmost = {
  beforeEach: setup(FRESH, ['providers', 'accounts', 'project', 'messaging']),
  render: () => html`<${SetupPage} step="done" />`,
  play: async ({ canvasElement }) => {
    await heading(canvasElement, 'Almost there');
    const canvas = within(canvasElement);
    await waitFor(() =>
      expect(canvas.getByText(/no chat account linked yet/)).toBeVisible()
    );
    await expect(
      canvas.queryByRole('button', { name: /Queue a first job/ })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const DoneComplete = {
  beforeEach: setup(ALL),
  render: () => html`<${SetupPage} step="done" />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() =>
      expect(canvas.getByText('Chat account linked')).toBeVisible()
    );
    await expect(canvas.queryByRole('link', { name: /^Set up/ })).toBeNull();
    await expect(
      canvas.getByRole('button', { name: 'Finish setup' })
    ).toBeVisible();
  },
};

/**
 * Signed in, beside the shell's sidebar: on a laptop the steps fold into the
 * row of markers, so the form keeps its width.
 *
 * @type {StoryObj<typeof SetupFrame>}
 */
export const InShell = {
  beforeEach: setup({ ...FRESH, ...MADE }),
  parameters: { layout: 'fullscreen' },
  render: () => html`<${Shell}><${SetupPage} step="accounts" /><//>`,
  play: async ({ canvasElement }) => {
    await heading(canvasElement, 'Add provider accounts');
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const ReducedMotion = {
  beforeEach: setup(ALL),
  decorators: [story => html`<div data-motion="reduce">${story()}</div>`],
  render: () => html`<${SetupPage} step="done" />`,
  play: async ({ canvasElement }) => {
    await heading(canvasElement, 'Your hive is ready');
    const panel = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.setup-body')
    );
    await expect(getComputedStyle(panel).animationName).toBe('none');
  },
};

/** @type {StoryObj<typeof StepRail>} */
export const Rail = {
  render: () =>
    html`<${StepRail}
      current="messaging"
      linked=${true}
      states=${{
        passkey: 'done',
        providers: 'done',
        accounts: 'skipped',
        project: 'done',
        messaging: 'current',
        people: 'todo',
        done: 'todo',
      }}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText('Chat').closest('[aria-current]')
    ).toHaveAttribute('aria-current', 'step');
    await waitFor(() =>
      expect(
        canvas.getByRole('link', { name: /Accounts \(skipped\)/ })
      ).toBeVisible()
    );
  },
};

/** @type {StoryObj<typeof StepRail>} */
export const RevisitingADoneStep = {
  render: () =>
    html`<${StepRail}
      current="providers"
      linked=${true}
      states=${{ passkey: 'done', providers: 'done' }}
    />`,
  play: async ({ canvasElement }) => {
    const mark = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[aria-current="step"] .setup-rail-mark')
    );
    const { color, backgroundColor } = getComputedStyle(mark);
    await expect(color).not.toBe(backgroundColor);
  },
};

/**
 * A save settles while its route is unmounted. Returning via the original route
 * shows the values and the server error, and a successful retry clears them.
 *
 * @param {'setup' | 'edit' | 'import'} flow - How the project form opens
 * @returns {StoryObj<typeof SetupFrame>} The regression scenario
 */
const projectDraftNavigation = flow => {
  const setupFlow = flow === 'setup';
  const edit = flow === 'edit';
  const projectRoutes = {
    setup: '/setup/project',
    edit: '/projects?edit=p_web',
    import: '/projects?import=1',
  };
  const route = projectRoutes[flow];
  const away = setupFlow ? '/projects' : '/';
  const label = edit ? 'Save' : 'Add project';
  const failure = 'Project save temporarily unavailable';
  const source = 'https://github.com/acme/draft.git';

  /**
   * Restores the form's route, as Back or Forward would.
   * @returns {void} No return value.
   */
  const backToForm = () => navigate(route, { replace: true });

  /**
   * Renders the project form through the dashboard's hash router.
   * @returns {VNode} Markup for the setup page.
   */
  const RoutedProject = () => {
    const { path } = location.value;
    if (path === '/setup/project') {
      return html`<button
          type="button"
          onClick=${() => navigate(away, { replace: true })}
        >
          Projects</button
        ><${SetupPage} step="project" />`;
    }
    if (path === '/projects' && !setupFlow) {
      return html`<${ProjectsPage} />`;
    }
    return html`<button
      type="button"
      onClick=${() => navigate(route, { replace: true })}
    >
      Open project form
    </button>`;
  };

  return {
    beforeEach: () => {
      const current = window.location.hash;
      const auth = authState.peek();
      navigate(away, { replace: true });
      const restore = setup({
        ...FRESH,
        ...MADE,
        '/projects': {
          projects: MADE['/projects'].projects.map(project => ({
            ...project,
            labels: [],
          })),
        },
        '/git/mappings': { projects: [] },
        'PUT /git/mappings/p_web': {},
        '/sources/remotes': { remotes: [] },
      })();
      return () => {
        restore();
        authState.value = auth;
        window.history.replaceState(null, '', current || '#');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      };
    },
    render: () =>
      html`<${DraftScope} name="dashboard"><${RoutedProject} /><//>`,
    play: async ({ canvasElement }) => {
      const canvas = within(canvasElement);
      const real = globalThis.fetch;
      let response = Promise.withResolvers();
      const requests = spyOn(globalThis, 'fetch');
      requests.mockImplementation((input, init) =>
        (
          edit
            ? input === '/api/v1/projects/p_web' && init?.method === 'PATCH'
            : input === '/api/v1/projects/import' && init?.method === 'POST'
        )
          ? response.promise
          : real(input, init)
      );

      /** Leave through the wizard's Projects link or browser Back. */
      const leave = async () => {
        if (setupFlow) {
          await userEvent.click(
            canvas.getByRole('button', { name: 'Projects' })
          );
        } else {
          navigate(away, { replace: true });
        }
        await canvas.findByRole('button', { name: 'Open project form' });
      };

      try {
        await userEvent.click(
          canvas.getByRole('button', { name: 'Open project form' })
        );
        if (setupFlow) {
          const add = await canvas.findByRole('button', { name: label });
          await userEvent.click(add);
        } else if (!edit) {
          const manual = await canvas.findByRole('button', {
            name: 'Type a Git URL or local folder',
          });
          await userEvent.click(manual);
        }
        const field = await canvas.findByLabelText(/Repository URL/);
        fireEvent.input(field, { target: { value: source } });
        if (!edit) {
          fireEvent.input(canvas.getByPlaceholderText('my-app'), {
            target: { value: 'draft' },
          });
        }
        const account = await canvas.findByLabelText('Git account');
        await waitFor(() =>
          expect(
            canvas.getByRole('option', { name: 'Team GitHub' })
          ).toBeInTheDocument()
        );
        await userEvent.selectOptions(account, 'ga_work');
        await userEvent.click(canvas.getByRole('button', { name: label }));
        await expect(field).toBeDisabled();

        await leave();
        backToForm();
        const pending = await canvas.findByLabelText(/Repository URL/);
        await expect(pending).toHaveValue(source);
        await expect(pending).toBeDisabled();
        await leave();
        response.resolve(
          Response.json({ error: { message: failure } }, { status: 503 })
        );
        backToForm();

        const restored = await canvas.findByLabelText(/Repository URL/);
        await expect(restored).toHaveValue(source);
        const error = await canvas.findByText(failure);
        await waitFor(() => expect(error).toBeVisible());
        await waitFor(() =>
          expect(canvas.getByLabelText('Git account')).toHaveValue('ga_work')
        );
        await expect(restored).toBeEnabled();

        response = Promise.withResolvers();
        await userEvent.click(canvas.getByRole('button', { name: label }));
        await expect(restored).toBeDisabled();
        response.resolve(
          Response.json(
            edit
              ? { ...MADE['/projects'].projects[0], labels: [] }
              : { id: 'p_web', name: 'draft' }
          )
        );
        await waitFor(() =>
          expect(canvas.queryByLabelText(/Repository URL/)).toBeNull()
        );

        if (!setupFlow) {
          const reopen = await canvas.findByRole('button', {
            name: edit ? 'Edit acme-web' : 'Import project',
          });
          await userEvent.click(reopen);
        }
        if (!edit) {
          const reopen = await canvas.findByRole('button', {
            name: setupFlow ? label : 'Type a Git URL or local folder',
          });
          await userEvent.click(reopen);
        }
        const fresh = await canvas.findByLabelText(/Repository URL/);
        await expect(fresh).toHaveValue(
          edit ? MADE['/projects'].projects[0]?.source : ''
        );
        await expect(canvas.queryByText(failure)).toBeNull();
      } finally {
        response.resolve(Response.json({}));
        requests.mockRestore();
      }
    },
  };
};

export const SetupProjectDraftNavigation = projectDraftNavigation('setup');
export const EditProjectDraftNavigation = projectDraftNavigation('edit');
export const ManualImportDraftNavigation = projectDraftNavigation('import');

/** @returns {()=>void} Restore the owner after a completed setup. */
const completedSetup = () => {
  const restore = setup(FRESH)();
  authState.value = {
    ...OWNER,
    wizard: { step: null, skipped: [], completedAt: 1, completedBy: 'owner' },
  };
  return restore;
};

/** @type {StoryObj<typeof SetupFrame>} */
export const Completed = {
  beforeEach: completedSetup,
  parameters: { layout: 'fullscreen' },
  render: () =>
    html`<${Shell}
      ><h1>Overview</h1>
      <${GettingStarted}
    /><//>`,
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector('a[href^="#/setup"]')).toBeNull();
    await expect(
      within(canvasElement).queryByText(/Finish setting up/)
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof SetupFrame>} */
export const RunAgain = {
  beforeEach: () => {
    const before = location.peek();
    const restore = completedSetup();
    return () => {
      restore();
      navigate(`${before.path}?${before.query}`, { replace: true });
    };
  },
  render: () => html`<${SetupAdvanced} /><${ConfirmHost} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByText('Advanced'));
    await userEvent.click(
      canvas.getByRole('button', { name: 'Run setup again' })
    );
    await waitFor(() => expect(location.value.path).toBe('/setup/providers'));
    await expect(canvas.queryByRole('dialog')).toBeNull();
  },
};
