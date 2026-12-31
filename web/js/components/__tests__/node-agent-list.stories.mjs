import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { location, navigate } from '../../lib/router.mjs';
import { NodeAgents } from '../../pages/accounts/node-agents.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * @param {string} id - The provider
 * @param {boolean} [authenticated] - Whether it is signed in
 * @returns {Record<string, unknown>} A CLI as a satellite reports it
 */
const cli = (id, authenticated = true) => ({
  id,
  enabled: true,
  detected: { installed: true, version: '1.0.0', authenticated },
  login: { needed: true },
});

const SIGNED_IN = [cli('claude'), cli('codex')];
const ONE_OUT = [cli('claude'), cli('codex', false)];
const TWO_OUT = [cli('claude', false), cli('codex', false)];
const DOWN = { connected: false, version: '0.3.0', ops: ['account.login'] };

/**
 * @param {string} name - Its name
 * @param {Record<string, unknown>} [fields] - What differs from a satellite
 * that is connected and signed in
 * @returns {Record<string, unknown>} A node as GET /cluster/status lists it
 */
const satellite = (name, fields) => ({
  id: `n_${name}`,
  name,
  role: 'satellite',
  version: '0.3.0',
  platform: 'linux',
  capabilities: ['agents'],
  tunnel: { ...DOWN, connected: true },
  stats: { agents: SIGNED_IN },
  ...fields,
});

/**
 * @param {string} name - Its name
 * @param {boolean} leader - Whether it leads
 * @returns {Record<string, unknown>} A node with a dashboard of its own
 */
const host = (name, leader) => ({
  id: `n_${name}`,
  name,
  role: leader ? 'standalone' : 'member',
  platform: 'linux',
  capabilities: ['agents'],
  leader,
});

const FLEET = [
  satellite('attic', { tunnel: DOWN }),
  satellite('build-1'),
  satellite('build-2', { stats: { agents: ONE_OUT } }),
  satellite('build-10'),
  satellite('gpu-box', { stats: { agents: TWO_OUT } }),
  satellite('laptop'),
  satellite('old-box', { stats: {} }),
  satellite('rack-a', { stats: { agents: ONE_OUT } }),
  satellite('rack-b'),
];

/** The live events the page follows. */
const events = Object.assign(new EventTarget(), { close: fn() });

/**
 * Says that a node reported.
 *
 * @returns {boolean} Whether a listener took the event
 */
const report = () =>
  events.dispatchEvent(
    new MessageEvent('node.tunnel', {
      data: JSON.stringify({ type: 'node.tunnel', data: {} }),
    })
  );

/** What the server holds, set by each story. */
const server = { self: 'n_vespiary', nodes: /** @type {any[]} */ ([]) };

/**
 * @param {string} path - The path asked for
 * @returns {Promise<any>} The answer
 */
const read = async path => {
  if (path === '/cluster/status') {
    return { nodeId: server.self, nodes: server.nodes };
  }

  return path === '/accounts' ? { accounts: [] } : {};
};

/** @type {Meta<typeof NodeAgents>} */
export default {
  title: 'Pages/NodeAgentList',
  component: NodeAgents,
  render: () => html`<div class="stack"><${NodeAgents} /></div>`,
  beforeEach: () => {
    const { get, stream } = api;
    const before = `${location.value.path}?${location.value.query}`;
    navigate('/integrations/agents', { replace: true });
    server.self = 'n_vespiary';
    server.nodes = [host('vespiary', true), ...FLEET];
    api.get = fn(read);
    api.stream = fn(
      () => /** @type {EventSource} */ (/** @type {unknown} */ (events))
    );
    connectLive();

    return () => {
      disconnectLive();
      Object.assign(api, { get, stream });
      navigate(before, { replace: true });
    };
  },
};

/**
 * @param {HTMLElement} canvasElement - The story
 * @returns {Promise<HTMLDetailsElement[]>} The rows, in the order shown
 */
const rows = async canvasElement => {
  const list = await within(canvasElement).findByRole('list', {
    name: 'Other nodes',
  });

  return [...list.querySelectorAll('details')];
};

/**
 * @param {HTMLDetailsElement[]} shown - Rows
 * @returns {(string | null | undefined)[]} Their nodes' names
 */
const names = shown =>
  shown.map(details => details.querySelector('strong')?.textContent);

/** A lead with more satellites than one page holds. */
const manyNodes = () => {
  server.nodes = [
    host('vespiary', true),
    ...Array.from({ length: 63 }, (_, index) =>
      satellite(`worker-${index + 1}`)
    ),
  ];
};

/**
 * A search typed on a later page goes back to the first one, and the typing
 * goes on in the field. It runs first: a list that an earlier story left
 * mounted has fewer nodes, and would send this page back to the first.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const SearchFromPageTwo = {
  beforeEach: manyNodes,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText('1–50 of 63');
    await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
    await canvas.findByText('51–63 of 63');
    const search = canvas.getByRole('searchbox', { name: 'Search nodes' });
    await userEvent.type(search, 'worker-');
    await waitFor(() =>
      expect(location.value.query.get('node-q')).toBe('worker-')
    );
    await expect(search).toHaveFocus();
  },
};

/**
 * Every row starts closed, without a table, and those that need attention come
 * first: a sign-in to do, then offline, then not reported, each by name.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const Closed = {
  play: async ({ canvasElement }) => {
    const shown = await rows(canvasElement);
    await expect(names(shown)).toEqual([
      'build-2',
      'gpu-box',
      'rack-a',
      'attic',
      'old-box',
      'build-1',
      'build-10',
      'laptop',
      'rack-b',
    ]);
    await expect(shown.filter(details => details.open)).toHaveLength(0);
    await expect(within(canvasElement).queryByRole('table')).toBeNull();
    await expect(shown[0]).toHaveTextContent('1 CLI needs a sign-in');
    await expect(shown[1]).toHaveTextContent('2 CLIs need a sign-in');
    await expect(shown[3]).toHaveTextContent(/Offline\s*All signed in/);
    await expect(shown[4]).toHaveTextContent('Not reported');
    await expect(shown[5]).toHaveTextContent('All signed in');
    await expect(within(canvasElement).queryByRole('searchbox')).toBeNull();
    // Nothing is asked of a node before someone wants it.
    await expect(api.get).not.toHaveBeenCalledWith(
      expect.stringMatching(/^\/nodes/),
      expect.anything()
    );
  },
};

/**
 * One open row has the node's table. A new report does not move it from under
 * the reader, and once the row is closed it takes its place.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const Open = {
  play: async ({ canvasElement }) => {
    const [first] = await rows(canvasElement);
    await userEvent.click(
      /** @type {HTMLElement} */ (first?.querySelector('summary'))
    );
    const canvas = within(canvasElement);
    await canvas.findByRole('table', { name: 'Agent CLIs on build-2' });
    await expect(canvas.getAllByRole('table')).toHaveLength(1);

    server.nodes = server.nodes.map(node =>
      node.name === 'build-2' ? { ...node, stats: { agents: SIGNED_IN } } : node
    );
    report();
    await waitFor(() => expect(first).toHaveTextContent('All signed in'), {
      timeout: 5000,
    });
    const held = await rows(canvasElement);
    await expect(names(held)[0]).toBe('build-2');
    await expect(first?.open).toBe(true);

    await userEvent.click(
      /** @type {HTMLElement} */ (first?.querySelector('summary'))
    );
    await waitFor(async () => {
      const sorted = await rows(canvasElement);
      await expect(names(sorted)[0]).toBe('gpu-box');
    });
  },
};

/**
 * With many nodes, a search finds one by name and the rest are on further
 * pages.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const ManyNodes = {
  beforeEach: manyNodes,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const first = await rows(canvasElement);
    await expect(first).toHaveLength(50);
    await expect(canvas.getByText('1–50 of 63')).toBeVisible();

    const search = canvas.getByRole('searchbox', { name: 'Search nodes' });
    await userEvent.type(search, 'worker-6');
    await waitFor(async () => {
      const found = await rows(canvasElement);
      await expect(names(found)).toEqual([
        'worker-6',
        'worker-60',
        'worker-61',
        'worker-62',
        'worker-63',
      ]);
    });

    await userEvent.type(search, 'x');
    await canvas.findByText('No nodes match');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reset filters' })
    );
    await waitFor(async () => {
      const all = await rows(canvasElement);
      await expect(all).toHaveLength(50);
    });
  },
};

/**
 * A member that does not lead shows no other node, whatever the cluster has.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const MemberDashboard = {
  beforeEach: () => {
    server.self = 'n_peer';
    server.nodes = [host('vespiary', true), host('peer', false), ...FLEET];
  },
  play: async ({ canvasElement }) => {
    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith('/cluster/status', expect.anything())
    );
    await expect(canvasElement).toHaveTextContent(/^\s*$/);
  },
};

/**
 * A node on its own, without a cluster, shows nothing extra.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const SingleNode = {
  beforeEach: () => {
    server.nodes = [host('vespiary', true)];
  },
  play: MemberDashboard.play,
};

/**
 * The members share one line on the leader.
 *
 * @type {StoryObj<typeof NodeAgents>}
 */
export const Members = {
  beforeEach: () => {
    server.nodes = [
      host('vespiary', true),
      ...['peer-1', 'peer-2', 'peer-3'].map(name => host(name, false)),
    ];
  },
  play: async ({ canvasElement }) => {
    const line = await within(canvasElement).findByText(
      /are members of the cluster/
    );
    await expect(line).toHaveTextContent(/^peer-1, -2, -3 are members/);
    await expect(within(canvasElement).queryByRole('list')).toBeNull();
  },
};
