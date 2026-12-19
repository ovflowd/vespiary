import { expect, within, waitFor } from 'storybook/test';

import { LogsPage } from '../../pages/logs.mjs';
import { expectLiveAlignment, openStream } from './live-alignment.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const MINUTE = 60_000;
const first = 'j_0000000000000000000001';
const second = 'j_0000000000000000000002';
const account = 'ga_0000000000000000000003';
/** @type {import('../../pages/logs/rows.mjs').LogEntry[]} */
const entries = [
  {
    id: 'e6',
    source: 'event',
    type: 'orchestrator.nudged',
    category: 'orchestrator',
    level: 'info',
    subject: { kind: 'orchestrator', id: 'n_0000000000000000000001' },
    nodeId: 'n_0000000000000000000001',
    at: Date.now(),
    data: { jobIds: [first, second], reason: 'work' },
  },
  {
    id: 'a5',
    source: 'audit',
    type: 'git.grant',
    category: 'admin',
    level: 'notice',
    subject: { kind: 'target', id: account },
    nodeId: null,
    at: Date.now() - MINUTE,
    actor: { name: `job:${first}`, via: 'executor' },
    data: { purpose: 'push', projectId: 'p_0000000000000000000001' },
  },
  {
    id: 'e4',
    source: 'event',
    type: 'job.leased',
    category: 'jobs',
    level: 'info',
    subject: { kind: 'job', id: first },
    nodeId: 'n_0000000000000000000001',
    at: Date.now() - 2 * MINUTE,
    data: { nodeId: 'n_0000000000000000000001', attempt: 1, maxAttempts: 3 },
  },
  {
    id: 'a3',
    source: 'audit',
    type: 'job.enqueue',
    category: 'admin',
    level: 'notice',
    subject: { kind: 'target', id: first },
    nodeId: null,
    at: Date.now() - 3 * MINUTE,
    actor: { name: 'token:release', via: 'token' },
    data: {},
  },
  {
    id: 'e2',
    source: 'event',
    type: 'plugin.check',
    category: 'system',
    level: 'info',
    subject: null,
    nodeId: 'n_0000000000000000000001',
    at: Date.now() - 4 * MINUTE,
    data: { result: 'passed', checks: 4 },
  },
];

const responses = new Map([
  ['logs', { entries, next: null }],
  [
    'projects',
    { projects: [{ id: 'p_0000000000000000000001', name: 'Dashboard' }] },
  ],
  [
    'nodes',
    { nodes: [{ id: 'n_0000000000000000000001', name: 'ANGELTHESIS' }] },
  ],
  [
    'jobs',
    {
      jobs: [
        { id: first, title: 'Repair login' },
        { id: second, title: 'Update docs' },
      ],
    },
  ],
  ['git/accounts', { accounts: [{ id: account, label: 'Release bot' }] }],
]);

/** @type {Meta<typeof LogsPage>} */
export default {
  title: 'Pages/Logs',
  component: LogsPage,
  beforeEach: () => {
    const restore = openStream();
    const real = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = new URL(String(input), location.href);
      const result = responses.get(url.pathname.replace('/api/v1/', ''));
      return result ? Response.json(result) : real(input);
    };
    return () => {
      restore();
      globalThis.fetch = real;
    };
  },
};

/** @type {StoryObj<typeof LogsPage>} */
export const Mixed = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expectLiveAlignment(
      canvasElement,
      canvas.getByRole('heading', { name: 'Logs' })
    );
    const docs = await canvas.findByRole('link', { name: 'Update docs' });
    await expect(docs).toHaveAttribute('href', `#/jobs/${second}`);
    await expect(docs.parentElement).toHaveAttribute(
      'title',
      expect.stringContaining('Repair login, Update docs')
    );
    await waitFor(() =>
      expect(canvasElement).toHaveTextContent(
        'Repair login received Git credentials from Release bot for a push (Dashboard)'
      )
    );
    await expect(canvasElement).toHaveTextContent(
      'Repair login leased on ANGELTHESIS (attempt 1/3)'
    );
    await expect(canvasElement).toHaveTextContent(
      'Token “release” queued Repair login'
    );
    await expect(canvas.getByText('Plugin check')).not.toHaveAttribute('href');
  },
};
