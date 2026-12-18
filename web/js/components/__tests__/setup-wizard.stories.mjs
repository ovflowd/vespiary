import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { SetupPage } from '../../pages/setup.mjs';
import { StepArt } from '../../pages/setup/art.mjs';
import { FirstPasskeyPage } from '../../pages/setup/first-passkey.mjs';
import { SetupFrame, StepRail } from '../../pages/setup/frame.mjs';
import { Shell } from '../layout.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** Where the wizard keeps the steps skipped in this browser. */
const SKIPPED_KEY = 'vespiary.setup.skipped';

/** A fresh install: nothing made yet, settings at their defaults. */
const FRESH = {
  '/accounts': { accounts: [] },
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
  '/accounts': {
    accounts: [
      {
        id: 'acc_work',
        label: 'work',
        provider: 'claude',
        authKind: 'oauth_token',
      },
      {
        id: 'acc_codex',
        label: 'personal',
        provider: 'codex',
        authKind: 'api_key',
      },
    ],
  },
  '/projects': {
    projects: [
      {
        id: 'p_web',
        name: 'acme-web',
        source: 'git@github.com:acme/web.git',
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
 * @param {string[]} [skipped] - The steps skipped in this browser
 * @returns {() => () => void} The hook
 */
const setup =
  (answers, skipped = []) =>
  () => {
    localStorage.setItem(SKIPPED_KEY, JSON.stringify(skipped));
    const restore = api(answers)();

    return () => {
      localStorage.removeItem(SKIPPED_KEY);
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
    'POST /auth/setup/check': { owners: [], platforms: ['telegram'] },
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
    'POST /auth/setup/check': { owners: [], platforms: ['telegram'] },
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
  beforeEach: setup(FRESH),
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
