import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { boxesShownFor } from '#access/catalogue.mjs';
import { GROUPS } from '#access/groups.mjs';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { authState } from '../../lib/session.mjs';
import { ProfilePage } from '../../pages/profile.mjs';
import { TokensPanel } from '../../pages/system/tokens-panel.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { switchesFor } from './access-fixtures.mjs';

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
 * @param {{ actions: string[], admin?: boolean, role?: string, tokens?: unknown[] }}
 * options - What they may do, the role whose switches they hold, and the tokens
 * they are shown
 * @returns {() => void} Puts everything back
 */
const signedIn = ({
  actions,
  admin = false,
  role = admin ? 'owner' : 'developer',
  tokens = [],
}) => {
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
  const switches = switchesFor(role);
  const get = spyOn(api, 'get').mockImplementation(async path =>
    path === '/tokens/access' ? switches : { tokens, people: [] }
  );
  const patch = spyOn(api, 'patch').mockResolvedValue({});
  const post = spyOn(api, 'post').mockResolvedValue({
    id: 't_new',
    token: 'vsp_t_01ma4x5v3pxxekvtdmf97q_K3dXl0pYc7QmVbNz5sTfRg2hJw8uEo1a',
  });

  return () => {
    get.mockRestore();
    post.mockRestore();
    patch.mockRestore();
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

/**
 * Opens activity for a token and finds its panel.
 *
 * @param {HTMLElement} root - The story
 * @param {RegExp} badge - The activity badge
 * @param {string} title - The activity panel title
 * @returns {Promise<HTMLElement>} The open panel
 */
const openActivity = async (root, badge, title) => {
  const view = within(root);
  const trigger = await view.findByRole('button', { name: badge });
  await userEvent.click(trigger);
  return view.findByRole('group', { name: title });
};

/** @type {StoryObj<typeof TokensPanel>} */
export const UsedFrom = {
  render: () => html`<main class="main"><${TokensPanel} /></main>`,
  beforeEach: () => signedIn({ ...OWNER, tokens: USED }),
  play: async ({ canvasElement: root }) => {
    const view = within(root);
    const single = await view.findByRole('button', { name: /1 address/ });
    await expect(view.getByRole('button', { name: /3 flagged/ })).toBeVisible();
    await expect(
      view.getByText('never', {
        selector: '[data-label="Last used"] > span',
      })
    ).toBeVisible();
    await expect(
      view.queryByRole('group', { name: /Activity for/ })
    ).toBeNull();
    await expect(root).toHaveTextContent(
      'A request carried forwarding headers from an address that is not trusted: 10.0.0.1.'
    );
    await expect(root).toHaveTextContent(
      'only if it is your own reverse proxy'
    );
    single.focus();
    await userEvent.keyboard('{Enter}');
    const panel = await view.findByRole('group', {
      name: 'Activity for home-assistant',
    });
    await expect(panel).toBeVisible();
    await userEvent.tab();
    await expect(
      within(panel).getByRole('button', {
        name: 'Close token activity',
      })
    ).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect(panel).not.toBeVisible();
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const OneAddress = {
  ...UsedFrom,
  play: async ({ canvasElement: root }) => {
    const panel = await openActivity(
      root,
      /1 address/,
      'Activity for home-assistant'
    );
    await expect(panel).toHaveTextContent('192.0.2.10');
    await expect(panel).toHaveTextContent('HomeAssistant/2026.12');
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const ManyAddresses = {
  ...UsedFrom,
  play: async ({ canvasElement: root }) => {
    const panel = await openActivity(root, /3 flagged/, 'Activity for laptop');
    await expect(panel).toHaveTextContent('3 would be held');
    await expect(panel.querySelectorAll('.token-sources li')).toHaveLength(3);
    await expect(panel).toHaveTextContent('<img src=x onerror=alert(1)>');
    await expect(panel.querySelector('img[src="x"]')).toBeNull();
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
      activity: { wouldHold: 14 },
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
    const other = await openActivity(
      root,
      /Other held requests/,
      'Other held requests'
    );
    await expect(other).toHaveTextContent('Update the system packages');
    await userEvent.click(
      within(other).getByRole('button', { name: 'Close token activity' })
    );
    await expect(other).not.toBeVisible();

    const panel = await openActivity(root, /1 held/, 'Activity for deploys');
    await expect(panel).toHaveTextContent(
      'Change the command that starts Claude'
    );
    await expect(panel).toHaveTextContent('<img src=x onerror=alert(1)>');
    await expect(
      within(panel).getByRole('button', {
        name: 'Allow deploys from 203.0.113.9',
      })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const AllowHeldAddress = {
  ...Held,
  play: async ({ canvasElement: root }) => {
    const panel = await openActivity(root, /1 held/, 'Activity for deploys');
    const allow = within(panel).getByRole('button', {
      name: 'Allow deploys from 203.0.113.9',
    });
    await userEvent.click(allow);
    const cancelled = await within(root).findByRole('alertdialog');
    await userEvent.click(
      within(cancelled).getByRole('button', { name: 'Cancel' })
    );
    await expect(api.post).not.toHaveBeenCalled();
    const trigger = within(root).getByRole('button', { name: /1 held/ });
    await expect(trigger).toHaveFocus();

    const reopened = await openActivity(root, /1 held/, 'Activity for deploys');
    await userEvent.click(
      within(reopened).getByRole('button', {
        name: 'Allow deploys from 203.0.113.9',
      })
    );
    const dialog = await within(root).findByRole('alertdialog', {
      name: 'Allow this token?',
    });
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

const LONG_LABEL = 'Production deployment and release automation';
const LONG_ADDRESS = '2001:0db8:0123:4567:89ab:cdef:0123:4567';
const LONG_CLIENT = 'production-release-automation-eu-central-1/2026.12.31';
const LONG_ACTION =
  'Change the command that starts Claude for the production deployment project';

/** @type {StoryObj<typeof TokensPanel>} */
export const AllowHeldAction = {
  render: Held.render,
  beforeEach: () =>
    signedIn({
      ...OWNER,
      tokens: [
        token(LONG_LABEL, {
          person: frank,
          permissions: ['owner'],
          used: {
            sources: [],
            held: [held(LONG_ADDRESS, LONG_CLIENT, LONG_ACTION)],
            activity: { wouldHold: 0 },
          },
        }),
      ],
    }),
  play: async ({ canvas, canvasElement: root }) => {
    const panel = await openActivity(
      root,
      /1 held/,
      `Activity for ${LONG_LABEL}`
    );
    const allow = within(panel).getByRole('button', {
      name: `Allow ${LONG_LABEL} from ${LONG_ADDRESS}`,
    });
    await userEvent.click(allow);
    const dialog = await canvas.findByRole('alertdialog', {
      name: 'Allow this token?',
    });
    for (const value of [LONG_LABEL, LONG_ADDRESS, LONG_CLIENT, LONG_ACTION]) {
      await expect(within(dialog).getByText(value)).toBeVisible();
    }
    await expect(dialog).toHaveTextContent(
      'Allow only if you or your software tried it, and otherwise revoke the token.'
    );
    await expect(api.post).not.toHaveBeenCalled();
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

/**
 * @param {ReturnType<typeof within>} dialog - The dialog
 * @param {string} name - A switch, such as `Jobs: Read`
 * @returns {Promise<HTMLElement>} It, once the switches are loaded
 */
const toggle = (dialog, name) => dialog.findByRole('switch', { name });

const DEFAULTS = switchesFor('developer').defaults;

/** @type {StoryObj<typeof TokensPanel>} */
export const CreateAsMember = {
  render: () => html`<${TokensPanel} personId=${frank.id} />`,
  beforeEach: () =>
    signedIn({ actions: ['ask', 'request', 'approve'], role: 'developer' }),
  play: async ({ canvasElement: root }) => {
    const dialog = await openDialog(root);
    const jobsRead = await toggle(dialog, 'Jobs: Read');
    await expect(jobsRead).toBeChecked();
    const jobsWrite = await toggle(dialog, 'Jobs: Write');
    await expect(jobsWrite).not.toBeChecked();
    for (const name of [
      'Everything an owner can do',
      'Delete projects: Write',
      'Audit log: Read',
      'Runners: Read',
    ]) {
      await expect(dialog.queryByRole('switch', { name })).toBeNull();
    }
    await expect(
      dialog.getByText(/MCP clients follow these switches/)
    ).not.toHaveTextContent(/Owner-only pages/);
    await userEvent.type(
      dialog.getByRole('textbox', { name: 'What is it for?' }),
      'home-assistant'
    );
    const approvalsWrite = await toggle(dialog, 'Approvals: Write');
    await userEvent.click(approvalsWrite);
    await userEvent.click(dialog.getByRole('button', { name: 'Create' }));
    await expect(api.post).toHaveBeenCalledWith('/tokens', {
      label: 'home-assistant',
      access: expect.arrayContaining([...DEFAULTS, 'approvals:write']),
      ttlSec: 90 * 86_400,
    });
    const copy = await dialog.findByRole('button', { name: 'Copy commands' });
    await expect(copy).toBeVisible();
    await expect(root).toHaveTextContent('vespiary status');
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const CreateWithoutActivity = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => signedIn(OWNER),
  play: async ({ canvasElement: root }) => {
    const dialog = await openDialog(root);
    await userEvent.type(
      dialog.getByRole('textbox', { name: 'What is it for?' }),
      'monitor'
    );
    const activityRead = await toggle(dialog, 'Activity: Read');
    await userEvent.click(activityRead);
    await userEvent.click(dialog.getByRole('button', { name: 'Create' }));
    await dialog.findByRole('button', { name: 'Copy commands' });
    await expect(root).not.toHaveTextContent('vespiary status');
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const CreateWithNothingOn = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => signedIn({ actions: ['ask'], role: 'read' }),
  play: async ({ canvasElement: root }) => {
    const dialog = await openDialog(root);
    await userEvent.type(
      dialog.getByRole('textbox', { name: 'What is it for?' }),
      'nothing'
    );
    await toggle(dialog, 'Jobs: Read');
    for (const item of dialog.getAllByRole('switch')) {
      await userEvent.click(item);
    }
    await expect(dialog.getByRole('button', { name: 'Create' })).toBeDisabled();
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const CreateAsOwner = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => signedIn(OWNER),
  play: async ({ canvasElement: root }) => {
    const dialog = await openDialog(root);
    await userEvent.type(
      dialog.getByRole('textbox', { name: 'What is it for?' }),
      'laptop'
    );
    const full = await toggle(dialog, 'Everything an owner can do');
    await userEvent.click(full);
    const jobsWrite = await toggle(dialog, 'Jobs: Write');
    await expect(jobsWrite).toBeDisabled();
    await userEvent.click(dialog.getByRole('button', { name: 'Create' }));
    await expect(api.post).toHaveBeenCalledWith('/tokens', {
      label: 'laptop',
      access: ['owner'],
      ttlSec: 90 * 86_400,
    });
  },
};

/**
 * A token with switches, as the list says it.
 *
 * @param {string} label - What it is for
 * @param {string[]} writes - What it changes, beside the reads of a new token
 * @param {Record<string, unknown>} [fields] - What else is special about it
 * @returns {Record<string, unknown>} The token
 */
const narrowed = (label, writes, fields) => {
  const access = [...DEFAULTS, ...writes];

  return token(label, {
    person: frank,
    permissions: [],
    access,
    switches: access,
    ...fields,
  });
};

const NARROWED = [
  narrowed('n8n', ['queue:write', 'approvals:write']),
  narrowed('monitor', [], {
    access: ['activity:read', 'machines:read'],
    switches: ['activity:read', 'machines:read'],
  }),
  // Approves and runs machines, and does not answer jobs.
  token('home-assistant', {
    person: frank,
    permissions: ['approve', 'operate'],
    switches: [...DEFAULTS, 'approvals:write', 'machines:write', 'merge:read'],
    losesLandings: true,
  }),
  token('laptop', {
    person: frank,
    permissions: ['owner'],
    access: [],
    switches: ['owner'],
  }),
  narrowed('phone', [], { person: lea }),
  narrowed('editor', [], { scope: 'oauth:c_1' }),
];

/** @type {StoryObj<typeof TokensPanel>} */
export const Narrowed = {
  render: () => html`<main class="main"><${TokensPanel} /></main>`,
  beforeEach: () => signedIn({ ...OWNER, tokens: NARROWED }),
  play: async ({ canvasElement: root }) => {
    await waitFor(() =>
      expect(root).toHaveTextContent('Reads all · writes Queue, Approvals')
    );
    await expect(root).toHaveTextContent('Reads Activity, Machines');
    // Only one's own, and none that an MCP client signed in for.
    const edits = within(root)
      .getAllByRole('button', { name: /^Edit / })
      .map(button => button.getAttribute('aria-label'));
    await expect(edits).toEqual([
      'Edit n8n',
      'Edit monitor',
      'Edit home-assistant',
      'Edit laptop',
    ]);
  },
};

/**
 * Opens the dialog that changes a token.
 *
 * @param {HTMLElement} root - The story
 * @param {string} label - The token
 * @returns {Promise<ReturnType<typeof within>>} The dialog
 */
const openEdit = async (root, label) => {
  const edit = await within(root).findByRole('button', {
    name: `Edit ${label}`,
  });
  await userEvent.click(edit);
  const dialog = await within(root).findByRole('dialog');

  return within(dialog);
};

/** @type {StoryObj<typeof TokensPanel>} */
export const EditAddingWrite = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => signedIn({ ...OWNER, tokens: NARROWED }),
  play: async ({ canvasElement: root }) => {
    const dialog = await openEdit(root, 'n8n');
    const save = dialog.getByRole('button', { name: 'Save' });
    const jobs = await toggle(dialog, 'Jobs: Write');
    await expect(save).toBeDisabled();
    await expect(dialog.getByRole('status')).toHaveTextContent(
      'Adding anything asks for your passkey.'
    );
    await userEvent.click(jobs);
    await expect(dialog.getByRole('status')).toHaveTextContent(
      'You are adding Read for Merge queue, and Write for Jobs: saving asks for your passkey.'
    );
    const jobsRead = await toggle(dialog, 'Jobs: Read');
    await expect(jobsRead).toBeDisabled();
    await userEvent.click(save);
    await expect(api.patch).toHaveBeenCalledWith('/tokens/t_n8n', {
      access: expect.arrayContaining(['jobs:write', 'queue:write']),
    });
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const EditTakingAway = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => signedIn({ ...OWNER, tokens: NARROWED }),
  play: async ({ canvasElement: root }) => {
    const dialog = await openEdit(root, 'n8n');
    const queueWrite = await toggle(dialog, 'Queue: Write');
    await userEvent.click(queueWrite);
    await expect(dialog.getByRole('status')).toHaveTextContent(
      'Adding anything asks for your passkey.'
    );
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled();
  },
};

/** @type {StoryObj<typeof TokensPanel>} */
export const EditLosingLandings = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => signedIn({ ...OWNER, tokens: NARROWED }),
  play: async ({ canvasElement: root }) => {
    const dialog = await openEdit(root, 'home-assistant');
    const landings = await toggle(dialog, 'Landings: Write');
    const warning = 'Saving ends its approving of landings';
    await expect(dialog.getByText(warning)).toBeVisible();
    await userEvent.click(landings);
    await expect(dialog.queryByText(warning)).toBeNull();
  },
};

/**
 * Its person lost a role since: saving drops what they no longer hold.
 *
 * @type {StoryObj<typeof TokensPanel>}
 */
export const EditAfterLosingARole = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () =>
    signedIn({ actions: ['ask'], role: 'read', tokens: NARROWED }),
  play: async ({ canvasElement: root }) => {
    const dialog = await openEdit(root, 'n8n');
    await toggle(dialog, 'Jobs: Read');
    await expect(
      dialog.getByText(/Saving drops what you no longer hold/)
    ).toHaveTextContent('Write for Queue and Approvals.');
  },
};

/** An owner's one membership. */
const OWNED = [
  {
    group: 'owner',
    name: 'owner',
    permissions: [...GROUPS.owner.permissions],
    projects: null,
  },
];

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
    ...(!convertibleTo.includes('owner') && {
      convertibleSwitches: boxesShownFor(
        { roles: ['owner'], groups: OWNED, permissions: null },
        convertibleTo
      ),
    }),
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
    const everythingAnOwnerCanDo = await toggle(
      dialog,
      'Everything an owner can do'
    );
    await expect(everythingAnOwnerCanDo).toBeChecked();
    await expect(dialog.getByText(/Whoever holds its value/)).toBeVisible();
    await expect(dialog.queryByText(/more than before/)).toBeNull();
    await userEvent.click(dialog.getByRole('button', { name: 'Convert' }));
    await expect(api.post).toHaveBeenCalledWith('/tokens/t_deploys/convert', {
      access: ['owner'],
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
    await toggle(dialog, 'Jobs: Write');
    // All its role had is on, and nothing beyond it is offered.
    for (const item of dialog.getAllByRole('switch')) {
      await expect(item).toBeChecked();
    }
    for (const name of [
      'Everything an owner can do',
      'Approvals: Write',
      'Projects: Write',
    ]) {
      await expect(dialog.queryByRole('switch', { name })).toBeNull();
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
    const jobsRead = await toggle(dialog, 'Jobs: Read');
    await expect(jobsRead).toBeChecked();
    await expect(dialog.queryByRole('switch', { name: /: Write$/ })).toBeNull();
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
    await expect(dialog.queryAllByRole('switch')).toHaveLength(0);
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
