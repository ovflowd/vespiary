import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { authState } from '../../lib/session.mjs';
import { ProfilePage } from '../../pages/profile.mjs';
import { TokensPanel } from '../../pages/system/tokens-panel.mjs';
import { ConfirmHost } from '../dialog.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = Date.now();
const frank = { id: 'pe_01ma4x5v3pxxekvtdmf97q', name: 'Frank Pereira' };
const lea = { id: 'pe_01ma4x5v3pxxekvtdmf97r', name: 'Lea' };

/**
 * A listed token.
 *
 * @param {string} label - What it is for
 * @param {Record<string, unknown>} fields - What is special about it
 * @returns {Record<string, unknown>} The token
 */
const token = (label, fields) => ({
  id: `t_${label}`,
  label,
  role: null,
  scope: null,
  permissions: null,
  createdAt: now - 20 * DAY,
  lastUsedAt: now - 2 * HOUR,
  expiresAt: null,
  revoked: false,
  ...fields,
});

const OWN = [
  token('home-assistant', {
    person: frank,
    permissions: ['approve'],
    expiresAt: now + 70 * DAY,
  }),
  token('n8n', {
    person: frank,
    permissions: ['request', 'queue'],
    expiresAt: now + 5 * DAY,
  }),
  token('laptop', { person: frank, permissions: ['owner'] }),
  token('grafana', { person: frank, permissions: [], lastUsedAt: null }),
];

const ALL = [
  ...OWN,
  token('phone', {
    person: lea,
    permissions: ['approve'],
    expiresAt: now + 88 * DAY,
  }),
  token('deploys', { person: frank, role: 'admin' }),
  token('backup script', { role: 'observer', createdBy: 'cli' }),
  token('runner arm/1', { role: 'runner', scope: 'runner:rn_1/1' }),
  token('gpu-box', { role: 'node' }),
  // Made by hand, as the dashboard could before.
  token('old ci', { role: 'agent' }),
  token('retired', { role: 'observer', revoked: true }),
  // Its person is no longer on People.
  token('old laptop', { permissions: ['owner'], revoked: true }),
];

/**
 * Signs somebody in for a story, and answers with some tokens.
 *
 * @param {{ actions: string[], admin?: boolean, tokens?: unknown[] }} options -
 * What they may do, and the tokens they are shown
 * @returns {() => void} Puts everything back
 */
const signedIn = ({ actions, admin = false, tokens = [] }) => {
  const before = authState.value;
  authState.value = /** @type {any} */ ({
    ...before,
    user: {
      actor: 'passkey:laptop',
      person: frank,
      rights: {
        admin,
        actions,
        projects: null,
        groups: [{ permissions: actions, projects: null }],
      },
    },
  });
  const get = spyOn(api, 'get').mockResolvedValue({ tokens, people: [] });
  const post = spyOn(api, 'post').mockResolvedValue({
    id: 't_new',
    token: 'vsp_t_01ma4x5v3pxxekvtdmf97q_K3dXl0pYc7QmVbNz5sTfRg2hJw8uEo1a',
  });

  return () => {
    get.mockRestore();
    post.mockRestore();
    authState.value = before;
  };
};

const OWNER = { admin: true, actions: ['ask', 'request', 'approve', 'queue'] };

/** @type {Meta<typeof TokensPanel>} */
export default {
  title: 'Security/Tokens',
  component: TokensPanel,
};

/** @type {StoryObj<typeof TokensPanel>} */
export const Everybodys = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => signedIn({ ...OWNER, tokens: ALL }),
  play: async ({ canvasElement: root }) => {
    await waitFor(() => expect(root).toHaveTextContent('home-assistant'));
    const allows = [...root.querySelectorAll('[data-label="Allows"]')];
    await expect(allows.map(cell => cell.textContent)).toEqual([
      'Decide approvals',
      'Ask for work, run the queue',
      'Everything an owner can do',
      'Only reads',
      'Decide approvals',
      'Old token, admin',
      'Old token, observer',
      'Runner',
      'Node',
      'Old token, agent',
      'Old token, observer',
      'Everything an owner can do',
    ]);
    const whose = [...root.querySelectorAll('[data-label="Whose"]')];
    await expect(
      whose.slice(-6, -1).map(cell => cell.textContent?.includes('Nobody'))
    ).toEqual([true, false, false, true, true]);
    await expect(whose.at(-1)).toHaveTextContent('Removed person');
    const nobody = within(root).getAllByText('Nobody', { selector: '.badge' });
    // Not the revoked one, which needs nothing any more.
    await expect(nobody).toHaveLength(2);
    await expect(nobody[0]).toHaveTextContent(
      /no longer works\. Make a new one .* revoke this one/
    );
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const InProfile = {
  // With the margins of the page.
  render: () => html`<main class="main"><${ProfilePage} tokens /></main>`,
  beforeEach: () =>
    signedIn({
      ...OWNER,
      // Owners are told of all of them; the profile shows one's own.
      tokens: ALL,
    }),
  play: async ({ canvasElement: root }) => {
    await waitFor(() => expect(root).toHaveTextContent('home-assistant'));
    const names = [...root.querySelectorAll('.token-name')];
    await expect(names.map(name => name.textContent)).toEqual([
      'home-assistant',
      'n8n',
      'laptop',
      'grafana',
      'deploys',
    ]);
    await expect(root.querySelector('[data-label="Whose"]')).toBeNull();

    // The last tab of the row, which a phone has no room for.
    const tab = within(root).getByRole('tab', { selected: true });
    const row = within(root).getByRole('tablist');
    // A browser scrolls to a whole pixel, so up to half of one stays cut off
    // when the font gives the tabs a fractional width.
    const right = Math.round(tab.getBoundingClientRect().right);
    await expect(right).toBeLessThanOrEqual(
      Math.ceil(row.getBoundingClientRect().right)
    );
  },
};

/**
 * One address a token was used from.
 *
 * @param {string} address - The address
 * @param {string} client - What the caller calls itself
 * @param {Record<string, unknown>} [fields] - What else is special about it
 * @returns {Record<string, unknown>} The source
 */
const source = (address, client, fields) => ({
  address,
  client,
  firstSeen: now - 10 * DAY,
  lastSeen: now - 2 * HOUR,
  count: 12,
  ...fields,
});

const USED = [
  token('home-assistant', {
    person: frank,
    permissions: ['approve'],
    used: {
      sources: [source('192.0.2.10', 'HomeAssistant/2026.12')],
      activity: { wouldHold: 0 },
    },
  }),
  token('laptop', {
    person: frank,
    permissions: ['owner'],
    used: {
      sources: [
        source('2001:db8:85a3:8d3:1319:8a2e:370:7348', 'node'),
        source('10.0.0.1', 'curl/8.12', { relayed: true }),
        source('203.0.113.9', '<img src=x onerror=alert(1)>'),
      ],
      activity: { wouldHold: 3 },
    },
  }),
  token('grafana', { person: frank, permissions: [], lastUsedAt: null }),
];

/** @type {StoryObj<typeof TokensPanel>} */
export const UsedFrom = {
  render: () => html`<main class="main"><${TokensPanel} /></main>`,
  beforeEach: () => signedIn({ ...OWNER, tokens: USED }),
  play: async ({ canvasElement: root }) => {
    await waitFor(() => expect(root).toHaveTextContent('192.0.2.10'));
    await expect(root).toHaveTextContent('3 would be held');
    // A thief's own request may carry the headers: nothing says it is a proxy.
    await expect(root).toHaveTextContent(
      'A request carried forwarding headers from an address that is not trusted: 10.0.0.1.'
    );
    await expect(root).toHaveTextContent(
      'only if it is your own reverse proxy'
    );
    await userEvent.click(within(root).getByText('2 more'));
    // A client writes its own name: it is shown as text.
    await expect(root).toHaveTextContent('<img src=x onerror=alert(1)>');
    await expect(root.querySelector('img[src="x"]')).toBeNull();
  },
};

/**
 * One thing the guard refused.
 *
 * @param {string} address - The address
 * @param {string} client - What the caller calls itself
 * @param {string} tried - What was tried
 * @returns {Record<string, unknown>} The hold
 */
const held = (address, client, tried) => ({
  address,
  client,
  line: 'commands',
  rules: ['new-address'],
  tried,
  at: now - HOUR,
});

const HELD = [
  token('deploys', {
    person: frank,
    permissions: ['owner'],
    used: {
      sources: [source('203.0.113.9', 'curl/8.12')],
      held: [
        held(
          '203.0.113.9',
          '<img src=x onerror=alert(1)>',
          'Change the command that starts Claude'
        ),
      ],
      activity: { wouldHold: 0 },
    },
  }),
  // A signed-in client, which a profile does not list among one's tokens.
  token('oauth:App (cli_1)', {
    person: frank,
    scope: 'oauth:cli_1',
    role: 'observer',
    used: {
      sources: [],
      held: [held('198.51.100.7', '', 'Update the system packages')],
      activity: { wouldHold: 0 },
    },
  }),
];

/** @type {StoryObj<typeof TokensPanel>} */
export const Held = {
  render: () =>
    html`<main class="main">
      <${TokensPanel} personId=${frank.id} /><${ConfirmHost} />
    </main>`,
  beforeEach: () => signedIn({ ...OWNER, tokens: HELD }),
  play: async ({ canvasElement: root }) => {
    await waitFor(() =>
      expect(root).toHaveTextContent('Held by the token guard')
    );
    await expect(root).toHaveTextContent('Update the system packages');
    await userEvent.click(
      within(root).getByRole('button', {
        name: 'Allow deploys from 203.0.113.9',
      })
    );
    const dialog = await within(root).findByRole('alertdialog');
    // A client writes its own name: it is shown as text.
    await expect(dialog).toHaveTextContent('<img src=x onerror=alert(1)>');
    await expect(dialog).toHaveTextContent(
      'Change the command that starts Claude'
    );
    await expect(dialog.querySelector('img[src="x"]')).toBeNull();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Allow' })
    );
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/tokens/t_deploys/allow', {
        address: '203.0.113.9',
      })
    );
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const None = {
  render: () => html`<${TokensPanel} personId=${frank.id} />`,
  beforeEach: () => signedIn({ actions: ['ask', 'request'] }),
  play: async ({ canvasElement: root }) => {
    const empty = await within(root).findByText('You have no tokens');
    await expect(empty).toBeVisible();
  },
};

/**
 * Opens the dialog of the panel.
 *
 * @param {HTMLElement} root - The story
 * @returns {Promise<ReturnType<typeof within>>} The dialog
 */
const openDialog = async root => {
  const create = await within(root).findByRole('button', {
    name: 'Create token',
  });
  await userEvent.click(create);
  const dialog = await within(root).findByRole('dialog');

  return within(dialog);
};

/** @type {StoryObj<typeof TokensPanel>} */
export const CreateAsMember = {
  render: () => html`<${TokensPanel} personId=${frank.id} />`,
  beforeEach: () => signedIn({ actions: ['ask', 'request', 'approve'] }),
  play: async ({ canvasElement: root }) => {
    const dialog = await openDialog(root);
    const ticks = dialog.getAllByRole('checkbox');
    await expect(ticks).toHaveLength(2);
    await expect(
      ticks.some((/** @type {Element} */ tick) => tick.matches(':checked'))
    ).toBe(false);
    await expect(dialog.queryByRole('checkbox', { name: /owner/ })).toBeNull();
    await expect(
      dialog.getByText(
        /only reads what you can read, .* MCP clients follow this list/s
      )
    ).toBeVisible();
    await userEvent.type(
      dialog.getByRole('textbox', { name: 'What is it for?' }),
      'home-assistant'
    );
    await userEvent.click(
      dialog.getByRole('checkbox', { name: 'Decide approvals' })
    );
    await userEvent.click(dialog.getByRole('button', { name: 'Create' }));
    await expect(api.post).toHaveBeenCalledWith('/tokens', {
      label: 'home-assistant',
      permissions: ['approve'],
      ttlSec: 90 * 86_400,
    });
    const copy = await dialog.findByRole('button', { name: 'Copy commands' });
    await expect(copy).toBeVisible();
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const CreateAsOwner = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => signedIn(OWNER),
  play: async ({ canvasElement: root }) => {
    const dialog = await openDialog(root);
    const full = dialog.getByRole('checkbox', {
      name: 'Everything an owner can do',
    });
    await userEvent.type(
      dialog.getByRole('textbox', { name: 'What is it for?' }),
      'laptop'
    );
    const reads = dialog.getByText(/MCP clients follow this list/);
    await expect(reads).toHaveTextContent(/not the owners' pages/);
    await userEvent.click(full);
    await expect(reads).toHaveTextContent(/It also reads what you can read/);
    const others = dialog
      .getAllByRole('checkbox')
      .filter((/** @type {Element} */ tick) => tick !== full);
    for (const tick of others) {
      await expect(tick).toBeChecked();
      await expect(tick).toBeDisabled();
    }
  },
};

/**
 * A token with a role that no longer works, as the list says it.
 *
 * @param {string} label - What it was for
 * @param {string} role - Its role
 * @param {string[]} convertibleTo - What it may get at most
 * @returns {Record<string, unknown>} The token
 */
const old = (label, role, convertibleTo) =>
  token(label, {
    role,
    retired: true,
    convertibleTo,
    createdBy: frank.name,
    person: frank,
    expiresAt: now + 30 * DAY,
  });

const MADE_BY_LEA = { person: lea, createdBy: lea.name };

const OLD = [
  old('deploys', 'admin', ['owner']),
  old('runner-watch', 'operator', [
    'ask',
    'request',
    'queue',
    'steer',
    'operate',
  ]),
  old('metrics', 'observer', []),
];

/**
 * Opens the dialog that converts a token.
 *
 * @param {HTMLElement} root - The story
 * @param {string} label - The token
 * @returns {Promise<ReturnType<typeof within>>} The dialog
 */
const openConvert = async (root, label) => {
  const convert = await within(root).findByRole('button', {
    name: `Convert ${label}`,
  });
  await userEvent.click(convert);
  const dialog = await within(root).findByRole('dialog');

  return within(dialog);
};

/** @type {StoryObj<typeof TokensPanel>} */
export const ConvertAnAdminToken = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => signedIn({ ...OWNER, tokens: [...OWN, ...OLD] }),
  play: async ({ canvasElement: root }) => {
    const dialog = await openConvert(root, 'deploys');
    await expect(
      dialog.getByRole('checkbox', { name: 'Everything an owner can do' })
    ).toBeChecked();
    await expect(dialog.getByText(/Whoever holds its value/)).toBeVisible();
    await expect(dialog.queryByText(/more than before/)).toBeNull();
    await userEvent.click(dialog.getByRole('button', { name: 'Convert' }));
    await expect(api.post).toHaveBeenCalledWith('/tokens/t_deploys/convert', {
      permissions: ['owner'],
      ttlSec: 90 * 86_400,
    });
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const ConvertAnOperatorToken = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => signedIn({ ...OWNER, tokens: [...OWN, ...OLD] }),
  play: async ({ canvasElement: root }) => {
    const dialog = await openConvert(root, 'runner-watch');
    const ticks = dialog.getAllByRole('checkbox');
    await expect(ticks).toHaveLength(5);
    for (const tick of ticks) {
      await expect(tick).toBeChecked();
    }
    await expect(dialog.getByText(/more than before/)).toBeVisible();
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const ConvertAnObserverToken = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => signedIn({ ...OWNER, tokens: [...OWN, ...OLD] }),
  play: async ({ canvasElement: root }) => {
    const dialog = await openConvert(root, 'metrics');
    await expect(dialog.queryAllByRole('checkbox')).toHaveLength(0);
    await expect(dialog.getByText(/^\s*It only reads/)).toBeVisible();
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const ConvertAnothersToken = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => {
    const theirs = {
      ...old('deploys', 'admin', ['owner']),
      ...MADE_BY_LEA,
    };

    return signedIn({ ...OWNER, tokens: [theirs] });
  },
  play: async ({ canvasElement: root }) => {
    const dialog = await openConvert(root, 'deploys');
    await expect(dialog.getByText(/only\s+Lea can convert it/)).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: 'Convert' })
    ).toBeDisabled();
    await expect(dialog.queryAllByRole('checkbox')).toHaveLength(0);
    await expect(api.post).not.toHaveBeenCalled();
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const OldTokensForMembers = {
  render: () => html`<${TokensPanel} personId=${lea.id} />`,
  beforeEach: () =>
    signedIn({
      actions: ['ask', 'request'],
      tokens: OLD.map(item => ({ ...item, ...MADE_BY_LEA })),
    }),
  play: async ({ canvasElement: root }) => {
    await waitFor(() => expect(root).toHaveTextContent('deploys'));
    await expect(
      within(root).queryByRole('button', { name: /Convert/ })
    ).toBeNull();
  },
};
