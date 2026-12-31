import { expect, fn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { NodeAgents } from '../../pages/accounts/node-agents.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * A CLI as a satellite reports it.
 *
 * @param {string} id - The provider
 * @param {Record<string, unknown>} [detected] - What differs from one that is
 * installed and signed out
 * @param {boolean} [needed] - Whether a missing login matters there
 * @returns {{ id: string, enabled: boolean, detected: Record<string, unknown>, login: { needed: boolean } }} The entry
 */
const cli = (id, detected, needed = true) => ({
  id,
  enabled: true,
  detected: {
    installed: true,
    version: '1.0.0',
    authenticated: false,
    ...detected,
  },
  login: { needed },
});

const AGENTS = [
  cli('claude', { version: '2.1.358', authenticated: true }),
  cli('codex', { version: '0.180.0' }),
  cli('opencode', { installed: false, version: undefined }),
  cli('grok', { installed: false, version: undefined }),
  cli('copilot', { installed: false, version: undefined }),
];

const TUNNEL = { connected: true, version: '0.3.0', ops: ['account.login'] };

/**
 * A node as GET /cluster/status lists a satellite.
 *
 * @param {string} name - Its name
 * @param {Record<string, unknown>} [fields] - What differs
 * @returns {Record<string, unknown>} The node
 */
const satellite = (name, fields) => ({
  id: `n_${name}`,
  name,
  role: 'satellite',
  version: '0.3.0',
  platform: 'linux',
  capabilities: ['agents'],
  tunnel: TUNNEL,
  stats: { agents: AGENTS },
  ...fields,
});

const LEAD = {
  id: 'n_lead',
  name: 'vespiary',
  role: 'standalone',
  platform: 'linux',
  capabilities: ['agents'],
  leader: true,
};

const PEER = {
  ...LEAD,
  id: 'n_peer',
  name: 'peer',
  role: 'member',
  leader: false,
};

/**
 * @param {string} id - The account
 * @param {string} provider - Its provider
 * @param {string} label - Its name
 * @returns {Record<string, unknown>} A CLI login account
 */
const account = (id, provider, label) => ({
  id,
  provider,
  label,
  authKind: 'cli_login',
  enabled: true,
  lastVerifiedAt: 1,
});

const WAITING = {
  id: 'login_1',
  method: 'device',
  kind: 'device',
  state: 'waiting_for_user',
  url: 'https://auth.openai.com/codex/device',
  userCode: 'ABCD-12345',
  detail: null,
};

/** What the server holds, set by each story. */
const server = {
  nodes: /** @type {any[]} */ ([]),
  accounts: /** @type {any[]} */ ([]),
  needed: false,
};

/**
 * @param {string} path - The path asked for
 * @returns {Promise<any>} The answer
 */
const read = async path => {
  if (path === '/cluster/status') {
    return { nodeId: LEAD.id, nodes: [LEAD, ...server.nodes] };
  }
  if (path === '/accounts') {
    return { accounts: server.accounts };
  }
  if (path === '/providers') {
    const login = { needed: server.needed };

    return {
      providers: ['claude', 'codex'].map(id => ({ id, login })),
    };
  }
  if (path.endsWith('/login')) {
    return { flows: [{ method: 'device', label: 'Device code' }] };
  }
  if (path === '/login-sessions/login_1') {
    return { ...WAITING, state: 'done', url: null, userCode: null };
  }

  return { tools: [] };
};

/**
 * @param {string} path - The path written
 * @param {any} body - What is sent
 * @returns {Promise<any>} The answer
 */
const write = async (path, body) => {
  if (path === '/accounts') {
    const added = {
      ...account(`ac_${server.accounts.length + 1}`, body.provider, body.label),
      lastVerifiedAt: null,
    };
    server.accounts = [...server.accounts, added];

    return added;
  }

  return path.endsWith('/login') ? WAITING : {};
};

/** @type {Meta<typeof NodeAgents>} */
export default {
  title: 'Pages/NodeAgents',
  component: NodeAgents,
  render: args => html`<div class="stack"><${NodeAgents} ...${args} /></div>`,
  beforeEach: () => {
    const { get, post, del } = api;
    server.nodes = [satellite('gpu-box')];
    server.accounts = [account('ac_1', 'codex', 'night shift')];
    server.needed = false;
    api.get = fn(read);
    api.post = fn(write);
    api.del = fn(async () => null);

    return () => {
      Object.assign(api, { get, post, del });
    };
  },
};

/**
 * @param {HTMLElement} canvasElement - The story
 * @param {string} name - A node
 * @returns {Promise<HTMLElement>} Its accordion row
 */
const row = async (canvasElement, name) => {
  const title = await within(canvasElement).findByText(name, {
    selector: 'summary strong',
  });

  return /** @type {HTMLElement} */ (title.closest('details'));
};

/**
 * Opens a node's row.
 *
 * @param {HTMLElement} canvasElement - The story
 * @param {string} name - A node
 * @returns {Promise<ReturnType<typeof within>>} Queries within its table
 */
const table = async (canvasElement, name) => {
  const details = await row(canvasElement, name);
  await userEvent.click(
    /** @type {HTMLElement} */ (details.querySelector('summary'))
  );
  const found = await within(canvasElement).findByRole('table', {
    name: `Agent CLIs on ${name}`,
  });

  return within(found);
};

/** @returns {Promise<ReturnType<typeof within>>} Queries within the dialog */
const openDialog = async () => {
  const found = await within(document.body).findByRole('dialog');

  return within(found);
};

/**
 * Starts the sign-in a dialog offers and waits until it worked.
 *
 * @param {ReturnType<typeof within>} dialog - The dialog
 * @param {string} label - The account
 */
const finish = async (dialog, label) => {
  const start = await dialog.findByRole('button', { name: 'Start sign-in' });
  await userEvent.click(start);
  await dialog.findByText(`OpenAI Codex is signed in as ${label}`, undefined, {
    timeout: 8000,
  });
};

/**
 * The provider's one account signs in on the satellite, which counts at once.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const SignedOut = {
  play: async ({ canvasElement }) => {
    const node = await table(canvasElement, 'gpu-box');
    await expect(node.getByText('0.180.0')).toBeVisible();
    await expect(node.getAllByText('Not found')).toHaveLength(3);
    // Nothing to sign in without the CLI, and Claude Code is signed in.
    await expect(
      node.getAllByRole('button', { name: /^Sign in/ })
    ).toHaveLength(2);
    await expect(
      node.getByRole('button', {
        name: 'Sign in again to Claude Code on gpu-box',
      })
    ).toBeVisible();

    await userEvent.click(
      node.getByRole('button', { name: 'Sign in to OpenAI Codex on gpu-box' })
    );
    const dialog = await openDialog();
    await expect(
      dialog.getByText(/then use the account “night shift”/)
    ).toBeVisible();
    await finish(dialog, 'night shift');
    await expect(api.post).toHaveBeenCalledExactlyOnceWith(
      '/accounts/ac_1/login',
      { method: 'device', node: 'n_gpu-box' }
    );
    await node.findByRole('button', {
      name: 'Sign in again to OpenAI Codex on gpu-box',
    });
    const summary = await row(canvasElement, 'gpu-box');
    await expect(summary).toHaveTextContent('All signed in');
  },
};

/**
 * Without an account for a provider this node runs no jobs of, adding it is
 * the first step, and only the satellite is signed in.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const NoAccount = {
  beforeEach: () => {
    server.accounts = [];
  },
  play: async ({ canvasElement }) => {
    const node = await table(canvasElement, 'gpu-box');
    await userEvent.click(
      node.getByRole('button', { name: 'Sign in to OpenAI Codex on gpu-box' })
    );
    const dialog = await openDialog();
    await dialog.findByText(/The login stays on gpu-box/);
    // The row chose the provider and the kind of credential.
    await expect(dialog.queryByLabelText(/Credential/)).toBeNull();
    await userEvent.click(dialog.getByRole('button', { name: 'Add account' }));
    await finish(dialog, 'OpenAI Codex');
    await expect(api.post).toHaveBeenLastCalledWith('/accounts/ac_1/login', {
      method: 'device',
      node: 'n_gpu-box',
    });
  },
};

/**
 * Members share the accounts, so a new one reaches their jobs too: the dialog
 * says so before it adds one.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const NoAccountWithMember = {
  beforeEach: () => {
    server.accounts = [];
    server.nodes = [satellite('gpu-box'), PEER];
  },
  play: async ({ canvasElement }) => {
    const node = await table(canvasElement, 'gpu-box');
    await userEvent.click(
      node.getByRole('button', { name: 'Sign in to OpenAI Codex on gpu-box' })
    );
    const dialog = await openDialog();
    await dialog.findByText(/peer shares the accounts/);
    await expect(dialog.getByText(/OpenAI Codex jobs can wait/)).toBeVisible();
    await expect(api.post).not.toHaveBeenCalled();
  },
};

/**
 * Where this node runs the provider too, a new account is signed in here
 * before the satellite.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const NoAccountLeadNeedsIt = {
  beforeEach: () => {
    server.accounts = [];
    server.needed = true;
  },
  play: async ({ canvasElement }) => {
    const node = await table(canvasElement, 'gpu-box');
    await userEvent.click(
      node.getByRole('button', { name: 'Sign in to OpenAI Codex on gpu-box' })
    );
    const dialog = await openDialog();
    await dialog.findByText(/sign the new account in on vespiary first/);
    await userEvent.click(dialog.getByRole('button', { name: 'Add account' }));
    await dialog.findByText(/^First sign the account .* in on vespiary/);
    const here = await dialog.findByRole('button', { name: 'Start sign-in' });
    await userEvent.click(here);
    await expect(api.post).toHaveBeenLastCalledWith('/accounts/ac_1/login', {
      method: 'device',
      node: undefined,
    });
    await dialog.findByText(
      /The account is signed in on vespiary\. Now/,
      undefined,
      {
        timeout: 8000,
      }
    );
    await finish(dialog, 'OpenAI Codex');
    await expect(api.post).toHaveBeenLastCalledWith('/accounts/ac_1/login', {
      method: 'device',
      node: 'n_gpu-box',
    });
  },
};

/**
 * An account left without a login on this node, which runs the provider, is
 * signed in here before the satellite, also when the dialog opens again.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const LeadAccountUnsigned = {
  beforeEach: () => {
    server.accounts = [
      { ...account('ac_1', 'codex', 'night shift'), lastVerifiedAt: null },
    ];
    server.needed = true;
  },
  play: async ({ canvasElement }) => {
    const node = await table(canvasElement, 'gpu-box');
    await userEvent.click(
      node.getByRole('button', { name: 'Sign in to OpenAI Codex on gpu-box' })
    );
    const dialog = await openDialog();
    await dialog.findByText(/^First sign the account “night shift”/);
    await expect(dialog.getByText(/If you stop here/)).toBeVisible();
    await expect(api.post).not.toHaveBeenCalled();
  },
};

/**
 * With several accounts the dialog asks which, and terms nobody reviewed come
 * first.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const SeveralAccounts = {
  args: {
    reviews: new Map([['ac_2', fn(async () => true)]]),
  },
  beforeEach: () => {
    server.accounts = [
      account('ac_1', 'codex', 'night shift'),
      account('ac_2', 'codex', 'day shift'),
    ];
  },
  play: async ({ canvasElement, args }) => {
    const node = await table(canvasElement, 'gpu-box');
    await userEvent.click(
      node.getByRole('button', { name: 'Sign in to OpenAI Codex on gpu-box' })
    );
    const dialog = await openDialog();
    await expect(dialog.getAllByRole('listitem')).toHaveLength(2);
    await userEvent.click(
      dialog.getByRole('button', { name: 'Use day shift' })
    );
    await userEvent.click(dialog.getByRole('button', { name: 'Review terms' }));
    await expect(args.reviews?.get('ac_2')).toHaveBeenCalledOnce();
    await dialog.findByRole('button', { name: 'Start sign-in' });
  },
};

/**
 * A satellite that is offline keeps its last report without buttons, an older
 * one has no report but can still be signed in, a Mac runs no CLI that needs a
 * login and a member has its own dashboard.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const OfflineOlderAndMember = {
  beforeEach: () => {
    server.nodes = [
      satellite('attic', {
        tunnel: { ...TUNNEL, connected: false },
      }),
      satellite('old-box', {
        version: '0.2.0',
        stats: { logins: [{ id: 'ac_1', signedIn: true, problem: null }] },
      }),
      satellite('cabin', {
        stats: {},
        tunnel: { connected: false, version: null, ops: null },
      }),
      satellite('mac-mini', { platform: 'darwin' }),
      PEER,
    ];
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const closed = await row(canvasElement, 'attic');
    await expect(within(closed).getByText('Offline')).toBeVisible();
    await expect(closed).toHaveTextContent('1 CLI needs a sign-in');
    const silent = await row(canvasElement, 'cabin');
    await expect(silent).toHaveTextContent('Not reported');

    const attic = await table(canvasElement, 'attic');
    await expect(canvas.getByText(/attic is offline/)).toHaveTextContent(
      /last reported/
    );
    await expect(attic.getByText('0.180.0')).toBeVisible();
    await expect(attic.queryByRole('button', { name: /^Sign in/ })).toBeNull();

    const old = await table(canvasElement, 'old-box');
    await expect(
      canvas.getByText(/old-box hasn’t reported its CLIs yet/)
    ).toBeVisible();
    await expect(
      old.getByRole('button', {
        name: 'Sign in again to OpenAI Codex on old-box',
      })
    ).toBeVisible();

    await userEvent.click(canvas.getByText('cabin'));
    const why = await canvas.findByText(/cabin has no tunnel/);
    await expect(why).toBeVisible();
    await expect(
      canvas.queryByRole('table', { name: 'Agent CLIs on cabin' })
    ).toBeNull();
    await expect(canvas.queryByText(/mac-mini/)).toBeNull();
    await expect(
      canvas.getByText(/peer is a member of the cluster/)
    ).toBeVisible();
  },
};

/**
 * A report is another machine's word: only what the page knows is read from
 * it.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const OddReport = {
  beforeEach: () => {
    server.nodes = [
      satellite('gpu-box', {
        stats: {
          agents: [
            null,
            { id: 'rm -rf', detected: { installed: true } },
            { id: 'claude', detected: { installed: 'yes', version: {} } },
            cli('codex', { installed: false, version: 'x', path: '/bin' }),
          ],
        },
      }),
    ];
  },
  play: async ({ canvasElement }) => {
    const node = await table(canvasElement, 'gpu-box');
    await expect(node.queryByText(/rm -rf/)).toBeNull();
    await expect(node.getAllByText('Not found')).toHaveLength(2);
    await expect(
      within(canvasElement).getByText('vespiary install agents claude,codex')
    ).toBeVisible();
  },
};
