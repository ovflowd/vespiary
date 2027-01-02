import {
  expect,
  fn,
  mocked,
  spyOn,
  userEvent,
  waitFor,
  within,
} from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { location, match, navigate } from '../../lib/router.mjs';
import { status } from '../../lib/status.mjs';
import { toasts } from '../../lib/toast.mjs';
import { AccountsPanel } from '../../pages/accounts.mjs';
import { AccountsPanel as GitAccountsPanel } from '../../pages/git/accounts-panel.mjs';
import { IntegrationPage } from '../../pages/integrations/instance.mjs';
import { ChannelsPanel } from '../../pages/messaging.mjs';
import { RemotesPanel } from '../../pages/projects/remotes-panel.mjs';
import { RunnersPanel } from '../../pages/runners.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { DraftProvider } from '../draft-status.mjs';
import { main } from './card-spacing.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { Markup } from '../../types.d.ts' */
/** @import { VNode } from 'preact' */

const DAY = 86_400_000;
/** What the empty field of a stored credential shows. */
const STORED = 'stored (leave empty to keep)';
/** What a credential typed for the address from before is dropped with. */
const MOVED =
  'The address changed elsewhere, so the credential typed for it was cleared.';

/** What GET /integrations gives every item. */
const COMMON = {
  status: 'ok',
  usedBy: 0,
  users: [],
  checkedAt: Date.now() - DAY,
  signIn: false,
  removable: true,
  acceptance: { person: 'Claudio', at: Date.now() - DAY },
};

const INTEGRATIONS = [
  {
    ...COMMON,
    id: 'agent:ac_1',
    group: 'agent',
    ref: 'ac_1',
    kind: 'codex',
    name: 'night shift',
    detail: 'OpenAI Codex CLI login',
    signIn: true,
  },
  {
    ...COMMON,
    id: 'agent:ac_2',
    group: 'agent',
    ref: 'ac_2',
    kind: 'codex',
    name: 'day shift',
    detail: 'OpenAI Codex API key',
  },
  {
    ...COMMON,
    id: 'git:ga_1',
    group: 'git',
    ref: 'ga_1',
    kind: 'gitlab',
    name: 'forge',
    detail: 'gitlab.com · CLI sign-in',
    signIn: true,
    usedBy: 1,
    users: [{ kind: 'project', id: 'p_1', name: 'site', detachable: true }],
  },
  {
    ...COMMON,
    id: 'file:fr_1',
    group: 'file',
    ref: 'fr_1',
    kind: 'sftp',
    name: 'web',
    status: 'needs_setup',
    detail:
      'deploy@files.example.com · host key not pinned yet: `vespiary integrations pin file:web`',
  },
  {
    ...COMMON,
    id: 'file:fr_2',
    group: 'file',
    ref: 'fr_2',
    kind: 'smb',
    name: 'nas',
    detail: 'reports@nas.example.com/reports',
  },
  {
    ...COMMON,
    id: 'ci:rn_2',
    group: 'ci',
    ref: 'rn_2',
    kind: 'github-actions',
    name: 'ci',
    detail: 'repo:acme/api · 2 runner(s) on laptop · running',
  },
  {
    ...COMMON,
    id: 'chat:ops',
    group: 'chat',
    ref: 'ops',
    kind: 'telegram',
    name: 'Ops',
    detail: 'group -1001',
  },
];

const AGENTS = [
  {
    id: 'ac_1',
    provider: 'codex',
    label: 'night shift',
    authKind: 'cli_login',
    enabled: true,
    weight: 1,
    share: 25,
    secret: { set: false },
  },
  {
    id: 'ac_2',
    provider: 'codex',
    label: 'day shift',
    authKind: 'api_key',
    enabled: true,
    weight: 3,
    share: 75,
    secret: { set: true, fingerprint: '6e691e30' },
  },
];

const GIT_ACCOUNT = {
  id: 'ga_1',
  label: 'forge',
  host: 'gitlab.com',
  hostType: 'gitlab',
  method: 'cli',
  username: 'deploy',
  isDefault: true,
  expiresAt: null,
  lastCheck: { status: 'ok', at: Date.now() - DAY, detail: 'as deploy' },
};

/** The same with a token, on a host whose API address can differ. */
const TOKEN_ACCOUNT = {
  ...GIT_ACCOUNT,
  host: 'git.example.org',
  hostType: 'gitea',
  method: 'token',
  apiUrl: null,
  isDefault: false,
};

/** The same with permissions Vespiary manages, and no test of its own yet. */
const MANAGED = {
  ...GIT_ACCOUNT,
  lastCheck: null,
  connection: {
    baseUrl: 'https://gitlab.com',
    selection: { code: 'write' },
    needs: {},
    inspection: {
      login: 'deploy',
      organizations: 1,
      repositories: 2,
      scopes: ['api'],
      verifiedAt: Date.now() - DAY,
      grants: [{ capability: 'code', access: 'write', status: 'granted' }],
    },
  },
};

const REMOTE = {
  id: 'fr_1',
  name: 'web',
  kind: 'sftp',
  user: 'deploy',
  host: 'files.example.com',
  port: null,
  root: '.',
  share: null,
  domain: null,
  protection: 'encrypt',
  hostKey: /** @type {any} */ (null),
  auth: 'key',
  usedBy: [],
};

const SHARE = {
  ...REMOTE,
  id: 'fr_2',
  name: 'nas',
  kind: 'smb',
  user: 'reports',
  host: 'nas.example.com',
  share: 'reports',
  domain: 'WORKGROUP',
  auth: 'password',
};

/**
 * A connected Telegram bot as GET /messaging/channels lists it.
 *
 * @param {string} id - Its id
 * @param {Record<string, unknown>} fields - What differs
 * @returns {{ id: string; platform: string; enabled: boolean; progress: boolean; commands: boolean; dm: boolean; status: string; detail: null; reason: null; linked: null; since: number; secrets: { botToken: string; }; options: {}; }} The bot's row.
 */
const bot = (id, fields) => ({
  id,
  platform: 'telegram',
  enabled: true,
  progress: true,
  commands: true,
  dm: true,
  status: 'connected',
  detail: null,
  reason: null,
  linked: null,
  since: Date.now() - DAY,
  secrets: { botToken: `secret:${id}` },
  options: {},
  ...fields,
});

const OPS = bot('ops', {
  label: 'Ops',
  group: '-1001',
  account: '@ops_bot',
  options: { issueBase: 'https://github.com/acme/ops/issues/' },
});
const NEWS = bot('news', {
  label: 'News',
  group: '-1002',
  account: '@news_bot',
  commands: false,
});

const POOL = {
  id: 'rn_1',
  nodeId: 'laptop',
  kind: 'claude',
  name: 'phones',
  desired: 'stopped',
  instances: 2,
  label: null,
  mcpEnabled: true,
  options: {},
  hasSecret: false,
  status: { state: 'stopped' },
  observedAt: Date.now(),
  slots: [],
  warnings: [],
  acceptance: { person: 'Claudio', at: Date.now() - DAY },
};

const CLAUDE = {
  id: 'claude',
  enabled: true,
  shape: 'pool',
  unit: 'slot',
  work: 'session',
  mcp: true,
  liveStates: [],
  endingActions: [],
  restartLabel: 'Restart',
  restartForOptions: false,
  ending: '',
  secret: null,
  removal: 'Its slots are reset.',
};

/** A GitHub Actions pool that uses a git account. */
const CI = {
  ...POOL,
  id: 'rn_2',
  kind: 'github',
  name: 'ci',
  desired: 'running',
  mcpEnabled: false,
  options: { scope: 'repo:acme/api', group: 'Default', account: 'ga_1' },
  status: { state: 'running', busy: 0 },
  slots: [1, 2].map(n => ({
    n,
    desired: 'running',
    status: { state: 'idle' },
  })),
};

const GITHUB = {
  ...CLAUDE,
  id: 'github',
  unit: 'runner',
  work: 'workflow job',
  mcp: false,
  satellites: true,
};

/**
 * A node that runs jobs, as GET /cluster/status lists a satellite of this one.
 *
 * @param {string} name - Its name
 * @param {any} [fields] - What differs
 * @returns {any} The node's row.
 */
const satellite = (name, fields) => ({
  id: `n_${name}`,
  name,
  role: 'satellite',
  version: '0.4.0',
  platform: 'linux',
  capabilities: ['agents'],
  tunnel: { connected: true, ops: ['account.login'] },
  ...fields,
});

const LAPTOP = {
  id: 'n_laptop',
  name: 'laptop',
  role: 'primary',
  version: '0.4.0',
  platform: 'linux',
  capabilities: ['agents'],
};

/**
 * What the server holds before a story changes it.
 * @returns {{ nodes: any[]; integrations: any[]; agents: ({ id: string; provider: string; label: string; authKind: string; enabled: boolean; weight: number; share: number; secret: { set: boolean; fingerprint?: undefined; }; } | { id: string; provider: string; label: string; authKind: string; enabled: boolean; weight: number; share: number; secret: { set: boolean; fingerprint: string; }; })[]; accounts: any[]; remotes: ({ id: string; name: string; kind: string; user: string; host: string; port: null; root: string; share: null; domain: null; protection: string; hostKey: any; auth: string; usedBy: never[]; } | { port: null; root: string; protection: string; hostKey: any; usedBy: never[]; id: string; name: string; kind: string; user: string; host: string; share: string; domain: string; auth: string; })[]; channels: { id: string; platform: string; enabled: boolean; progress: boolean; commands: boolean; dm: boolean; status: string; detail: null; reason: null; linked: null; since: number; secrets: { botToken: string; }; options: {}; }[]; pools: any[]; }} A fresh copy of the server's data.
 */
const stored = () => ({
  nodes: /** @type {any[]} */ ([LAPTOP]),
  integrations: /** @type {any[]} */ (INTEGRATIONS),
  agents: AGENTS,
  accounts: /** @type {any[]} */ ([GIT_ACCOUNT]),
  remotes: [REMOTE, SHARE],
  channels: [OPS, NEWS],
  pools: /** @type {any[]} */ ([
    POOL,
    { ...POOL, id: 'rn_3', name: 'pads' },
    CI,
  ]),
});
/** What the server holds, changed by the requests a story makes. */
const server = stored();
/** The live events the page follows. */
const events = Object.assign(new EventTarget(), { close: fn() });
/** @param {string} type - The event
 * @param {string} [area] - What a `data.changed` says has changed
 * @returns {boolean} Whether a listener took the event.
 */
const emit = (type, area) =>
  events.dispatchEvent(
    new MessageEvent(type, { data: JSON.stringify({ type, data: { area } }) })
  );

/**
 * @param {string} path - The path asked for
 * @returns {Promise<{ integrations: any[]; command?: undefined; flows?: undefined; nodeId?: undefined; nodes?: undefined; accounts?: undefined; remotes?: undefined; channels?: undefined; pools?: undefined; kinds?: undefined; tools?: undefined; limits?: undefined; } | { integrations?: undefined; command: string; flows: { method: string; label: string; command: string; }[]; nodeId?: undefined; nodes?: undefined; accounts?: undefined; remotes?: undefined; channels?: undefined; pools?: undefined; kinds?: undefined; tools?: undefined; limits?: undefined; } | { integrations?: undefined; command?: undefined; flows?: undefined; nodeId: string; nodes: any[]; accounts?: undefined; remotes?: undefined; channels?: undefined; pools?: undefined; kinds?: undefined; tools?: undefined; limits?: undefined; } | { integrations?: undefined; command?: undefined; flows?: undefined; nodeId?: undefined; nodes?: undefined; accounts: any[]; remotes?: undefined; channels?: undefined; pools?: undefined; kinds?: undefined; tools?: undefined; limits?: undefined; } | { integrations?: undefined; command?: undefined; flows?: undefined; nodeId?: undefined; nodes?: undefined; accounts?: undefined; remotes: ({ id: string; name: string; kind: string; user: string; host: string; port: null; root: string; share: null; domain: null; protection: string; hostKey: any; auth: string; usedBy: never[]; } | { port: null; root: string; protection: string; hostKey: any; usedBy: never[]; id: string; name: string; kind: string; user: string; host: string; share: string; domain: string; auth: string; })[]; channels?: undefined; pools?: undefined; kinds?: undefined; tools?: undefined; limits?: undefined; } | { integrations?: undefined; command?: undefined; flows?: undefined; nodeId?: undefined; nodes?: undefined; accounts?: undefined; remotes?: undefined; channels: { id: string; platform: string; enabled: boolean; progress: boolean; commands: boolean; dm: boolean; status: string; detail: null; reason: null; linked: null; since: number; secrets: { botToken: string; }; options: {}; }[]; pools?: undefined; kinds?: undefined; tools?: undefined; limits?: undefined; } | { integrations?: undefined; command?: undefined; flows?: undefined; nodeId?: undefined; nodes?: undefined; accounts?: undefined; remotes?: undefined; channels?: undefined; pools: any[]; kinds: { id: string; enabled: boolean; shape: string; unit: string; work: string; mcp: boolean; liveStates: never[]; endingActions: never[]; restartLabel: string; restartForOptions: boolean; ending: string; secret: null; removal: string; }[]; tools?: undefined; limits?: undefined; } | { integrations?: undefined; command?: undefined; flows?: undefined; nodeId?: undefined; nodes?: undefined; accounts?: undefined; remotes?: undefined; channels?: undefined; pools?: undefined; kinds?: undefined; tools: never[]; limits?: undefined; } | { integrations?: undefined; command?: undefined; flows?: undefined; nodeId?: undefined; nodes?: undefined; accounts?: undefined; remotes?: undefined; channels?: undefined; pools?: undefined; kinds?: undefined; tools?: undefined; limits: never[]; } | { integrations?: undefined; command?: undefined; flows?: undefined; nodeId?: undefined; nodes?: undefined; accounts?: undefined; remotes?: undefined; channels?: undefined; pools?: undefined; kinds?: undefined; tools?: undefined; limits?: undefined; }>} The body the path answers with.
 */
const read = async path => {
  const [route, search] = path.split('?');
  const group = new URLSearchParams(search).get('group');
  switch (route) {
    case '/integrations':
      return {
        integrations: server.integrations.filter(item => item.group === group),
      };
    case '/accounts':
      return { accounts: server.agents };
    case '/accounts/ac_1/login':
      return {
        command: 'CODEX_HOME=/srv/ac_1 codex login',
        flows: [
          {
            method: 'device',
            label: 'Device code',
            command: 'CODEX_HOME=/srv/ac_1 codex login --device-auth',
          },
        ],
      };
    case '/cluster/status':
      return { nodeId: LAPTOP.id, nodes: server.nodes };
    case '/git/accounts':
      return { accounts: server.accounts };
    case '/sources/remotes':
      return { remotes: server.remotes };
    case '/messaging/channels':
      return { channels: server.channels };
    case '/runners':
      return { pools: server.pools, kinds: [CLAUDE, GITHUB] };
    case '/login-tools':
      return { tools: [] };
    case '/usage/limits':
      return { limits: [] };
    default:
      return {};
  }
};

/**
 * Changes one record of a list, as its service does.
 *
 * @param {any[]} list - The records
 * @param {string | undefined} id - The one to change
 * @param {any} fields - What changes
 * @returns {any[]} The list with the record changed.
 */
const changeOne = (list, id, fields) =>
  list.map(entry => (entry.id === id ? { ...entry, ...fields } : entry));

/**
 * A credential only goes to the address it was entered for, and a pinned key
 * belongs to one server.
 *
 * @param {string | undefined} id - The remote
 * @param {any} body - The change
 * @returns {{ id: string; name: string; kind: string; user: string; host: string; port: null; root: string; share: null; domain: null; protection: string; hostKey: any; auth: string; usedBy: never[]; } | { port: null; root: string; protection: string; hostKey: any; usedBy: never[]; id: string; name: string; kind: string; user: string; host: string; share: string; domain: string; auth: string; } | undefined} The changed remote.
 */
const changeRemote = (id, { password, privateKey, ...fields }) => {
  const remote = server.remotes.find(entry => entry.id === id);
  const next = { ...remote, ...fields };
  const moved =
    next.host !== remote?.host || (next.port ?? 22) !== (remote?.port ?? 22);
  if (moved && !password && !privateKey) {
    const needed = next.kind === 'smb' ? 'password' : 'private key or password';
    throw new Error(
      `file remote ${next.name}: enter its ${needed} again to use it with a new host or port`
    );
  }

  server.remotes = changeOne(server.remotes, id, {
    ...fields,
    ...(moved ? { hostKey: null } : {}),
  });
  if (moved) {
    server.integrations = server.integrations.map(item =>
      item.ref === id ? { ...item, status: 'needs_setup' } : item
    );
  }

  return server.remotes.find(entry => entry.id === id);
};

/**
 * @param {string | undefined} id - The Git account
 * @param {any} body - The change
 * @returns {any} The changed account.
 */
const changeGitAccount = (id, { secret, ...fields }) => {
  const account = server.accounts.find(entry => entry.id === id);
  if (fields.apiUrl && fields.apiUrl !== account.apiUrl && !secret) {
    throw new Error(
      `git account ${account.label}: enter its token or key again to use it with a new API URL, or add another account for that URL`
    );
  }
  server.accounts = changeOne(server.accounts, id, fields);

  return server.accounts.find(entry => entry.id === id);
};

/** @param {string} path - The record's path
 * @param {any} input - The change
 * @returns {Promise<any>} The body of the answer.
 */
const change = async (path, input) => {
  const id = path.split('/').at(-1);
  // As it arrives: without the fields that are undefined.
  const body = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined)
  );
  if (path.startsWith('/accounts/')) {
    const { secret: _secret, ...changed } = body;
    server.agents = changeOne(server.agents, id, changed);
    server.integrations = server.integrations.map(item =>
      item.ref === id
        ? {
            ...item,
            name: changed.label ?? item.name,
            status: changed.enabled === false ? 'disabled' : 'ok',
          }
        : item
    );

    return server.agents.find(entry => entry.id === id);
  }
  if (path.startsWith('/git/accounts/')) {
    return changeGitAccount(id, body);
  }
  if (path.startsWith('/sources/remotes/')) {
    return changeRemote(id, body);
  }
  const { options, secrets: _secrets, ...fields } = body;
  server.channels = server.channels.map(channel =>
    channel.id === id
      ? {
          ...channel,
          ...fields,
          options: { ...channel.options, ...options },
        }
      : channel
  );
  server.pools = server.pools.map(pool =>
    pool.name === id ? { ...pool, ...body } : pool
  );

  return server.channels.find(channel => channel.id === id);
};

/**
 * The page at the address, as the dashboard shows it.
 *
 * @returns {VNode | null} The page, or nothing once it was left
 */
const AtAddress = () => {
  const page = match('/integrations/:section/:ref', location.value.path);

  return page
    ? html`<${IntegrationPage} section=${page.section} id=${page.ref} />`
    : null;
};

/**
 * Opens a tab of a runner pool's page, once the page loaded.
 *
 * @param {any} canvas - The story
 * @param {string} name - The tab
 */
const openTab = async (canvas, name) => {
  const tab = await canvas.findByRole('tab', { name });
  await userEvent.click(tab);
};

/**
 * Agrees to what the open confirmation asks.
 *
 * @param {any} canvas - The story
 * @param {string} name - Its button
 * @param {string} [typed] - What it wants typed first
 */
const agree = async (canvas, name, typed) => {
  const opened = await canvas.findByRole('alertdialog');
  const dialog = within(opened);
  if (typed) {
    await userEvent.type(dialog.getByRole('textbox'), typed);
  }
  await userEvent.click(dialog.getByRole('button', { name }));
};

/**
 * Opens the menu at an item's three dots and finds one of its entries.
 *
 * @param {any} canvas - The story
 * @param {string} of - Whose menu
 * @param {string} name - The entry
 * @returns {Promise<HTMLElement>} The entry
 */
const entry = async (canvas, of, name) => {
  const label = `More actions for ${of}`;
  const menu = await canvas.findByRole('button', { name: label });
  await userEvent.click(menu);

  return within(canvas.getByRole('group', { name: label })).getByRole(
    'button',
    { name }
  );
};

/**
 * Opens the menu at an item's three dots and clicks one of its entries.
 *
 * @param {any} canvas - The story
 * @param {string} of - Whose menu
 * @param {string} name - The entry
 */
const pick = async (canvas, of, name) => {
  const found = await entry(canvas, of, name);
  await userEvent.click(found);
};

/**
 * Whether leaving the dashboard now would ask about unsaved changes.
 *
 * @returns {boolean} True when something typed is still unsaved
 */
const asksToStay = () =>
  !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

/**
 * What the tab keeps for a reload, where no credential belongs.
 *
 * @returns {string} The stored drafts
 */
const kept = () => Object.values(sessionStorage).join('\n');

/** @type {Meta<typeof IntegrationPage>} */
export default {
  title: 'Pages/Integration',
  component: IntegrationPage,
  decorators: [main],
  render: () =>
    html`<${DraftProvider} scope="integration-page"
      ><${AtAddress} /><${ConfirmHost}
    /><//>`,
  beforeEach: ({ args }) => {
    Object.assign(server, stored());
    sessionStorage.clear();
    navigate(`/integrations/${args.section}/${args.id}`, { replace: true });
    const spies = [
      spyOn(api, 'get').mockImplementation(read),
      spyOn(api, 'patch').mockImplementation(change),
      spyOn(api, 'post').mockResolvedValue({ ok: true, detail: 'works' }),
      spyOn(api, 'put').mockResolvedValue({}),
      spyOn(api, 'del').mockResolvedValue(null),
      spyOn(api, 'stream').mockReturnValue(
        /** @type {EventSource} */ (/** @type {unknown} */ (events))
      ),
    ];
    connectLive();

    return () => {
      disconnectLive();
      toasts.value = [];
      for (const spy of spies) {
        spy.mockRestore();
      }
      navigate('/', { replace: true });
    };
  },
};

/** @type {StoryObj<typeof IntegrationPage>} */
export const Agent = {
  args: { section: 'agents', id: 'ac_1' },
  play: async ({ canvas }) => {
    await canvas.findByRole('heading', { name: 'night shift' });
    await expect(
      canvas.getByRole('link', { name: '← Back to Agents' })
    ).toHaveAttribute('href', '#/integrations/agents');
    await expect(
      canvas.getByRole('link', { name: 'Edit shared settings' })
    ).toHaveAttribute('href', '#/settings/providers/codex');
    await expect(canvas.queryByRole('button', { name: 'Manage' })).toBeNull();
    for (const label of ['Models', 'Test']) {
      await expect(canvas.getByText(label)).toBeVisible();
    }
    // Signed in, so signing in again is an icon.
    await expect(
      canvas.getByRole('button', { name: 'Sign in again' })
    ).not.toHaveClass('primary');
    await expect(canvas.queryByText('Sign-in needed')).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: 'Disconnect' })
    ).toBeNull();
    await expect(canvas.queryByText('Other nodes')).toBeNull();

    await userEvent.click(
      canvas.getByRole('button', { name: 'Sign in again' })
    );
    const opened = await canvas.findByRole('dialog', {
      name: 'Sign in to night shift',
    });
    const [close] = within(opened).getAllByRole('button', { name: 'Close' });
    await userEvent.click(/** @type {HTMLElement} */ (close));
    await pick(canvas, 'night shift', 'Disconnect');
    await agree(canvas, 'Disconnect');
    await waitFor(() =>
      expect(location.value.path).toBe('/integrations/agents')
    );
  },
};

/**
 * With other nodes around, the page says which one its sign-in runs on.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const AgentInCluster = {
  args: { section: 'agents', id: 'ac_1' },
  beforeEach: () => {
    const previous = status.value;
    status.value = /** @type {any} */ ({
      node: LAPTOP,
      nodes: { total: 2, list: [LAPTOP] },
    });
    return () => {
      status.value = previous;
    };
  },
  play: async ({ canvas }) => {
    await canvas.findByRole('button', { name: 'Sign in again' });
    await expect(
      canvas.getByText(/CLI sign-in runs on the node serving this dashboard/)
    ).toBeVisible();
  },
};

/**
 * Two accounts of one provider: saving one sends nothing about the other, and
 * only what changed. What applies to both is said and linked below.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const AgentSettings = {
  args: { section: 'agents', id: 'ac_2' },
  play: async ({ canvas }) => {
    const label = await canvas.findByLabelText(/^Label/);
    const weight = canvas.getByLabelText(/^Weight/);
    await expect(label).toHaveValue('day shift');
    await expect(weight).toHaveValue(3);
    await expect(weight).toBeRequired();
    await expect(weight).toHaveAccessibleDescription(
      /by the usage each account has left/
    );
    const save = canvas.getByRole('button', { name: 'Save' });
    await expect(save).toBeDisabled();
    await userEvent.clear(weight);
    await userEvent.type(weight, '5');
    await userEvent.click(save);
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledExactlyOnceWith('/accounts/ac_2', {
        weight: 5,
      })
    );

    await userEvent.type(label, ' 2');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await canvas.findByRole('heading', { name: 'day shift 2' });
    await expect(toasts.value.at(-1)?.text).toBe('day shift 2 saved.');
    await expect(api.patch).toHaveBeenLastCalledWith('/accounts/ac_2', {
      label: 'day shift 2',
    });
    await expect(server.agents[0]).toBe(AGENTS[0]);
    await expect(
      canvas.getByText(/^For every account of a provider/)
    ).toBeVisible();
  },
};

/**
 * What the Agents section does with an account is on its page too.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const AgentKey = {
  args: { section: 'agents', id: 'ac_2' },
  play: async ({ canvas }) => {
    const replace = await canvas.findByRole('button', { name: 'Replace key' });
    await userEvent.click(replace);
    const opened = await canvas.findByRole('dialog', {
      name: 'Replace the credential of day shift',
    });
    const dialog = within(opened);
    await userEvent.type(dialog.getByLabelText(/^New API key/), 'sk-new');
    await userEvent.click(dialog.getByRole('button', { name: 'Replace' }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenLastCalledWith('/accounts/ac_2', {
        secret: 'sk-new',
      })
    );

    await userEvent.click(canvas.getByRole('button', { name: 'Disable' }));
    const enable = await canvas.findByRole('button', { name: 'Enable' });
    await expect(canvas.getByText('Disabled')).toBeVisible();
    await userEvent.click(enable);
    await canvas.findByRole('button', { name: 'Disable' });
    await expect(server.agents[1].enabled).toBe(true);
  },
};

/**
 * The card and the form follow the account, and a weight edited here is not
 * saved over another one without a choice.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const AgentChangedElsewhere = {
  args: { section: 'agents', id: 'ac_2' },
  play: async ({ canvas }) => {
    const label = await canvas.findByLabelText(/^Label/);
    const weight = canvas.getByLabelText(/^Weight/);
    await userEvent.clear(weight);
    await userEvent.type(weight, '5');
    await change('/accounts/ac_2', { label: 'late shift', weight: 7 });
    emit('data.changed', 'account');
    await canvas.findByRole('heading', { name: 'late shift' });
    await waitFor(() => expect(label).toHaveValue('late shift'));
    await canvas.findByText(/^Weight changed elsewhere/);
    await expect(weight).toHaveValue(5);
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await expect(api.patch).not.toHaveBeenCalled();
    await userEvent.click(canvas.getByRole('button', { name: 'Keep mine' }));
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledExactlyOnceWith('/accounts/ac_2', {
        weight: 5,
      })
    );
  },
};

/**
 * What was typed goes with the account, or it would count as unsaved for good.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const AgentRemovedHere = {
  args: { section: 'agents', id: 'ac_2' },
  play: async ({ canvas }) => {
    const label = await canvas.findByLabelText(/^Label/);
    await userEvent.type(label, ' 2');
    await expect(sessionStorage).toHaveLength(1);
    await pick(canvas, 'day shift', 'Disconnect');
    await agree(canvas, 'Disconnect');
    await waitFor(() =>
      expect(location.value.path).toBe('/integrations/agents')
    );
    await expect(sessionStorage).toHaveLength(0);
  },
};

/** A sign-in on gpu-box that waits for the person. */
const WAITING = {
  id: 'login_gpu',
  accountId: 'ac_1',
  method: 'device',
  state: 'waiting_for_user',
  url: 'https://auth.openai.com/codex/device',
  userCode: 'ABCD-12345',
  detail: null,
  node: { id: 'n_gpu-box', name: 'gpu-box' },
};

/**
 * What a node reports of its login for the account.
 *
 * @param {any} [login] - What differs from a login that works
 * @returns {{ stats: { logins: any[]; }; }} The login report.
 */
const report = login => ({
  stats: { logins: [{ id: 'ac_1', signedIn: true, problem: null, ...login }] },
});

/**
 * Each node that runs the provider has a login of its own, started from here.
 * A sign-in counts as soon as it worked, before the node reports it, and the
 * node's report counts from then on.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const AgentOnNodes = {
  args: { section: 'agents', id: 'ac_1' },
  beforeEach: () => {
    server.nodes = [
      LAPTOP,
      satellite('gpu-box', { stats: { logins: [] } }),
      satellite('attic', {
        tunnel: { connected: false, version: '0.4.0', ops: ['account.login'] },
      }),
      satellite('cabin', {
        tunnel: { connected: false, version: null, ops: null },
      }),
      satellite('old-box', {
        version: '0.3.0',
        tunnel: { connected: true, ops: ['janitor.run'] },
      }),
      satellite('mac-mini', { platform: 'darwin' }),
      satellite('nas', { capabilities: ['files'] }),
    ];
    let state = 'waiting_for_user';
    mocked(api.get).mockImplementation(async path => {
      if (path === '/login-sessions/login_gpu') {
        return state === 'done'
          ? { ...WAITING, state, url: null, userCode: null }
          : WAITING;
      }

      return read(path);
    });
    mocked(api.post).mockImplementation(async () => {
      state = 'waiting_for_user';
      setTimeout(() => {
        state = 'done';
      }, 1500);

      return WAITING;
    });
  },
  play: async ({ canvas }) => {
    const list = await canvas.findByRole('list', { name: 'Other nodes' });
    const nodes = within(list);
    await expect(
      nodes.getAllByRole('listitem').map(item => item.textContent)
    ).toEqual([
      expect.stringMatching(/^gpu-box\s*Not signed in from here\s*Sign in$/),
      expect.stringMatching(/^attic.*tunnel to this node is down/),
      expect.stringMatching(/^cabin.*can't be reached from here/),
      expect.stringMatching(/^old-box.*0\.3\.0, too old for sign-ins/),
    ]);
    const [button, ...others] = nodes.getAllByRole('button');
    await expect(others).toEqual([]);
    await expect(button).toHaveAccessibleName('Sign in on gpu-box');

    await userEvent.click(/** @type {HTMLElement} */ (button));
    const opened = await canvas.findByRole('dialog', {
      name: 'Sign night shift in on gpu-box',
    });
    const dialog = within(opened);
    const start = await dialog.findByRole('button', { name: 'Start sign-in' });
    await expect(
      dialog.getByText(
        /^gpu-box runs the provider.* The login stays on gpu-box/
      )
    ).toBeVisible();
    // The command by hand is for this node's own folder.
    await expect(dialog.queryByText(/by hand/)).toBeNull();
    await expect(api.get).not.toHaveBeenCalledWith('/login-tools');

    await userEvent.click(start);
    await dialog.findByText('ABCD-12345');
    await expect(api.post).toHaveBeenCalledExactlyOnceWith(
      '/accounts/ac_1/login',
      { method: 'device', node: 'n_gpu-box' }
    );
    await expect(dialog.queryByText(/by hand/)).toBeNull();
    await dialog.findByText(/igned in as night shift$/, undefined, {
      timeout: 5000,
    });
    const [close] = dialog.getAllByRole('button', { name: 'Close' });
    await userEvent.click(/** @type {HTMLElement} */ (close));
    const [line] = nodes.getAllByRole('listitem');
    await expect(line).toHaveTextContent(
      /^gpu-box\s*Signed in\s*Sign in again$/
    );

    server.nodes = changeOne(
      server.nodes,
      'n_gpu-box',
      report({ problem: 'the disk is full' })
    );
    emit('node.tunnel');
    await nodes.findByText('Signed in. gpu-box says: the disk is full');
    server.nodes = changeOne(
      server.nodes,
      'n_gpu-box',
      report({ signedIn: false })
    );
    emit('node.tunnel');
    await nodes.findByText('Not signed in');
  },
};

/**
 * Nodes that report their logins say whether each is signed in, and what is
 * wrong with it. A report the page can't read says nothing.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const AgentSignedInOnNodes = {
  args: { section: 'agents', id: 'ac_1' },
  beforeEach: () => {
    server.nodes = [
      LAPTOP,
      satellite('gpu-box', report()),
      satellite('build-box', report({ signedIn: false })),
      satellite('attic', { stats: { logins: [null] } }),
      satellite('cabin', { stats: { logins: {} } }),
      satellite(
        'lab',
        report({
          problem:
            'somebody disabled it on this node: run `vespiary accounts enable ac_1` there',
        })
      ),
      satellite(
        'garage',
        report({
          signedIn: false,
          problem:
            "EACCES: permission denied, open '/home/vespiary/.vespiary/accounts/ac_1/auth.json'",
        })
      ),
    ];
    mocked(api.get).mockImplementation(async path => {
      if (path === '/cluster/status') {
        throw new Error('The nodes could not be read.');
      }

      return read(path);
    });
  },
  play: async ({ canvas }) => {
    await canvas.findByText('The nodes could not be read.');
    mocked(api.get).mockImplementation(read);
    await userEvent.click(canvas.getByRole('button', { name: 'Try again' }));
    const list = await canvas.findByRole('list', { name: 'Other nodes' });
    const nodes = within(list);
    await expect(
      nodes.getAllByRole('listitem').map(item => item.textContent)
    ).toEqual([
      expect.stringMatching(/^gpu-box\s*Signed in\s*Sign in again$/),
      expect.stringMatching(/^build-box\s*Not signed in\s*Sign in$/),
      expect.stringMatching(/^attic\s*Not signed in from here\s*Sign in$/),
      expect.stringMatching(/^cabin\s*Sign in$/),
      expect.stringMatching(
        /^lab\s*Signed in\. lab says: somebody disabled it .*Sign in again$/
      ),
      expect.stringMatching(/^garage\s*garage says: EACCES.*Sign in$/),
    ]);
    const command = nodes.getByText('vespiary accounts enable ac_1');
    await expect(command.tagName).toBe('CODE');
    await expect(
      nodes.getByRole('button', { name: 'Sign in again on gpu-box' })
    ).toBeVisible();
  },
};

/**
 * What a start answers when something on the node is in its way.
 *
 * @param {string} message - Its words
 * @returns {Error & { status: number; }} The error with its HTTP status.
 */
const refusal = message => Object.assign(new Error(message), { status: 409 });

/**
 * A folder in the way comes with the command that removes it, as code, and a
 * sign-in somebody left running on the node is stopped there, not here.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const AgentNodeRefuses = {
  args: { section: 'agents', id: 'ac_1' },
  beforeEach: () => {
    server.nodes = [LAPTOP, satellite('gpu-box')];
    mocked(api.post)
      .mockRejectedValueOnce(
        refusal(
          'gpu-box: a login folder for this account is already there, copied from another machine or left from an earlier sign-in: remove it on that node with `rm -r /home/vespiary/.vespiary/accounts/ac_1`, then start again'
        )
      )
      .mockRejectedValue(
        refusal(
          'a sign-in for codex/night shift on gpu-box is already running: cancel it with `vespiary accounts login ac_1 --node gpu-box --cancel`'
        )
      );
  },
  play: async ({ canvas }) => {
    const open = await canvas.findByRole('button', {
      name: 'Sign in on gpu-box',
    });
    await userEvent.click(open);
    const opened = await canvas.findByRole('dialog');
    const dialog = within(opened);
    const start = await dialog.findByRole('button', { name: 'Start sign-in' });
    await userEvent.click(start);
    const command = await dialog.findByText(/^rm -r/);
    await expect(command.tagName).toBe('CODE');
    await expect(dialog.queryByRole('button', { name: /^Stop/ })).toBeNull();

    await userEvent.click(start);
    const stop = await dialog.findByRole('button', {
      name: 'Stop the running sign-in',
    });
    await userEvent.click(stop);
    await waitFor(() => expect(dialog.queryByRole('alert')).toBeNull());
    await expect(api.del).toHaveBeenCalledExactlyOnceWith(
      '/accounts/ac_1/login?node=n_gpu-box'
    );
  },
};

/**
 * A key stays on this node, and an account that is off, or whose terms need a
 * review, is signed in nowhere.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const AgentNotOnNodes = {
  args: { section: 'agents', id: 'ac_2' },
  beforeEach: () => {
    server.nodes = [LAPTOP, satellite('gpu-box')];
  },
  play: async ({ canvas }) => {
    await canvas.findByRole('heading', { name: 'day shift' });
    await expect(canvas.queryByText('Other nodes')).toBeNull();

    navigate('/integrations/agents/ac_1');
    await canvas.findByRole('list', { name: 'Other nodes' });
    server.integrations = INTEGRATIONS.map(item => ({
      ...item,
      acceptance: null,
    }));
    emit('data.changed', 'account');
    await canvas.findByText('Needs terms review');
    await expect(canvas.queryByText('Other nodes')).toBeNull();

    server.integrations = INTEGRATIONS;
    emit('data.changed', 'account');
    await canvas.findByRole('list', { name: 'Other nodes' });
    await userEvent.click(canvas.getByRole('button', { name: 'Disable' }));
    await canvas.findByRole('button', { name: 'Enable' });
    await expect(canvas.queryByText('Other nodes')).toBeNull();
  },
};

/**
 * The page says what Installed says. Something uses the account, so
 * disconnecting names it. Backing out and a refusal stay on the page.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const Git = {
  args: { section: 'git', id: 'ga_1' },
  play: async ({ canvas }) => {
    const signIn = await canvas.findByRole('button', {
      name: 'Sign in again to forge',
    });
    await expect(signIn).toBeVisible();
    await expect(canvas.getByRole('link', { name: 'author' })).toHaveAttribute(
      'href',
      '#/settings/executor/gitUser'
    );
    await expect(canvas.getByText('Connected')).toBeVisible();
    await expect(canvas.getByText(/^Used by project site/)).toBeVisible();
    await pick(canvas, 'forge', 'Disconnect');
    await canvas.findByText(/Still used by project site/);
    await agree(canvas, 'Cancel');
    await expect(api.del).not.toHaveBeenCalled();

    mocked(api.del).mockRejectedValueOnce(new Error('It is in use.'));
    await pick(canvas, 'forge', 'Disconnect');
    await agree(canvas, 'Disconnect');
    await waitFor(() => expect(api.del).toHaveBeenCalledOnce());
    await waitFor(() => expect(canvas.queryByRole('alertdialog')).toBeNull());
    await expect(location.value.path).toBe('/integrations/git/ga_1');

    await pick(canvas, 'forge', 'Disconnect');
    await agree(canvas, 'Disconnect');
    await waitFor(() => expect(location.value.path).toBe('/integrations/git'));
  },
};

/** @type {StoryObj<typeof IntegrationPage>} */
export const ManagedGit = {
  args: { section: 'git', id: 'ga_1' },
  beforeEach: () => {
    server.accounts = [MANAGED];
  },
  play: async ({ canvas }) => {
    const edit = await canvas.findByRole('button', {
      name: 'Edit permissions',
    });
    await expect(canvas.getByText('Connected')).toBeVisible();
    await expect(canvas.queryByText('Not checked')).toBeNull();
    await expect(canvas.queryByRole('button', { name: /Sign in/ })).toBeNull();
    await expect(canvas.getByLabelText(/^Label/)).toHaveValue('forge');
    await expect(canvas.queryByLabelText('API URL')).toBeNull();
    await expect(canvas.queryByLabelText('Token')).toBeNull();
    await userEvent.click(edit);
    await canvas.findByRole('dialog', { name: 'Edit permissions for forge' });
  },
};

/** @type {StoryObj<typeof IntegrationPage>} */
export const GitSettings = {
  args: { section: 'git', id: 'ga_1' },
  play: async ({ canvas }) => {
    const label = await canvas.findByLabelText(/^Label/);
    const chosen = canvas.getByLabelText('Default account for this host');
    await expect(chosen).toBeChecked();
    // A sign-in stays with its address, so there is nothing to enter.
    await expect(canvas.queryByLabelText('API URL')).toBeNull();
    await userEvent.type(label, ' 2');
    await userEvent.click(chosen);
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await canvas.findByRole('heading', { name: 'forge 2' });
    await expect(api.patch).toHaveBeenCalledExactlyOnceWith(
      '/git/accounts/ga_1',
      { label: 'forge 2', isDefault: false }
    );
  },
};

/**
 * A new API address needs the token again: the service says so above Save,
 * right below the token.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const GitApiUrl = {
  args: { section: 'git', id: 'ga_1' },
  beforeEach: () => {
    server.accounts = [TOKEN_ACCOUNT];
  },
  play: async ({ canvas }) => {
    const address = await canvas.findByLabelText('API URL');
    const save = canvas.getByRole('button', { name: 'Save' });
    const apiUrl = 'https://api.example.org/v1';
    await userEvent.type(address, apiUrl);
    await userEvent.click(save);
    await canvas.findByText(/enter its token or key again/);
    await expect(address).toHaveValue(apiUrl);

    const token = canvas.getByLabelText('Token');
    await expect(token).toHaveAttribute('placeholder', STORED);
    await userEvent.type(token, 'new-token');
    await expect(kept()).toContain(apiUrl);
    await expect(kept()).not.toContain('new-token');
    await userEvent.click(save);
    await waitFor(() =>
      expect(api.patch).toHaveBeenLastCalledWith('/git/accounts/ga_1', {
        apiUrl,
        secret: 'new-token',
      })
    );
    await waitFor(() => expect(token).toHaveValue(''));
    await expect(canvas.queryByRole('alert')).toBeNull();

    await userEvent.clear(address);
    await userEvent.type(token, 'old-token');
    await userEvent.click(save);
    await waitFor(() =>
      expect(api.patch).toHaveBeenLastCalledWith('/git/accounts/ga_1', {
        apiUrl: null,
        secret: 'old-token',
      })
    );
  },
};

/**
 * A token typed for one address never goes to another: the account moved while
 * this page was left, so the token is entered again.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const GitMovedElsewhere = {
  args: { section: 'git', id: 'ga_1' },
  beforeEach: () => {
    server.accounts = [TOKEN_ACCOUNT];
  },
  play: async ({ canvas }) => {
    const token = await canvas.findByLabelText('Token');
    await userEvent.type(token, 'typed-before');
    navigate('/queue', { replace: true });
    await waitFor(() => expect(token).not.toBeInTheDocument());
    const apiUrl = 'https://new.example.org/v1';
    server.accounts = [{ ...TOKEN_ACCOUNT, apiUrl }];
    navigate('/integrations/git/ga_1', { replace: true });

    const address = await canvas.findByLabelText('API URL');
    await expect(address).toHaveValue(apiUrl);
    const again = canvas.getByLabelText('Token');
    await waitFor(() => expect(again).toHaveValue(''));
    await expect(toasts.value.at(-1)?.text).toBe(MOVED);
    await expect(asksToStay()).toBe(false);

    await userEvent.type(again, 'typed-after');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledExactlyOnceWith('/git/accounts/ga_1', {
        secret: 'typed-after',
      })
    );
  },
};

/**
 * A GitHub App has a private key, which spans lines.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const GitAppKey = {
  args: { section: 'git', id: 'ga_1' },
  beforeEach: () => {
    server.accounts = [
      {
        ...TOKEN_ACCOUNT,
        host: 'github.com',
        hostType: 'github',
        method: 'github-app',
      },
    ];
  },
  play: async ({ canvas }) => {
    const key = await canvas.findByLabelText('Private key');
    await expect(key.tagName).toBe('TEXTAREA');
    await expect(canvas.getByLabelText('API URL')).toBeVisible();
    await expect(canvas.queryByLabelText('Token')).toBeNull();
    await userEvent.type(key, 'new-key');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledExactlyOnceWith('/git/accounts/ga_1', {
        secret: 'new-key',
      })
    );
  },
};

/**
 * A host of no known kind has no API, only a token to push with.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const GitGenericHost = {
  args: { section: 'git', id: 'ga_1' },
  beforeEach: () => {
    server.accounts = [{ ...TOKEN_ACCOUNT, hostType: 'generic' }];
  },
  play: async ({ canvas }) => {
    const token = await canvas.findByLabelText('Token');
    await expect(token).toBeVisible();
    await expect(canvas.queryByLabelText('API URL')).toBeNull();
  },
};

/**
 * An SSH key stays with its account.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const GitSshKey = {
  args: { section: 'git', id: 'ga_1' },
  beforeEach: () => {
    server.accounts = [{ ...TOKEN_ACCOUNT, method: 'ssh' }];
  },
  play: async ({ canvas }) => {
    const label = await canvas.findByLabelText(/^Label/);
    await expect(label).toHaveValue('forge');
    await expect(
      canvas.getByLabelText('Default account for this host')
    ).not.toBeChecked();
    for (const name of ['API URL', 'Token', 'Private key']) {
      await expect(canvas.queryByLabelText(name)).toBeNull();
    }
  },
};

/**
 * Terms that changed since are reviewed here too, before another sign-in.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const GitTermsReview = {
  args: { section: 'git', id: 'ga_1' },
  beforeEach: () => {
    server.integrations = INTEGRATIONS.map(item => ({
      ...item,
      acceptance: /** @type {any} */ (null),
    }));
  },
  play: async ({ canvas }) => {
    const review = await canvas.findByRole('button', { name: 'Review terms' });
    await expect(review).toBeVisible();
    await expect(canvas.getByText('Needs terms review')).toBeVisible();
    await expect(canvas.queryByRole('button', { name: /Sign in/ })).toBeNull();
  },
};

/**
 * Inspecting its grants makes a token account one with managed permissions:
 * what was typed is gone with its field, not sent with a label, and does not
 * count as unsaved.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const GitBecomesManaged = {
  args: { section: 'git', id: 'ga_1' },
  beforeEach: () => {
    server.accounts = [TOKEN_ACCOUNT];
  },
  play: async ({ canvas }) => {
    const address = await canvas.findByLabelText('API URL');
    await userEvent.type(address, 'https://api.example.org/v1');
    await userEvent.type(canvas.getByLabelText('Token'), 'new-token');
    await expect(asksToStay()).toBe(true);
    server.accounts = [{ ...TOKEN_ACCOUNT, connection: MANAGED.connection }];
    await pick(canvas, 'forge', 'Inspect grants');
    await canvas.findByRole('button', { name: 'Edit permissions' });
    await expect(canvas.queryByLabelText('API URL')).toBeNull();
    await expect(asksToStay()).toBe(false);
    await expect(toasts.value).toHaveLength(0);
    await userEvent.type(canvas.getByLabelText(/^Label/), ' 2');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await canvas.findByRole('heading', { name: 'forge 2' });
    await expect(api.patch).toHaveBeenCalledExactlyOnceWith(
      '/git/accounts/ga_1',
      { label: 'forge 2' }
    );
  },
};

/**
 * Nobody can save what was typed for an account removed in another tab.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const GitRemovedElsewhere = {
  args: { section: 'git', id: 'ga_1' },
  play: async ({ canvas }) => {
    const label = await canvas.findByLabelText(/^Label/);
    await userEvent.type(label, ' 2');
    await expect(asksToStay()).toBe(true);
    server.accounts = [];
    server.integrations = [];
    emit('git.updated');
    await canvas.findByText('This integration no longer exists');
    await waitFor(() => expect(asksToStay()).toBe(false));
    await expect(sessionStorage).toHaveLength(0);
  },
};

/** @type {StoryObj<typeof IntegrationPage>} */
export const FileRemote = {
  args: { section: 'files', id: 'fr_1' },
  play: async ({ canvas }) => {
    const pin = await canvas.findByRole('button', {
      name: 'Pin the host key of web',
    });
    await expect(pin).toBeVisible();
    await expect(canvas.queryByRole('link', { name: /Set up/ })).toBeNull();
    await pick(canvas, 'web', 'Disconnect');
    await agree(canvas, 'Disconnect');
    await waitFor(() =>
      expect(location.value.path).toBe('/integrations/files')
    );
  },
};

/**
 * A new server gets no stored key: the page asks for it again, then to pin the
 * server's host key. The current port written out is no new server.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const FileRemoteMoves = {
  args: { section: 'files', id: 'fr_1' },
  beforeEach: () => {
    server.integrations = INTEGRATIONS.map(item => ({
      ...item,
      status: 'ok',
      detail: 'deploy@files.example.com',
    }));
    server.remotes = [{ ...REMOTE, hostKey: { fingerprint: 'SHA256:abc' } }];
  },
  play: async ({ canvas }) => {
    const host = await canvas.findByLabelText(/^Host/);
    const save = canvas.getByRole('button', { name: 'Save' });
    await userEvent.type(canvas.getByLabelText('Port'), '22');
    await userEvent.click(save);
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledExactlyOnceWith(
        '/sources/remotes/fr_1',
        { port: 22 }
      )
    );
    await expect(canvas.queryByRole('alert')).toBeNull();

    await userEvent.clear(host);
    await userEvent.type(host, 'new.example.com');
    await userEvent.click(save);
    await canvas.findByText(/enter its private key or password again/);
    await expect(host).toHaveValue('new.example.com');
    await expect(canvas.getByText('Connected')).toBeVisible();

    const key = canvas.getByLabelText('Private key');
    await expect(key).toHaveAttribute('placeholder', STORED);
    await userEvent.type(key, 'new-key');
    const password = canvas.getByLabelText('Password');
    await userEvent.type(password, 'new-password');
    await expect(kept()).toContain('new.example.com');
    await expect(kept()).not.toMatch(/new-key|new-password/);
    await userEvent.clear(key);
    // Its own event can come before the answer, and is no change elsewhere.
    mocked(api.patch).mockImplementationOnce(async (path, body) => {
      const saved = await change(path, body);
      emit('source.updated');
      await canvas.findByText('Needs setup');
      await new Promise(resolve => {
        setTimeout(resolve, 100);
      });
      await expect(canvas.queryByText(/changed elsewhere/)).toBeNull();

      return saved;
    });
    await userEvent.click(save);
    await canvas.findByText('Needs setup');
    await expect(api.patch).toHaveBeenLastCalledWith('/sources/remotes/fr_1', {
      host: 'new.example.com',
      password: 'new-password',
    });
    await waitFor(() => expect(password).toHaveValue(''));
    await expect(toasts.value.map(({ text }) => text)).toEqual([
      'web saved.',
      'web saved. Pin its host key before using it.',
    ]);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Pin the host key of web' })
    );
    await canvas.findByRole('dialog', { name: 'Pin the host key of web' });
  },
};

/**
 * A password typed for one server never goes to another, which Samba has no
 * host key to stop.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const SambaMovedElsewhere = {
  args: { section: 'files', id: 'fr_2' },
  play: async ({ canvas }) => {
    const password = await canvas.findByLabelText('Password');
    await userEvent.type(canvas.getByLabelText('Domain'), '2');
    await userEvent.type(password, 'typed-before');
    server.remotes = [{ ...SHARE, host: 'new.example.com' }];
    emit('source.updated');
    await waitFor(() =>
      expect(canvas.getByLabelText(/^Host/)).toHaveValue('new.example.com')
    );
    await expect(password).toHaveValue('');
    await expect(toasts.value.at(-1)?.text).toBe(MOVED);
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledExactlyOnceWith(
        '/sources/remotes/fr_2',
        { domain: 'WORKGROUP2' }
      )
    );
  },
};

/**
 * Samba has no host key to pin and takes no key, but a share and a domain.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const SambaRemote = {
  args: { section: 'files', id: 'fr_2' },
  play: async ({ canvas }) => {
    await canvas.findByRole('heading', { name: 'nas' });
    await expect(canvas.queryByRole('button', { name: /Pin/ })).toBeNull();
    await expect(canvas.queryByLabelText('Private key')).toBeNull();
    await expect(canvas.getByLabelText('Password')).toHaveAttribute(
      'placeholder',
      STORED
    );
    const share = canvas.getByLabelText(/^Share/);
    await userEvent.clear(share);
    await userEvent.type(share, 'papers');
    await userEvent.clear(canvas.getByLabelText('Domain'));
    await userEvent.selectOptions(canvas.getByLabelText('Protection'), 'sign');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledExactlyOnceWith(
        '/sources/remotes/fr_2',
        { share: 'papers', domain: null, protection: 'sign' }
      )
    );
  },
};

/**
 * The form follows what is stored, so a change made elsewhere is not put back
 * by saving another field. What was typed stays, also the secret.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const RunnerPool = {
  args: { section: 'runners', id: 'rn_1' },
  play: async ({ canvas }) => {
    await openTab(canvas, 'Settings');
    const slots = await canvas.findByLabelText(/^Slots(?! kept)/);
    await expect(slots).toHaveValue(2);
    await expect(
      canvas.queryByRole('button', { name: 'Configure' })
    ).toBeNull();

    const secret = canvas.getByLabelText('Secret');
    const label = canvas.getByLabelText('Label');
    await userEvent.type(secret, 'new-secret');
    await userEvent.type(label, 'desk');
    server.pools = [{ ...POOL, instances: 4 }];
    emit('runner.updated');
    await waitFor(() => expect(slots).toHaveValue(4));
    await expect(secret).toHaveValue('new-secret');

    const saving = /** @type {PromiseWithResolvers<void>} */ (
      Promise.withResolvers()
    );
    mocked(api.patch).mockImplementationOnce(async (path, body) => {
      await saving.promise;

      return change(path, body);
    });
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await userEvent.type(label, 'top');
    saving.resolve();
    await waitFor(() => expect(secret).toHaveValue(''));
    await expect(api.put).toHaveBeenCalledExactlyOnceWith(
      '/runners/phones/secret',
      { secret: 'new-secret' }
    );
    await expect(api.patch).toHaveBeenCalledWith(
      '/runners/phones',
      expect.objectContaining({ instances: 4, label: 'desk' })
    );
    await waitFor(() => expect(server.pools[0].label).toBe('desk'));
    await expect(label).toHaveValue('desktop');

    server.pools = [{ ...POOL, instances: 3 }];
    emit('runner.updated');
    await waitFor(() => expect(slots).toHaveValue(3));
    await openTab(canvas, 'Overview');
    await pick(canvas, 'phones', 'Remove');
    await agree(canvas, 'Remove pool', 'phones');
    await waitFor(() =>
      expect(location.value.path).toBe('/integrations/runners')
    );
  },
};

/** @type {StoryObj<typeof IntegrationPage>} */
export const AnotherPool = {
  args: { section: 'runners', id: 'rn_1' },
  play: async ({ canvas }) => {
    await openTab(canvas, 'Settings');
    const label = await canvas.findByLabelText('Label');
    await userEvent.type(label, 'desk');
    navigate('/integrations/runners/rn_3?tab=settings', { replace: true });
    await canvas.findByRole('heading', { name: 'pads (Claude Code)' });
    await expect(canvas.getByLabelText('Label')).toHaveValue('');
  },
};

/**
 * What Installed says about a GitHub pool is on its page: a failed test, and
 * the command that installs its slots.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const GithubPool = {
  args: { section: 'runners', id: 'rn_2' },
  beforeEach: () => {
    server.integrations = INTEGRATIONS.map(item =>
      item.id === 'ci:rn_2'
        ? {
            ...item,
            status: 'failing',
            detail:
              'repo:acme/api · 2 runner(s) on laptop · running · GitHub refused the token (401)',
          }
        : item
    );
  },
  play: async ({ canvas }) => {
    const failure = await canvas.findByText(/GitHub refused the token/);
    await expect(failure).toBeVisible();
    await expect(canvas.queryByText(/vespiary install runners/)).toBeNull();

    server.integrations = INTEGRATIONS;
    await userEvent.click(
      canvas.getByRole('button', { name: `Test ${CI.name}` })
    );
    await expect(api.post).toHaveBeenCalledWith('/integrations/ci%3Arn_2/test');
    await waitFor(() =>
      expect(canvas.queryByText(/GitHub refused the token/)).toBeNull()
    );
  },
};

/**
 * A refused credential shows before its slots are installed, or the owner
 * would only learn of it afterwards.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const PoolNotInstalled = {
  args: { section: 'runners', id: 'rn_2' },
  beforeEach: () => {
    server.pools = [{ ...CI, status: { state: 'not-installed', busy: 0 } }];
    server.integrations = INTEGRATIONS.map(item =>
      item.id === 'ci:rn_2'
        ? {
            ...item,
            status: 'failing',
            detail:
              'repo:acme/api · 2 runner(s) on laptop · not-installed · GitHub refused the token (401)',
          }
        : item
    );
  },
  play: async ({ canvas }) => {
    const command = await canvas.findByText(
      'sudo vespiary install runners --kind github'
    );
    await expect(command).toBeVisible();
    await expect(canvas.getByText(/GitHub refused the token/)).toBeVisible();

    server.integrations = INTEGRATIONS;
    emit('runner.updated');
    await waitFor(() =>
      expect(canvas.queryByText(/GitHub refused the token/)).toBeNull()
    );
    await expect(command).toBeVisible();
  },
};

/**
 * A kind this Vespiary does not know can only be removed.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const UnknownPool = {
  args: { section: 'runners', id: 'rn_4' },
  beforeEach: () => {
    server.pools = [{ ...POOL, id: 'rn_4', kind: 'quantum', name: 'lab' }];
  },
  play: async ({ canvas }) => {
    const remove = await entry(canvas, 'lab', 'Remove');
    await expect(remove).toBeVisible();
    await expect(canvas.queryByRole('button', { name: 'Save' })).toBeNull();
  },
};

/**
 * Two bots of one kind: saving one sends nothing about the other, and only
 * what changed.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const ChatChannel = {
  args: { section: 'chat', id: 'news' },
  play: async ({ canvas }) => {
    const label = await canvas.findByRole('textbox', { name: 'Label' });
    await expect(label).toHaveValue('News');
    await expect(canvas.queryByText('Set up Telegram')).toBeNull();
    await expect(canvas.queryByRole('button', { name: 'Edit' })).toBeNull();
    const save = canvas.getByRole('button', { name: 'Save channel' });
    await expect(save).toBeDisabled();
    await userEvent.type(label, ' room');
    await userEvent.click(save);
    await canvas.findByRole('heading', { name: 'News room' });
    await expect(api.patch).toHaveBeenCalledExactlyOnceWith(
      '/messaging/channels/news',
      { label: 'News room' }
    );
    await expect(server.channels[0]).toBe(OPS);
  },
};

/**
 * Only the card turns the channel on and off. Saving the form right after does
 * not undo it, even before the page has loaded the new state.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const DisableWhileEditing = {
  args: { section: 'chat', id: 'ops' },
  play: async ({ canvas }) => {
    const commands = await canvas.findByLabelText(/^Accept commands/);
    await expect(canvas.queryByLabelText('Enabled')).toBeNull();
    await userEvent.click(commands);
    const loading = /** @type {PromiseWithResolvers<void>} */ (
      Promise.withResolvers()
    );
    mocked(api.get).mockImplementation(async path => {
      await loading.promise;

      return read(path);
    });
    await pick(canvas, 'Ops', 'Disable');
    await waitFor(() => expect(server.channels[0]?.enabled).toBe(false));
    await userEvent.click(canvas.getByRole('button', { name: 'Save channel' }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenLastCalledWith('/messaging/channels/ops', {
        commands: false,
      })
    );
    loading.resolve();
    await canvas.findByRole('button', { name: 'Enable Ops' });
    await expect(commands).not.toBeChecked();
    await expect(canvas.queryByText(/changed elsewhere/)).toBeNull();
    await expect(server.channels[0]?.enabled).toBe(false);
  },
};

/**
 * The form of 0.3.0 had a switch Enabled. An edit of it that the tab still
 * holds is dropped, as nobody could see it here.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const EnabledFromBefore = {
  args: { section: 'chat', id: 'ops' },
  beforeEach: () => {
    const form = ['integration-page', 'messaging-channel', 'ops'];
    const fields = { enabled: { value: false, base: true } };
    sessionStorage.setItem(
      `vespiary.draft.v1:${JSON.stringify(form)}`,
      JSON.stringify({ fields, pending: {} })
    );
  },
  play: async ({ canvas }) => {
    const label = await canvas.findByRole('textbox', { name: 'Label' });
    await expect(asksToStay()).toBe(false);
    await expect(sessionStorage).toHaveLength(0);
    await userEvent.type(label, ' room');
    await userEvent.click(canvas.getByRole('button', { name: 'Save channel' }));
    await canvas.findByRole('heading', { name: 'Ops room' });
    await expect(api.patch).toHaveBeenCalledExactlyOnceWith(
      '/messaging/channels/ops',
      { label: 'Ops room' }
    );
  },
};

/**
 * Terms that need a review are said here too, as on Installed.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const ChatTermsReview = {
  args: { section: 'chat', id: 'ops' },
  beforeEach: () => {
    server.integrations = INTEGRATIONS.map(item => ({
      ...item,
      acceptance: /** @type {any} */ (null),
    }));
  },
  play: async ({ canvas }) => {
    const review = await canvas.findByRole('button', { name: 'Review terms' });
    await expect(review).toBeVisible();
    server.integrations = INTEGRATIONS;
    emit('integration.terms');
    await canvas.findByText(/^Terms accepted by/);
    await expect(review).not.toBeInTheDocument();
  },
};

/** @type {StoryObj<typeof IntegrationPage>} */
export const IssueLinkBase = {
  args: { section: 'chat', id: 'ops' },
  play: async ({ canvas }) => {
    const base = await canvas.findByRole('textbox', {
      name: 'Issue link base',
    });
    const save = canvas.getByRole('button', { name: 'Save channel' });
    await expect(base).toHaveValue('https://github.com/acme/ops/issues/');

    await userEvent.clear(base);
    await userEvent.type(base, 'github.com/acme');
    await userEvent.click(save);
    await canvas.findByText('The issue link base must start with https://.');
    await expect(api.patch).not.toHaveBeenCalled();

    await userEvent.clear(base);
    await userEvent.click(save);
    await waitFor(() =>
      expect(api.patch).toHaveBeenLastCalledWith('/messaging/channels/ops', {
        options: { issueBase: null },
      })
    );
    await waitFor(() => expect(base).toBeEnabled());
    await userEvent.type(base, 'https://example.com/issues/');
    await userEvent.click(save);
    await waitFor(() =>
      expect(api.patch).toHaveBeenLastCalledWith('/messaging/channels/ops', {
        options: { issueBase: 'https://example.com/issues/' },
      })
    );
  },
};

/**
 * What was typed goes with the channel: another one may get the same id.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const RemovedHere = {
  args: { section: 'chat', id: 'ops' },
  play: async ({ canvas }) => {
    const token = await canvas.findByLabelText('Bot token');
    await userEvent.type(token, 'old-token');
    await userEvent.type(canvas.getByLabelText('Label'), ' room');
    await pick(canvas, 'Ops', 'Remove');
    await agree(canvas, 'Remove channel');
    await waitFor(() => expect(location.value.path).toBe('/integrations/chat'));
    await expect(api.del).toHaveBeenCalledExactlyOnceWith(
      '/messaging/channels/ops'
    );

    navigate('/integrations/chat/ops', { replace: true });
    const again = await canvas.findByLabelText('Bot token');
    await expect(again).toHaveValue('');
    await expect(canvas.getByLabelText('Label')).toHaveValue('Ops');
    await expect(sessionStorage).toHaveLength(0);
  },
};

/**
 * A slow removal does not pull its owner out of the page opened since.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const LeftBeforeRemoved = {
  args: { section: 'chat', id: 'ops' },
  play: async ({ canvas }) => {
    const removal = /** @type {PromiseWithResolvers<any>} */ (
      Promise.withResolvers()
    );
    mocked(api.del).mockReturnValueOnce(removal.promise);
    await pick(canvas, 'Ops', 'Remove');
    await agree(canvas, 'Remove channel');
    navigate('/queue', { replace: true });
    removal.resolve(null);
    await new Promise(resolve => {
      setTimeout(resolve, 50);
    });
    await expect(location.value.path).toBe('/queue');
  },
};

/**
 * The dashboard's own chat is built in and has no page.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const WebChat = {
  args: { section: 'chat', id: 'web' },
  beforeEach: () => {
    server.channels = [bot('web', { platform: 'web', label: 'Vespiary' })];
  },
  play: async ({ canvas }) => {
    const gone = await canvas.findByText('This integration no longer exists');
    await expect(gone).toBeVisible();
  },
};

/** @type {StoryObj<typeof IntegrationPage>} */
export const RemovedElsewhere = {
  args: { section: 'chat', id: 'ops' },
  play: async ({ canvas }) => {
    await canvas.findByRole('heading', { name: 'Ops' });
    server.channels = [NEWS];
    emit('settings.changed');
    const gone = await canvas.findByText('This integration no longer exists');
    await expect(gone).toBeVisible();
    await expect(canvas.queryByRole('heading', { name: 'News' })).toBeNull();
    await expect(
      canvas.getByRole('link', { name: '← Back to Chat' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof IntegrationPage>} */
export const Unknown = {
  args: { section: 'agents', id: 'night shift' },
  play: async ({ canvas }) => {
    const gone = await canvas.findByText('This integration no longer exists');
    await expect(gone).toBeVisible();
  },
};

/**
 * One message for the page, and one retry for all it needs.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const NotLoaded = {
  args: { section: 'git', id: 'ga_1' },
  beforeEach: () => {
    mocked(api.get).mockRejectedValue(new Error('offline'));
  },
  play: async ({ canvas }) => {
    const alert = await canvas.findByRole('alert');
    await expect(alert).toHaveTextContent('offline');
    await expect(
      canvas.queryByText('This integration no longer exists')
    ).toBeNull();
    mocked(api.get).mockImplementation(read);
    await userEvent.click(canvas.getByRole('button', { name: 'Try again' }));
    await canvas.findByRole('heading', { name: 'forge' });
    await expect(canvas.queryByRole('alert')).toBeNull();
  },
};

/**
 * A section, with something typed into the settings of one of its entries.
 *
 * @param {Markup} panel - The section
 * @param {string} id - The entry
 * @returns {{ render: () => any; beforeEach: () => void; }} The story's render and setup steps.
 */
const section = (panel, id) => ({
  render: () =>
    html`<${DraftProvider} scope="integration-page"
      >${panel}<${ConfirmHost}
    /><//>`,
  beforeEach: () => {
    sessionStorage.setItem(
      `vespiary.draft.v1:${JSON.stringify(['integration-page', 'integration-settings', id])}`,
      JSON.stringify({
        fields: { label: { value: 'typed', base: 'before' } },
        pending: {},
      })
    );
  },
});

/**
 * The name of an account or file remote opens its page, and an account's weight
 * still changes in the table. Removing it here drops what was typed there.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const FromAgents = {
  args: { section: 'agents', id: 'ac_2' },
  ...section(html`<${AccountsPanel} />`, 'ac_2'),
  play: async ({ canvas }) => {
    const link = await canvas.findByRole('link', { name: 'day shift' });
    await expect(link).toHaveAttribute('href', '#/integrations/agents/ac_2');
    await expect(canvas.getByText('75% of runs')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Weight of day shift: 3' })
    );
    const opened = await canvas.findByRole('dialog', {
      name: 'Account settings for day shift',
    });
    const weight = within(opened).getByLabelText(/^Weight/);
    await expect(weight).toHaveAccessibleDescription(
      /by the usage each account has left/
    );
    await userEvent.clear(weight);
    await userEvent.type(weight, '5');
    await userEvent.click(within(opened).getByRole('button', { name: 'Save' }));
    await canvas.findByRole('button', { name: 'Weight of day shift: 5' });
    await expect(api.patch).toHaveBeenCalledExactlyOnceWith('/accounts/ac_2', {
      weight: 5,
    });

    await userEvent.click(
      canvas.getByRole('button', { name: 'Remove day shift' })
    );
    await agree(canvas, 'Remove account');
    await waitFor(() => expect(sessionStorage).toHaveLength(0));
  },
};

/** @type {StoryObj<typeof IntegrationPage>} */
export const FromGit = {
  args: { section: 'git', id: 'ga_1' },
  ...section(
    html`<${GitAccountsPanel}
      data=${{ accounts: [GIT_ACCOUNT] }}
      loading=${false}
      reload=${async () => {}}
    />`,
    'ga_1'
  ),
  play: async ({ canvas }) => {
    const link = await canvas.findByRole('link', { name: 'forge' });
    await expect(link).toHaveAttribute('href', '#/integrations/git/ga_1');
    await pick(canvas, 'forge', 'Remove');
    await agree(canvas, 'Remove');
    await waitFor(() => expect(sessionStorage).toHaveLength(0));
  },
};

/** @type {StoryObj<typeof IntegrationPage>} */
export const FromFiles = {
  args: { section: 'files', id: 'fr_1' },
  ...section(html`<${RemotesPanel} />`, 'fr_1'),
  play: async ({ canvas }) => {
    const link = await canvas.findByRole('link', { name: 'web' });
    await expect(link).toHaveAttribute('href', '#/integrations/files/fr_1');
    await userEvent.click(canvas.getByRole('button', { name: 'Remove web' }));
    await agree(canvas, 'Remove remote', 'web');
    await waitFor(() => expect(sessionStorage).toHaveLength(0));
  },
};

/**
 * The Projects page shows the remotes to everybody, but only an owner opens
 * their pages.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const FilesForMember = {
  args: { section: 'files', id: 'fr_1' },
  parameters: { rights: { admin: false, actions: [], projects: null } },
  render: () => html`<${RemotesPanel} />`,
  play: async ({ canvas }) => {
    const name = await canvas.findByText('web');
    await expect(name).toBeVisible();
    await expect(canvas.queryByRole('link', { name: 'web' })).toBeNull();
  },
};

/**
 * Edit in Chat and Configure in Runners open the page.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const FromChat = {
  args: { section: 'chat', id: 'ops' },
  render: () => html`<${ChannelsPanel} />`,
  play: async ({ canvas }) => {
    navigate('/integrations/chat', { replace: true });
    await pick(canvas, 'Ops', 'Edit');
    await waitFor(() =>
      expect(location.value.path).toBe('/integrations/chat/ops')
    );
  },
};

/** @type {StoryObj<typeof IntegrationPage>} */
export const FromRunners = {
  args: { section: 'runners', id: 'rn_1' },
  render: () => html`<${RunnersPanel} />`,
  play: async ({ canvas }) => {
    navigate('/integrations/runners', { replace: true });
    await pick(canvas, 'phones', 'Configure');
    await waitFor(() =>
      expect(location.value.path).toBe('/integrations/runners/rn_1')
    );
    await expect(location.value.query.get('tab')).toBe('settings');
  },
};

/**
 * The runner checks of the node come before everything else in the section.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const RunnerChecksFirst = {
  args: { section: 'runners', id: 'rn_1' },
  render: () => html`<${RunnersPanel} />`,
  play: async ({ canvas }) => {
    const checks = await canvas.findByRole('region', {
      name: 'Runner checks on this node',
    });
    const add = canvas.getByRole('button', { name: 'Add pool' });
    await expect(checks.compareDocumentPosition(add)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
  },
};

/**
 * Who operates and is no owner opens a pool's page from the list, runs it
 * there, and has neither its test nor its settings. The server leaves runner
 * pools out of their integrations.
 *
 * @type {StoryObj<typeof IntegrationPage>}
 */
export const PoolForOperator = {
  args: { section: 'runners', id: 'rn_2' },
  parameters: {
    rights: { admin: false, actions: ['operate'], projects: null },
  },
  beforeEach: () => {
    server.integrations = INTEGRATIONS.filter(item => item.group !== 'ci');
    navigate('/integrations/runners', { replace: true });
  },
  render: () => {
    const { path } = location.value;

    return path === '/integrations/runners'
      ? html`<${RunnersPanel} />`
      : html`<${DraftProvider} scope="integration-page"
          ><${AtAddress} /><${ConfirmHost}
        /><//>`;
  },
  play: async ({ canvas }) => {
    const link = await canvas.findByRole('link', { name: CI.name });
    await expect(link).toHaveAttribute('href', '#/integrations/runners/rn_2');
    navigate('/integrations/runners/rn_2', { replace: true });
    await canvas.findByRole('tab', { name: 'Logs' });
    await expect(canvas.queryByRole('tab', { name: 'Settings' })).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: `Test ${CI.name}` })
    ).toBeNull();
    await userEvent.click(
      canvas.getByRole('button', { name: `Drain ${CI.name}` })
    );
    await expect(api.post).toHaveBeenCalledWith(`/runners/${CI.name}/drain`, {
      force: false,
    });
  },
};
