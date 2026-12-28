import { expect, fn, userEvent, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { MemoryPage } from '../../pages/memory.mjs';
import { HeldFiles, QueuedDrops } from '../../pages/nodes/files-waiting.mjs';
import { ProfilePage } from '../../pages/profile.mjs';
import { Members } from '../../pages/projects/members.mjs';
import { GatePanel } from '../../pages/security/gate-panel.mjs';
import { SessionsPanel } from '../../pages/security/sessions-panel.mjs';
import { TokensPanel } from '../../pages/security/tokens-panel.mjs';
import { CapacitySettings } from '../../pages/settings/capacity.mjs';
import { StandingApprovals } from '../../pages/settings/standing-approvals.mjs';
import { PeoplePanel } from '../people.mjs';
import { GroupList } from '../people/groups.mjs';

/** @import { StoryObj } from '@storybook/preact-vite' */

let stream = new EventTarget();
const reads = new Set();
const node = { id: 'desk', name: 'Desk' };
let waiting = false;
let permissions = ['ask', 'approve'];
const person = {
  id: 'person_story',
  name: 'Claudio',
  roles: ['member'],
  identities: {},
};

export default {
  title: 'Dashboard/LiveAdministration',
  component: PeoplePanel,
  beforeEach: () => {
    const { get, post, patch, stream: original } = api;
    reads.clear();
    waiting = false;
    permissions = ['ask', 'approve'];
    stream = Object.assign(new EventTarget(), { close: fn() });
    api.stream = () => /** @type {EventSource} */ (stream);
    api.get = async path => {
      reads.add(path);
      return {
        channels: [],
        people: [person],
        person,
        passkeys: [],
        invites: [],
        sessions: [],
        tokens: [],
        projects: [],
        members: [{ ...person, groups: [] }],
        groups: [{ id: 'gr_ops', name: 'Ops', builtIn: false, permissions }],
        rules: path === '/security/gate' ? { deny: [], ask: [] } : [],
        entries: [],
        value: { limits: {} },
        holds: waiting
          ? [
              {
                id: 'hold',
                root: 'docs',
                path: 'report.csv',
                kind: 'fetch',
                size: 120,
                at: Date.now(),
              },
            ]
          : [],
        drops: waiting
          ? [
              {
                id: 'drop',
                root: 'inbox',
                name: 'notes.txt',
                size: 12,
                expiresAt: Date.now() + 3600000,
              },
            ]
          : [],
      };
    };
    api.post = async (path, body) => {
      if (path === '/memories') {
        const key = /** @type {any} */ (body).facets ? 'counts' : 'rows';
        reads.add(key);
      }
      return { items: [], total: 0, facets: { counts: [], tags: [] } };
    };
    connectLive();
    return () => {
      disconnectLive();
      Object.assign(api, { get, post, patch, stream: original });
    };
  },
};

/**
 * Checks the open view reads each resource again after a change elsewhere.
 * @param {string} event - Area or stored event
 * @param {string[]} paths - Expected reads
 */
const refresh = async (event, ...paths) => {
  await waitFor(() => expect(paths.every(path => reads.has(path))).toBe(true));
  for (const path of paths) {
    reads.delete(path);
  }
  const type = event.includes('.') ? event : 'data.changed';
  stream.dispatchEvent(
    new MessageEvent(type, {
      data: JSON.stringify({ type, data: { area: event } }),
    })
  );
  await waitFor(
    () => expect([...reads]).toEqual(expect.arrayContaining(paths)),
    { timeout: 1000 }
  );
};

/** @type {StoryObj} */
export const People = {
  render: () => html`<${PeoplePanel} platforms=${[]} />`,
  play: async () => {
    await refresh('person', '/people');
    await refresh('group', '/people');
    await refresh('auth', '/auth/passkeys', '/auth/invites');
  },
};

/** @type {StoryObj} */
export const Profile = {
  parameters: { rights: { admin: false, actions: ['ask'], projects: null } },
  render: () => html`<${ProfilePage} />`,
  play: async () => {
    await refresh('person', '/auth/profile');
    await refresh('group', '/auth/profile');
    await refresh('auth', '/auth/profile');
  },
};

/** @type {StoryObj} */
export const ProjectMembers = {
  render: () => html`<${Members} project=${{ id: 'demo', name: 'Demo' }} />`,
  play: () => refresh('group', '/projects/demo/members'),
};

/** @type {StoryObj} */
export const GroupChangedElsewhere = {
  render: () => html`<${GroupList} reloadPeople=${async () => {}} />`,
  play: async ({ canvas }) => {
    const save = fn(async () => ({ id: 'gr_ops', name: 'Ops', permissions }));
    api.patch = save;
    const change = await canvas.findByRole('button', { name: 'Edit Ops' });
    await userEvent.click(change);
    await userEvent.click(canvas.getByRole('checkbox', { name: 'Queue' }));
    permissions = ['ask'];
    await refresh('group', '/groups');
    await waitFor(() =>
      expect(
        canvas.getByRole('checkbox', { name: 'Approve' })
      ).not.toBeChecked()
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith('/groups/gr_ops', {
        permissions: ['ask', 'queue'],
      })
    );
  },
};

/** @type {StoryObj} */
export const Tokens = {
  render: () => html`<${TokensPanel} />`,
  play: () => refresh('token', '/tokens'),
};

/** @type {StoryObj} */
export const Sessions = {
  render: () => html`<${SessionsPanel} />`,
  play: () => refresh('auth', '/auth/sessions', '/auth/passkeys'),
};

/** @type {StoryObj} */
export const Gate = {
  render: () => html`<${GatePanel} />`,
  play: async ({ canvas }) => {
    const command = canvas.getByLabelText('Command');
    await userEvent.type(command, 'git status');
    await refresh('settings.changed', '/security/gate');
    await expect(canvas.getByLabelText('Command')).toHaveValue('git status');
  },
};

/** @type {StoryObj} */
export const Memory = {
  render: () => html`<${MemoryPage} />`,
  play: () => refresh('memory', 'counts', 'rows'),
};

/** @type {StoryObj} */
export const Rules = {
  render: () => html`<${StandingApprovals} />`,
  play: async ({ canvas }) => {
    const rounds = await canvas.findByLabelText(
      /^Most rounds per review series/
    );
    await userEvent.type(rounds, '4');
    await refresh('standing-approval', '/standing-approvals');
    await expect(
      canvas.getByLabelText(/^Most rounds per review series/)
    ).toHaveValue(4);
  },
};

/** @type {StoryObj} */
export const Capacity = {
  render: () =>
    html`<${CapacitySettings} entry=${{ data: { value: { memory: {} } } }} />`,
  play: () => refresh('settings.changed', '/settings/executor'),
};

/** @type {StoryObj} */
export const Files = {
  render: () =>
    html`<${HeldFiles} node=${node} /><${QueuedDrops} node=${node} />`,
  play: async ({ canvas }) => {
    const paths = ['/files/held', '/nodes/desk/files/queue'];
    await refresh('node', ...paths);
    waiting = true;
    await refresh('approval.decided', ...paths);
    await canvas.findByText(/report.csv/);
    await canvas.findByText('notes.txt');
    for (const table of canvas.getAllByRole('table')) {
      const frame = /** @type {HTMLElement} */ (table.closest('.table-wrap'));
      await expect(frame.scrollWidth).toBeLessThanOrEqual(frame.clientWidth);
    }
  },
};
